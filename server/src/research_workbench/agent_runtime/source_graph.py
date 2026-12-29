"""Resolve provenance inside one owner's KB snapshot.

Only historical message dependencies are shared within this read. Each
consumer rechecks its own project, publication, grant and retention policy.
"""

import json
import math
from contextlib import contextmanager
from typing import NamedTuple

from ..agent_storage.queries import read_snapshot
from .message_graph import MessageGraph

DEFAULT_SETTINGS = dict(
    use_reports=True, use_notes=True, use_global_memory=True, use_public_daily=True
)


class CheckedSources(NamedTuple):
    refs: set
    retained: set
    archived: bool


@contextmanager
def source_snapshot(db, journal):
    with read_snapshot(db):
        graph = SourceGraph(db, journal)
        try:
            yield graph
        finally:
            graph.messages.clear()
            graph.previous.clear()
            graph.session = None
            graph.db = None


class SourceGraph:
    def __init__(self, db, journal):
        self.db = db
        self.journal = journal
        self.session = None
        self.changes = db.total_changes
        self.previous = {}
        self.messages = MessageGraph(db, journal.kb_store._session)

    def trim(self):
        """Do not accumulate a whole library while checking a page of titles."""
        if len(self.messages.nodes) > 512 or self.messages.edges > 32768:
            self.previous.clear()
            self.messages.clear()
            self.messages = MessageGraph(self.db, self.journal.kb_store._session)

    def closure(self, source_ids, *, excerpt=False):
        """Include identity-only provenance even before it has a kb_sources row."""
        db = self.db
        if db.total_changes != self.changes:
            raise ValueError("source snapshot changed")
        roots = frozenset(source_ids)
        pending, found = set(roots), set()
        # Adjacent answers often share all earlier evidence. If all earlier
        # roots are present, their entire closure is still reachable in this
        # snapshot. Keep only the last expansion for each projection. Never
        # reuse policy, grant, expiry or control decisions.
        prior = self.previous.get(excerpt)
        if prior and prior[0] <= roots:
            found.update(prior[1])
            pending.difference_update(found)
        while pending:
            key = pending.pop()
            if not isinstance(key, str) or not key:
                raise ValueError("invalid source lineage")
            if key in found:
                continue
            found.add(key)
            if key.startswith("history:"):
                # An answer may cite every preceding answer. Bound the queue
                # by distinct identities, even in a dense or cyclic graph.
                pending.update(self.messages.parents(key, pending, excerpt=excerpt) - found)
                continue
            source = db.execute(
                "SELECT source_type,source_id FROM kb_sources WHERE source_key=?", (key,)
            ).fetchone()
            if source is not None and source[0] in {"memory", "note"}:
                pending.add(f"{source[0]}:{source[1]}")
            pending.update(
                r[0]
                for r in db.execute(
                    "SELECT source_id FROM agent_source_refs WHERE target_type='source' AND target_id=?",
                    (key,),
                )
            )
            kind, _, identity = key.partition(":")
            if source is not None and source["source_type"] == "session":
                version = db.execute(
                    "SELECT source_version FROM kb_sources WHERE source_key=?", (key,)
                ).fetchone()[0]
                if version.startswith("history-"):
                    manifest = db.execute(
                        "SELECT output_json FROM agent_tool_calls WHERE call_id=?",
                        (f"{source['source_id']}:history-index",),
                    ).fetchone()
                    if manifest is None:
                        raise ValueError("invalid source lineage")
                    manifest = json.loads(manifest[0])
                    if (
                        not isinstance(manifest, dict)
                        or manifest.get("version") != version
                        or not isinstance(manifest.get("sources"), list)
                    ):
                        raise ValueError("invalid source lineage")
                    pending.update(manifest["sources"])
            elif kind == "memory":
                row = db.execute(
                    "SELECT * FROM agent_memories WHERE memory_id=?", (identity,)
                ).fetchone()
                if row is None or row["state"] != "committed" or row["deleted_at"] is not None:
                    raise ValueError("invalid source lineage")
                refs = json.loads(row["source_refs_json"])
                if type(refs) is not list:
                    raise ValueError("invalid source lineage")
                pending.update(refs)
            elif kind == "note":
                row = db.execute(
                    "SELECT * FROM highlight_notes WHERE note_id=?", (identity,)
                ).fetchone()
                if row is None or row["deleted_at"] is not None:
                    raise ValueError("invalid source lineage")
                pending.add(row["source_id"])
                if row["report_id"]:
                    parent = db.execute(
                        "SELECT source_key FROM kb_sources WHERE source_type='report' AND source_id=?",
                        (row["report_id"],),
                    ).fetchone()
                    if parent is None:
                        raise ValueError("invalid source lineage")
                    pending.add(parent[0])
            if kind in {"memory", "note"}:
                pending.update(
                    r[0]
                    for r in db.execute(
                        "SELECT source_id FROM agent_source_refs WHERE target_type=? AND target_id=?",
                        (kind, identity),
                    )
                )
        if len(roots) > 1:
            self.previous[excerpt] = roots, frozenset(found)
        return found

    def check(self, owner, source_ids, *, excerpt, retained_source_ids, session_id, control):
        db = self.db
        refs = self.closure(source_ids)
        if not excerpt:
            excerpts = set()
        elif not retained_source_ids and not self.messages.has_retained:
            excerpts = refs
        else:
            excerpts = self.closure(set(source_ids) - set(retained_source_ids), excerpt=True)
        session = None
        settings = DEFAULT_SETTINGS.copy()
        if session_id is not None:
            # Session membership is stable inside this private snapshot.
            # Project policy and all external grants remain live checks.
            if self.session is None or self.session["session_id"] != session_id:
                self.session = self.journal.kb_store._session(db, session_id, writable=False)
            session = self.session
            if control is not None and session["study_id"]:
                saved = control.execute(
                    "SELECT * FROM wb_project_settings WHERE owner_user_id=? AND study_id=?",
                    (owner, session["study_id"]),
                ).fetchone()
                if saved:
                    settings.update({k: bool(saved[k]) for k in settings})
        archived_any = False
        for key in refs:
            kind, _, identity = key.partition(":")
            history = kind == "history"
            if history:
                source = self.messages.live(key)
                # The identity, parents, membership and tombstones were
                # verified together. Only materialized rows carry policy.
                if source is None:
                    continue
            else:
                source = self.journal.kb_store._live_source(db, key)
            if kind not in {"memory", "note", "history"}:
                if source is None:
                    raise ValueError("missing source")
                kind, identity = source["source_type"], source["source_id"]
            if kind == "feedback" or key.startswith("feedback-query:"):
                if (
                    kind != "feedback"
                    or source is None
                    or self.journal.feedback_source_validator is None
                    or not self.journal.feedback_source_validator(owner, source)
                ):
                    raise ValueError("unavailable feedback")
            if key.startswith("sealed-public:"):
                if (
                    kind != "public_daily"
                    or self.journal.public_source_validator is None
                    or not self.journal.public_source_validator(source)
                ):
                    raise ValueError("unavailable sealed publication")
            if kind == "project_card":
                from .card_evidence import verify_pin

                verify_pin(db, source, session["study_id"] if session is not None else None)
                if (
                    self.journal.public_source_validator is None
                    or not self.journal.public_source_validator(source)
                ):
                    raise ValueError("unavailable project card")
            if (
                not history
                and db.execute(
                    "SELECT 1 FROM kb_tombstones WHERE permanently_blocked=1 AND (source_id=? OR (source_type=? AND source_id=?))",
                    (key, kind, identity),
                ).fetchone()
            ):
                raise ValueError("revoked identity")
            if kind in {"memory", "note"}:
                # A noncanonical source key still has to prove the live identity.
                self.closure((f"{kind}:{identity}",))
            if session is not None:
                switch = {
                    "report": "use_reports",
                    "note": "use_notes",
                    "notes": "use_notes",
                    "public_daily": "use_public_daily",
                    "project_card": "use_public_daily",
                }.get(kind)
                if switch and not settings[switch]:
                    raise ValueError("disabled source")
                if kind == "memory" and not settings["use_global_memory"]:
                    raise ValueError("disabled memory")
                if kind == "memory":
                    from ..agent_storage.memory_records import meta_readable

                    if not meta_readable(db, identity, session["study_id"]):
                        raise ValueError("unavailable memory scope")
                if (
                    source is not None
                    and kind != "memory"
                    and source["study_id"] not in {None, session["study_id"]}
                ):
                    raise ValueError("foreign study")
            if kind == "local_file":
                from ..local_files.policy import allowed

                if session_id is None or not allowed(
                    db, identity, session_id, control=control, owner=owner
                ):
                    raise ValueError("local file outside current scope")
            archived = False
            if source is not None:
                cutoff = source["readable_until"]
                archived = source["state"] == "summary_only" or (
                    (kind == "report" or cutoff is not None)
                    and (
                        type(cutoff) not in (int, float)
                        or not math.isfinite(cutoff)
                        or cutoff <= max(0, self.journal.clock())
                    )
                )
            if kind == "report" and control is not None:
                if control.execute(
                    "SELECT 1 FROM wb_research_tombstones WHERE (object_id=? AND kind IN ('report','job')) OR (object_id=? AND kind='study')",
                    (identity, source["study_id"]),
                ).fetchone():
                    raise ValueError("revoked report")
                report = control.execute(
                    "SELECT * FROM wb_research_reports WHERE report_id=?", (identity,)
                ).fetchone()
                if report is not None:
                    if (
                        report["owner_user_id"] != owner
                        or report["delete_requested_at"] is not None
                        or report["content_state"] != "ready"
                    ):
                        raise ValueError("deleted report")
                    cutoff = report["user_readable_until"]
                    archived |= (
                        report["archive_state"] != "online"
                        or type(cutoff) not in (int, float)
                        or not math.isfinite(cutoff)
                        or cutoff <= max(0, self.journal.clock())
                    )
            if archived and key in excerpts:
                raise ValueError("expired excerpt")
            archived_any |= archived
        return CheckedSources(refs, refs - excerpts, archived_any)
