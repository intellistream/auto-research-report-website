"""Authenticated project scope. Opening a scope does not replace live DB checks."""

from typing import NamedTuple

from ..agent_runtime.access import AgentAccess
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
        self.ledger.authorize(owner, epoch, write=write, auth_session_hash=session_hash, db=control)
        try:
            self.research._study(control, owner, project)
        except ResearchError:
            raise fail(404, "not_found") from None
        if control.execute(
            "SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?",
            (project,),
        ).fetchone():
            raise fail(404, "not_found")
