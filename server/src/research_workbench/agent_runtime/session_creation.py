"""One owner/project gate for first turns and explicit draft sessions."""

from dataclasses import dataclass, field
from uuid import UUID, uuid5

from ..agent_storage.revocation_log import private_identity_denied
from ..agent_storage.session_titles import DEFAULT_TITLES
from .sse import fail


@dataclass(frozen=True)
class SessionScope:
    study_id: str | None
    login: str = field(repr=False)

    def authorize(self, ledger, control, owner, epoch):
        ledger.authorize(owner, epoch, write=True, auth_session_hash=self.login, db=control)
        if (
            self.study_id is not None
            and not control.execute(
                "SELECT 1 FROM wb_research_studies WHERE id=? AND owner_user_id=? "
                "AND NOT EXISTS (SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?)",
                (self.study_id, owner, self.study_id),
            ).fetchone()
        ):
            raise fail("not_found")

    def create(self, service, owner, epoch, title, mode, consent, draft_id):
        """Recover only this editor's empty session. Never infer ownership from recency."""
        if draft_id and (title not in DEFAULT_TITLES or mode != "confirm_first"):
            raise fail("invalid_request")
        # A name in the owner's namespace provides a stable primary-key lookup
        # without another receipt table. Authorization is checked independently.
        session = str(uuid5(UUID(owner), "workbench-draft-v1:" + draft_id)) if draft_id else None
        store = service.kb_store
        with service.control_store.transaction() as control:
            self.authorize(service.ledger, control, owner, epoch)
            with store.transaction(owner) as db:
                if session and _already_created(db, control, session, self.study_id):
                    return session, True
                try:
                    session = store.create_session(
                        owner, session, study_id=self.study_id, title=title, now=service.clock()
                    )
                except ValueError:
                    raise fail("not_found") from None
                if mode != "confirm_first":
                    store.set_session_memory_mode(
                        owner, session, mode, consent_version=consent, now=service.clock()
                    )
                return session, False


def _already_created(db, control, session, study):
    if (
        private_identity_denied(db, "session", session)
        or db.execute(
            "SELECT 1 FROM note_sync_cursors WHERE source_app=?", ("@session-v1:delete:" + session,)
        ).fetchone()
    ):
        raise fail("not_found")
    row = db.execute("SELECT * FROM agent_sessions WHERE session_id=?", (session,)).fetchone()
    if row is None:
        return False
    if row["deleted_at"] is not None or row["archived_at"] is not None:
        raise fail("not_found")
    # Another tab may have found this new session in its list before the
    # creator received the acknowledgement. It can no longer be adopted blank.
    if (
        row["study_id"] != study
        or row["title_origin"] != "pending"
        or row["memory_mode"] != "confirm_first"
        or row["consent_version"] is not None
        or row["summary"]
        or row["notepad_json"] != "{}"
        or control.execute(
            "SELECT 1 FROM wb_agent_usage_ledger WHERE session_id=? LIMIT 1", (session,)
        ).fetchone()
        or db.execute(
            """SELECT 1 FROM agent_messages WHERE session_id=:id
               UNION ALL SELECT 1 FROM agent_session_materials WHERE session_id=:id
               UNION ALL SELECT 1 FROM agent_turns WHERE session_id=:id
               UNION ALL SELECT 1 FROM agent_memories WHERE session_id=:id
               UNION ALL SELECT 1 FROM agent_source_refs WHERE target_type='session' AND target_id=:id
               UNION ALL SELECT 1 FROM local_file_bindings WHERE scope='session' AND target_id=:id
               LIMIT 1""",
            {"id": session},
        ).fetchone()
    ):
        raise fail("state_conflict")
    return True
