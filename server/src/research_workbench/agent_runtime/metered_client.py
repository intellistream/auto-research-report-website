"""Reserve, meter and reconcile SystemOne calls under the turn ledger."""

from __future__ import annotations

import asyncio

from ..retrieval.systemone_client import (
    ALLOWED_SYSTEMONE_ENDPOINTS,
    SystemOneError,
    validate_model,
)
from .ledger import integer
from .optional_classification import (
    BLOCKING_AGENT_CALL,
    OptionalClassifierConfig,
    record_failure,
    region_circuit_open,
)
from .retrieval_round import ReadFailure, current_read, retrieval_guard
from .sse import AgentRuntimeError


class MeteredSystemOneClient:
    """No retry after send intent; every provider invocation has one ledger identity."""

    def __init__(self, context, client):
        self.context, self.client = context, client
        self.model = client.model
        self.call_id = None
        self.classifier_probe = None

    async def check_availability(self):
        """Shared region circuit, also checked before DecisionRAG navigation."""
        service = self.context.runtime.service
        if await self.context.run_sync(
            lambda ctx: region_circuit_open(service.control_store, service.clock()), content=False
        ):
            raise SystemOneError("circuit_open")

    async def noul(self, *args, **kwargs):
        return await self._call("noul", *args, **kwargs)

    async def choice(self, *args, **kwargs):
        return await self._call("choice", *args, **kwargs)

    def checked_model(self):
        spec = validate_model(self.client.model)
        if self.client.model != self.model:
            raise SystemOneError("zdr_policy_violation")
        config = getattr(self.client, "config", None)
        if config is not None and (
            not config.strict_zdr
            or config.allow_non_zdr_models
            or config.endpoint not in ALLOWED_SYSTEMONE_ENDPOINTS
        ):
            raise SystemOneError("zdr_policy_violation")
        return spec

    async def _call(self, method, *args, **kwargs):
        context, service = self.context, self.context.runtime.service
        state = context.state
        await context.checkpoint()
        await self.check_availability()
        if current_read.get() is not None:
            from .answer_policy import check_accounting
            from .retrieval_round import can_assist
            from .turn_loop import LoopPolicy

            await context.run_sync(check_accounting, content=False)
            if not await can_assist(
                context,
                getattr(service, "turn_loop_policy", LoopPolicy()),
                getattr(context.runtime, "loop", None),
            ):
                raise ReadFailure("skipped")
        spec = self.checked_model()
        if kwargs.get("model", self.model) != self.model:
            raise SystemOneError("zdr_policy_violation")
        await context.run_sync(
            lambda ctx: ctx.runtime.service.verify_sources(ctx.state, ctx.state.source_ids),
            content=False,
        )

        def prepare(service, state):
            retrieval_guard(state)
            service.check_side_effects(state)
            turn = service.ledger.turn(state.turn_id)
            with service.control_store.connection() as db:
                unresolved = {
                    row[0]
                    for row in db.execute(
                        "SELECT c.call_id FROM wb_agent_calls c WHERE c.turn_id=? AND "
                        + BLOCKING_AGENT_CALL,
                        (state.turn_id,),
                    )
                }
            if unresolved - state.inflight_calls:
                raise SystemOneError("usage_unreconciled")
            state.call_index += 1
            token_bound = spec.input_limit
            cost_bound = spec.estimate_cost_nusd(token_bound)
            # Extend for every call; the initial turn reservation remains an
            # additional safety margin and is released at definitive settlement.
            if self.classifier_probe is None:
                service.ledger.extend_turn_reservation(
                    state.turn_id, additional_tokens=token_bound, additional_cost_nusd=cost_bound
                )
            prepare_call = (
                service.ledger.prepare_call
                if self.classifier_probe is None
                else service.ledger.prepare_classifier_call
            )
            optional = (
                {}
                if self.classifier_probe is None
                else dict(
                    probe=self.classifier_probe,
                    config=getattr(service, "classifier_config", OptionalClassifierConfig()),
                )
            )
            call = prepare_call(
                state.turn_id,
                state.call_index,
                site_tokens=token_bound,
                site_cost_nusd=cost_bound,
                model_id=spec.model_id,
                canonical_id=spec.canonical_id,
                price_version=turn["price_version"],
                **optional,
            )
            if not call["created"]:
                raise SystemOneError("usage_unreconciled")
            try:
                service.check_side_effects(state)
                validate_model(self.client.model)
                service.verify_sources(state, state.source_ids)
                retrieval_guard(state)
            except BaseException:
                service.ledger.mark_call_not_started(call["call_id"])
                raise
            service.ledger.mark_call_sent_unknown(call["call_id"])
            return call

        async with state.lock:
            from .context_work import context_work

            call = await context_work(
                service, state, prepare, publish=("call_index",), content=False
            )
            self.call_id = call["call_id"]
            state.inflight_calls.add(call["call_id"])

        async def settle(operation, *args, **kwargs):
            from functools import partial

            from ..blocking import drain_thread

            return await drain_thread(partial(operation, *args, **kwargs))

        received = False
        try:
            try:
                retrieval_guard(state)
            except (AgentRuntimeError, ReadFailure):
                await settle(service.ledger.mark_call_provably_unsent, call["call_id"])
                raise
            result = await getattr(self.client, method)(
                *args, **kwargs, cancel_event=state.cancel_event
            )
            received = True
            usage = result.usage
            input_tokens, output_tokens = integer(usage.input_tokens), integer(usage.output_tokens)
            cost = integer(usage.estimated_cost_nusd)
            # The published integer list price is authoritative, never allowance.
            if cost != spec.estimate_cost_nusd(input_tokens, output_tokens):
                raise SystemOneError("invalid_usage")
            completed = await settle(
                service.ledger.complete_call,
                call["call_id"],
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cached_tokens=integer(getattr(usage, "cached_tokens", 0)),
                cost_nusd=cost,
            )
        except (asyncio.CancelledError, AgentRuntimeError, ReadFailure):
            raise
        except SystemOneError as exc:
            if self.classifier_probe is None and exc.code == "region_restricted":
                await settle(
                    record_failure,
                    service.control_store,
                    service.clock(),
                    getattr(service, "classifier_config", OptionalClassifierConfig()),
                    exc,
                )
            # Decode/usage failures can occur after delivery. A default error
            # field cannot turn an ambiguous call into a zero-cost receipt.
            if (
                not received
                and exc.delivery_state == "not_sent"
                and exc.code
                not in {"invalid_response", "invalid_usage", "usage_unknown", "usage_unreconciled"}
            ):
                await settle(service.ledger.mark_call_provably_unsent, call["call_id"])
            raise
        except Exception:
            raise SystemOneError("provider_unavailable") from None
        finally:
            state.inflight_calls.discard(call["call_id"])
        # Usage may finish during the grace period. Record accounting immediately,
        # but do not start another side effect or emit content until reconnected.
        if state.terminal:
            await settle(service.finalize_completed_turn, state.owner_user_id, state.turn_id)
        else:
            await service.emit(
                state,
                "usage.recorded",
                dict(
                    usageId=completed["usage_identity"],
                    inputTokens=input_tokens,
                    outputTokens=output_tokens,
                    cachedTokens=completed["cached_tokens"],
                    tokens=input_tokens + output_tokens,
                    costNusd=cost,
                    currency="USD",
                    priceVersion=completed["price_version"],
                    state="settled",
                ),
            )
        return result
