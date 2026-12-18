"""Explicit, metered two-attempt protocol; no hidden transport retry.

Not wired to application callers in baton 1A. The legacy branch returns the
original client object, and the active protocol requires all durable hooks.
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
            raise ProviderFailure(failure) from None


async def _finalize(operation):
    task = asyncio.create_task(operation)
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
