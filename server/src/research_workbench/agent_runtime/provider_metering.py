"""Content-free protocol for one durable record per physical provider attempt.

Only trusted application adapters implement these callbacks. They must persist
the prepare/send barrier before network entry. No callback accepts user proofs.
The 1A modules do not write databases or release any financial reservation.
"""

import math
import re
from dataclasses import dataclass, field
from typing import Literal, Protocol

from .model_provider_policy import (
    FLASH_MODEL,
    GENNOVA_CANONICAL_ID,
    GENNOVA_MODEL,
    GENNOVA_PRICE_VERSION,
    GENNOVA_PROVIDER,
)

FailureKind = Literal[
    "provably_unsent", "confirmed_rejection", "cloudflare_gateway_html", "sent_unknown"
]
FAILURE_REASONS = frozenset(
    {
        "concurrency_limit",
        "connect_failed",
        "connect_tunnel_failed",
        "auth_rejected",
        "route_rejected",
        "cloudflare_gateway_html",
        "admission_denied",
        "deadline",
        "cancelled",
        "invalid_response",
        "transport_unknown",
        "missing_usage",
    }
)


@dataclass(frozen=True)
class DeliveryEvidence:
    kind: FailureKind = "sent_unknown"
    reason: str = "transport_unknown"
    phase: str = "unknown"
    http_status: int | None = None

    def __post_init__(self):
        if (
            self.kind
            not in {
                "provably_unsent",
                "confirmed_rejection",
                "cloudflare_gateway_html",
                "sent_unknown",
            }
            or self.reason not in FAILURE_REASONS
        ):
            raise ValueError("invalid_provider_evidence")
        if self.phase not in {
            "local",
            "connecting",
            "connect_failed",
            "connect_tunnel",
            "tls",
            "tls_ready",
            "request",
            "response",
            "stream",
            "unknown",
        }:
            raise ValueError("invalid_provider_evidence")
        if self.http_status is not None and (
            type(self.http_status) is not int or not 100 <= self.http_status <= 599
        ):
            raise ValueError("invalid_provider_evidence")

    @property
    def permits_fallback(self):
        if self.kind == "confirmed_rejection":
            return self.phase == "response" and self.reason == {
                429: "concurrency_limit",
                401: "auth_rejected",
                403: "auth_rejected",
                404: "route_rejected",
            }.get(self.http_status)
        if self.kind == "cloudflare_gateway_html":
            return (
                self.phase == "response"
                and self.http_status in {502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530}
                and self.reason == "cloudflare_gateway_html"
            )
        return self.kind == "provably_unsent" and (self.reason, self.phase) in {
            ("concurrency_limit", "local"),
            ("connect_failed", "connect_failed"),
            ("connect_tunnel_failed", "connect_tunnel"),
        }


class ProviderFailure(ValueError):
    def __init__(self, evidence=None, *, receipt=None):
        self.evidence = evidence or DeliveryEvidence()
        self.receipt = receipt
        # Never retain raw exception, request, response, body, URL or key.
        super().__init__(self.evidence.reason)


@dataclass(frozen=True)
class ProviderReceipt:
    input_tokens: int
    output_tokens: int
    cached_tokens: int
    cost_nusd: int

    def __post_init__(self):
        if (
            any(
                type(n) is not int or not 0 <= n < 2**31
                for n in (self.input_tokens, self.output_tokens, self.cached_tokens)
            )
            or self.cached_tokens > self.input_tokens
        ):
            raise ValueError("invalid_provider_usage")
        if type(self.cost_nusd) is not int or not 0 <= self.cost_nusd < 2**63:
            raise ValueError("invalid_provider_usage")


@dataclass(frozen=True)
class ProviderChunk:
    text: str = field(default="", repr=False)
    receipt: ProviderReceipt | None = None
    done: bool = False
    finish_reason: str | None = None


@dataclass(frozen=True)
class AttemptSpec:
    logical_id: str
    sequence: int
    provider: str
    model: str
    canonical_id: str
    price_version: str
    deadline: float

    def __post_init__(self):
        if not isinstance(self.logical_id, str) or not re.fullmatch(
            r"[A-Za-z0-9:_-]{1,100}", self.logical_id
        ):
            raise ValueError("invalid_attempt_identity")
        if type(self.sequence) is not int or self.sequence not in {1, 2}:
            raise ValueError("invalid_attempt_identity")
        if type(self.deadline) not in {int, float} or not math.isfinite(self.deadline):
            raise ValueError("invalid_attempt_deadline")
        expected = (
            (GENNOVA_PROVIDER, GENNOVA_MODEL, GENNOVA_CANONICAL_ID, GENNOVA_PRICE_VERSION)
            if self.sequence == 1
            else ("opencode", FLASH_MODEL, "opencode/" + FLASH_MODEL, "opencode-go-list-cost-v1")
        )
        if (self.provider, self.model, self.canonical_id, self.price_version) != expected:
            raise ValueError("invalid_attempt_provider")


class MeteringHooks(Protocol):
    """Any callback failure stops the logical request; never send without funds.

    record_unknown must retain the original reservation, including the CF case.
    prepare of attempt 2 must extend budgets when attempt 1 remains unknown.
    Cancellation/expired optional work still requires durable finalization.
    prepare/send_barrier must reject an already consumed logical_id + sequence;
    restarting a generator is not permission to repeat a physical request.
    """

    async def prepare(self, attempt: AttemptSpec) -> object: ...

    async def send_barrier(self, attempt: AttemptSpec, handle: object) -> None: ...

    async def settle(
        self, attempt: AttemptSpec, handle: object, receipt: ProviderReceipt
    ) -> None: ...

    async def record_confirmed_rejection(
        self, attempt: AttemptSpec, handle: object, evidence: DeliveryEvidence
    ) -> None: ...

    async def record_provably_unsent(
        self, attempt: AttemptSpec, handle: object, evidence: DeliveryEvidence
    ) -> None: ...

    async def record_unknown(
        self, attempt: AttemptSpec, handle: object, evidence: DeliveryEvidence
    ) -> None: ...


class LedgerMeteringHooks:
    """Application-owned callbacks; all durable operations use the caller's runner."""

    def __init__(self, ledger, prepare, barrier, run):
        self.ledger, self.prepare, self.send_barrier, self.run = ledger, prepare, barrier, run

    async def settle(self, attempt, handle, receipt):
        return await self.run(
            self.ledger.complete_call,
            handle["call_id"],
            input_tokens=receipt.input_tokens,
            output_tokens=receipt.output_tokens,
            cached_tokens=receipt.cached_tokens,
            cost_nusd=receipt.cost_nusd,
        )

    async def record_confirmed_rejection(self, attempt, handle, evidence):
        await self.run(self.ledger.record_confirmed_rejection, handle["call_id"], evidence)

    async def record_provably_unsent(self, attempt, handle, evidence):
        await self.run(self.ledger.mark_call_provably_unsent, handle["call_id"])

    async def record_unknown(self, attempt, handle, evidence):
        await self.run(self.ledger.record_provider_unknown, handle["call_id"], attempt, evidence)
