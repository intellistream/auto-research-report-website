"""Explicit skill inputs, outputs, registration and the execution context."""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from .sse import (
    AgentRuntimeError,
    TurnRuntimeState,
    json_line,
)

if TYPE_CHECKING:
    from .skills import SkillRuntime

_FORBIDDEN_ARGUMENTS = frozenset(
    {
        "owner",
        "owner_user_id",
        "userId",
        "role",
        "authz_version",
        "scope",
        "privilege",
        "auto_confirm",
        "autoConfirm",
        "confirmed",
        "confirmation",
        "bypass",
        "system_prompt",
        "project_settings",
        "projectSettings",
        "study_id",
        "ownerUserId",
    }
)

# Public composer/SDK identities only. Internal or injected tools are never labels.
_PUBLIC_SKILL_NAMES = frozenset(
    {
        "auto_retrieval",
        "kb_decision_search",
        "report_section_reader",
        "note_lookup",
        "feedback_lookup",
        "public_daily_search",
        "research_query",
        "decompose_report",
        "compare_reports",
    }
)


def requested_skill(request):
    name = request.get("tool") if type(request) is dict else None
    if name == "auto_retrieval":
        arguments = request.get("arguments", {})
        if type(arguments) is not dict or arguments.get("automatic") is True:
            return None
    return name if isinstance(name, str) and name in _PUBLIC_SKILL_NAMES else None


class PublicSearchUnavailable(AgentRuntimeError):
    """Only the public content reader failed, not authorization or a paid send."""

    def __init__(self):
        super().__init__(502, "provider_unavailable")


class SkillNotAllowedError(AgentRuntimeError):
    def __init__(self):
        super().__init__(403, "forbidden")


@dataclass(frozen=True)
class SkillSpec:
    name: str
    handler: object
    allowed_arg_keys: frozenset[str] = frozenset()


@dataclass
class SkillOutput:
    data: dict = field(default_factory=dict)
    source_refs: tuple[str, ...] = ()
    citations: tuple[dict, ...] = ()
    source_archived: bool = False
    retained_source_ids: tuple[str, ...] = ()
    hit_sources: dict = field(default_factory=dict)

    @property
    def excerpt_source_ids(self):
        return tuple(sorted(set(self.source_refs) - set(self.retained_source_ids)))


@dataclass
class SkillContext:
    runtime: SkillRuntime
    state: TurnRuntimeState
    call_id: str = ""

    @property
    def owner_user_id(self):
        return self.state.owner_user_id

    @property
    def session_id(self):
        return self.state.session_id

    @property
    def turn_id(self):
        return self.state.turn_id

    @property
    def cancel_event(self):
        return self.state.cancel_event

    @property
    def thread_cancel_event(self):
        return self.state.thread_cancel_event

    async def checkpoint(self):
        await self.runtime.service.wait_connected(self.state)
        await self.run_sync(
            lambda context: context.runtime.service.authorize_state(context.state, write=True),
            content=False,
        )

    async def journal_write(self, operation):
        """Retry only a local receipt rejected before commit by the lease gate.

        Disconnection can race a successful admission read or happen on a
        different worker. The tool itself runs outside this loop, exactly once.
        Release the lock before waiting so reconnect and cancellation can win.
        """
        from .context_work import context_work

        state, service = self.state, self.runtime.service
        while True:
            async with state.lock:
                if state.terminal or state.cancelled or state.cancel_event.is_set():
                    raise asyncio.CancelledError
                if state.allow_new_side_effects:
                    try:
                        return await context_work(
                            service,
                            state,
                            lambda worker, snapshot: operation(
                                SkillContext(worker.skills, snapshot, self.call_id)
                            ),
                            content=False,
                        )
                    except AgentRuntimeError as error:
                        if error.code != "stream_conflict":
                            raise
            await service.wait_connected(state)

    async def run_sync(self, function, *, content=True, reader=False):
        from .context_work import context_work
        from .retrieval_round import current_read

        return await context_work(
            self.runtime.service,
            self.state,
            lambda worker, snapshot: function(SkillContext(worker.skills, snapshot, self.call_id)),
            content=content,
            reader=current_read.get() if reader else None,
        )


class SkillRegistry:
    """Registration is a server operation. Request text never extends this allowlist."""

    def __init__(self, specs=()):
        self._specs = {}
        for spec in specs:
            self.register(spec)

    def register(self, spec):
        if (
            not isinstance(spec, SkillSpec)
            or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", spec.name)
            or spec.name in self._specs
            or not callable(spec.handler)
            or set(spec.allowed_arg_keys) & _FORBIDDEN_ARGUMENTS
        ):
            raise SkillNotAllowedError()
        self._specs[spec.name] = spec

    def resolve(self, name, arguments):
        if name == "research_query_draft":
            name = "research_query"
        if not isinstance(name, str) or name not in self._specs or type(arguments) is not dict:
            raise SkillNotAllowedError()
        spec = self._specs[name]
        if set(arguments) - set(spec.allowed_arg_keys) or set(arguments) & _FORBIDDEN_ARGUMENTS:
            raise SkillNotAllowedError()

        # Nested objects cannot smuggle privilege overrides either.
        def check(value):
            if isinstance(value, dict):
                if set(value) & _FORBIDDEN_ARGUMENTS:
                    raise SkillNotAllowedError()
                for item in value.values():
                    check(item)
            elif isinstance(value, list):
                for item in value:
                    check(item)

        check(arguments)
        json_line(arguments)
        return spec

    def default_arguments(self, name, query):
        if name == "research_query_draft":
            name = "research_query"
        spec = self._specs.get(name)
        if spec is None:
            raise SkillNotAllowedError()
        return {"query": query} if "query" in spec.allowed_arg_keys else {}

    @property
    def names(self):
        return frozenset(self._specs)
