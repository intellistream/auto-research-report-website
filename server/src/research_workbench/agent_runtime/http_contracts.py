"""Wire types shared by the bounded JSON decoder and offline OpenAPI export.

The router reads a body only after the appropriate access check. Letting
FastAPI parse it first would bypass the size, timeout and duplicate-key policy.
"""

from typing import Annotated, Literal, NotRequired

from pydantic import ConfigDict, Field, TypeAdapter, with_config
from typing_extensions import TypedDict


@with_config(ConfigDict(extra="forbid", strict=True))
class Wire(TypedDict):
    pass


MemoryMode = Literal["confirm_first", "auto_commit_with_undo"]


class CreateSession(Wire, total=False):
    title: str
    studyId: str | None
    memoryMode: MemoryMode
    consentVersion: str | None
    draftId: Annotated[
        str, Field(pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$")
    ]
    # Old tabs send this hint on every create. They receive independent sessions.
    reuseEmpty: Annotated[bool, Field(deprecated=True)]


class RenameSession(Wire):
    title: str


class MoveSession(Wire):
    studyId: str | None
    expectedStudyId: NotRequired[str | None]


class WorkspaceQuery(Wire, total=False):
    cursor: str
    search: Annotated[str, Field(max_length=120)]
    sessionId: str
    projectId: str


class AgentSession(Wire):
    sessionId: str
    title: str
    studyId: str | None
    memoryMode: MemoryMode
    consentVersion: NotRequired[str | None]
    createdAt: NotRequired[str]
    lastActiveAt: NotRequired[str]
    archivedAt: NotRequired[str | None]
    messageCount: NotRequired[int]


class WorkspaceProject(Wire):
    id: str
    name: str
    description: str
    createdAt: str
    updatedAt: str
    expiresAt: NotRequired[str | None]
    reportCount: int
    activeJobCount: int


class WorkspacePage(Wire):
    projects: list[WorkspaceProject]
    sessions: list[AgentSession]
    nextCursor: str | None


class AgentSessionListPage(Wire):
    sessions: list[AgentSession]
    total: NotRequired[int]
    limit: NotRequired[int]
    offset: NotRequired[int]
    hasMore: NotRequired[bool]


class SessionDeleted(Wire):
    sessionId: str
    deleted: Literal[True]


class ProjectKnowledgeSettings(Wire):
    use_reports: bool
    use_notes: bool
    use_global_memory: bool
    use_public_daily: bool


# Keep omission distinct from false, and reject null or integer substitutes.
ProjectSettingsPatch = with_config(ConfigDict(extra="forbid", strict=True))(
    TypedDict("ProjectSettingsPatch", ProjectKnowledgeSettings.__annotations__, total=False)
)


class JsonInput:
    """Document an object without asking the HTTP framework to read it twice."""

    def __init__(self, model, *, read_only=False):
        self.adapter = TypeAdapter(model)
        self.openapi = {
            "requestBody": {
                "required": True,
                "content": {"application/json": {"schema": self.adapter.json_schema()}},
            },
            **({"x-read-only": True} if read_only else {}),
        }


CREATE = JsonInput(CreateSession)
RENAME = JsonInput(RenameSession)
MOVE = JsonInput(MoveSession)
QUERY = JsonInput(WorkspaceQuery, read_only=True)
PATCH = JsonInput(ProjectSettingsPatch)


class SessionFilter(Wire, total=False):
    studyId: Annotated[str, Field(min_length=1, max_length=200)]
    standaloneOnly: bool
    limit: Annotated[int, Field(ge=1, le=100)]
    offset: Annotated[int, Field(ge=0, le=1_000_000)]


SESSION_FILTER = TypeAdapter(SessionFilter)
SESSION_PARAMS = {
    "parameters": [
        {"in": "query", "name": name, "schema": schema, "required": False}
        for name, schema in SESSION_FILTER.json_schema()["properties"].items()
    ]
}


class _ReceiptBase(Wire):
    version: Literal[1]
    turnId: str


class PendingOrUnavailableReceipt(_ReceiptBase):
    status: Literal["pending", "unavailable"]
    amountNusd: None


class ChargedReceipt(_ReceiptBase):
    status: Literal["charged"]
    amountNusd: Annotated[str, Field(pattern=r"^[1-9][0-9]{0,18}$")]


class NotChargedReceipt(_ReceiptBase):
    status: Literal["not_charged"]
    amountNusd: Literal["0"]


ChargeReceipt = Annotated[
    PendingOrUnavailableReceipt | ChargedReceipt | NotChargedReceipt, Field(discriminator="status")
]


class TurnVoidDecision(Wire):
    status: Literal["not_admitted_final"]
    chargeStatus: Literal["not_charged"]
    amountNusd: Literal["0"]
    safeToRestore: Literal[True]
