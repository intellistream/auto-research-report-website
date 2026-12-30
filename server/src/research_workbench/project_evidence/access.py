"""Authenticated project scope. Opening a scope does not replace live DB checks."""

from typing import NamedTuple

from ..agent_runtime.access import AgentAccess
from ..agent_runtime.validation import stable_validation
from ..agent_storage.queries import read_stamp
from ..public_content_source import evidence_documents
from ..research.errors import ResearchError
from .resolver import EvidenceResolver, fail


class ProjectScope(NamedTuple):
    owner: str
    epoch: int
    session_hash: str
    project: str


class ProjectStore:
    def __init__(self, access: AgentAccess, resolver: EvidenceResolver):
        self.session_access = access
        self.authenticate = access.authenticate
        self.ledger = access.ledger
        self.control = self.ledger.control_store
        self.kb = self.ledger.kb_store
        self.research = resolver.research
        self.resolver = resolver
        self.clock = self.ledger.clock

    def open_project(self, actor, project, *, write=False) -> ProjectScope:
        # The owner always comes from the real session, never the body/query.
        scope = ProjectScope(*actor, project)
        with self.control.connection() as control:
            self._authorize(control, *scope, write=write)
        return scope

    def _authorize(self, control, owner, epoch, session_hash, project, *, write=False):
        self.ledger.authorize(
            owner,
            epoch,
            write=write,
            auth_session_hash=session_hash,
            db=control,
            write_denial="viewer_read_only" if write else "forbidden",
        )
        try:
            self.research._study(control, owner, project)
        except ResearchError:
            raise fail(404, "not_found") from None
        if control.execute(
            "SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?",
            (project,),
        ).fetchone():
            raise fail(404, "not_found")

    def read_page(self, scope: ProjectScope, project_page):
        """Reject mixed snapshots without starving readers during a stream.

        First try without a reservation. Only if private commits repeatedly
        overlap, take the same short owner-local, query-only handoff as history.
        Never infer session or source authority from a database version.
        """
        for reserved in (False, False, True):
            with (
                (
                    stable_validation(self.kb, scope.owner)
                    if reserved
                    else self.kb.connection(scope.owner)
                ) as db,
                self.control.connection() as control,
            ):
                self._authorize(control, *scope)
                before = read_stamp(db)
                with evidence_documents():
                    page = project_page(db, control)
                self._authorize(control, *scope)
                if read_stamp(db) == before:
                    return page
        raise fail(503, "project_changed")
