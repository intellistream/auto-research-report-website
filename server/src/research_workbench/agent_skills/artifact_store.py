"""Owner-private stage storage. Call these synchronous methods off the event loop.

Each operation owns its connections in its calling thread. Manifest writers hold
the control lock before the private lock; no connection crosses an await.
"""

import hashlib
import json
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import HTTPException

from ..agent_storage.queries import EXECUTING_FOR_OWNER
from ..project_evidence.resolver import fail
from ..project_evidence.store import canonical
from ..research_contracts import (
    MaterialReceipt,
    ResearchReference,
    SkillArtifact,
    SkillArtifactIndex,
    SkillRunView,
    SkillSseEnvelope,
)
from . import evidence_packet as packets
from . import paper_dossier, route_gate, stage_record
from .judgment_context import require_current
from .material_manifest import MaterialManifestStore, revoke_manifest_records
from .output_verification import CAPACITY, LIMIT
from .reading_scope import reading_scope, review_observations
from .run_events import REPLAY_SECONDS, append_event, decode_event
from .run_revocation import revoke_runs
from .stage_bridge import backend_name
from .workflow_runner import StageExecutionError
from .workflow_specs import WORKFLOWS


def iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat() if value is not None else None


def _require_turn_base(db, checkpoint):
    # Preserve the draft eligibility error before request-fingerprint checks,
    # while malformed pseudo-turns still fail as routing identity conflicts.
    try:
        ref = ResearchReference.model_validate(checkpoint["turn"]["ref"])
        if checkpoint.get("parents") != [[ref.runId, ref.artifactId, ref.revision]]:
            raise ValueError
    except (KeyError, TypeError, ValueError):
        raise fail(409, "model_route_conflict") from None
    paper_dossier.require_turn_base(db, checkpoint)


def _require_output_route(store, db, row, manifest, spec=None):
    """Shared read-only gate for successful, failed and recovered output."""
    if row["workflow_version"] == "research-v2":
        checkpoint = json.loads(row["checkpoint_json"])
        if "turn" in checkpoint:
            _require_turn_base(db, checkpoint)
        packets.checkpoint_route(store, db, row, manifest, spec=spec)


def _output_route_valid(store, db, row, manifest, spec=None):
    try:
        _require_output_route(store, db, row, manifest, spec)
    except (HTTPException, ValueError, TypeError, KeyError, IndexError, AttributeError):
        # Invalid persisted identities suppress text, never financial cleanup.
        # Database errors intentionally propagate to the existing retry path.
        return False
    return True


@dataclass(frozen=True, slots=True)
class RunIdentity:
    owner: str
    epoch: int
    session_hash: str


@dataclass(frozen=True, slots=True)
class RunLease:
    run_id: str
    token: str
    epoch: int


class ArtifactStore(MaterialManifestStore):
    binds_route_identity = True

    def identity(self, request, member, *, write=False, stream=False):
        return RunIdentity(
            *self.authenticate(
                request,
                member,
                write=write,
                stream=stream,
                write_denial="viewer_read_only" if write else "forbidden",
            )
        )

    @staticmethod
    def run_row(db, identity):
        row = db.execute("SELECT * FROM agent_skill_runs WHERE run_id=?", (identity,)).fetchone()
        if row is None:
            raise fail(404, "not_found")
        return row

    def _checked_run(self, db, control, identity, row):
        """Validate and reconcile an authorized receipt under the caller's writers."""
        manifest = None
        try:
            manifest_row = self._row(db, row["manifest_id"])
            manifest = self._valid(manifest_row, db, control, identity.owner, identity.epoch)
            if manifest_row["state"] != "confirmed":
                raise fail(409, "confirmation_required")
            self._verify_dependencies(db, row, manifest)
            if row["workflow_version"] == "research-v2":
                try:
                    paper_dossier.validate(self, db, control, identity, row, manifest)
                except HTTPException:
                    raise fail(409, "source_unavailable") from None
            if (
                (row["lease_until"] or 0) <= self.clock()
                and _output_route_valid(self, db, row, manifest)
            ) and stage_record.reconcile(self, db, control, row, identity.owner):
                manifest = self._valid(
                    self._row(db, row["manifest_id"]),
                    db,
                    control,
                    identity.owner,
                    identity.epoch,
                )
        except HTTPException as caught:
            if caught.status_code != 409:
                raise
            revoke_manifest_records(
                db, [row["manifest_id"]], reason="source_unavailable", now=self.clock()
            )
        current = self.run_row(db, row["run_id"])
        return current, None if current["state"] == "revoked" else manifest

    @contextmanager
    def access(self, identity, run_id, *, write=False):
        # Reads may have to persist an immediate privacy purge. Hold both writers
        # in the same order as confirmation, then serialize only after the gate.
        error = None
        with self.control.transaction() as control, self.kb.transaction(identity.owner) as db:
            row = self.run_row(db, run_id)
            try:
                self._authorize(
                    control,
                    identity.owner,
                    identity.epoch,
                    identity.session_hash,
                    row["study_id"],
                    write=write,
                )
                self._session_project(db, row["session_id"], row["study_id"])
            except HTTPException as caught:
                if caught.status_code == 404:
                    revoke_manifest_records(
                        db, [row["manifest_id"]], reason="scope_deleted", now=self.clock()
                    )
                error = caught
            manifest = None
            if error is None and row["state"] != "revoked":
                row, manifest = self._checked_run(db, control, identity, row)
            if error is None:
                try:
                    yield db, control, row, manifest
                except HTTPException as caught:
                    if row["state"] != "revoked":
                        raise
                    # A rejected resume/cancel must not roll back the source
                    # erasure which its permission check just discovered.
                    error = caught
        if error is not None:
            raise error

    def _verify_dependencies(self, db, row, manifest):
        if row["study_id"] != manifest.projectId or row["session_id"] != manifest.sessionId:
            raise fail(409, "dependencies_changed")
        if manifest.judgmentRefs:
            refs = [ref.model_dump() for ref in manifest.judgmentRefs]
            ids = [ref.judgmentId for ref in manifest.judgmentRefs]
            for artifact in db.execute(
                """SELECT artifact_id,revision,json_extract(body_json,'$.runId'),
                   json_extract(body_json,'$.id'),json_extract(body_json,'$.revision'),
                   json_extract(body_json,'$.judgmentRefs'),json_extract(body_json,'$.judgmentIds')
                   FROM agent_skill_artifacts WHERE run_id=? AND state!='revoked'""",
                (row["run_id"],),
            ):
                aid, revision, run, stored, number, bindings, identities = artifact
                if (
                    (run, stored, number) != (row["run_id"], aid, revision)
                    or json.loads(bindings or "null") != refs
                    or json.loads(identities or "null") != ids
                ):
                    raise fail(409, "dependencies_changed")
        expected = {m.sourceKey for m in manifest.materials if m.selected}
        for kind, identity in [
            ("run", row["run_id"]),
            *[
                ("artifact", r[0])
                for r in db.execute(
                    "SELECT artifact_id FROM agent_skill_artifacts WHERE run_id=? AND state!='revoked'",
                    (row["run_id"],),
                )
            ],
        ]:
            actual = {
                r[0]
                for r in db.execute(
                    "SELECT source_key FROM agent_research_dependencies WHERE target_kind=? AND target_id=?",
                    (kind, identity),
                )
            }
            if actual != expected:
                raise fail(409, "dependencies_changed")
        if db.execute(
            "SELECT 1 FROM research_stage_record WHERE run_id=? AND readable_until<=?",
            (row["run_id"], self.clock()),
        ).fetchone():
            raise fail(409, "source_unavailable")
        if db.execute(
            "SELECT 1 FROM agent_skill_artifacts WHERE run_id=? AND state!='revoked' AND retention_class='source_excerpt' "
            "AND readable_until IS NOT NULL AND readable_until<=?",
            (row["run_id"], self.clock()),
        ).fetchone():
            raise fail(409, "source_unavailable")

    @staticmethod
    def _run_receipts(db, row, checkpoint, manifest):
        # A manifest describes selection only. Even pre-upgrade "consumed"
        # fields on it cannot establish which sibling actually sent a packet.
        if not manifest:
            return []
        receipts = {
            r.evidenceId: MaterialReceipt(
                evidenceId=r.evidenceId,
                status="not_sent",
                reason="local_consumption_pending",
                consumerStage=None,
                consumedDigest=None,
            )
            for r in manifest.receipts
        }
        attempts = checkpoint.get("excerptDigests", {})
        if not attempts:
            if checkpoint.get("completedStages"):
                for receipt in receipts.values():
                    receipt.status, receipt.reason = "failed", "legacy_receipt_unverified"
            return list(receipts.values())
        for stage, attempt, state, billing in db.execute(
            "SELECT stage,attempt,state,billing_state FROM agent_skill_stage_attempts "
            "WHERE run_id=? ORDER BY rowid",
            (row["run_id"],),
        ):
            parts = attempts.get(stage, {}).get(str(attempt))
            if parts is None:
                continue
            # Admission is intent. Only a settled call or completed local
            # executor establishes use. An unsent retry cannot erase prior use.
            if billing == "unknown_pending":
                for key, receipt in receipts.items():
                    if key in parts and receipt.status != "consumed":
                        receipt.status, receipt.reason = "failed", "delivery_unconfirmed"
                continue
            if billing != "settled" and state != "completed":
                continue
            for key, receipt in receipts.items():
                if key in parts:
                    receipt.status, receipt.reason = "consumed", None
                    receipt.consumerStage, receipt.consumedDigest = stage, parts[key]
                elif receipt.status != "consumed":
                    receipt.status, receipt.reason = "excluded", "not_in_stage_context"
        return list(receipts.values())

    def _read_view(self, db, row, manifest):
        view = self._view(row, manifest)
        if not manifest or manifest.mode != "local_skill" or view.state != "confirmed":
            return view
        # Legacy manifest GET exposed the completed v1 receipt. Never write it
        # into the selection or attribute one sibling's consumption to another.
        runs = db.execute(
            "SELECT * FROM agent_skill_runs WHERE manifest_id=? LIMIT 2", (manifest.id,)
        ).fetchall()
        if len(runs) == 1 and not manifest._judgments_stale:
            run = runs[0]
            if run["workflow_version"] == "v1" and run["state"] == "completed":
                self._verify_dependencies(db, run, manifest)
                checkpoint = json.loads(run["checkpoint_json"])
                legacy = any(r.status == "consumed" for r in manifest.receipts)
                if legacy and not checkpoint.get("excerptDigests"):
                    # Keep the per-material exclusions and unsent entries in the
                    # sanitized selection when there is no attempt-level proof.
                    return view
                view.receipts = self._run_receipts(db, run, checkpoint, manifest)
                if legacy:
                    view.manifest.receipts = view.receipts
        return view

    def _run_view(self, db, row, manifest):
        checkpoint = json.loads(row["checkpoint_json"])
        receipts = ArtifactStore._run_receipts(db, row, checkpoint, manifest)
        if manifest and row["workflow_version"] == "research-v2":
            for receipt in receipts:
                stats = checkpoint.get("coverage", {}).get(receipt.evidenceId)
                if stats and receipt.status != "failed":
                    receipt.reason = (
                        "定点重读 · " if "turn" in checkpoint else ""
                    ) + packets.summary(stats)
                    if "inheritedFacts" in stats:
                        count = stats["inheritedFacts"]
                        receipt.reason += (
                            f" · 已沿用 {count} 条历史已核事实"
                            if count
                            else " · 暂无沿用的历史已核事实"
                        )
                    if (
                        checkpoint.get("packetGap") == "oversize_group"
                        and stats["sentBlocks"] < stats["readableBlocks"]
                    ):
                        receipt.reason += " · 剩余证据组无法在单包预算内继续拆分"
        return SkillRunView(
            id=row["run_id"],
            projectId=row["study_id"],
            sessionId=row["session_id"],
            manifestId=row["manifest_id"],
            judgmentRefs=manifest.judgmentRefs if manifest else [],
            judgmentsNeedReview=bool(manifest and manifest._judgments_stale),
            skillKey=row["skill_key"],
            workflowVersion=row["workflow_version"],
            revision=row["revision"],
            state=row["state"],
            phase=row["phase"],
            heartbeatAt=iso(row["heartbeat_at"]),
            completedStages=checkpoint.get("completedStages", []),
            nextStage=self._visible_next_stage(db, row["run_id"], checkpoint),
            errorCode="source_revoked"
            if row["state"] == "revoked"
            else checkpoint.get("errorCode"),
            artifacts=[
                SkillArtifactIndex(
                    id=r["artifact_id"],
                    revision=r["revision"],
                    kind=r["kind"],
                    state=route_gate.state(r["kind"], r["artifact_id"], r["state"], checkpoint),
                )
                for r in db.execute(
                    "SELECT * FROM agent_skill_artifacts WHERE run_id=? ORDER BY kind,revision",
                    (row["run_id"],),
                )
            ],
            receipts=receipts,
            sourceRedacted=row["state"] == "revoked",
        )

    def get_run(self, identity, run_id):
        with self.access(identity, run_id) as (db, _, row, manifest):
            self._expire_artifacts(db, row)
            return self._run_view(db, self.run_row(db, run_id), manifest)

    def _expire_artifacts(self, db, row):
        if db.execute(
            "SELECT 1 FROM agent_skill_artifacts WHERE run_id=? AND state!='revoked' AND retention_class='source_excerpt' "
            "AND readable_until IS NOT NULL AND readable_until<=?",
            (row["run_id"], self.clock()),
        ).fetchone():
            revoke_runs(db, [row["run_id"]], reason="source_excerpt_expired", now=self.clock())

    def get_verification(self, identity, run_id, artifact, attempt, stage, content):
        with self.access(identity, run_id) as (db, _, row, _):
            if stage == packets.CONFIRMATION_STAGE:
                return None
            return stage_record.read(db, row, self.clock(), artifact, attempt, stage, content)

    def artifact_scope(self, db, row, manifest, artifact, presentation=False, *, provenance=None):
        if (
            not manifest
            or row["workflow_version"] != "research-v2"
            or row["skill_key"] not in ("paper_reading", "review_diagnosis")
            or artifact.state == "revoked"
        ):
            return []
        checkpoint = json.loads(row["checkpoint_json"])
        receipts = self._run_receipts(db, row, checkpoint, manifest)
        now = self.clock()
        scope = reading_scope(
            db,
            row,
            artifact,
            manifest,
            checkpoint,
            receipts,
            now,
            presentation=presentation,
            review=row["skill_key"] == "review_diagnosis",
        )
        if row["skill_key"] != "review_diagnosis":
            return scope

        # A located quote or supported appendix claim never verifies the whole review.
        check = stage_record.read(db, row, now, artifact.id, None, None, False)
        labels = ["审稿意见待复核" if artifact.state == "ready" else "审稿草稿待复核"]
        codes = {item["code"] for item in (check or {}).get("codes", [])}
        if not check:
            labels.append("核验记录缺失")
        if "condition_mismatch" in codes:
            labels.append("条件未匹配")
        if "interval_insufficient" in codes:
            labels.append("区间依据不足")
        if "unverified_absence" in codes:
            labels.append("缺失判断待查")
        if checkpoint.get("recheck") or manifest._judgments_stale:
            labels.append("原依据待重核")
        labels.append(scope[0] if scope else "阅读范围未核实")
        details = []
        if manifest._mod_pr_observations:
            if any(manifest._mod_pr_observations.values()) and not _output_route_valid(
                self, db, row, manifest
            ):
                raise fail(409, "revision_conflict")
            summary, entries = review_observations(db, row, artifact, manifest, now)
            labels.append(summary)
            if provenance is not None:
                provenance.extend(entries)
            else:
                details = [" · ".join(filter(None, entry)) for entry in entries]
        return [" · ".join(labels), *scope[1:], *details]

    def get_artifact(self, identity, run_id, artifact_id, *, with_length=False):
        with self.access(identity, run_id) as (db, _, row, manifest):
            if row["workflow_version"] == "research-v2" and row["state"] == "revoked":
                raise fail(409, "source_revoked")
            self._expire_artifacts(db, row)
            artifact = db.execute(
                "SELECT * FROM agent_skill_artifacts WHERE run_id=? AND artifact_id=?",
                (run_id, artifact_id),
            ).fetchone()
            if artifact is None:
                raise fail(404, "not_found")
            body = SkillArtifact.model_validate_json(artifact["body_json"])
            if (
                manifest
                and manifest._mod_pr_observations
                and row["skill_key"] == "review_diagnosis"
                and (body.runId, body.id, body.revision)
                != (run_id, artifact_id, artifact["revision"])
            ):
                raise fail(409, "revision_conflict")
            body.readLimitations[:0] = self.artifact_scope(db, row, manifest, body)
            if manifest and manifest._judgments_stale:
                body.readLimitations.append(
                    "引用的项目判断已变更或需复核，仅供追溯，请重新选择有效修订。"
                )
            if body.kind == "route_card":
                route_gate.project(body, json.loads(row["checkpoint_json"]))
            if not with_length:
                return body
            first = len(body.markdown)
            if body.state == "revoked":
                return body, first
            # Written with the primary artifact, independent of the expendable
            # verification/continuation rows. Old full pages need a diagnostic.
            expected = json.loads(row["checkpoint_json"]).get("artifactChars", {}).get(artifact_id)
            if expected is None and first < CAPACITY:
                return body, first
            if expected is None:
                diagnostic = stage_record.read(
                    db, row, self.clock(), artifact_id, None, None, False
                )
                expected = diagnostic.get("charsStored") if diagnostic else None
            if type(expected) is not int or not first <= expected <= LIMIT:
                raise fail(409, "artifact_incomplete")
            return body, expected

    @staticmethod
    def model_call_key(owner, run_id, version, stage_key, attempt):
        return hashlib.sha256(
            json.dumps([owner, run_id, version, stage_key, attempt], separators=(",", ":")).encode()
        ).hexdigest()

    def _quota(self, control, owner, db, *, exclude=None, metered_turn=None):
        meta = control.execute(
            "SELECT * FROM wb_agent_meta WHERE owner_user_id=?", (owner,)
        ).fetchone()
        usage = self.control.get_daily_usage_summary(
            owner, utc_day=datetime.fromtimestamp(self.clock(), timezone.utc).date().isoformat()
        )
        active_runs = {
            row[0]
            for row in db.execute(
                "SELECT run_id FROM agent_skill_runs WHERE state IN ('queued','running')"
            )
        }
        # Exact identities, not a prefix/session heuristic: each live SkillRun
        # and its stage reservation occupy one execution slot together. An
        # ordinary answer or a still-in-flight cancelled run remains separate.
        skill_turns = {
            "nature-skill:"
            + self.model_call_key(
                owner, row["run_id"], row["workflow_version"], row["stage"], row["attempt"]
            )
            for row in db.execute(
                "SELECT a.run_id,a.workflow_version,a.stage,a.attempt FROM agent_skill_stage_attempts a "
                "JOIN agent_skill_runs r ON r.run_id=a.run_id WHERE r.state IN ('queued','running')"
            )
        }
        ledger_turns = {
            row[0]
            for row in control.execute(
                "SELECT turn_id " + EXECUTING_FOR_OWNER + " AND turn_id!=?",
                (owner, metered_turn or ""),
            )
        }
        active = len(active_runs - {exclude}) + len(ledger_turns - skill_turns)
        if (
            meta is None
            or active >= meta["execution_limit"]
            or any(
                (usage[key] > meta[column] if metered_turn else usage[key] >= meta[column])
                for key, column in (
                    ("turns", "daily_turn_limit"),
                    ("tokens", "daily_token_limit"),
                    ("cost_nusd", "daily_cost_nusd_limit"),
                )
            )
        ):
            raise fail(409, "quota_exceeded")

    def create_run(self, identity, session, body, *, confirmation=None):
        try:
            stages = packets.configured_stages(self, body.skillKey, body.workflowVersion)
        except ValueError:
            raise fail(422, "unsupported_workflow") from None
        normalized = canonical(body.model_dump(exclude={"requestKey"}) | {"sessionId": session})
        digest = hashlib.sha256(normalized.encode()).hexdigest()
        with self.writer_transaction(
            owner=identity.owner,
            authz_version=identity.epoch,
            auth_session_hash=identity.session_hash,
        ) as writer:
            db, control = writer.db, writer.control
            manifest_row = self._row(db, body.manifestId)
            self._session_project(db, session, manifest_row["study_id"])
            if manifest_row["session_id"] != session:
                raise fail(404, "not_found")
            prior = db.execute(
                "SELECT * FROM agent_skill_runs WHERE request_key=?", (body.requestKey,)
            ).fetchone()
            if prior and json.loads(prior["checkpoint_json"]).get("requestDigest") != digest:
                raise fail(409, "request_key_conflict")
            if not prior and self._request_key_used(db, body.requestKey):
                raise fail(409, "request_key_conflict")
            self._check_confirmation_key(
                db,
                body.requestKey,
                body.manifestId,
                confirmation=confirmation,
                epoch=identity.epoch,
            )
            gate = (body.manifestId, manifest_row["digest"], manifest_row["revision"])
            if confirmation:
                expected = (
                    body.manifestId,
                    confirmation.expectedDigest,
                    confirmation.expectedRevision,
                )
                if prior and expected != gate:
                    raise fail(409, "request_key_conflict")
                gate = expected
            if (
                not prior
                and db.execute(
                    "SELECT 1 FROM agent_skill_runs r JOIN agent_skill_stage_attempts a ON a.run_id=r.run_id "
                    "WHERE r.manifest_id=? AND a.billing_state='unknown_pending'",
                    (body.manifestId,),
                ).fetchone()
            ):
                raise fail(409, "billing_reconciliation_required")
            if confirmation and not prior:
                self._confirm_explicit(
                    body.manifestId,
                    confirmation,
                    writer=writer,
                    owner=identity.owner,
                    starting=True,
                )
            view = self.verify_manifest_before_consume(*gate, writer=writer, owner=identity.owner)
            if view.manifest.mode != "local_skill":
                raise fail(409, "local_skill_manifest_required")
            if prior:
                if prior["workflow_version"] == "research-v2":
                    packets.checkpoint_route(self, db, prior, view.manifest)
                    self._verify_dependencies(db, prior, view.manifest)
                    paper_dossier.validate(self, db, control, identity, prior, view.manifest)
                return self._run_view(db, prior, view.manifest), False
            preview = packets.metadata(self, db, view.manifest)
            research = body.workflowVersion == "research-v2"
            if (research and not packets.enabled()) or (not research and preview.get("ranges")):
                raise fail(422, "unsupported_workflow")
            if not research and not confirmation and not self._excerpts(db, view.manifest):
                raise fail(422, "no_readable_material")
            self._quota(control, identity.owner, db)
            run_id, now = str(uuid4()), self.clock()
            checkpoint = dict(
                requestDigest=digest,
                completedStages=[],
                nextStage=stages[0].stageKey,
                errorCode=None,
                resumeKeys={},
            )
            if research:
                checkpoint["paper"], spans = packets.freeze(
                    self, db, view.manifest, stages, preview, skill=body.skillKey
                )
                checkpoint["parents"] = paper_dossier.parents(
                    self, db, control, identity, view.manifest, spans
                )
            db.execute(
                "INSERT INTO agent_skill_runs(run_id,study_id,session_id,manifest_id,skill_key,workflow_version,state,revision,request_key,checkpoint_json,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?,'queued',1,?,?,?,?)",
                (
                    run_id,
                    view.projectId,
                    session,
                    body.manifestId,
                    body.skillKey,
                    body.workflowVersion,
                    body.requestKey,
                    canonical(checkpoint),
                    now,
                    now,
                ),
            )
            db.executemany(
                "INSERT INTO research_parent VALUES(?,?,?,?)",
                [(run_id, *edge) for edge in checkpoint.get("parents", [])],
            )
            if research:
                packets.save_confirmation_binding(
                    db,
                    run_id,
                    checkpoint["paper"],
                    stage_record.cutoff(db, view.manifest, now, run_id),
                )
            self._dependencies(db, view.manifest, "run", run_id, 1)
            return self._run_view(db, self.run_row(db, run_id), view.manifest), True

    def resolve_start(self, identity, session, body, *, confirmation):
        """Resolve a lost start receipt without ever enqueueing or charging.

        If no run exists, retire the exact old manifest under the same writer
        lock as create_run. A delayed start cannot consume that manifest even
        if the original source becomes readable again.
        """
        with self.writer_transaction(
            owner=identity.owner,
            authz_version=identity.epoch,
            auth_session_hash=identity.session_hash,
        ) as writer:
            db, control = writer.db, writer.control
            row = self._row(db, body.manifestId)
            self._authorize(
                control,
                identity.owner,
                identity.epoch,
                identity.session_hash,
                row["study_id"],
                write=True,
            )
            self._session_project(db, session, row["study_id"])
            if row["session_id"] != session:
                raise fail(404, "not_found")
            if row["authz_version"] != identity.epoch:
                raise fail(403, "source_revoked")
            if (confirmation.expectedDigest, confirmation.expectedRevision) != (
                row["digest"],
                row["revision"],
            ):
                raise fail(409, "request_key_conflict")
            self._check_confirmation_key(
                db,
                body.requestKey,
                body.manifestId,
                confirmation=confirmation,
                epoch=identity.epoch,
            )
            # Check the reverse binding too: an unused key must not retire a
            # manifest already confirmed by a different operation.
            stored = json.loads(row["body_json"])
            binding = stored.get("_confirmation")
            if binding is not None and binding != dict(
                requestKey=body.requestKey,
                digest=confirmation.expectedDigest,
                revision=confirmation.expectedRevision,
                authzVersion=identity.epoch,
            ):
                raise fail(409, "request_key_conflict")
            if row["state"] != "revoked" and stored.get("mode") != "local_skill":
                raise fail(409, "local_skill_manifest_required")
            prior = db.execute(
                "SELECT * FROM agent_skill_runs WHERE request_key=?", (body.requestKey,)
            ).fetchone()
            if prior is not None:
                if (
                    prior["session_id"] != session
                    or prior["study_id"] != row["study_id"]
                    or prior["manifest_id"] != body.manifestId
                    or prior["skill_key"] != body.skillKey
                    or prior["workflow_version"] != body.workflowVersion
                ):
                    raise fail(409, "request_key_conflict")
                # Revocation intentionally erases the checkpoint digest. The
                # immutable run identity above and the confirmation binding
                # still identify the original run without disclosing its text.
                if prior["state"] == "revoked":
                    return self._run_view(db, prior, None)
                normalized = canonical(
                    body.model_dump(exclude={"requestKey"}) | {"sessionId": session}
                )
                digest = hashlib.sha256(normalized.encode()).hexdigest()
                if json.loads(prior["checkpoint_json"]).get("requestDigest") != digest:
                    raise fail(409, "request_key_conflict")
            elif (
                self._request_key_used(db, body.requestKey)
                or db.execute(
                    "SELECT 1 FROM agent_skill_runs WHERE manifest_id=?", (body.manifestId,)
                ).fetchone()
            ):
                # Even an invalid manifest must not be retired on behalf of
                # a different run; verify ownership before any mutation.
                raise fail(409, "request_key_conflict")

            if row["state"] == "revoked":
                if prior is not None:
                    revoke_manifest_records(
                        db, [body.manifestId], reason="source_unavailable", now=self.clock()
                    )
                    return self._run_view(db, self.run_row(db, prior["run_id"]), None)
                return None

            if prior is not None:
                current, manifest = self._checked_run(db, control, identity, prior)
                if manifest is not None:
                    self._expire_artifacts(db, current)
                    current = self.run_row(db, prior["run_id"])
                return self._run_view(
                    db, current, None if current["state"] == "revoked" else manifest
                )

            try:
                manifest = self._valid(row, db, control, identity.owner, identity.epoch)
            except HTTPException as error:
                if error.status_code != 409:
                    raise
                revoke_manifest_records(
                    db, [body.manifestId], reason="source_unavailable", now=self.clock()
                )
                return None
            if manifest.mode != "local_skill":
                raise fail(409, "local_skill_manifest_required")
            revoke_manifest_records(
                db, [body.manifestId], reason="start_not_committed", now=self.clock()
            )
            return None

    @staticmethod
    def _dependencies(db, manifest, kind, identity, revision):
        db.executemany(
            "INSERT OR IGNORE INTO agent_research_dependencies VALUES(?,?,?,?)",
            [(m.sourceKey, kind, identity, revision) for m in manifest.materials if m.selected],
        )

    @staticmethod
    def _unknown(db, run_id):
        return bool(
            db.execute(
                "SELECT 1 FROM agent_skill_stage_attempts WHERE run_id=? AND billing_state='unknown_pending'",
                (run_id,),
            ).fetchone()
        )

    def _visible_next_stage(self, db, run_id, checkpoint):
        # Keep the durable resume point intact for a later reconciled attempt.
        return None if self._unknown(db, run_id) else checkpoint.get("nextStage")

    def resume_run(self, identity, run_id, body):
        with self.access(identity, run_id, write=True) as (db, control, row, manifest):
            if row["state"] == "revoked":
                raise fail(409, "source_revoked")
            checkpoint = json.loads(row["checkpoint_json"])
            require_current(manifest)
            if row["workflow_version"] == "research-v2" and not packets.enabled():
                raise fail(409, "research_disabled")
            expected = getattr(body, "expectedRevision", None)
            replay = checkpoint.get("resumeKeys", {}).get(getattr(body, "requestKey", None))
            if expected is not None and row["revision"] != expected and replay is None:
                raise fail(409, "revision_conflict")
            if self._unknown(db, run_id):
                raise fail(409, "billing_reconciliation_required")
            if row["workflow_version"] == "research-v2":
                if "turn" in checkpoint:
                    _require_turn_base(db, checkpoint)
                packets.checkpoint_route(self, db, row, manifest)
            binding = checkpoint.get("resumeKeys", {}).get(body.requestKey)
            if binding is not None:
                if binding != body.expectedRevision:
                    raise fail(409, "request_key_conflict")
                return self._run_view(db, row, manifest), False
            if self._request_key_used(db, body.requestKey):
                raise fail(409, "request_key_conflict")
            self._check_confirmation_key(db, body.requestKey)
            if row["revision"] != body.expectedRevision:
                raise fail(409, "revision_conflict")
            if checkpoint.get("errorCode") == "store_failed":
                raise fail(409, "run_not_resumable")
            if row["state"] not in {"queued", "partial", "failed", "running"} or not checkpoint.get(
                "nextStage"
            ):
                raise fail(409, "run_not_resumable")
            if row["lease_until"] and row["lease_until"] > self.clock():
                raise fail(409, "run_lease_conflict")
            paper_dossier.require_method_parents(self, db, row, checkpoint)
            self._quota(control, identity.owner, db, exclude=run_id)
            checkpoint.setdefault("resumeKeys", {})[body.requestKey] = body.expectedRevision
            checkpoint["errorCode"] = None
            db.execute(
                "UPDATE agent_skill_runs SET state='queued',revision=revision+1,checkpoint_json=?,updated_at=? WHERE run_id=?",
                (canonical(checkpoint), self.clock(), run_id),
            )
            return self._run_view(db, self.run_row(db, run_id), manifest), True

    def cancel_run(self, identity, run_id, body):
        with self.access(identity, run_id, write=True) as (db, _, row, manifest):
            checkpoint = json.loads(row["checkpoint_json"])
            if row["state"] == "cancelled":
                if body.expectedRevision not in {
                    row["revision"],
                    checkpoint.get("cancelExpectedRevision"),
                }:
                    raise fail(409, "revision_conflict")
                return self._run_view(db, row, manifest)
            if row["revision"] != body.expectedRevision:
                raise fail(409, "revision_conflict")
            if row["state"] in {"completed", "revoked"}:
                raise fail(409, "run_not_cancellable")
            checkpoint["errorCode"] = "cancelled"
            checkpoint["cancelExpectedRevision"] = body.expectedRevision
            db.execute(
                "UPDATE agent_skill_runs SET state='cancelled',revision=revision+1,checkpoint_json=?,lease_epoch=lease_epoch+1,lease_token=NULL,lease_until=NULL,updated_at=? WHERE run_id=?",
                (canonical(checkpoint), self.clock(), run_id),
            )
            db.execute(
                "UPDATE agent_skill_stage_attempts SET state='cancelled',billing_state=CASE WHEN billing_state='reserved' THEN 'none' ELSE billing_state END,finished_at=? WHERE run_id=? AND state='running'",
                (self.clock(), run_id),
            )
            append_event(
                db,
                run_id,
                "run.terminal",
                dict(
                    state="cancelled",
                    nextStage=self._visible_next_stage(db, run_id, checkpoint),
                    errorCode="cancelled",
                ),
                self.clock(),
            )
            return self._run_view(db, self.run_row(db, run_id), manifest)

    def acquire_lease(self, identity, run_id, *, seconds=90):
        with self.access(identity, run_id, write=True) as (db, control, row, _):
            if row["state"] not in {"queued", "running"}:
                raise fail(409, "run_not_queued")
            if row["lease_until"] and row["lease_until"] > self.clock():
                raise fail(409, "run_lease_conflict")
            if self._unknown(db, run_id):
                raise fail(409, "billing_reconciliation_required")
            self._quota(control, identity.owner, db, exclude=run_id)
            token = str(uuid4())
            epoch = row["lease_epoch"] + 1
            db.execute(
                "UPDATE agent_skill_stage_attempts SET state='failed',billing_state=CASE WHEN billing_state='reserved' THEN 'none' ELSE billing_state END,finished_at=? WHERE run_id=? AND state='running'",
                (self.clock(), run_id),
            )
            db.execute(
                "UPDATE agent_skill_runs SET state='running',lease_token=?,lease_epoch=?,lease_until=?,updated_at=? WHERE run_id=?",
                (token, epoch, self.clock() + seconds, self.clock(), run_id),
            )
            return RunLease(run_id, token, epoch)

    def _fence(self, db, lease):
        # All subsequent writes are in this same BEGIN IMMEDIATE transaction.
        # This conditional mutation is the mandatory fencing gate for every path.
        if (
            db.execute(
                "UPDATE agent_skill_runs SET updated_at=? WHERE run_id=? AND lease_epoch=? AND lease_token=? AND lease_until>? AND state='running'",
                (self.clock(), lease.run_id, lease.epoch, lease.token, self.clock()),
            ).rowcount
            != 1
        ):
            raise fail(409, "stale_run_lease")

    @contextmanager
    def fenced(self, identity, lease):
        with self.access(identity, lease.run_id, write=True) as values:
            db, _, row, _ = values
            if row["state"] == "revoked":
                # Commit privacy erasure before rejecting the stale worker.
                yield None
            else:
                self._fence(db, lease)
                yield values

    def record_heartbeat(self, identity, lease, *, seconds=90):
        with self.fenced(identity, lease) as values:
            if values is None:
                return False
            db = values[0]
            db.execute(
                "UPDATE agent_skill_runs SET heartbeat_at=?,lease_until=? WHERE run_id=? AND lease_epoch=? AND lease_token=?",
                (self.clock(), self.clock() + seconds, lease.run_id, lease.epoch, lease.token),
            )
            append_event(
                db, lease.run_id, "run.heartbeat", dict(heartbeatAt=iso(self.clock())), self.clock()
            )
            return True

    def freeze_heavy_backend(self, identity, lease, configured):
        """Lease-fenced, durable selection; legacy attempted runs stay on Python."""
        with self.fenced(identity, lease) as values:
            if values is None:
                return None
            db, _, row, _ = values
            checkpoint = json.loads(row["checkpoint_json"])
            if "heavy_backend" in checkpoint:
                return backend_name(checkpoint["heavy_backend"])
            attempted = db.execute(
                "SELECT 1 FROM agent_skill_stage_attempts WHERE run_id=? LIMIT 1",
                (lease.run_id,),
            ).fetchone()
            backend = backend_name(
                "python" if attempted else configured() if callable(configured) else configured
            )
            checkpoint["heavy_backend"] = backend
            # Private metadata only: no new public field/event/revision semantics.
            db.execute(
                "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?",
                (canonical(checkpoint), lease.run_id),
            )
            return backend

    def start_stage(self, identity, lease, spec, *, billable=False):
        with self.fenced(identity, lease) as values:
            if values is None:
                return None
            db, _, row, manifest = values
            checkpoint = json.loads(row["checkpoint_json"])
            require_current(manifest)
            if checkpoint.get("nextStage") != spec.stageKey:
                raise fail(409, "stage_order_conflict")
            if self._unknown(db, lease.run_id):
                raise fail(409, "billing_reconciliation_required")
            if "turn" in checkpoint:
                _require_turn_base(db, checkpoint)
            if "_read_" in spec.stageKey and "requestBytes" in checkpoint.get("paper", {}):
                # No attempt, reservation or dispatch for replay-only packets.
                if not packets.build(self, db, manifest, row, spec)[0]:
                    checkpoint.update(
                        errorCode="packet_budget_exhausted",
                        nextStage=None,
                        packetGap="oversize_group",
                    )
                    self._terminal(db, lease, "partial", checkpoint)
                    return None
            attempt = db.execute(
                "SELECT COALESCE(MAX(attempt),0)+1 FROM agent_skill_stage_attempts WHERE run_id=? AND workflow_version=? AND stage=?",
                (lease.run_id, row["workflow_version"], spec.stageKey),
            ).fetchone()[0]
            if attempt > spec.maxBoundedLoops + 1:
                raise fail(409, "stage_attempt_limit")
            db.execute(
                "INSERT INTO agent_skill_stage_attempts SELECT ?,?,?,?,?,'running',?,0,?,NULL FROM agent_skill_runs WHERE run_id=? AND lease_epoch=? AND lease_token=?",
                (
                    lease.run_id,
                    row["workflow_version"],
                    spec.stageKey,
                    attempt,
                    lease.epoch,
                    "reserved" if billable else "none",
                    self.clock(),
                    lease.run_id,
                    lease.epoch,
                    lease.token,
                ),
            )
            db.execute(
                "UPDATE agent_skill_runs SET phase=?,revision=revision+1 WHERE run_id=? AND lease_epoch=? AND lease_token=?",
                (spec.stageKey, lease.run_id, lease.epoch, lease.token),
            )
            append_event(db, lease.run_id, "run.phase", dict(phase=spec.stageKey), self.clock())
            return attempt, packets.question(db, lease.run_id, checkpoint, manifest.query)

    def mark_sent_unknown(self, identity, lease, spec, attempt):
        with self.fenced(identity, lease) as values:
            if values is None:
                raise fail(409, "source_revoked")
            db, _, row, manifest = values
            require_current(manifest)
            self._attempt(db, row, lease, spec, attempt)
            db.execute(
                "UPDATE agent_skill_stage_attempts SET billing_state='unknown_pending' WHERE run_id=? AND workflow_version=? AND stage=? AND attempt=? AND lease_epoch=?",
                (lease.run_id, row["workflow_version"], spec.stageKey, attempt, lease.epoch),
            )

    @staticmethod
    def _record_excerpts(db, row, spec, attempt, materials):
        grouped = {}
        for item in materials:
            grouped.setdefault(item["evidenceId"], []).append(item)
        digests = {}
        for key, parts in grouped.items():
            content = parts[0]["text"] if len(parts) == 1 else canonical(parts)
            digests[key] = hashlib.sha256(content.encode()).hexdigest()
        checkpoint = json.loads(row["checkpoint_json"])
        attempts = checkpoint.setdefault("excerptDigests", {}).setdefault(spec.stageKey, {})
        attempts[str(attempt)] = digests
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?",
            (canonical(checkpoint), row["run_id"]),
        )

    def paper_plan(self, identity, lease, stages):
        with self.fenced(identity, lease) as values:
            if not values:
                raise fail(409, "source_revoked")
            cp = json.loads(values[2]["checkpoint_json"])
            if "turn" in cp:
                _require_turn_base(values[0], cp)
            packets.checkpoint_route(self, values[0], values[2], values[3])
            if "turn" in cp:
                from dataclasses import replace

                return [
                    replace(
                        stages[-1], turn=cp["turn"]["intent"], requiredOutputKind=cp["turn"]["kind"]
                    )
                ]
            return packets.schedule(
                [
                    packets.frozen_spec(
                        s, cp["paper"], limits=getattr(self, "nature_skill_output_tokens", None)
                    )
                    for s in stages
                ],
                cp["paper"]["extra"],
                legacy="requestBytes" not in cp["paper"],
            )

    def defer_stage(self, identity, lease):
        with self.fenced(identity, lease) as values:
            if values:
                values[0].execute(
                    "UPDATE agent_skill_runs SET state='queued',lease_until=NULL,lease_token=NULL WHERE run_id=?",
                    (lease.run_id,),
                )
                return True

    def read_materials(
        self, identity, lease, spec, *, record_consumption=True, with_judgments=False
    ):
        with self.fenced(identity, lease) as values:
            if values is None:
                return None
            db, _, row, manifest = values
            if row["workflow_version"] == "research-v2":
                materials, _, _, issues = packets.build(self, db, manifest, row, spec)
                if not materials and issues.get("packetBudgetReason"):
                    raise packets.packet_budget_error(issues["packetBudgetReason"])
            else:
                materials = self._excerpts(db, manifest)
            require_current(manifest)
            if record_consumption:
                attempt = db.execute(
                    "SELECT attempt FROM agent_skill_stage_attempts WHERE run_id=? AND stage=? "
                    "AND lease_epoch=? AND state='running'",
                    (lease.run_id, spec.stageKey, lease.epoch),
                ).fetchone()
                if not attempt:
                    raise fail(409, "stage_attempt_conflict")
                self._record_excerpts(db, row, spec, attempt[0], materials)
            return (materials, manifest._judgments) if with_judgments else materials

    def model_context(self, identity, lease, spec, attempt):
        """Preflight only; admission repeats all fences immediately before HTTP."""
        with self.fenced(identity, lease) as values:
            if values is None:
                raise fail(409, "source_revoked")
            db, control, row, manifest = values
            require_current(manifest)
            if row["workflow_version"] == "research-v2":
                _, current = packets.checkpoint_route(self, db, row, manifest, spec=spec)
                if current != packets.selected_route_identity(lease, spec, attempt):
                    raise fail(409, "model_route_conflict")
            self._attempt(db, row, lease, spec, attempt)
            self._quota(control, identity.owner, db, exclude=lease.run_id)
            return row["session_id"]

    def admit_model_request(self, identity, lease, spec, attempt, call, materials, judgments=()):
        """Grant one HTTP dispatch, then commit truthful injected-excerpt receipts.

        A prepared/sent-unknown control intent already reserves member and site
        budgets. Nothing here sends HTTP or holds a connection across an await.
        """
        with self.fenced(identity, lease) as values:
            if values is None:
                raise fail(409, "source_revoked")
            db, control, row, manifest = values
            self._attempt(db, row, lease, spec, attempt)
            require_current(manifest)
            if judgments != manifest._judgments:
                raise fail(409, "judgment_changed")
            paid = control.execute(
                "SELECT c.state,c.provider,c.model_id,c.canonical_id,c.price_version,"
                "l.owner_user_id,l.session_id,l.authz_version FROM wb_agent_calls c "
                "JOIN wb_agent_usage_ledger l ON l.turn_id=c.turn_id WHERE c.call_id=? AND c.turn_id=?",
                (call["call_id"], call["turn_id"]),
            ).fetchone()
            if (
                paid is None
                or paid["state"] != "sent_unknown"
                or paid["owner_user_id"] != identity.owner
                or paid["authz_version"] != identity.epoch
                or paid["session_id"] != row["session_id"]
            ):
                raise fail(409, "stage_attempt_conflict")
            self._quota(
                control, identity.owner, db, exclude=lease.run_id, metered_turn=call["turn_id"]
            )
            # Recheck the *reserved* amount against current limits, including a
            # concurrent operator quota reduction. Reuse the production primitive.
            self.ledger.control_call(
                self.control.extend_turn_reservation, call["turn_id"], db=control
            )
            if row["workflow_version"] == "research-v2":
                _, current = packets.checkpoint_route(self, db, row, manifest, spec=spec)
                if current != call.get("selected_route_identity"):
                    raise fail(409, "model_route_conflict")
                route = packets.stage_final_draft_route(
                    self, json.loads(row["checkpoint_json"])["paper"], spec
                )
                if route and tuple(
                    paid[k] for k in ("provider", "model_id", "canonical_id", "price_version")
                ) != (route["provider"], route["model"], route["canonical"], route["priceVersion"]):
                    raise fail(409, "model_route_conflict")
                rebuilt, packet, _, _ = packets.build(self, db, manifest, row, spec)
                valid = (
                    bool(packet)
                    and list(materials) == rebuilt
                    and packets.digest(list(materials)) == packet["digest"]
                )
            else:
                valid = list(materials) == self._excerpts(db, manifest)
            if not materials or not valid:
                raise fail(409, "source_unavailable")
            if row["workflow_version"] == "research-v2":
                # -1 belongs to PR2 receipt repair. -3 is dispatch intent, never a completed read.
                db.execute(
                    "INSERT OR REPLACE INTO research_stage_record VALUES(?,?,?,-3,NULL,'call_cursor',?,?)",
                    (
                        lease.run_id,
                        spec.stageKey,
                        attempt,
                        canonical(dict(packet=packet, request=packets.digest(call["call_id"]))),
                        stage_record.cutoff(db, manifest, self.clock(), lease.run_id),
                    ),
                )
            previous_receipts = []  # Legacy repair cursor. Attempt billing now gates projection.
            if call.get("verification"):
                stage_record.remember(
                    db,
                    lease.run_id,
                    spec,
                    attempt,
                    previous_receipts,
                    stage_record.cutoff(db, manifest, self.clock(), lease.run_id),
                )
            self._record_excerpts(db, row, spec, attempt, materials)
            db.execute(
                "UPDATE agent_skill_stage_attempts SET billing_state='unknown_pending' WHERE run_id=? AND workflow_version=? AND stage=? AND attempt=? AND lease_epoch=?",
                (lease.run_id, row["workflow_version"], spec.stageKey, attempt, lease.epoch),
            )
            return previous_receipts

    def record_model_billing(
        self,
        identity,
        lease,
        spec,
        attempt,
        *,
        cost=None,
        not_sent=False,
        previous_receipts=(),
        interim=False,
    ):
        """A late receipt settles billing even after cancel/revoke; never saves text.

        This trusted path intentionally cannot change a run/artifact or resurrect
        a revoked lease. Missing authoritative usage remains unknown_pending.
        """
        with self.kb.transaction(identity.owner) as db:
            db.execute(
                "UPDATE agent_skill_stage_attempts SET billing_state=?,cost_units=COALESCE(?,cost_units) "
                "WHERE run_id=? AND stage=? AND attempt=? AND lease_epoch=?",
                (
                    "none" if not_sent else "settled" if cost is not None else "unknown_pending",
                    0 if not_sent else cost,
                    lease.run_id,
                    spec.stageKey,
                    attempt,
                    lease.epoch,
                ),
            )
            if not interim and cost is not None:
                stage_record.forget(db, lease.run_id, spec.stageKey, attempt)
            if not_sent:
                stage_record.drop_intent(db, lease.run_id, spec.stageKey, attempt)

    def finish_stage(self, identity, lease, spec, attempt, result, next_stage):
        with self.fenced(identity, lease) as values:
            if values is None:
                return False
            db, control, row, manifest = values
            require_current(manifest)
            billing_state = self._attempt(db, row, lease, spec, attempt)
            if (
                not isinstance(result.markdown, str)
                or not result.markdown.strip()
                or result.kind != spec.requiredOutputKind
                or len(result.markdown) > (LIMIT if result.verification else spec.maxOutputChars)
            ):
                raise StageExecutionError(
                    "stage_output_invalid",
                    cost_units=result.cost_units
                    if type(result.cost_units) is int and 0 <= result.cost_units <= 2**63 - 1
                    else None,
                )
            if (
                type(result.cost_units) is not int
                or not 0 <= result.cost_units <= 9_223_372_036_854_775_807
            ):
                raise StageExecutionError("stage_cost_invalid", billing_unknown=True)
            revision = db.execute(
                "SELECT COALESCE(MAX(revision),0)+1 FROM agent_skill_artifacts WHERE run_id=? AND kind=?",
                (lease.run_id, result.kind),
            ).fetchone()[0]
            cutoffs = manifest._judgment_expiries + [
                r[0]
                for m in manifest.materials
                for r in db.execute(
                    "SELECT readable_until FROM kb_sources WHERE source_key=? AND readable_until IS NOT NULL",
                    (m.sourceKey,),
                )
            ]
            research = row["workflow_version"] == "research-v2"
            if research:
                checkpoint = json.loads(row["checkpoint_json"])
                try:
                    _require_output_route(self, db, row, manifest, spec)
                    cutoffs.append(stage_record.cutoff(db, manifest, self.clock(), lease.run_id))
                    _, packet, spans, issues = packets.build(self, db, manifest, row, spec)
                except HTTPException as error:
                    if (
                        error.status_code != 409
                        or error.detail.get("code") != "model_route_conflict"
                    ):
                        raise
                    # The runner handles draft eligibility separately. A save-time
                    # route conflict must commit its own terminal receipt here,
                    # before any artifact is inserted, without re-settling cost.
                    db.execute(
                        "UPDATE agent_skill_stage_attempts SET state='failed',finished_at=? "
                        "WHERE run_id=? AND workflow_version=? AND stage=? AND attempt=? AND lease_epoch=?",
                        (
                            self.clock(),
                            lease.run_id,
                            row["workflow_version"],
                            spec.stageKey,
                            attempt,
                            lease.epoch,
                        ),
                    )
                    checkpoint.update(errorCode="model_route_conflict", nextStage=None)
                    self._terminal(db, lease, "failed", checkpoint)
                    return False
                intent = db.execute(
                    "SELECT body_json FROM research_stage_record WHERE run_id=? AND stage=? AND attempt=? AND part=-3",
                    (lease.run_id, spec.stageKey, attempt),
                ).fetchone()
                if intent:
                    dispatch = json.loads(intent[0])
                    if dispatch["packet"] != packet:
                        raise fail(409, "source_unavailable")
                    packet["request"] = dispatch["request"]
                    stage_record.drop_intent(db, lease.run_id, spec.stageKey, attempt)
                elif result.verification:
                    raise fail(409, "stage_attempt_conflict")
            recovering = billing_state == "unknown_pending" and result.verification is not None
            if result.verification:
                if recovering:
                    if stage_record.settlement(
                        self, control, row, identity.owner, spec.stageKey, attempt
                    ) != ("settled", result.cost_units):
                        raise StageExecutionError("billing_unknown", billing_unknown=True)
                    stage_record.forget(db, lease.run_id, spec.stageKey, attempt)
                cutoffs.append(stage_record.cutoff(db, manifest, self.clock(), lease.run_id))
            checkpoint = json.loads(row["checkpoint_json"])
            restricted = []
            if row["skill_key"] == "method_design" and next_stage is None:
                check = result.verification or {}
                if (
                    "turn" in checkpoint
                    or check.get("methodDecision") not in ("plan", "existing")
                    or not check.get("supported")
                    or check.get("flagged", 1)
                ):
                    restricted = ["方法草稿，须核实依据和研究决定。本次未执行实验。"]
            if result.kind == "route_card" and next_stage is None:
                restricted = (
                    ["定点回复仅供查阅，须核对整张问题卡。"]
                    if "turn" in checkpoint
                    else route_gate.limitations(result.markdown)
                )
            artifact = SkillArtifact(
                id=str(uuid4()),
                runId=lease.run_id,
                revision=revision,
                schemaVersion=1,
                kind=result.kind,
                markdown=result.markdown[:CAPACITY],
                evidenceIds=[m.evidenceId for m in manifest.materials],
                judgmentIds=[ref.judgmentId for ref in manifest.judgmentRefs],
                judgmentRefs=manifest.judgmentRefs,
                state="ready"
                if next_stage is None and not research and not restricted
                else "partial",
                readLimitations=["视觉未核查"]
                if row["skill_key"] == "paper_reading"
                else ["本次仅设计方法，未执行实验。"]
                if row["skill_key"] == "method_design" and not restricted
                else restricted,
                retentionClass="source_excerpt",
                readableUntil=iso(min(cutoffs)) if cutoffs else None,
            )
            db.execute(
                "INSERT INTO agent_skill_artifacts SELECT ?,?,?,?,?,'source_excerpt',?,? FROM agent_skill_runs WHERE run_id=? AND lease_epoch=? AND lease_token=?",
                (
                    artifact.id,
                    lease.run_id,
                    revision,
                    result.kind,
                    artifact.model_dump_json(),
                    min(cutoffs) if cutoffs else None,
                    artifact.state,
                    lease.run_id,
                    lease.epoch,
                    lease.token,
                ),
            )
            if result.verification:
                stage_record.save(
                    db,
                    lease.run_id,
                    result.verification,
                    result.markdown,
                    min(cutoffs),
                    artifact.id,
                )
            self._dependencies(db, manifest, "artifact", artifact.id, revision)
            if research:
                packet["cited"] = sorted(set(result.cited) & set(packet["spanIds"]))
                stats = paper_dossier.save(
                    db,
                    row,
                    manifest,
                    artifact,
                    attempt,
                    packet,
                    spans,
                    issues,
                    result.claims,
                    min(cutoffs),
                )
                checkpoint["coverage"] = stats
                complete = not any(s["sentBlocks"] < s["readableBlocks"] for s in stats.values())
                if (
                    complete
                    and "_read_" in (next_stage or "")
                    and "requestBytes" in checkpoint["paper"]
                ):
                    next_stage = WORKFLOWS[row["skill_key"]][1].stageKey
                if (
                    not complete
                    and next_stage in ("causal_chain_reading", "ppt_outline_synthesis")
                    and "requestBytes" in checkpoint["paper"]
                ):
                    # No input pass remains. Do not charge for an incomplete synthesis.
                    next_stage = None
                if next_stage is None and complete and not restricted:
                    artifact.state = "ready"
                    db.execute(
                        "UPDATE agent_skill_artifacts SET state='ready',body_json=? WHERE artifact_id=?",
                        (artifact.model_dump_json(), artifact.id),
                    )
                    if (
                        result.kind == "ppt_outline"
                        and "turn" not in checkpoint
                        and "requestBytes" in checkpoint["paper"]
                    ):
                        note = db.execute(
                            "SELECT a.artifact_id,a.revision FROM agent_skill_artifacts a "
                            "JOIN research_stage_record r ON r.artifact_id=a.artifact_id AND r.run_id=a.run_id "
                            "WHERE a.run_id=? AND a.kind='reading_note' AND a.state='partial' "
                            "AND r.stage='causal_chain_reading' AND r.part=-2",
                            (lease.run_id,),
                        ).fetchone()
                        if not note or checkpoint["completedStages"][-1] != "causal_chain_reading":
                            raise fail(409, "invalid_packet_plan")
                        db.execute(
                            "UPDATE agent_skill_artifacts SET state='ready',body_json=json_set(body_json,'$.state','ready') WHERE artifact_id=?",
                            (note[0],),
                        )
                        append_event(
                            db,
                            lease.run_id,
                            "artifact.updated",
                            dict(artifactId=note[0], artifactRevision=note[1], state="ready"),
                            self.clock(),
                        )
            if artifact.kind == "route_card" and artifact.state == "ready":
                checkpoint["readyRoute"] = artifact.id
            if len(result.markdown) >= CAPACITY:
                checkpoint.setdefault("artifactChars", {})[artifact.id] = len(result.markdown)
            checkpoint["completedStages"].append(spec.stageKey)
            checkpoint.update(nextStage=next_stage, errorCode=None)
            db.execute(
                "UPDATE agent_skill_stage_attempts SET state='completed',billing_state=?,cost_units=?,finished_at=? WHERE run_id=? AND workflow_version=? AND stage=? AND attempt=? AND lease_epoch=?",
                (
                    "settled" if result.cost_units or billing_state != "none" else "none",
                    result.cost_units,
                    self.clock(),
                    lease.run_id,
                    row["workflow_version"],
                    spec.stageKey,
                    attempt,
                    lease.epoch,
                ),
            )
            db.execute(
                "UPDATE agent_skill_runs SET checkpoint_json=?,revision=revision+1 WHERE run_id=? AND lease_epoch=? AND lease_token=?",
                (canonical(checkpoint), lease.run_id, lease.epoch, lease.token),
            )
            append_event(
                db,
                lease.run_id,
                "artifact.updated",
                dict(artifactId=artifact.id, artifactRevision=revision, state=artifact.state),
                self.clock(),
            )
            if recovering and next_stage:
                self._terminal(db, lease, "partial", checkpoint)
                return False
            if next_stage is None:
                if research and not complete:
                    checkpoint["errorCode"] = "packet_budget_exhausted"
                    self._terminal(db, lease, "partial", checkpoint)
                    return False
                else:
                    self._terminal(db, lease, "completed", checkpoint)
            return True

    @staticmethod
    def _attempt(db, row, lease, spec, attempt):
        row = db.execute(
            "SELECT billing_state FROM agent_skill_stage_attempts WHERE run_id=? AND workflow_version=? AND stage=? AND attempt=? AND lease_epoch=? AND state='running'",
            (lease.run_id, row["workflow_version"], spec.stageKey, attempt, lease.epoch),
        ).fetchone()
        if row is None:
            raise fail(409, "stage_attempt_conflict")
        return row[0]

    def stop_stage(
        self,
        identity,
        lease,
        spec,
        attempt,
        *,
        state,
        error_code,
        billing_unknown=False,
        known_cost_units=None,
        verification=None,
        draft="",
    ):
        with self.fenced(identity, lease) as values:
            if values is None:
                return False
            db, _, row, manifest = values
            if attempt is not None:
                self._attempt(db, row, lease, spec, attempt)
            if (
                verification
                and not manifest._judgments_stale
                and attempt is not None
                and _output_route_valid(self, db, row, manifest, spec)
            ):
                stage_record.save(
                    db,
                    lease.run_id,
                    verification,
                    draft,
                    stage_record.cutoff(db, manifest, self.clock(), lease.run_id),
                )
            if attempt is not None:
                db.execute(
                    "UPDATE agent_skill_stage_attempts SET state=?,billing_state=CASE "
                    "WHEN billing_state='settled' THEN 'settled' "
                    "WHEN ? IS NOT NULL THEN CASE WHEN billing_state='none' AND ?=0 THEN 'none' ELSE 'settled' END "
                    "WHEN ? THEN 'unknown_pending' WHEN billing_state='reserved' THEN 'none' ELSE billing_state END,"
                    "cost_units=CASE WHEN billing_state='settled' THEN cost_units ELSE COALESCE(?,cost_units) END,"
                    "finished_at=? WHERE run_id=? AND workflow_version=? AND stage=? AND attempt=? AND lease_epoch=?",
                    (
                        "timed_out" if state == "partial" else "failed",
                        known_cost_units,
                        known_cost_units,
                        billing_unknown,
                        known_cost_units,
                        self.clock(),
                        lease.run_id,
                        row["workflow_version"],
                        spec.stageKey,
                        attempt,
                        lease.epoch,
                    ),
                )
            checkpoint = json.loads(row["checkpoint_json"])
            checkpoint["errorCode"] = error_code
            if error_code in ("draft_not_accepted", "judgment_changed"):
                checkpoint["nextStage"] = None
            self._terminal(db, lease, state, checkpoint)
            return True

    def _terminal(self, db, lease, state, checkpoint):
        changed = db.execute(
            "UPDATE agent_skill_runs SET state=?,checkpoint_json=?,revision=revision+1,lease_token=NULL,lease_until=NULL WHERE run_id=? AND lease_epoch=? AND lease_token=?",
            (state, canonical(checkpoint), lease.run_id, lease.epoch, lease.token),
        ).rowcount
        if changed != 1:
            raise fail(409, "stale_run_lease")
        append_event(
            db,
            lease.run_id,
            "run.terminal",
            dict(
                state=state,
                nextStage=self._visible_next_stage(db, lease.run_id, checkpoint),
                errorCode=checkpoint.get("errorCode"),
            ),
            self.clock(),
        )

    def next_event(self, identity, run_id, after=None):
        """Return one authorized event, detached from its committed transaction."""
        events, terminal = self.events(identity, run_id, after, next_only=True)
        return events[0] if events else None, terminal

    def events(self, identity, run_id, after=None, *, next_only=False):
        with self.access(identity, run_id) as (db, _, row, _):
            self._expire_artifacts(db, row)
            row = self.run_row(db, run_id)
            cutoff = self.clock() - REPLAY_SECONDS
            cursor = after or 0
            if next_only and row["state"] == "revoked":
                # Privacy erasure intentionally removes old sequence entries.
                # Deliver only the latest surviving receipt, never old run data.
                receipt = db.execute(
                    "SELECT * FROM agent_skill_run_events WHERE run_id=? AND seq>? "
                    "AND created_at>? AND event_type='source.revoked' ORDER BY seq DESC LIMIT 1",
                    (run_id, cursor, cutoff),
                ).fetchone()
                return [decode_event(receipt)] if receipt else [], True
            head = db.execute(
                "SELECT seq FROM agent_skill_run_events WHERE run_id=? AND created_at>? "
                "ORDER BY seq LIMIT 1",
                (run_id, cutoff),
            ).fetchone()
            first = head[0] if head else row["event_seq"] + 1
            if (
                after is not None and (cursor > row["event_seq"] or cursor > 0 and head is None)
            ) or cursor < first - 1:
                snapshot = SkillSseEnvelope(
                    schemaVersion=1,
                    runId=run_id,
                    seq=max(1, row["event_seq"]),
                    type="snapshot_required",
                    revision=row["revision"],
                    data=dict(snapshotPath=f"/api/agent/skill-runs/{run_id}"),
                )
                return [snapshot], True
            events = db.execute(
                "SELECT * FROM agent_skill_run_events WHERE run_id=? AND created_at>? "
                "AND seq>? ORDER BY seq LIMIT ?",
                (run_id, cutoff, cursor, 1 if next_only else -1),
            ).fetchall()
            decoded = [decode_event(r) for r in events]
            if row["skill_key"] == "problem_definition":
                cp = json.loads(row["checkpoint_json"])
                for event in decoded:
                    if event.type == "artifact.updated":
                        event.data.state = route_gate.state(
                            "route_card", event.data.artifactId, event.data.state, cp
                        )
            return decoded, row["state"] not in {
                "queued",
                "running",
            }
