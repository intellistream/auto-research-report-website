"""Deterministic, opt-in answer budgeting; no model calls or durable summaries."""

import json
import os
import re
from dataclasses import dataclass, field
from math import isfinite

FRAME_TOKENS = 1024
MESSAGE_TOKENS = 4
TOKEN_COUNTING = "model-visible-utf8-byte-upper-bound-plus-1024-framing"


def context_mode():
    value = os.environ.get("WORKBENCH_CONTEXT_MODE", "legacy").strip().lower()
    return value if value in {"planned", "compact"} else "legacy"


def input_tokens(messages):
    # Match the conservative UTF-8 fallback used by evidence_packet, without
    # importing the heavy skill execution layer. HTTP JSON escaping is separate.
    return FRAME_TOKENS + sum(
        MESSAGE_TOKENS + len(message["content"].encode("utf-8")) for message in messages
    )


@dataclass(frozen=True)
class _JsonNumber:
    # A token produced only by the strict JSON number parser, never user text
    # interpolated as JSON. Keeping its spelling avoids float rounding/underflow.
    literal: str


def _integer(literal):
    int(literal)  # Retain Python's existing limit on unusually long integers.
    return _JsonNumber(literal)


def _finite_float(literal):
    if not isfinite(float(literal)):
        raise ValueError("unsafe_history_number")
    return _JsonNumber(literal)


def _invalid_constant(_literal):
    raise ValueError("unsafe_history_number")


def _json(value):
    if isinstance(value, _JsonNumber):
        return value.literal
    if isinstance(value, list):
        return "[" + ",".join(_json(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(_json(key) + ":" + _json(item) for key, item in value.items()) + "}"
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


@dataclass(frozen=True)
class HistoryTurn:
    messages: tuple = field(repr=False)
    source_refs: frozenset = field(default_factory=frozenset, repr=False)
    retained_refs: frozenset = field(default_factory=frozenset, repr=False)

    def __post_init__(self):
        if tuple(message["role"] for message in self.messages) != ("user", "assistant"):
            raise ValueError("incomplete_history_turn")


@dataclass(frozen=True)
class ContextPlanSummary:
    """Content-free, immutable diagnostics; estimates are never billing usage."""

    retained_turns: int
    compressed_turns: int
    trimmed_turns: int
    estimated_input_tokens: int
    input_limit_tokens: int
    context_window_tokens: int
    output_reserve_tokens: int
    request_bytes: int
    request_limit_bytes: int
    budget_triggered: bool
    reasons: tuple[str, ...]
    token_counting: str = TOKEN_COUNTING


@dataclass(frozen=True)
class PlannedHistory:
    turns: tuple[HistoryTurn, ...] = field(repr=False)
    messages: tuple = field(repr=False)
    encoded: bytes = field(repr=False)
    summary: ContextPlanSummary


class ContextPlanExceeded(ValueError):
    def __init__(self, reasons):
        self.reasons = tuple(reasons)
        super().__init__("context_budget_exceeded")


# Only whole prose fields can be omitted from structured history. All locator,
# numeric, decision and unknown fields survive verbatim, including nested JSON.
PROSE_FIELDS = frozenset({"text", "body", "content", "excerpt", "description"})
ANCHOR = re.compile(
    r"\[|file_?id|parse_?version|location_?id|source_?id|resource_?id|citation|"
    r"\bpages?\b|第\s*\d+\s*页",
    re.IGNORECASE,
)


def compact_message(message):
    """Keep original history if parsing or lossless re-encoding is unsafe."""
    try:
        return _compact_message(message)
    except (ValueError, OverflowError, RecursionError):
        return message


def _compact_message(message):
    """Extract complete units, never cut JSON, code, UTF-8 or citation anchors.

    This is an explicitly incomplete historical excerpt, not new evidence or a
    model-authored factual summary. Unsplittable prose remains intact.
    """
    text = message["content"]
    try:
        value = json.loads(
            text,
            parse_int=_integer,
            parse_float=_finite_float,
            parse_constant=_invalid_constant,
        )
    except (ValueError, RecursionError):
        value = None
    omitted = []

    def visit(item, path=()):
        if isinstance(item, list):
            return [visit(child, (*path, i)) for i, child in enumerate(item)]
        if not isinstance(item, dict):
            return item
        result = {}
        for key, child in item.items():
            if (
                key in PROSE_FIELDS
                and isinstance(child, str)
                and len(child) > 256
                and not ANCHOR.search(child)
                and not any(char in child for char in "{}[]`")
            ):
                omitted.append([*path, key])
            else:
                result[key] = visit(child, (*path, key))
        return result

    if isinstance(value, (dict, list)):
        excerpt = visit(value)
        if not omitted:
            return message
        body = dict(historyExcerpt=excerpt, omittedFields=omitted)
    else:
        # JSON/code fragments may span blank lines. Do not guess their syntax.
        if any(char in text for char in "{}`") or text.lstrip().startswith("["):
            return message
        paragraphs = text.split("\n\n")
        keep = {0, len(paragraphs) - 1}
        keep.update(i for i, paragraph in enumerate(paragraphs) if ANCHOR.search(paragraph))
        if len(keep) == len(paragraphs):
            return message
        body = dict(
            historyExcerpt=[paragraph for i, paragraph in enumerate(paragraphs) if i in keep],
            omittedParagraphs=len(paragraphs) - len(keep),
        )
    body["notice"] = (
        "Incomplete history context, not current evidence; omitted text is unavailable."
    )
    content = _json(body)
    return dict(message, content=content) if len(content.encode()) < len(text.encode()) else message


@dataclass(frozen=True)
class ContextPlan:
    context_window_tokens: int
    request_limit_bytes: int
    output_reserve_tokens: int

    @classmethod
    def from_config(cls, config):
        return cls(config.context_window_tokens, config.max_request_bytes, config.max_tokens)

    @property
    def input_limit_tokens(self):
        return self.context_window_tokens - self.output_reserve_tokens

    def reasons(self, messages, encoded):
        reasons = []
        tokens = input_tokens(messages)
        if tokens > self.context_window_tokens:
            reasons.append("model_input_limit")
        elif tokens > self.input_limit_tokens:
            reasons.append("output_reserve")
        if not encoded:
            # The provider adapter may reject an oversize payload before returning
            # its bytes. Never relax that adapter's validation to measure a trial.
            reasons.append("http_request_or_encoding")
        elif len(encoded) > self.request_limit_bytes:
            reasons.append("http_request_bytes")
        return tuple(reasons)

    def history(self, messages, turns, encode, *, max_tokens, reasons=()):
        """Fit a chronological suffix, tracking only dependencies actually sent."""
        baseline = encode(messages)
        violations = self.reasons(messages, baseline)
        if violations:
            raise ContextPlanExceeded(violations)
        original = tuple(turns)
        chosen = list(original)
        compressed = [False] * len(chosen)
        causes = list(reasons)

        def assemble():
            history = [message for turn in chosen for message in turn.messages]
            assembled = [messages[0], *history, *messages[1:]]
            encoded = encode(assembled)
            failures = list(self.reasons(assembled, encoded))
            if input_tokens(history) - FRAME_TOKENS > max_tokens:
                failures.append("history_tokens")
            causes.extend(failures)
            return assembled, encoded, failures

        assembled, encoded, failures = assemble()
        # Compact/evict the oldest turn first; never leave a half-turn or skip
        # a newer usable pair in order to squeeze in an older one.
        while failures and chosen:
            turn = chosen[0]
            compacted = tuple(compact_message(message) for message in turn.messages)
            if compacted != turn.messages:
                chosen[0] = HistoryTurn(compacted, turn.source_refs, turn.retained_refs)
                compressed[0] = True
                assembled, encoded, failures = assemble()
                if not failures:
                    break
            chosen.pop(0)
            compressed.pop(0)
            assembled, encoded, failures = assemble()
        if failures:
            raise ContextPlanExceeded(failures)
        summary = ContextPlanSummary(
            retained_turns=len(chosen),
            compressed_turns=sum(compressed),
            trimmed_turns=len(original) - len(chosen),
            estimated_input_tokens=input_tokens(assembled),
            input_limit_tokens=self.input_limit_tokens,
            context_window_tokens=self.context_window_tokens,
            output_reserve_tokens=self.output_reserve_tokens,
            request_bytes=len(encoded),
            request_limit_bytes=self.request_limit_bytes,
            budget_triggered=bool(causes),
            reasons=tuple(dict.fromkeys(causes)),
        )
        return PlannedHistory(tuple(chosen), tuple(assembled), encoded, summary)
