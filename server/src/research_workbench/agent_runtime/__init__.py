"""Phase 2B agent runtime. Importing this package has no service side effects."""

from .api import AgentRuntimeASGI, build_agent_runtime_router
from .engine import AgentRuntimeService
from .ledger import AgentLedgerManager
from .skill_contract import (
    SkillContext,
    SkillNotAllowedError,
    SkillOutput,
    SkillRegistry,
    SkillSpec,
)
from .skills import SkillRuntime
from .sse import AgentRuntimeError, CancellableSSEResponse, StreamCoordinator, StreamHandle

AgentOrchestrator = AgentRuntimeService
SSEStreamManager = StreamCoordinator

__all__ = [
    "AgentLedgerManager",
    "AgentOrchestrator",
    "AgentRuntimeError",
    "AgentRuntimeASGI",
    "AgentRuntimeService",
    "CancellableSSEResponse",
    "SSEStreamManager",
    "SkillContext",
    "SkillNotAllowedError",
    "SkillOutput",
    "SkillRegistry",
    "SkillRuntime",
    "SkillSpec",
    "StreamCoordinator",
    "StreamHandle",
    "build_agent_runtime_router",
]
