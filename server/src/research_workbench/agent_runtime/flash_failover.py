"""Explicit, metered two-attempt protocol; no hidden transport retry.

Answer, query expansion, memory, research skills and feedback use durable hooks.
Default off returns the original client; primary applies only to OpenCode Flash.
Skill output above 8192 pre-routes to OpenCode. CF primary debt stays unknown
even after fallback succeeds. Deployment and live validation remain separate.
"""

import asyncio
import time
from contextlib import aclosing
from dataclasses import replace

from .model_provider_policy import (
    FLASH_MODEL,
    GENNOVA_CANONICAL_ID,
    GENNOVA_MODEL,
    GENNOVA_PRICE_VERSION,
    GENNOVA_PROVIDER,
    choose_route,
)
from .provider_metering import AttemptSpec, DeliveryEvidence, ProviderFailure, ProviderReceipt


def route_client(settings, logical_config, original_client, primary_factory):
    """Off/nonmatching/over-budget routes allocate no new client or transport."""
    decision = choose_route(
        settings,
        base_url=logical_config.base_url,
        model=logical_config.model,
        max_output_tokens=logical_config.max_tokens,
    )
    return primary_factory() if decision.use_primary else original_client


async def metered_flash_stream(
    *,
    logical_id,
    deadline,
    primary,
    fallback,
    hooks,
    messages,
    max_output_tokens,
    cancel_event=None,
):
    """Clients implement stream(..., before_send, deadline, cancel_event).

    Fallback adapters must disable their legacy retry loop and preserve Go
    receipt validation. Callers own client lifetimes; each stream is closed here
    before any callback or switch, including on consumer cancellation/aclose.
    """
    if type(max_output_tokens) is not int or not 1 <= max_output_tokens <= 8192:
        raise ValueError("invalid_gennova_budget")
    first = AttemptSpec(
        logical_id,
        1,
        GENNOVA_PROVIDER,
        GENNOVA_MODEL,
        GENNOVA_CANONICAL_ID,
        GENNOVA_PRICE_VERSION,
        deadline,
    )
    second = replace(
        first,
        sequence=2,
        provider="opencode",
        model=FLASH_MODEL,
        canonical_id="opencode/" + FLASH_MODEL,
        price_version="opencode-go-list-cost-v1",
    )
    for attempt, client in ((first, primary), (second, fallback)):
        if getattr(client, "provider_identity", None) != (
            attempt.provider,
            attempt.model,
            attempt.canonical_id,
            attempt.price_version,
        ):
            raise ValueError("invalid_attempt_client_pair")
        if time.monotonic() >= deadline:
            raise ProviderFailure(DeliveryEvidence("provably_unsent", "deadline", "local"))
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError
        preparation = asyncio.create_task(hooks.prepare(attempt))
        try:
            handle = await asyncio.shield(preparation)
        except asyncio.CancelledError:
            handle = await preparation
            await _finalize(
                hooks.record_provably_unsent(
                    attempt, handle, DeliveryEvidence("provably_unsent", "cancelled", "local")
                )
            )
            raise
        admitted = terminal = visible = produced = False
        barrier_failed = False

        async def before_send():
            nonlocal admitted, barrier_failed
            if admitted or barrier_failed:
                raise ProviderFailure()
            if time.monotonic() >= deadline:
                barrier_failed = True
                raise ProviderFailure(DeliveryEvidence("provably_unsent", "deadline", "local"))
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError
            try:
                await hooks.send_barrier(attempt, handle)
                admitted = True
            except BaseException:
                barrier_failed = True
                raise

        failure = None
        failure_receipt = None
        completed = None
        try:
            async with asyncio.timeout_at(deadline):
                async with aclosing(
                    client.stream(
                        messages,
                        max_output_tokens=max_output_tokens,
                        before_send=before_send,
                        deadline=deadline,
                        cancel_event=cancel_event,
                    )
                ) as stream:
                    async for chunk in stream:
                        if not admitted or terminal:
                            raise ProviderFailure()
                        produced = True
                        if chunk.done:
                            if not isinstance(chunk.receipt, ProviderReceipt) or (
                                attempt.provider == GENNOVA_PROVIDER
                                and chunk.receipt.cost_nusd != 0
                            ):
                                raise ProviderFailure(DeliveryEvidence(reason="missing_usage"))
                            completed = chunk
                            break
                        visible |= bool(chunk.text)
                        yield chunk
                if completed is None:
                    raise ProviderFailure(DeliveryEvidence(reason="missing_usage"))
            settlement = asyncio.create_task(hooks.settle(attempt, handle, completed.receipt))
            try:
                await asyncio.shield(settlement)
            except asyncio.CancelledError:
                await settlement
                terminal = True
                raise
            terminal = True
            yield completed
            return
        except ProviderFailure as exc:
            failure = exc.evidence
            if isinstance(exc.receipt, ProviderReceipt):
                if attempt.provider != GENNOVA_PROVIDER or exc.receipt.cost_nusd == 0:
                    try:
                        await _finalize(hooks.settle(attempt, handle, exc.receipt))
                    except asyncio.CancelledError:
                        terminal = True
                        raise
                    terminal = True
                    failure_receipt = exc.receipt
            if produced:
                failure = DeliveryEvidence(phase="stream")
            if not admitted and failure.kind != "provably_unsent":
                barrier_failed = True
                failure = DeliveryEvidence("provably_unsent", "admission_denied", "local")
        except (asyncio.CancelledError, GeneratorExit):
            raise
        except Exception:
            # Even a callback failure is unknown after admission; never retry it.
            barrier_failed = True
            failure = DeliveryEvidence()
        finally:
            if not terminal:
                evidence = failure or DeliveryEvidence(reason="cancelled")
                if not admitted and evidence.kind != "provably_unsent":
                    evidence = DeliveryEvidence("provably_unsent", "admission_denied", "local")
                if evidence.kind == "provably_unsent":
                    await _finalize(hooks.record_provably_unsent(attempt, handle, evidence))
                elif evidence.kind == "confirmed_rejection":
                    await _finalize(hooks.record_confirmed_rejection(attempt, handle, evidence))
                else:
                    # CF records unknown; the old held amount is not refunded.
                    await _finalize(hooks.record_unknown(attempt, handle, evidence))
        if attempt.sequence == 2 or barrier_failed or visible or not failure.permits_fallback:
            raise ProviderFailure(failure, receipt=failure_receipt) from None


async def _finalize(operation):
    task = asyncio.create_task(operation)
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


class OpenCodeAttemptClient:
    provider_identity = (
        "opencode",
        FLASH_MODEL,
        "opencode/" + FLASH_MODEL,
        "opencode-go-list-cost-v1",
    )

    def __init__(self, client, *, json_mode=False):
        self.client, self.json_mode = client, json_mode

    async def stream(self, messages, *, before_send, deadline, cancel_event, **_):
        from .answer_llm import AnswerLLMError
        from .provider_metering import ProviderChunk

        try:
            async with aclosing(
                self.client.stream(
                    messages,
                    before_send=before_send,
                    cancel_event=cancel_event,
                    json_mode=self.json_mode,
                )
            ) as stream:
                async for chunk in stream:
                    receipt = None
                    if chunk.done:
                        receipt = ProviderReceipt(
                            chunk.input_tokens,
                            chunk.output_tokens,
                            chunk.cached_tokens,
                            chunk.cost_nusd,
                        )
                    yield ProviderChunk(
                        text=chunk.text,
                        done=chunk.done,
                        receipt=receipt,
                        finish_reason=chunk.finish_reason,
                    )
        except AnswerLLMError as exc:
            receipt = None
            if exc.usage is not None:
                try:
                    receipt = ProviderReceipt(
                        exc.usage.input_tokens,
                        exc.usage.output_tokens,
                        exc.usage.cached_tokens,
                        exc.usage.cost_nusd,
                    )
                except (AttributeError, ValueError, TypeError):
                    pass
            evidence = DeliveryEvidence()
            if receipt is None and exc.delivery_state == "not_sent":
                evidence = (
                    DeliveryEvidence("provably_unsent", "connect_failed", "connect_failed")
                    if exc.provably_unsent
                    else DeliveryEvidence("provably_unsent", "admission_denied", "local")
                )
            raise ProviderFailure(evidence, receipt=receipt) from None


class FlashRouteClient:
    """Logical config stays unchanged; only metered_stream can use the primary."""

    def __init__(self, original, settings):
        self.original, self.settings, self.config = original, settings, original.config

    def payload(self, *args, **kwargs):
        return self.original.payload(*args, **kwargs)

    def is_primary(self, messages):
        import json

        return choose_route(
            self.settings,
            base_url=self.config.base_url,
            model=self.config.model,
            max_output_tokens=self.config.max_tokens,
            input_tokens=len(json.dumps(self.payload(messages), ensure_ascii=False).encode())
            + 1024,
        ).use_primary

    def stream(self, *args, **kwargs):
        # Callers must explicitly opt into the metered interface after preparation.
        return self.original.stream(*args, **kwargs)

    async def complete(self, *args, **kwargs):
        return await self.original.complete(*args, **kwargs)

    async def aclose(self):
        await self.original.aclose()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.aclose()

    async def metered_stream(
        self, messages, *, hooks, logical_id, deadline, cancel_event=None, json_mode=False
    ):
        from .answer_llm import AnswerLLMError, AnswerLLMStreamChunk
        from .gennova_9470_client import Gennova9470Client

        primary = Gennova9470Client(self.settings.credential)
        try:
            async with aclosing(
                metered_flash_stream(
                    logical_id=logical_id,
                    deadline=deadline,
                    primary=primary,
                    fallback=OpenCodeAttemptClient(self.original, json_mode=json_mode),
                    hooks=hooks,
                    messages=messages,
                    max_output_tokens=self.config.max_tokens,
                    cancel_event=cancel_event,
                )
            ) as stream:
                async for chunk in stream:
                    usage = chunk.receipt
                    yield AnswerLLMStreamChunk(
                        text=chunk.text,
                        done=chunk.done,
                        finish_reason=chunk.finish_reason or ("stop" if chunk.done else None),
                        input_tokens=usage.input_tokens if usage else None,
                        output_tokens=usage.output_tokens if usage else None,
                        cached_tokens=usage.cached_tokens if usage else 0,
                        cost_nusd=usage.cost_nusd if usage else None,
                    )
        except ProviderFailure as exc:
            # Per-attempt hooks already own all receipts/refunds/unknown debt.
            receipt = exc.receipt
            usage = (
                AnswerLLMStreamChunk(
                    input_tokens=receipt.input_tokens,
                    output_tokens=receipt.output_tokens,
                    cached_tokens=receipt.cached_tokens,
                    cost_nusd=receipt.cost_nusd,
                )
                if receipt is not None
                else None
            )
            raise AnswerLLMError("provider_unavailable", retryable=False, usage=usage) from None
        finally:
            await primary.aclose()


def primary_route(client, messages):
    return isinstance(client, FlashRouteClient) and client.is_primary(messages)
