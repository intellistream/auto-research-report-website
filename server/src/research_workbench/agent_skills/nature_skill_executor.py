"""Metered Nature stages over the existing OpenCode Go transport.

Each attempt reserves a content-free Track 2 turn, without adding fake chat
messages. Member/site reservations and authoritative Go receipts use the same
ledger primitives as ordinary answers. All database work stays in worker threads.
"""

import asyncio
import hashlib
import json
import os
import random
import re
from contextlib import suppress
from copy import copy
from dataclasses import replace
from time import monotonic
from uuid import uuid4

from fastapi import HTTPException

from ..agent_runtime.answer_llm import (
    ZDR_BASE_URLS,
    ZDR_MODELS,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
    build_configured_answer_client,
)
from ..agent_runtime.sse import AgentRuntimeError
from .claim_checks import extract, research_block
from .evidence_packet import (
    REQUEST_BYTES,
    checkpoint_route,
    context_fits,
    final_draft_route,
    frozen_spec,
    schedule,
    selected_route_context,
    stage_final_draft_route,
)
from .nature_skill_prompts import (
    METHOD_HEADINGS,
    build_prompt,
    normalize_output,
    split_overfull_slides,
)
from .output_verification import (
    LIMIT,
    complete_reading,
    merge_claim_diagnostics,
    merge_stage_issues,
    parse_research_citations,
    verify,
)
from .skill_charges import reservation_nusd
from .workflow_runner import BillingUnknownError, StageExecutionError, StageResult
from .workflow_specs import WORKFLOWS


async def _finish_cancelled_worker(task):
    # The transport and stage deadlines can both cancel the producer. A second
    # cancellation must not discard the result of a still-running ledger write.
    while not task.done():
        with suppress(asyncio.CancelledError):
            await asyncio.shield(task)
    return task.result()


def _planned_read(stage, plan):
    key = stage.stage.stageKey
    if stage.stage.turn or not re.search(r"_read_[1-9][0-9]*\Z", key):
        return False
    stages = schedule(WORKFLOWS[stage.skillKey], plan["extra"], legacy="requestBytes" not in plan)
    return any(spec.stageKey == key for spec in stages[1:-1])


def _empty_read_failure(planned_read, body, diagnostic):
    # Preserve the provider failure in codes and issues. Never override
    # billing reconciliation or a transport limit.
    if (
        planned_read
        and not body.strip()
        and diagnostic.get("recovery")
        and diagnostic["finish"] in {"output_length", "provider_error"}
    ):
        diagnostic.update(finish="empty_output", nextAction="retry")
        diagnostic["codes"].append(dict(code="empty_output", count=1))
        diagnostic["flagged"] += 1


def _method_decision(appendix, claims, cited, warnings, details):
    """Only project an explicit choice and facts cited in this authorized packet."""
    value = appendix.get("methodDecision")
    decision = value if isinstance(value, str) and value in METHOD_HEADINGS else None
    if decision is None:
        warnings.append("method_decision_missing")
    else:
        details["methodDecision"] = decision
    # A located citation alone, a hypothesis or an uncited fact is not support.
    facts = [c for c in claims if c["role"] == "fact"]
    details["supported"] = sum(
        c["status"] == "supported" and cited.issuperset(c["spanIds"]) for c in facts
    )
    proposed = appendix.get("claims")
    if decision == "insufficient":
        warnings.append("method_insufficient")
    elif (
        not facts
        or details["supported"] != len(facts)
        or not isinstance(proposed, list)
        or len(proposed) != len(claims)
    ):
        warnings.append("method_evidence_missing")
    if decision in ("existing", "insufficient") and appendix.get("budget") is not None:
        warnings.append("method_budget_conflict")
    return decision


class NatureSkillExecutor:
    billable = True
    manages_admission = True

    def __init__(
        self,
        store,
        config,
        *,
        client_factory=OpenAICompatibleAnswerLLMClient,
        gennova_9470=None,
        final_draft_model="",
        output_tokens=None,
    ):
        final_draft_route(config, final_draft_model, outputs=output_tokens)
        self.verification = os.getenv("WORKBENCH_STAGE_VERIFICATION") == "1"
        store.paper_window = config.context_window_tokens
        store.paper_request_bytes = getattr(config, "max_request_bytes", REQUEST_BYTES)
        self.store, self.config, self.client_factory = store, config, client_factory
        self.gennova_9470 = gennova_9470
        store.packet_config, store.final_draft_model = config, final_draft_model
        store.nature_skill_output_tokens = output_tokens

    def _prepare(self, stage, encoded, config, physical=None, selected=None):
        store, ledger = self.store, self.store.ledger
        with selected_route_context(stage, selected):
            session = store.model_context(stage.identity, stage.lease, stage.stage, stage.attempt)
        key = store.model_call_key(
            stage.identity.owner,
            stage.runId,
            stage.workflowVersion,
            stage.stage.stageKey,
            stage.attempt,
        )
        turn = "nature-skill:" + key
        tokens = len(encoded) + 1024 + config.max_tokens
        cost = reservation_nusd(config, tokens)
        ledger.control_call(
            store.control.reserve_agent_turn,
            stage.identity.owner,
            session,
            turn_id=turn,
            idempotency_digest=key,
            request_digest=hashlib.sha256(encoded).hexdigest(),
            authz_version=stage.identity.epoch,
            reserved_tokens=tokens,
            reserved_cost_nusd=cost,
            price_version="opencode-go-list-cost-v1",
        )
        if physical is None:
            return self._physical(turn, 1, config, tokens, cost)
        return self._physical(turn, 1, config, tokens, cost, physical)

    def _physical(self, turn, index, config, tokens, cost, physical=None):
        store, ledger = self.store, self.store.ledger
        try:
            if physical is not None:
                call = ledger.prepare_provider_attempt(
                    turn,
                    index,
                    physical,
                    site_tokens=tokens,
                    site_cost_nusd=cost,
                    reserve_member=index > 1,
                )
                if not call["created"]:
                    raise BillingUnknownError()
                return call | dict(verification=self.verification, gennova_logical=True)
            call = ledger.prepare_call(
                turn,
                index,
                provider="opencode",
                model_id=config.model,
                canonical_id="moonshotai/kimi-k2.5"
                if config.model == "kimi-k2.5"
                else "opencode/" + config.model,
                site_tokens=tokens,
                site_cost_nusd=cost,
            )
        except Exception:
            # No HTTP is possible before this method returns. Release only this
            # attempt's still-unstarted reservation; never an earlier paid call.
            if index == 1:
                ledger.control_call(store.control.release_unstarted_turn, turn)
            raise
        if not call["created"]:
            raise BillingUnknownError()
        return call | {"verification": self.verification}

    def _settle(self, stage, call, receipt, *, not_sent, previous_receipts=()):
        ledger = self.store.ledger
        cost = None
        if call is not None:
            known = receipt is not None and all(
                getattr(receipt, name, None) is not None
                for name in ("input_tokens", "output_tokens", "cost_nusd")
            )
            if known:
                ledger.complete_call(
                    call["call_id"],
                    input_tokens=receipt.input_tokens,
                    output_tokens=receipt.output_tokens,
                    cached_tokens=receipt.cached_tokens,
                    cost_nusd=receipt.cost_nusd,
                )
                cost = receipt.cost_nusd
            elif not_sent:
                ledger.mark_call_provably_unsent(call["call_id"], finish_nature=True)
                cost = 0
            if call.get("gennova_logical"):
                with self.store.control.connection() as db:
                    rows = db.execute(
                        "SELECT state,cost_nusd FROM wb_agent_calls WHERE turn_id=?",
                        (call["turn_id"],),
                    ).fetchall()
                cost = (
                    sum(row[1] for row in rows)
                    if all(row[0] in {"completed", "not_started"} for row in rows)
                    else None
                )
                not_sent = all(row[0] == "not_started" for row in rows)
                if not_sent:
                    with self.store.control.transaction() as db:
                        self.store.control.release_unsent_nature(db, call["call_id"])
            ledger.settle_turn_if_reconciled(call["turn_id"])
            # The HTTP producer is now closed. Release concurrency only; unknown
            # member/site financial reservations remain fully held for audit.
            with self.store.control.transaction() as db:
                db.execute(
                    "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,'true')",
                    ("agent_execution_finished:" + call["turn_id"],),
                )
        elif not_sent:
            cost = 0
        try:
            self.store.record_model_billing(
                stage.identity,
                stage.lease,
                stage.stage,
                stage.attempt,
                cost=cost,
                not_sent=not_sent and cost == 0,
                previous_receipts=previous_receipts,
            )
        except Exception:
            # The control transaction committed. finish_stage rechecks its totals
            # under the fence and persists the output and private charge together.
            if not self.verification or not_sent or cost is None:
                raise
        return cost

    async def __call__(self, stage):
        if stage.workflowVersion == "research-v2" and not self.verification:
            executor = copy(self)
            executor.verification = True
            return await executor(stage)
        start = monotonic()
        try:
            return await self._execute(stage, start)
        except (BillingUnknownError, StageExecutionError) as exc:
            if not self.verification or getattr(exc, "verification", None):
                raise
            unknown = isinstance(exc, BillingUnknownError) or exc.billing_unknown
            code = "billing_unknown" if unknown else exc.code
            _, diag = verify(stage, "", (), finish=code, elapsed=int((monotonic() - start) * 1000))
            raise StageExecutionError(
                code,
                billing_unknown=unknown,
                cost_units=getattr(exc, "cost_units", None),
                verification=diag,
            ) from None

    async def _execute(self, stage, start):
        call, receipt, sent, send_error = None, None, False, None
        previous_receipts = ()
        if self.config.base_url not in ZDR_BASE_URLS or self.config.model not in ZDR_MODELS:
            raise StageExecutionError("stage_admission_denied", cost_units=0)
        require_reading = planned_read = False
        route = selected = None
        if stage.workflowVersion == "research-v2":

            def frozen():
                with self.store.fenced(stage.identity, stage.lease) as values:
                    if not values:
                        raise StageExecutionError("source_revoked", cost_units=0)
                    plan = json.loads(values[2]["checkpoint_json"])["paper"]
                    _, selection = checkpoint_route(
                        self.store,
                        values[0],
                        values[2],
                        values[3],
                        config=self.config,
                        spec=stage.stage,
                    )
                    spec = frozen_spec(
                        stage.stage,
                        plan,
                        limits=getattr(self.store, "nature_skill_output_tokens", None),
                    )
                    return (
                        replace(
                            stage,
                            stage=spec,
                            reportContractVersion=plan.get("reportContractVersion"),
                        ),
                        "requestBytes" in plan,
                        _planned_read(stage, plan),
                        stage_final_draft_route(self.store, plan, spec, config=self.config),
                        selection,
                    )

            try:
                stage, new_plan, planned_read, route, selected = await asyncio.to_thread(frozen)
            except HTTPException:
                raise StageExecutionError("stage_admission_denied", cost_units=0) from None
            require_reading = (
                new_plan and stage.stage.stageKey == "causal_chain_reading" and not stage.stage.turn
            )
        # Select the logical route before prompt/request construction. The
        # existing factory cannot wrap Kimi in the Flash/9470 failover adapter.
        logical_config = (
            replace(
                self.config,
                model=route["model"],
                strict_zdr=True,
                context_window_tokens=route["window"],
                max_request_bytes=route["requestBytes"],
            )
            if route
            else self.config
        )
        context = build_prompt(stage)
        remaining = (stage.deadline - monotonic()) if stage.deadline else stage.stage.timeoutSeconds
        if remaining <= 0:
            raise StageExecutionError("stage_timeout", partial=True, cost_units=0)
        # Keep all credential, endpoint and strict-ZDR choices unchanged. Allow
        # time for ledger/output persistence inside the runner's absolute budget.
        config = replace(
            logical_config,
            timeout_s=remaining * 0.94,
            max_tokens=stage.stage.max_output_tokens,
            accept_json_completion=True,
        )
        client = build_configured_answer_client(
            config, self.gennova_9470, client_factory=self.client_factory
        )
        from ..agent_runtime.flash_failover import primary_route
        from ..agent_runtime.model_provider_policy import (
            GENNOVA_CANONICAL_ID,
            GENNOVA_MODEL,
            GENNOVA_PRICE_VERSION,
            GENNOVA_PROVIDER,
        )
        from ..agent_runtime.provider_metering import AttemptSpec, LedgerMeteringHooks

        routed = primary_route(client, context.messages)
        failover_mode = (
            self.gennova_9470 is not None
            and self.gennova_9470.mode == "primary"
            and config.model == "deepseek-v4.1-flash"
            and config.base_url in ZDR_BASE_URLS
        )
        physical = (
            AttemptSpec(
                uuid4().hex,
                1,
                GENNOVA_PROVIDER,
                GENNOVA_MODEL,
                GENNOVA_CANONICAL_ID,
                GENNOVA_PRICE_VERSION,
                min(stage.deadline or float("inf"), monotonic() + config.timeout_s),
            )
            if routed
            else None
        )
        truncated = False
        pieces, chars = [], 0
        network = 1
        digest = None

        async def worker(operation, *args):
            task = asyncio.create_task(asyncio.to_thread(operation, *args))
            try:
                return await asyncio.shield(task)
            except asyncio.CancelledError:
                await _finish_cancelled_worker(task)
                raise

        async def prepare(attempt=None):
            nonlocal call, send_error, sent, digest, network
            if attempt is not None:
                network = attempt.sequence
            encoded = json.dumps(
                client.payload(context.messages), ensure_ascii=False, separators=(",", ":")
            ).encode()
            if len(encoded) > config.max_request_bytes:
                raise AnswerLLMError("invalid_request", delivery_state="not_sent")
            if (
                not context_fits(context.messages, config.max_tokens, config.context_window_tokens)
                if stage.workflowVersion == "research-v2"
                else len(encoded) + config.max_tokens + 1024 > config.context_window_tokens
            ):
                raise AnswerLLMError("invalid_request", delivery_state="not_sent")
            # Shield the short, synchronous reservation: if cancelled while its
            # thread is running, obtain its identity before releasing it below.
            if network == 1:
                digest = hashlib.sha256(encoded).digest()
                prepare_call = asyncio.to_thread(
                    self._prepare,
                    stage,
                    encoded,
                    config,
                    *(
                        (attempt, selected)
                        if selected is not None
                        else (attempt,)
                        if attempt is not None
                        else ()
                    ),
                )
            else:
                if digest != hashlib.sha256(encoded).digest():
                    raise AnswerLLMError("invalid_request", delivery_state="not_sent")
                tokens = len(encoded) + 1024 + config.max_tokens
                prepare_call = asyncio.to_thread(
                    self._physical,
                    call["turn_id"],
                    network,
                    config,
                    tokens,
                    reservation_nusd(config, tokens),
                    *((attempt,) if attempt is not None else ()),
                )
            task = asyncio.create_task(prepare_call)
            try:
                call = await asyncio.shield(task)
            except asyncio.CancelledError:
                call = await _finish_cancelled_worker(task)
                raise
            except Exception as error:
                send_error = error
                raise
            call["selected_route_identity"] = selected
            if attempt is not None:
                return call
            await admission()

        async def admission():
            nonlocal send_error, sent
            try:
                if stage.workflowVersion == "research-v2" or stage.judgments:

                    def check_selection():
                        from .judgment_context import require_current

                        with self.store.fenced(stage.identity, stage.lease) as values:
                            if not values:
                                raise StageExecutionError("source_revoked", cost_units=0)
                            manifest = values[3]
                            if stage.judgments or getattr(manifest, "judgmentRefs", ()):
                                require_current(manifest)
                                if stage.judgments != manifest._judgments:
                                    raise StageExecutionError("judgment_changed", cost_units=0)
                            if stage.workflowVersion != "research-v2":
                                return
                            if stage.skillKey == "method_design":
                                from .paper_dossier import require_method_parents

                                require_method_parents(
                                    self.store,
                                    values[0],
                                    values[2],
                                    json.loads(values[2]["checkpoint_json"]),
                                )
                            _, current = checkpoint_route(
                                self.store,
                                values[0],
                                values[2],
                                values[3],
                                config=self.config,
                                spec=stage.stage,
                            )
                            if current != selected:
                                raise StageExecutionError("stage_admission_denied", cost_units=0)

                    await worker(check_selection)
                await worker(self.store.ledger.mark_call_sent_unknown, call["call_id"])

                def admit():
                    nonlocal previous_receipts
                    previous_receipts = self.store.admit_model_request(
                        stage.identity,
                        stage.lease,
                        stage.stage,
                        stage.attempt,
                        call,
                        context.materials,
                        *((stage.judgments,) if stage.judgments else ()),
                    )

                await worker(admit)
                if stage.workflowVersion == "research-v2" or stage.judgments:
                    await worker(check_selection)
                if stage.deadline and monotonic() >= stage.deadline:
                    raise TimeoutError
                sent = True
            except Exception as error:
                send_error = error
                raise

        cost = None

        def settle(*, not_sent):
            try:
                return self._settle(
                    stage, call, receipt, not_sent=not_sent, previous_receipts=previous_receipts
                )
            except Exception:
                if not self.verification or not_sent or call is None:
                    raise
                # An interrupted control writer cannot establish payment.
                return None

        try:
            while True:
                try:
                    async with client:
                        if routed:

                            async def barrier(attempt, handle):
                                await admission()

                            class StageHooks(LedgerMeteringHooks):
                                async def record_provably_unsent(hooks, attempt, handle, evidence):
                                    await super().record_provably_unsent(attempt, handle, evidence)
                                    await restore_receipts()

                                async def record_confirmed_rejection(
                                    hooks, attempt, handle, evidence
                                ):
                                    await super().record_confirmed_rejection(
                                        attempt, handle, evidence
                                    )
                                    await restore_receipts()

                            async def restore_receipts():
                                await worker(
                                    lambda: self.store.record_model_billing(
                                        stage.identity,
                                        stage.lease,
                                        stage.stage,
                                        stage.attempt,
                                        cost=0,
                                        not_sent=True,
                                        previous_receipts=previous_receipts,
                                        interim=True,
                                    )
                                )

                            async def run_ledger(operation, *args, **kwargs):
                                return await worker(lambda: operation(*args, **kwargs))

                            stream = client.metered_stream(
                                context.messages,
                                hooks=StageHooks(self.store.ledger, prepare, barrier, run_ledger),
                                logical_id=physical.logical_id,
                                deadline=physical.deadline,
                            )
                        else:
                            stream = client.stream(
                                context.messages, before_send=prepare, call_id=None, turn_id=None
                            )
                        try:
                            async for chunk in stream:
                                truncated |= getattr(chunk, "finish_reason", None) == "length"
                                if chunk.done:
                                    receipt = chunk
                                if chunk.text and chars < LIMIT:
                                    pieces.append(chunk.text[: LIMIT - chars])
                                chars += len(chunk.text)
                        finally:
                            await stream.aclose()
                    break
                except AnswerLLMError as exc:
                    if not (
                        self.verification
                        and not failover_mode
                        and sent
                        and network == 1
                        and exc.provably_unsent
                        and not chars
                        and not receipt
                        and not any(
                            getattr(exc.usage, key, None) is not None
                            for key in ("input_tokens", "output_tokens", "cost_nusd")
                        )
                        and (not stage.deadline or stage.deadline - monotonic() > 0.5)
                    ):
                        raise
                    # Producer closed. Release the site intent, retain the same member
                    # reservation across backoff. Recheck all gates in prepare/admit.
                    sent = False
                    await worker(self.store.ledger.mark_call_provably_unsent, call["call_id"])
                    await worker(
                        lambda: self.store.record_model_billing(
                            stage.identity,
                            stage.lease,
                            stage.stage,
                            stage.attempt,
                            cost=0,
                            not_sent=True,
                            previous_receipts=previous_receipts,
                            interim=True,
                        )
                    )
                    await asyncio.sleep(0.3 + random.uniform(0, 0.05))
                    if stage.deadline and monotonic() >= stage.deadline:
                        raise
                    network = 2
                    client = self.client_factory(config)
        except asyncio.CancelledError:
            await client.aclose()
            await asyncio.to_thread(settle, not_sent=not sent)
            raise
        except AnswerLLMError as error:
            receipt = error.usage or receipt
            # Before the callback returns there cannot be an HTTP dispatch.
            # The shared transport's generic deadline category is conservative;
            # this adapter also knows whether its own admission ever finished.
            not_sent = (
                not sent
                or (
                    error.delivery_state == "not_sent"
                    and not chars
                    and not any(
                        getattr(receipt, key, None) is not None
                        for key in ("input_tokens", "output_tokens", "cost_nusd")
                    )
                )
            ) and not isinstance(send_error, BillingUnknownError)
            cost = await asyncio.to_thread(settle, not_sent=not_sent)
            if self.verification and not send_error:
                code = (
                    "billing_unknown"
                    if cost is None
                    else "output_length"
                    if truncated or getattr(receipt, "finish_reason", None) == "length"
                    else "transport_limit"
                    if error.code == "response_too_large"
                    else "provider_error"
                )
                draft, diag = verify(
                    stage,
                    "".join(pieces),
                    context.materials,
                    finish=code,
                    chars=chars,
                    elapsed=int((monotonic() - start) * 1000),
                )
                _empty_read_failure(planned_read, draft, diag)
                raise StageExecutionError(
                    diag["finish"],
                    cost_units=cost,
                    billing_unknown=cost is None,
                    verification=diag,
                    draft=draft,
                ) from None
            if truncated or getattr(receipt, "finish_reason", None) == "length":
                raise StageExecutionError(
                    "stage_output_truncated", cost_units=cost, billing_unknown=cost is None
                ) from None
            if cost is None:
                if error.code == "timeout":
                    raise StageExecutionError(
                        "stage_timeout", partial=True, billing_unknown=True
                    ) from None
                raise BillingUnknownError() from None
            # A replacement may commit between resume and transport admission.
            # Only expose the parent failure after settling the unsent request.
            if (
                not_sent
                and stage.skillKey == "method_design"
                and isinstance(send_error, HTTPException)
                and send_error.status_code == 409
                and isinstance(send_error.detail, dict)
                and send_error.detail.get("code") == "draft_not_accepted"
            ):
                raise StageExecutionError("draft_not_accepted", cost_units=cost) from None
            code = (
                "stage_timeout"
                if error.code == "timeout"
                else (
                    "quota_exceeded"
                    if isinstance(send_error, AgentRuntimeError)
                    and send_error.code in {"quota_exceeded", "site_budget_exhausted"}
                    else "stage_admission_denied"
                    if send_error
                    else "stage_execution_failed"
                )
            )
            raise StageExecutionError(
                code, partial=code == "stage_timeout", cost_units=cost
            ) from None
        except Exception:
            await client.aclose()
            await asyncio.to_thread(settle, not_sent=not sent)
            raise
        else:
            cost = await worker(lambda: settle(not_sent=False))
        if self.verification:
            raw = "".join(pieces)
            finish = (
                "billing_unknown"
                if cost is None
                else "transport_limit"
                if chars > LIMIT
                else "output_length"
                if truncated
                else "empty_output"
                if not raw.strip()
                else "provider_error"
                if getattr(receipt, "finish_reason", None) not in {None, "stop"}
                else "stop"
            )
            claims = []
            cited = set()
            warnings = []
            claim_diagnostic = {}
            recovery = None
            citations = None
            reading_issues = []
            method = stage.skillKey == "method_design" and not getattr(stage.stage, "turn", "")
            decision = None
            if stage.workflowVersion == "research-v2" and finish == "stop":
                spans = {s["sid"]: s for s in context.materials}
                block = research_block(raw, reading_spans=spans if require_reading else None)
                original_body, appendix, _, recovery = block
                raw, claims = extract(
                    raw,
                    spans,
                    stage.skillKey,
                    stage.stage.order,
                    len({s["sourceKey"] for s in spans.values()}) == 1,
                    warnings,
                    parsed_block=block,
                    allow_supplement=planned_read
                    and getattr(receipt, "finish_reason", None) == "stop",
                    verification=claim_diagnostic,
                    require_budget=not method
                    or (
                        stage.stage.stageKey == "minimal_experiment_plan"
                        and appendix.get("methodDecision") == "plan"
                    ),
                )
                if recovery and recovery["retryRequired"] and (raw.strip() or not planned_read):
                    finish = "stage_output_invalid"
                elif not raw.strip():
                    finish = "empty_output"
                elif recovery and not original_body.strip():
                    recovery["bodySource"] = "verified_research_appendix"

                if (
                    finish == "stop"
                    and stage.skillKey == "paper_reading"
                    and stage.stage.stageKey == "ppt_outline_synthesis"
                    and not getattr(stage.stage, "turn", "")
                ):
                    raw = split_overfull_slides(raw, LIMIT)
                citations = parse_research_citations(raw, spans, materials=context.materials)
                raw = citations.markdown
                cited.update(citations.cited)
                if method and stage.stage.stageKey == "minimal_experiment_plan":
                    decision = _method_decision(appendix, claims, cited, warnings, claim_diagnostic)
                if (
                    require_reading
                    and finish == "stop"
                    and not complete_reading(
                        raw,
                        spans,
                        citations=citations,
                        report_contract_version=stage.reportContractVersion,
                        issues=reading_issues,
                    )
                ):
                    finish = "stage_output_invalid"
            markdown, diag = verify(
                stage,
                raw if raw.strip() else "",
                context.materials,
                finish=finish,
                elapsed=int((monotonic() - start) * 1000),
                chars=chars,
                citations=citations,
                method_decision=decision,
            )
            _empty_read_failure(planned_read, markdown, diag)
            if (
                diag["finish"] == "stop"
                and stage.stage.stageKey == "ppt_outline_synthesis"
                and any(
                    item["code"] in {"ppt_pages_invalid", "ppt_points_invalid"}
                    for item in diag["codes"]
                )
            ):
                diag.update(finish="stage_output_invalid", nextAction="retry")
            synthesized = recovery and recovery.get("bodySource") == "verified_research_appendix"
            if (
                (require_reading or synthesized)
                and diag["finish"] == "stop"
                and not diag["located"]
            ):
                diag.update(finish="stage_output_invalid", nextAction="retry")
            # Share verify's bounded, per-code representative retention policy.
            merge_claim_diagnostics(diag, warnings, claim_diagnostic)
            if reading_issues:
                merge_stage_issues(diag, reading_issues)
            if method and diag["finish"] == "stop":
                # A structurally complete design still needs scientific review.
                diag["nextAction"] = "review"
            if recovery:
                diag["recovery"] = recovery
            if diag["finish"] != "stop":
                raise StageExecutionError(
                    diag["finish"],
                    cost_units=cost,
                    billing_unknown=cost is None,
                    verification=diag,
                    draft=markdown,
                )
            return StageResult(
                stage.stage.requiredOutputKind,
                markdown,
                cost,
                diag,
                tuple(claims),
                tuple(sorted(cited)),
            )
        if truncated:
            raise StageExecutionError(
                "stage_output_truncated", cost_units=cost, billing_unknown=cost is None
            )
        if cost is None:
            raise BillingUnknownError()
        markdown = (
            None
            if chars > LIMIT
            else normalize_output(stage, "".join(pieces), materials=context.materials)
        )
        if markdown is None:
            raise StageExecutionError("stage_output_invalid", cost_units=cost)
        return StageResult(stage.stage.requiredOutputKind, markdown, cost)
