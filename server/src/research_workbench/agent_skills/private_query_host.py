"""Opt-in in-process private host. No router, public worker, cache or billing hooks.

The trusted adapter supplies a fresh PrivateResultAccess and an approved model
which checks cancelled() cooperatively and calls before_send() immediately before
its single private transport attempt. No network or ambient provider by default.
"""

import hashlib
import json
import re
from contextlib import contextmanager
from dataclasses import dataclass
from uuid import uuid4

from fastapi import HTTPException

from ..agent_storage import private_query_fence as fence
from ..agent_storage.private_query_schema import install_private_queries
from ..project_evidence.store import canonical
from . import deep_materials


class PrivateUnavailable(Exception):
    """Never include source text, engine errors or trace data in diagnostics."""


@dataclass(frozen=True, slots=True)
class Attempt:
    run_id: str
    attempt_id: str


def _snapshot(store, writer, manifest):
    items = []
    for m in manifest.materials:
        if not m.selected or m.expectedUse != "private_context":
            continue
        if m.kind == "file":
            text = deep_materials.file_text(writer.db, m, manifest.projectId)
        elif m.kind in {"project_note", "author_fact"}:
            _, text = deep_materials.resolve_statement(
                store,
                manifest.ownerId,
                manifest.projectId,
                manifest.sessionId,
                writer.db,
                writer.control,
                m,
            )
        else:
            # Never silently drop a selected unsupported private pin.
            raise PrivateUnavailable()
        locator = canonical(m.locator.model_dump(exclude_none=True))
        if (
            deep_materials.digest(text) != m.textDigest
            or len(text.encode()) != m.textBytes
            or len(locator) > 256
            or not all(
                re.fullmatch(r"[\w.:/-]{1,160}", value)
                for value in (m.evidenceId, m.pinnedRevision)
            )
        ):
            raise PrivateUnavailable()
        items.append(
            dict(
                evidenceId=m.evidenceId,
                pinnedRevision=m.pinnedRevision,
                kind=m.kind,
                locator=locator,
                contentDigest=m.contentDigest,
                textDigest=m.textDigest,
                text=text,
                authorized=True,
            )
        )
    if not items or len({i["evidenceId"] for i in items}) != len(items):
        raise PrivateUnavailable()
    return dict(manifestDigest=manifest.digest, items=items)


def _binding(ref, digest, raw):
    scope = canonical([ref.run_id, ref.attempt_id, digest]).encode()
    return hashlib.sha256(scope + raw).hexdigest()


def _validate(raw, digest, delivery):
    if type(raw) is not bytes:
        raise PrivateUnavailable()
    envelope = json.loads(raw.decode("utf-8"))
    if (
        type(envelope) is not dict
        or set(envelope) != {"privateReport", "privateTrace"}
        or type(envelope["privateTrace"]) is not list
        or type(envelope["privateReport"]) is not dict
        or envelope["privateReport"].get("manifestDigest") != digest
        or not isinstance(envelope["privateReport"].get("materialReceipts"), list)
        or "privateSynthesis" not in envelope["privateReport"]
        or (delivery == "not_sent" and envelope["privateReport"]["privateSynthesis"] is not None)
    ):
        raise PrivateUnavailable()
    # Raw receipts remain private and unverified. No consumption or cost projection.


class PrivateQueryHost:
    def __init__(self, store, *, adapter=None):
        self.store = store
        self.adapter = adapter

    def _writer(self, actor):
        owner, epoch, token = actor
        return self.store.writer_transaction(
            owner=owner, authz_version=epoch, auth_session_hash=token
        )

    def approve(
        self, actor, *, run_id, session, project, manifest_id, revision, digest, allow_private
    ):
        """Explicit trusted host authorization, never inferred from a public draft.

        run_id identifies one approval. Replay returns its original attempt,
        including after crashes. A new run requires a separate explicit approval.
        """
        if (
            allow_private is not True
            or not isinstance(run_id, str)
            or not re.fullmatch(r"[\w.-]{1,128}", run_id)
        ):
            raise PrivateUnavailable()
        with self._writer(actor) as writer:
            if fence.blocked(writer.control, self.store.kb.data_dir) or fence.manifest_denied(
                writer.control, actor[0], manifest_id
            ):
                raise PrivateUnavailable()
            identity = fence.identity(actor[0], run_id)
            facts = fence.facts(writer.control, identity)
            if facts.keys() & {"cancelled", "revoked", "retired"}:
                raise PrivateUnavailable()
            manifest = self.store.verify_manifest_before_consume(
                manifest_id, digest, revision, writer=writer, owner=actor[0]
            ).manifest
            if (
                manifest.mode != "deep_research"
                or manifest.sessionId != session
                or manifest.projectId != project
            ):
                raise PrivateUnavailable()
            _snapshot(self.store, writer, manifest)
            db = writer.db
            key = self._confirmation(db, manifest)
            if key.startswith("private-a1:"):
                raise PrivateUnavailable()
            return self._insert_attempt(writer, actor, manifest, key, run_id, str(uuid4()))

    def _insert_attempt(self, writer, actor, manifest, key, run_id, attempt):
        self.store._writer(writer, actor[0])
        db = writer.db
        if (
            self._confirmation(db, manifest) != key
            or manifest.ownerId != actor[0]
            or manifest.authzVersion != actor[1]
        ):
            raise PrivateUnavailable()
        identity = fence.identity(actor[0], run_id)
        facts = fence.facts(writer.control, identity)
        manifest_id, revision, digest = manifest.id, manifest.revision, manifest.digest
        session, project = manifest.sessionId, manifest.projectId
        install_private_queries(db)
        scope = (manifest_id, revision, digest, session, project, actor[1], key)
        db.execute(
            """INSERT INTO private_query_attempts VALUES(
            ?,?,?,?,?,?,?,?,?,'approved','not_sent',NULL,NULL)
            ON CONFLICT(run_id) DO NOTHING""",
            (run_id, attempt, *scope),
        )
        row = db.execute(
            """SELECT attempt_id,state,delivery FROM private_query_attempts WHERE run_id=?
            AND (manifest_id,revision,digest,session_id,project_id,epoch,confirmation_key)
            =(?,?,?,?,?,?,?)""",
            (run_id, *scope),
        ).fetchone()
        if not row:
            raise PrivateUnavailable()
        if row[0] == attempt and not facts:
            fence.record(writer.control, identity, "approval", attempt)
        elif not fence.permits(facts, *row):
            raise PrivateUnavailable()
        return Attempt(run_id, row[0])

    def _confirmation(self, db, manifest):
        body = json.loads(self.store._row(db, manifest.id)["body_json"])
        binding = body.get("_confirmation")
        if (
            not isinstance(binding, dict)
            or not binding.get("requestKey")
            or binding
            != dict(
                requestKey=binding["requestKey"],
                digest=manifest.digest,
                revision=manifest.revision,
                authzVersion=manifest.authzVersion,
            )
        ):
            raise PrivateUnavailable()
        return binding["requestKey"]

    @staticmethod
    def _row(db, ref):
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_query_attempts'"
        ).fetchone():
            raise PrivateUnavailable()
        row = db.execute(
            "SELECT manifest_id,revision,digest,session_id,project_id,epoch,confirmation_key,state,delivery "
            "FROM private_query_attempts WHERE run_id=? AND attempt_id=?",
            (ref.run_id, ref.attempt_id),
        ).fetchone()
        if not row:
            raise PrivateUnavailable()
        return row

    @contextmanager
    def _checked(self, actor, ref):
        with self._writer(actor) as writer:
            db = writer.db
            row = self._row(db, ref)
            # Reserved A1 identities are never executable by this legacy adapter.
            if row["confirmation_key"].startswith("private-a1:") or row["state"] in {
                "cancelled",
                "revoked",
            }:
                raise PrivateUnavailable()
            identity = fence.identity(actor[0], ref.run_id)
            facts = fence.facts(writer.control, identity)
            try:
                if fence.blocked(writer.control, self.store.kb.data_dir) or not fence.permits(
                    facts, ref.attempt_id, row["state"], row["delivery"]
                ):
                    raise PrivateUnavailable()
                manifest = self.store.verify_manifest_before_consume(
                    row["manifest_id"],
                    row["digest"],
                    row["revision"],
                    writer=writer,
                    owner=actor[0],
                ).manifest
                if (
                    manifest.mode != "deep_research"
                    or manifest.sessionId != row["session_id"]
                    or manifest.projectId != row["project_id"]
                    or actor[1] != row["epoch"]
                    or self._confirmation(db, manifest) != row["confirmation_key"]
                ):
                    raise PrivateUnavailable()
            except (PrivateUnavailable, HTTPException) as error:
                if isinstance(error, HTTPException) and error.status_code >= 500:
                    raise
                fence.record(writer.control, identity, "revoked", ref.attempt_id)
                db.execute(
                    "UPDATE private_query_attempts SET state='revoked',result=NULL,binding=NULL WHERE run_id=?",
                    (ref.run_id,),
                )
            else:
                yield writer, row, manifest
                return
        # Commit erasure before refusing a stale read.
        raise PrivateUnavailable()

    def cancel(self, actor, ref):
        with self._writer(actor) as writer:
            self._row(writer.db, ref)
            fence.record(
                writer.control, fence.identity(actor[0], ref.run_id), "cancelled", ref.attempt_id
            )
            writer.db.execute(
                """UPDATE private_query_attempts SET state='cancelled',result=NULL,binding=NULL
                WHERE run_id=? AND state!='revoked'""",
                (ref.run_id,),
            )

    def status(self, actor, ref):
        with self._checked(actor, ref) as (_, row, _manifest):
            return row["state"], row["delivery"]

    def execute(self, actor, ref):
        """Claim once. Interrupted running attempts stay fenced, never replayed."""
        with self._checked(actor, ref) as (writer, row, manifest):
            if self.adapter is None or row["state"] != "approved":
                return row["state"], row["delivery"]
            snapshot = _snapshot(self.store, writer, manifest)
            snapshot_hash = deep_materials.digest(canonical(snapshot))
            fence.record(
                writer.control, fence.identity(actor[0], ref.run_id), "claimed", ref.attempt_id
            )
            writer.db.execute(
                "UPDATE private_query_attempts SET state='running' WHERE run_id=?", (ref.run_id,)
            )

        def cancelled():
            try:
                return self.status(actor, ref)[0] != "running"
            except (PrivateUnavailable, HTTPException):
                return True

        def before_send():
            with self._checked(actor, ref) as (writer, current, live):
                if (
                    current["state"] != "running"
                    or current["delivery"] != "not_sent"
                    or deep_materials.digest(canonical(snapshot)) != snapshot_hash
                    or _snapshot(self.store, writer, live) != snapshot
                ):
                    raise PrivateUnavailable()
                if fence.blocked(writer.control, self.store.kb.data_dir):
                    raise PrivateUnavailable()
                fence.record(
                    writer.control, fence.identity(actor[0], ref.run_id), "admitted", ref.attempt_id
                )
                # Commit before transport. A crash here cannot prove non-delivery.
                writer.db.execute(
                    "UPDATE private_query_attempts SET delivery='unknown' WHERE run_id=?",
                    (ref.run_id,),
                )

        try:
            access = self.adapter.new_access()
            model = self.adapter.new_model(before_send=before_send, cancelled=cancelled)
            if access is None or model is None or cancelled():
                raise PrivateUnavailable()
            result = self.adapter.run_query(
                manifest.query,
                days=manifest.days,
                model=model,
                private_context=snapshot,
                private_access=access,
                private_context_options=self.adapter.options,
            )
            with self._checked(actor, ref) as (_, current, _live):
                if current["state"] != "running":
                    raise PrivateUnavailable()
            raw = access.read_json(result)
            _validate(raw, manifest.digest, current["delivery"])
            with self._checked(actor, ref) as (writer, current, live):
                if current["state"] != "running" or _snapshot(self.store, writer, live) != snapshot:
                    raise PrivateUnavailable()
                writer.db.execute(
                    """UPDATE private_query_attempts SET state='sealed',result=?,binding=?
                    WHERE run_id=?""",
                    (raw, _binding(ref, live.digest, raw), ref.run_id),
                )
                return "sealed", current["delivery"]
        except Exception:
            # Do not expose exception text, log tracebacks or infer usage from delivery.
            pass
        with self._checked(actor, ref) as (writer, current, _live):
            if current["state"] == "running":
                writer.db.execute(
                    "UPDATE private_query_attempts SET state='failed' WHERE run_id=?", (ref.run_id,)
                )
            return "failed", current["delivery"]

    def read_json(self, actor, ref):
        """Private host only. Never forward these bytes to an exporter or public job."""
        with self._checked(actor, ref) as (writer, row, manifest):
            if row["state"] != "sealed":
                raise PrivateUnavailable()
            result, binding = writer.db.execute(
                "SELECT result,binding FROM private_query_attempts WHERE run_id=? AND attempt_id=?",
                (ref.run_id, ref.attempt_id),
            ).fetchone()
            if type(result) is not bytes or binding != _binding(ref, manifest.digest, result):
                raise PrivateUnavailable()
            return result
