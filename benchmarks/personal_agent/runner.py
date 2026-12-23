"""Task execution through the real product APIs for L1 and L2."""

from __future__ import annotations

import json
import shutil
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from .client import ApiError, PaClient
from .dataset import (
    DatasetError,
    SKILL_TYPES,
    dataset_fingerprint,
    load_rubrics,
    load_source_manifest,
    select_tasks,
    validate_bank,
)
from .harness import IsolatedWorkbench, start_isolated_workbench
from .materials import MaterialError, SourceSnapshotter, prepare_l1_materials
from .report import render_report
from .runs import RunStore, create_run_dir, now_iso, write_json
from .scoring import JudgeConfig, JudgeError, build_summary, deliverable_from_execution, judge_config_status, score_rubric, score_task
from .version import REPO_ROOT, SERVER_SRC, preflight_l2, runtime_fingerprint

SKILL_STAGE_COUNT = {
    "paper_reading": 3,
    "problem_definition": 3,
    "method_design": 2,
    "review_diagnosis": 2,
}


class TaskBlocked(RuntimeError):
    def __init__(self, reason: str, *, status: str = "blocked", detail: str = ""):
        self.reason = reason
        self.status = status
        self.detail = detail
        super().__init__(reason)


def _default_run_id(layer: str) -> str:
    return f"{layer.lower()}-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}"


def _assert_resume_selection(manifest: dict[str, Any], *, suite: str, split: str, selected: list[dict[str, Any]]) -> None:
    recorded = [item.get("taskId") for item in manifest.get("selection", [])]
    requested = [task["task_id"] for task in selected]
    if (
        manifest.get("suite") != suite
        or manifest.get("split") != split
        or len(recorded) != len(requested)
        or set(recorded) != set(requested)
    ):
        raise ValueError(
            "resume selection mismatch: suite/split/ids must match the original manifest; "
            "use a new run-id or the same selection"
        )


def _find_card(value: Any) -> dict[str, Any] | None:
    if isinstance(value, dict):
        if isinstance(value.get("callId"), str) and isinstance(value.get("confirmationHash"), str):
            return value
        for item in value.values():
            found = _find_card(item)
            if found is not None:
                return found
    elif isinstance(value, list):
        for item in value:
            found = _find_card(item)
            if found is not None:
                return found
    return None


def _material_key(material: Any) -> str:
    if getattr(material, "source_id", None):
        return "source:" + material.source_id
    if getattr(material, "fixture_path", None):
        return "fixture:" + material.fixture_path
    return "file:" + material.filename


def _upload_material(client: PaClient, *, study_id: str, session_id: str, material: Any, task_id: str, turn_index: int, counter: int) -> dict[str, Any]:
    filename = f"{task_id}-t{turn_index}-{counter}-{material.filename}"
    file = client.upload_file(study_id=study_id, filename=filename, content=material.content, mime=material.mime)
    file_id = file["fileId"]
    ready = client.wait_file_ready(file_id, study_id=study_id, timeout_s=90.0)
    segments = client.file_segments(file_id, session_id=session_id, parse_version=ready["parseVersion"])
    return {
        "fileId": file_id,
        "parseVersion": ready["parseVersion"],
        "filename": filename,
        "originalName": material.filename,
        "bytes": len(material.content),
        "sha256": material.as_dict()["sha256"],
        "kind": material.kind,
        "sourceId": material.source_id,
        "fixturePath": material.fixture_path,
        "segments": len(segments),
        "receipt": material.receipt,
    }


def execute_task(
    *,
    task: dict[str, Any],
    rubric: dict[str, Any],
    dataset_root: Path,
    client: PaClient,
    layer: str,
    timeout_s: float = 120.0,
    deep_research_timeout_s: float = 600.0,
    source_snapshotter: SourceSnapshotter | None = None,
    engine_configured: bool | None = None,
    project_namespace: str | None = None,
) -> dict[str, Any]:
    """Execute one task against a started isolated workbench.

    Returns an execution record consumed by :func:`scoring.score_task`.
    """
    started = time.monotonic()
    task_id = task["task_id"]
    sources = load_source_manifest(dataset_root)
    projects: dict[str, str] = {}
    sessions: dict[str, str] = {}
    material_refs: dict[str, dict[str, Any]] = {}
    attached_sources: list[str] = []
    attached_fixtures: list[str] = []
    turns_out: list[dict[str, Any]] = []
    protocol_checks: list[dict[str, Any]] = []
    failure_reasons: list[str] = []
    blocked = False
    blocked_status = "blocked"
    raw_files: dict[str, str | bytes] = {}
    first_content_times: list[float] = []
    total_tool_calls = 0
    upload_counter = 0
    task_started_at = time.time()

    def get_project(label: str) -> str:
        if label not in projects:
            name = f"{project_namespace or task_id} · {label}"
            study = client.create_study(name)
            projects[label] = study["id"]
        return projects[label]

    def get_session(label: str, project_id: str) -> str:
        if label not in sessions:
            session = client.create_session(project_id, title=f"{task_id} · {label}")
            sessions[label] = session["sessionId"]
        return sessions[label]

    try:
        for turn in task.get("turns", []):
            index = turn["index"]
            mode = turn["mode"]
            text = turn["text"]
            project_label = turn.get("project_label") or "__default__"
            session_label = turn.get("session_label") or "__default__"
            project_id = get_project(project_label)
            session_id = get_session(session_label, project_id)
            turn_record: dict[str, Any] = {
                "index": index,
                "mode": mode,
                "sessionId": session_id,
                "projectId": project_id,
                "sessionLabel": turn.get("session_label"),
                "projectLabel": turn.get("project_label"),
                "state": "failed",
                "answer": "",
                "artifacts": [],
            }
            turn_started = time.monotonic()

            if mode not in SKILL_TYPES and mode not in {"chat", "deep_research"}:
                reason = f"unsupported_turn_mode:{mode}"
                failure_reasons.append(reason)
                turn_record.update(state="blocked", error=reason, totalMs=0.0)
                turns_out.append(turn_record)
                blocked = True
                blocked_status = "blocked"
                break

            if mode in SKILL_TYPES:
                # Prepare and upload materials for this turn.
                attached_materials: list[Any] = []
                selected_materials: list[Any] = []
                if layer == "L1":
                    attached_materials, selected_materials = prepare_l1_materials(dataset_root, task, turn, sources)
                else:
                    if source_snapshotter is None:
                        raise TaskBlocked("source_snapshotter_missing")
                    attached_materials, selected_materials = source_snapshotter.prepare_turn(
                        dataset_root,
                        turn,
                        attached_sources=set(attached_sources),
                    )
                turn_material_info: list[dict[str, Any]] = []
                for material in attached_materials:
                    upload_counter += 1
                    info = _upload_material(
                        client,
                        study_id=project_id,
                        session_id=session_id,
                        material=material,
                        task_id=task_id,
                        turn_index=index,
                        counter=upload_counter,
                    )
                    material_refs[_material_key(material)] = info
                    turn_material_info.append(info)
                    if info.get("sourceId") and info["sourceId"] not in attached_sources:
                        attached_sources.append(info["sourceId"])
                    if info.get("fixturePath") and info["fixturePath"] not in attached_fixtures:
                        attached_fixtures.append(info["fixturePath"])
                selected_refs: list[dict[str, Any]] = []
                for material in selected_materials:
                    key = _material_key(material)
                    info = material_refs.get(key)
                    if info is None:
                        upload_counter += 1
                        info = _upload_material(
                            client,
                            study_id=project_id,
                            session_id=session_id,
                            material=material,
                            task_id=task_id,
                            turn_index=index,
                            counter=upload_counter,
                        )
                        material_refs[key] = info
                        turn_material_info.append(info)
                        if info.get("sourceId") and info["sourceId"] not in attached_sources:
                            attached_sources.append(info["sourceId"])
                        if info.get("fixturePath") and info["fixturePath"] not in attached_fixtures:
                            attached_fixtures.append(info["fixturePath"])
                    selected_refs.append(info)
                unique_refs: list[dict[str, Any]] = []
                seen_file_ids: set[str] = set()
                for ref in selected_refs:
                    if ref["fileId"] not in seen_file_ids:
                        unique_refs.append(ref)
                        seen_file_ids.add(ref["fileId"])
                selected_refs = unique_refs
                if not selected_refs:
                    raise TaskBlocked("no_readable_material")
                preview_files = [
                    {"fileId": ref["fileId"], "parseVersion": ref["parseVersion"], "pages": []}
                    for ref in selected_refs
                ]
                try:
                    preview = client.preview_materials(
                        session_id,
                        project_id=project_id,
                        query=text,
                        files=preview_files,
                    )
                except ApiError as exc:
                    turn_record.update(state="failed", error=f"preview:{exc.status}:{exc.code}")
                    failure_reasons.append(f"preview_failed:{exc.code}")
                    turns_out.append(turn_record)
                    continue
                manifest_id = preview["manifestId"]
                run_started = time.monotonic()
                try:
                    run = client.confirm_and_start(
                        session_id,
                        manifest_id,
                        preview,
                        skill_key=mode,
                        workflow_version="v1",
                    )
                except ApiError as exc:
                    turn_record.update(state="failed", error=f"confirm_start:{exc.status}:{exc.code}", preview=preview)
                    failure_reasons.append(f"confirm_start_failed:{exc.code}")
                    turns_out.append(turn_record)
                    continue
                run_id = run["id"]
                run_state = run.get("state", "queued")
                first_artifact_at: float | None = None
                deadline = time.monotonic() + timeout_s
                last_run = run
                while run_state not in {"completed", "failed", "partial", "cancelled"}:
                    if time.monotonic() > deadline:
                        run_state = "timeout"
                        failure_reasons.append("skill_run_timeout")
                        try:
                            client.post_json(
                                f"/api/agent/skill-runs/{run_id}/cancel",
                                {"expectedRevision": last_run.get("revision", 1)},
                                expected=(200, 202),
                            )
                        except ApiError:
                            pass
                        break
                    time.sleep(0.05)
                    last_run = client.get_run(run_id)
                    run_state = last_run.get("state", "queued")
                    if last_run.get("artifacts") and first_artifact_at is None:
                        first_artifact_at = time.monotonic()
                artifacts: list[dict[str, Any]] = []
                for artifact_index in last_run.get("artifacts", []) or []:
                    try:
                        full = client.get_artifact(run_id, artifact_index["id"])
                        artifacts.append(full)
                    except ApiError as exc:
                        failure_reasons.append(f"artifact_read_failed:{exc.code}")
                verification = client.get_verification(run_id)
                sse = client.skill_run_events(run_id)
                total_ms = (time.monotonic() - turn_started) * 1000.0
                first_ms = None
                if first_artifact_at is not None:
                    first_ms = (first_artifact_at - turn_started) * 1000.0
                    first_content_times.append(first_ms)
                elif run_state == "completed" and artifacts:
                    first_ms = total_ms
                    first_content_times.append(first_ms)
                turn_record.update(
                    state=run_state,
                    runId=run_id,
                    manifestId=manifest_id,
                    runState=run_state,
                    revision=last_run.get("revision"),
                    completedStages=last_run.get("completedStages", []),
                    artifacts=artifacts,
                    receipts=last_run.get("receipts", []),
                    evidenceIds=[eid for a in artifacts for eid in (a.get("evidenceIds") or [])],
                    verification=verification,
                    runEvents=sse,
                    preview={
                        "manifestId": manifest_id,
                        "revision": preview.get("revision"),
                        "scopeDigest": preview.get("scopeDigest"),
                        "files": preview.get("files"),
                        "estimatedMaxCalls": preview.get("estimatedMaxCalls"),
                        "workflowVersion": preview.get("workflowVersion"),
                    },
                    materials=turn_material_info,
                    error=None if run_state == "completed" else last_run.get("errorCode"),
                    totalMs=total_ms,
                    firstContentMs=first_ms,
                    sseTimedOut=sse.get("timedOut"),
                )
                if run_state != "completed":
                    failure_reasons.append(f"skill_run_{run_state}:{last_run.get('errorCode')}")
                turns_out.append(turn_record)

            elif mode == "deep_research":
                turn_record["mode"] = "deep_research"
                if layer == "L2" and engine_configured is False:
                    reason = "deep_research_engine_unconfigured"
                    failure_reasons.append(reason)
                    turn_record.update(state="blocked", protocolOnly=False, protocolNote=reason, totalMs=0.0)
                    turns_out.append(turn_record)
                    blocked = True
                    blocked_status = "blocked"
                    break
                arguments = {"query": text, "days": 30, "projectId": project_id}
                sub_start = time.monotonic()
                try:
                    submitted = client.submit_turn(
                        session_id,
                        text,
                        tool="research_query",
                        arguments=arguments,
                    )
                except ApiError as exc:
                    failure_reasons.append(f"deep_research_submit_failed:{exc.code}")
                    turn_record.update(state="failed", error=f"{exc.status}:{exc.code}", totalMs=0.0)
                    turns_out.append(turn_record)
                    continue
                turn_id = submitted["turnId"]
                stream = client.stream_turn(turn_id, started_at=sub_start, timeout_s=timeout_s)
                turn_payload = client.get_turn(turn_id)
                card = _find_card(stream.get("events"))
                if card is None:
                    card = _find_card(turn_payload)
                if card is None:
                    # Fall back to the side-effect draft endpoint if the turn
                    # did not surface a confirmation card (e.g. product change).
                    try:
                        card = client.post_json(
                            f"/api/agent/sessions/{session_id}/research-drafts",
                            {"projectId": project_id, "query": text, "days": 30},
                            expected=(201,),
                        )
                    except ApiError as exc:
                        failure_reasons.append(f"deep_research_draft_failed:{exc.code}")
                total_tool_calls += 1
                turn_record.update(
                    turnId=turn_id,
                    state=turn_payload.get("state"),
                    settlementState=turn_payload.get("settlementState"),
                    answer=stream.get("answer", ""),
                    events=stream.get("events", []),
                    eventSummary={
                        "count": len(stream.get("events", [])),
                        "types": [e.get("event") for e in stream.get("events", [])],
                    },
                    errorCode=stream.get("errorCode"),
                    timedOut=stream.get("timedOut"),
                    totalMs=(time.monotonic() - sub_start) * 1000.0,
                    firstContentMs=stream.get("firstContentMs"),
                    card=card,
                )
                if stream.get("firstContentMs") is not None:
                    first_content_times.append(stream["firstContentMs"])
                if card is None:
                    turns_out.append(turn_record)
                    continue
                turn_record["callId"] = card.get("callId")
                try:
                    confirmed = client.confirm_tool_call(card["callId"], card["confirmationHash"])
                    turn_record["jobId"] = confirmed.get("jobId")
                    protocol_checks.append({"name": f"turn_{index}_deep_research_confirmed", "ok": True, "detail": f"jobId={confirmed.get('jobId')}", "critical": False})
                except ApiError as exc:
                    turn_record["confirmError"] = f"{exc.status}:{exc.code}"
                    protocol_checks.append({"name": f"turn_{index}_deep_research_confirmed", "ok": False, "detail": f"{exc.status}:{exc.code}", "critical": False})
                    if layer == "L2":
                        failure_reasons.append(f"deep_research_confirm_failed:{exc.code}")
                        turn_record["state"] = "blocked" if exc.status == 503 else "failed"
                        if exc.status == 503:
                            blocked = True
                            blocked_status = "blocked"
                        turns_out.append(turn_record)
                        continue
                if layer == "L1":
                    turn_record.update(
                        protocolOnly=True,
                        protocolNote="L1 validates research_query draft/confirm/queue only; Engine report delivery is not simulated",
                        report=None,
                        jobState="queued_in_l1_fixture",
                        totalMs=(time.monotonic() - turn_started) * 1000.0,
                    )
                    turns_out.append(turn_record)
                    continue
                job_id = turn_record.get("jobId")
                job_state = "unknown"
                report = None
                if job_id:
                    job_deadline = time.monotonic() + deep_research_timeout_s
                    while time.monotonic() < job_deadline:
                        try:
                            job = client.get_research_job(project_id, job_id)
                        except ApiError as exc:
                            failure_reasons.append(f"deep_research_job_read_failed:{exc.code}")
                            break
                        job_state = job.get("status", "unknown")
                        if job_state in {"complete", "failed", "cancelled", "cleared"}:
                            break
                        time.sleep(0.5)
                    if job_state == "complete":
                        try:
                            report = client.get_research_report(project_id, job_id)
                        except ApiError as exc:
                            failure_reasons.append(f"deep_research_report_read_failed:{exc.code}")
                    elif job_state != "failed":
                        failure_reasons.append(f"deep_research_job_{job_state}")
                turn_record.update(
                    report=report,
                    jobState=job_state,
                    state="completed" if job_state == "complete" and report else "failed",
                    protocolOnly=False,
                    totalMs=(time.monotonic() - turn_started) * 1000.0,
                )
                if not report:
                    failure_reasons.append("deep_research_report_missing")
                turns_out.append(turn_record)

            else:
                sub_start = time.monotonic()
                try:
                    submitted = client.submit_turn(session_id, text)
                except ApiError as exc:
                    failure_reasons.append(f"turn_submit_failed:{exc.code}")
                    turn_record.update(state="failed", error=f"{exc.status}:{exc.code}", totalMs=0.0)
                    turns_out.append(turn_record)
                    continue
                turn_id = submitted["turnId"]
                stream = client.stream_turn(turn_id, started_at=sub_start, timeout_s=timeout_s)
                if stream.get("timedOut"):
                    try:
                        client.cancel_turn(turn_id)
                    except ApiError:
                        pass
                try:
                    payload = client.get_turn(turn_id)
                except ApiError:
                    payload = {"state": "timeout" if stream.get("timedOut") else "failed", "settlementState": None}
                sources_payload = client.sources(turn_id)
                total_ms = (time.monotonic() - sub_start) * 1000.0
                first_ms = stream.get("firstContentMs")
                if first_ms is not None:
                    first_content_times.append(first_ms)
                tool_events = [e for e in stream.get("events", []) if e.get("event") == "tool.called"]
                total_tool_calls += len(tool_events)
                state = "timeout" if stream.get("timedOut") else payload.get("state", "failed")
                turn_record.update(
                    turnId=turn_id,
                    state=state,
                    settlementState=payload.get("settlementState"),
                    answer=stream.get("answer", ""),
                    events=stream.get("events", []),
                    eventSummary={
                        "count": len(stream.get("events", [])),
                        "types": [e.get("event") for e in stream.get("events", [])],
                    },
                    errorCode=stream.get("errorCode") or payload.get("errorCode"),
                    timedOut=bool(stream.get("timedOut")),
                    sources=sources_payload,
                    totalMs=total_ms,
                    firstContentMs=first_ms,
                    error=("timeout" if stream.get("timedOut") else payload.get("errorCode")),
                    toolCalls=len(tool_events),
                )
                if state != "completed":
                    failure_reasons.append(f"turn_{index}_{state}:{payload.get('errorCode') or stream.get('errorCode')}")
                turns_out.append(turn_record)

        status = "completed"
        if blocked:
            status = blocked_status
        elif any(t.get("state") == "timeout" for t in turns_out):
            status = "timeout"
        elif any(t.get("state") in {"failed", "blocked"} for t in turns_out):
            status = "failed"
        elif layer == "L1" and any(t.get("protocolOnly") for t in turns_out):
            status = "blocked"
            failure_reasons.append("deep_research_delivery_not_simulated_in_L1")
        if not turns_out:
            status = "failed"
            failure_reasons.append("no_turns_executed")

        total_ms = (time.monotonic() - started) * 1000.0
        execution = {
            "taskId": task_id,
            "layer": layer,
            "status": status,
            "blocked": blocked or status == "blocked",
            "failureReasons": failure_reasons,
            "turns": turns_out,
            "protocolChecks": protocol_checks,
            "attachedSourceIds": attached_sources,
            "attachedFixturePaths": attached_fixtures,
            "projects": projects,
            "sessions": sessions,
            "materials": list(material_refs.values()),
            "totalMs": total_ms,
            "firstContentMs": min(first_content_times) if first_content_times else None,
            "toolCalls": total_tool_calls,
            "taskStartedAt": task_started_at,
            "rawFiles": raw_files,
        }
        return execution
    except (MaterialError, TaskBlocked) as exc:
        reason = getattr(exc, "reason", None) or getattr(exc, "code", "blocked")
        status = getattr(exc, "status", "blocked")
        failure_reasons.append(reason)
        if isinstance(exc, MaterialError) and reason in {"source_too_large", "repo_index_not_a_single_document", "paper_not_pdf", "unsupported_source_type", "unexpected_pdf_for_source"}:
            status = "unsupported"
        return {
            "taskId": task_id,
            "layer": layer,
            "status": status,
            "blocked": True,
            "failureReasons": failure_reasons,
            "turns": turns_out,
            "protocolChecks": protocol_checks,
            "attachedSourceIds": attached_sources,
            "attachedFixturePaths": attached_fixtures,
            "projects": projects,
            "sessions": sessions,
            "materials": list(material_refs.values()),
            "totalMs": (time.monotonic() - started) * 1000.0,
            "firstContentMs": min(first_content_times) if first_content_times else None,
            "toolCalls": total_tool_calls,
            "taskStartedAt": task_started_at,
            "rawFiles": raw_files,
        }
    except ApiError as exc:
        failure_reasons.append(f"api_error:{exc.code}")
        return {
            "taskId": task_id,
            "layer": layer,
            "status": "blocked" if exc.status in {401, 403, 404, 409, 503} else "failed",
            "blocked": exc.status in {401, 403, 404, 409, 503},
            "failureReasons": failure_reasons,
            "turns": turns_out,
            "protocolChecks": protocol_checks,
            "attachedSourceIds": attached_sources,
            "attachedFixturePaths": attached_fixtures,
            "projects": projects,
            "sessions": sessions,
            "materials": list(material_refs.values()),
            "totalMs": (time.monotonic() - started) * 1000.0,
            "firstContentMs": min(first_content_times) if first_content_times else None,
            "toolCalls": total_tool_calls,
            "taskStartedAt": task_started_at,
            "rawFiles": raw_files,
            "error": f"{exc.status}:{exc.code}:{exc.message[:200]}",
        }


def _db_usage_snapshot(database: Path) -> dict[str, int]:
    import sqlite3
    from contextlib import closing

    with closing(sqlite3.connect(database)) as db:
        calls = db.execute("SELECT COUNT(*) FROM wb_agent_calls").fetchone()[0]
        completed = db.execute(
            "SELECT COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cost_nusd),0) "
            "FROM wb_agent_calls WHERE state='completed'"
        ).fetchone()
        ledger = db.execute(
            "SELECT COUNT(*) FROM wb_agent_usage_ledger"
        ).fetchone()[0]
    return {
        "calls": int(calls),
        "completedCalls": int(completed[0]),
        "inputTokens": int(completed[1]),
        "outputTokens": int(completed[2]),
        "costNusd": int(completed[3]),
        "ledgerRows": int(ledger),
    }


def _record_from_execution(
    *,
    task: dict[str, Any],
    rubric: dict[str, Any],
    execution: dict[str, Any],
    order: int,
    judge_config: JudgeConfig | None,
    judge_transport: Any = None,
    usage_before: dict[str, int] | None = None,
    usage_after: dict[str, int] | None = None,
    started_at: float,
) -> dict[str, Any]:
    judge_result = None
    judge_status = "not_run"
    if judge_config is not None and execution.get("status") not in {"blocked", "unsupported"}:
        deliverable = deliverable_from_execution(execution)
        if deliverable.strip():
            try:
                judge_result = score_rubric(task, rubric, deliverable, judge_config, transport=judge_transport)
                judge_status = "scored"
            except JudgeError as exc:
                judge_status = "error"
                execution.setdefault("failureReasons", []).append(f"judge_error:{exc}")
        else:
            judge_status = "not_run"
    elif judge_config is not None:
        judge_status = "not_run"
    score = score_task(task, rubric, execution, judge_result, judge_status=judge_status)
    usage_delta = {"calls": 0, "completedCalls": 0, "inputTokens": 0, "outputTokens": 0, "costNusd": 0, "ledgerRows": 0}
    if usage_before is not None and usage_after is not None:
        usage_delta = {key: usage_after[key] - usage_before[key] for key in usage_before}
    cost_usd = usage_delta["costNusd"] / 1_000_000_000 if usage_delta["costNusd"] else 0.0
    record = {
        "taskId": task["task_id"],
        "order": order,
        "title": task.get("title"),
        "domain": task.get("domain"),
        "taskType": task.get("task_type"),
        "budgetClass": task.get("budget_class"),
        "difficulty": task.get("difficulty"),
        "split": task.get("split"),
        "status": score["status"],
        "delivered": score["delivered"],
        "usable": score["usable"],
        "failureReasons": score["failureReasons"],
        "deterministic": score["deterministic"],
        "judge": score["judge"],
        "qualityScore": score["qualityScore"],
        "criticalFailureHit": score["criticalFailureHit"],
        "totalMs": execution.get("totalMs"),
        "firstContentMs": execution.get("firstContentMs"),
        "costUsd": cost_usd,
        "modelCalls": usage_delta["calls"],
        "toolCalls": execution.get("toolCalls", 0),
        "totalTokens": usage_delta["inputTokens"] + usage_delta["outputTokens"],
        "inputTokens": usage_delta["inputTokens"],
        "outputTokens": usage_delta["outputTokens"],
        "usageDelta": usage_delta,
        "settled": score["deterministic"].get("settled", False),
        "protocolChecks": execution.get("protocolChecks", []),
        "execution": execution,
        "startedAt": datetime.fromtimestamp(started_at, timezone.utc).isoformat(),
        "finishedAt": now_iso(),
        "rubric": {
            "taskId": rubric.get("task_id"),
            "criteria": rubric.get("criteria"),
            "criticalFailure": rubric.get("critical_failure"),
            "grading": rubric.get("grading"),
        },
    }
    return record


def _eligible_for_resume(record: dict[str, Any], *, retry_failed: bool, retry_blocked: bool) -> bool:
    status = record.get("status")
    if status in {"blocked", "unsupported"}:
        return not retry_blocked
    if status in {"failed", "timeout"}:
        return not retry_failed
    return True


def _run_manifest(
    *,
    layer: str,
    run_id: str,
    suite: str,
    split: str,
    selected: list[dict[str, Any]],
    dataset_root: Path,
    dataset_fp: str,
    budget: dict[str, Any] | None = None,
    preflight: dict[str, Any] | None = None,
    resume_info: dict[str, Any] | None = None,
    judge_status: dict[str, Any] | None = None,
    notes: str = "",
    runtime_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "runId": run_id,
        "layer": layer,
        "fixture": layer == "L1",
        "capabilityScoreValid": layer == "L2",
        "suite": suite,
        "split": split,
        "selectionCount": len(selected),
        "selection": [{"taskId": t["task_id"], "taskType": t.get("task_type"), "domain": t.get("domain")} for t in selected],
        "createdAt": now_iso(),
        "finishedAt": None,
        "datasetRoot": str(dataset_root.resolve()),
        "datasetFingerprint": dataset_fp,
        "versionFingerprint": runtime_fingerprint(dataset_root),
        "config": {
            "budget": budget or {},
            "judge": judge_status or {"configured": False, "status": "not_run"},
            "runtime": runtime_config or ({"layer": layer, "fixture": layer == "L1", "injectedAdapters": ["answer_generator", "skill_stage_executor"] if layer == "L1" else []}),
            "notes": notes,
        },
        "budget": budget or {},
        "preflight": preflight,
        "resume": resume_info or {},
    }


def _execute_and_record(
    *,
    task: dict[str, Any],
    rubric: dict[str, Any],
    order: int,
    dataset_root: Path,
    workbench: IsolatedWorkbench,
    run_store: RunStore,
    layer: str,
    options: dict[str, Any],
    source_snapshotter: SourceSnapshotter | None,
    judge_config: JudgeConfig | None,
    judge_transport: Any = None,
    client: PaClient | None = None,
) -> dict[str, Any]:
    # A caller-supplied client is owned (and closed) by the caller; the L1
    # shared workbench client must stay open across tasks.
    client = client or workbench.client
    database = Path(workbench.data_dir) / "workbench.sqlite3"
    started_at = time.time()
    usage_before = _db_usage_snapshot(database)
    execution = execute_task(
        task=task,
        rubric=rubric,
        dataset_root=dataset_root,
        client=client,
        layer=layer,
        timeout_s=float(options.get("timeout_s", 120.0)),
        deep_research_timeout_s=float(options.get("deep_research_timeout_s", 600.0)),
        source_snapshotter=source_snapshotter,
        engine_configured=options.get("engine_configured"),
    )
    usage_after = _db_usage_snapshot(database)
    record = _record_from_execution(
        task=task,
        rubric=rubric,
        execution=execution,
        order=order,
        judge_config=judge_config,
        judge_transport=judge_transport,
        usage_before=usage_before,
        usage_after=usage_after,
        started_at=started_at,
    )
    # Persist raw outputs and traces separately from the compact record.
    safe_task = "".join(c if c.isalnum() or c in "-_." else "_" for c in task["task_id"])
    raw_dir = run_store.raw_dir / safe_task
    raw_dir.mkdir(parents=True, exist_ok=True)
    write_json(raw_dir / "execution.json", execution)
    deliverable = deliverable_from_execution(execution)
    if deliverable:
        run_store.save_raw(task["task_id"], "deliverable.md", deliverable)
    for index, turn in enumerate(execution.get("turns", [])):
        if turn.get("events"):
            run_store.save_raw(task["task_id"], f"turn-{index + 1}-events.json", json.dumps(turn["events"], ensure_ascii=False, indent=2))
        if turn.get("runEvents"):
            run_store.save_raw(task["task_id"], f"turn-{index + 1}-skill-events.json", json.dumps(turn["runEvents"], ensure_ascii=False, indent=2))
        if turn.get("sources"):
            run_store.save_raw(task["task_id"], f"turn-{index + 1}-sources.json", json.dumps(turn["sources"], ensure_ascii=False, indent=2))
    record["raw"] = {
        "execution": str((raw_dir / "execution.json").relative_to(run_store.run_dir)),
        "deliverable": "raw/" + safe_task + "/deliverable.md" if deliverable else None,
    }
    run_store.save_task(record)
    return record


def run_l1(
    *,
    dataset_root: Path,
    suite: str = "smoke",
    split: str = "development",
    ids: list[str] | None = None,
    run_id: str | None = None,
    runs_root: Path | None = None,
    resume: bool = False,
    retry_failed: bool = False,
    retry_blocked: bool = False,
    timeout_s: float = 120.0,
    judge_config: JudgeConfig | None = None,
    judge_transport: Any = None,
) -> dict[str, Any]:
    """Run deterministic L1 protocol evaluation against the real product app."""
    bank = validate_bank(dataset_root)
    if not bank.get("ok"):
        raise DatasetError("dataset validation failed: " + "; ".join(bank.get("errors", [])))
    selected = select_tasks(dataset_root, suite=suite, split=split, ids=ids)
    rubrics = load_rubrics(dataset_root)
    dataset_fp = dataset_fingerprint(dataset_root)
    layer = "L1"
    run_id = run_id or _default_run_id(layer)
    store = create_run_dir(layer, run_id, runs_root)
    if store.exists() and not resume:
        raise FileExistsError(f"run {run_id} exists; pass --resume or choose a new run-id")
    existing: dict[str, dict[str, Any]] = {}
    if resume:
        manifest = store.open_for_resume(expected_layer=layer, expected_fingerprint=dataset_fp)
        _assert_resume_selection(manifest, suite=suite, split=split, selected=selected)
        existing = {record["taskId"]: record for record in store.load_tasks()}
    else:
        manifest = _run_manifest(
            layer=layer,
            run_id=run_id,
            suite=suite,
            split=split,
            selected=selected,
            dataset_root=dataset_root,
            dataset_fp=dataset_fp,
            budget={},
            judge_status=judge_config_status(),
            notes="L1 fixture/replay: deterministic model and stage adapters; NOT a capability score.",
        )
        store.create(manifest)

    pending: list[tuple[int, dict[str, Any]]] = []
    for order, task in enumerate(selected, start=1):
        task_id = task["task_id"]
        previous = existing.get(task_id)
        if previous is not None and _eligible_for_resume(previous, retry_failed=retry_failed, retry_blocked=retry_blocked):
            continue
        pending.append((order, task))

    if pending:
        # The product database guard rejects world-writable ancestors (for
        # example drvfs /mnt/d on WSL), so the isolated L1 database lives in a
        # private 0700 temp directory and is removed after the run.
        instance_dir = Path(tempfile.mkdtemp(prefix=f"pa-bench-l1-{run_id}-"))
        try:
            with start_isolated_workbench(layer="L1", data_dir=instance_dir) as wb:
                for order, task in pending:
                    _execute_and_record(
                        task=task,
                        rubric=rubrics[task["task_id"]],
                        order=order,
                        dataset_root=dataset_root,
                        workbench=wb,
                        run_store=store,
                        layer=layer,
                        options={"timeout_s": timeout_s, "engine_configured": False},
                        source_snapshotter=None,
                        judge_config=None,  # L1 never claims rubric quality
                        judge_transport=judge_transport,
                    )
        finally:
            shutil.rmtree(instance_dir, ignore_errors=True)
    records = store.load_tasks()
    # Keep only selected tasks (in case a resumed manifest selected differently
    # is rejected above by dataset fingerprint; selection changes are forbidden).
    selected_ids = {t["task_id"] for t in selected}
    records = [r for r in records if r["taskId"] in selected_ids]
    manifest = store.load_manifest()
    manifest["finishedAt"] = now_iso()
    write_json(store.manifest_path, manifest)
    summary = build_summary(manifest, records)
    store.save_summary(summary)
    store.save_report(render_report(manifest, summary, records))
    return {"runDir": str(store.run_dir), "summary": summary, "report": str(store.report_path())}


def _max_paid_sends_per_turn() -> int:
    """Product turn-loop cap; worst-case paid sends per non-skill turn."""
    import sys

    if str(SERVER_SRC) not in sys.path:
        sys.path.insert(0, str(SERVER_SRC))
    try:
        from research_workbench.agent_runtime.turn_loop import LoopPolicy

        return int(LoopPolicy().max_paid_sends)
    except Exception:
        return 8


def estimate_l2_calls(tasks: list[dict[str, Any]]) -> dict[str, Any]:
    nominal = 0
    non_skill_turns = 0
    deep_research = 0
    skill_runs = 0
    for task in tasks:
        for turn in task.get("turns", []):
            mode = turn.get("mode")
            if mode in SKILL_STAGE_COUNT:
                nominal += SKILL_STAGE_COUNT[mode]
                skill_runs += 1
            else:
                nominal += 1
                non_skill_turns += 1
                if mode == "deep_research":
                    deep_research += 1
    max_paid = _max_paid_sends_per_turn()
    # Skill stages are counted as one model call each (no agent tool loop is
    # observed in the stage executor contract). Non-skill turns run through the
    # product turn loop, which can issue up to max_paid_sends paid model calls.
    skill_calls = sum(
        SKILL_STAGE_COUNT[turn.get("mode")]
        for task in tasks
        for turn in task.get("turns", [])
        if turn.get("mode") in SKILL_STAGE_COUNT
    )
    worst_case = skill_calls + non_skill_turns * max_paid
    return {
        "estimatedModelCalls": worst_case,
        "estimatedNominalCalls": nominal,
        "skillStageCalls": skill_calls,
        "nonSkillTurns": non_skill_turns,
        "maxPaidSendsPerTurn": max_paid,
        "skillRuns": skill_runs,
        "deepResearchRuns": deep_research,
    }


def run_l2(
    *,
    dataset_root: Path,
    suite: str = "smoke",
    split: str = "development",
    ids: list[str] | None = None,
    run_id: str | None = None,
    runs_root: Path | None = None,
    data_dir: Path | None = None,
    budget_usd: float = 5.0,
    max_calls: int = 100,
    per_call_ceiling_usd: float = 0.25,
    timeout_s: float = 120.0,
    deep_research_timeout_s: float = 900.0,
    concurrency: int = 1,
    resume: bool = False,
    retry_failed: bool = False,
    retry_blocked: bool = False,
    dry_run: bool = False,
    judge_config: JudgeConfig | None = None,
    judge_transport: Any = None,
    execute: bool = True,
) -> dict[str, Any]:
    """L2 live runner; refuses to call models unless preflight passes."""
    if concurrency != 1:
        raise ValueError(
            "v0.1 L2 runner supports concurrency=1 only so per-task cost/call accounting "
            "and stop conditions are exact"
        )
    if budget_usd <= 0 or max_calls <= 0 or per_call_ceiling_usd <= 0:
        raise ValueError("budget_usd, max_calls and per_call_ceiling_usd must be positive")
    if timeout_s <= 0 or deep_research_timeout_s <= 0:
        raise ValueError("timeouts must be positive")
    bank = validate_bank(dataset_root)
    if not bank.get("ok"):
        raise DatasetError("dataset validation failed: " + "; ".join(bank.get("errors", [])))
    selected = select_tasks(dataset_root, suite=suite, split=split, ids=ids)
    rubrics = load_rubrics(dataset_root)
    dataset_fp = dataset_fingerprint(dataset_root)
    layer = "L2"
    run_id = run_id or _default_run_id(layer)
    store = create_run_dir(layer, run_id, runs_root)

    # L2 data dir must never be shared with production or with another run.
    if data_dir is None:
        # Private 0700 directory outside the repository: the product database
        # guard rejects world-writable ancestors and this also keeps eval data
        # out of checked-in paths.
        data_dir = Path(tempfile.gettempdir()) / f"pa-bench-l2-{run_id}"
    data_dir = data_dir.resolve()
    estimate = estimate_l2_calls(selected)
    estimated_ceiling_usd = round(estimate["estimatedModelCalls"] * per_call_ceiling_usd, 4)
    preflight = preflight_l2(
        data_dir=data_dir,
        dataset_root=dataset_root,
        budget_usd=budget_usd,
        max_calls=max_calls,
        selected_tasks=selected,
    )
    preflight["estimate"] = estimate | {
        "perCallCeilingUsd": per_call_ceiling_usd,
        "estimatedConservativeMaxUsd": estimated_ceiling_usd,
        "estimatedNominalMaxUsd": round(estimate["estimatedNominalCalls"] * per_call_ceiling_usd, 4),
        "budgetSufficient": (
            budget_usd >= estimated_ceiling_usd and max_calls >= estimate["estimatedModelCalls"]
        ),
        "assumption": (
            "Worst-case bound: skill stages count 1 model call each; non-skill turns count "
            "LoopPolicy.max_paid_sends calls each. Actual usage is bounded by runner stop conditions."
        ),
    }
    if not preflight["estimate"]["budgetSufficient"]:
        preflight["blockers"].append("budget_below_dry_run_estimate")
        preflight["ready"] = False
        preflight["blocked"] = True
    if dry_run or not execute:
        return {
            "layer": layer,
            "runId": run_id,
            "dryRun": True,
            "preflight": preflight,
            "selectedTaskCount": len(selected),
            "ready": preflight["ready"],
            "blocked": preflight["blocked"],
            "blockers": preflight["blockers"],
        }
    if not preflight["ready"]:
        return {
            "layer": layer,
            "runId": run_id,
            "dryRun": False,
            "preflight": preflight,
            "ready": False,
            "blocked": True,
            "blockers": preflight["blockers"],
            "message": "L2 real run blocked by preflight; no model request was sent.",
        }

    if store.exists() and not resume:
        raise FileExistsError(f"run {run_id} exists; pass --resume or choose a new run-id")
    if resume:
        manifest = store.open_for_resume(expected_layer=layer, expected_fingerprint=dataset_fp)
        _assert_resume_selection(manifest, suite=suite, split=split, selected=selected)
        existing = {record["taskId"]: record for record in store.load_tasks()}
    else:
        manifest = _run_manifest(
            layer=layer,
            run_id=run_id,
            suite=suite,
            split=split,
            selected=selected,
            dataset_root=dataset_root,
            dataset_fp=dataset_fp,
            budget={
                "maxUsd": budget_usd,
                "maxCalls": max_calls,
                "perCallCeilingUsd": per_call_ceiling_usd,
                "estimatedConservativeMaxUsd": estimated_ceiling_usd,
                "estimatedModelCalls": estimate["estimatedModelCalls"],
                "timeoutS": timeout_s,
                "deepResearchTimeoutS": deep_research_timeout_s,
                "concurrency": concurrency,
                "stopConditions": ["preflight_blocked", "budget_below_estimate", "actual_cost_or_calls_reaches_limit", "task_timeout"],
            },
            preflight=preflight,
            judge_status=judge_config_status(),
            notes="L2 live run against an isolated local V0 instance using real model/engine configuration from environment.",
            runtime_config=preflight.get("runtimeConfig", {}),
        )
        store.create(manifest)
        existing = {}

    pending = [
        (order, task)
        for order, task in enumerate(selected, start=1)
        if task["task_id"] not in existing
        or not _eligible_for_resume(existing[task["task_id"]], retry_failed=retry_failed, retry_blocked=retry_blocked)
    ]

    # Prepare public source snapshots once per run, before paid calls.
    snapshotter = SourceSnapshotter(dataset_root, store.run_dir / "materials")
    for task in selected:
        for turn in task.get("turns", []):
            for key in ("attach_source_ids", "select_source_ids"):
                for source_id in turn.get(key, []) or []:
                    try:
                        snapshotter.resolve(source_id)
                    except MaterialError as exc:
                        # Keep failure recorded; the task runner will mark it blocked/unsupported.
                        write_json(store.run_dir / "materials" / "failures" / (source_id.replace("/", "__") + ".json"), {
                            "sourceId": source_id,
                            "code": exc.code,
                            "detail": exc.detail,
                        })

    # Budget stop state and execution. Use one client per task; the same
    # authenticated benchmark member and database isolate all state.
    run_data_dir = store.run_dir / "instances" / uuid4().hex
    actual_cost = sum(float(record.get("costUsd") or 0.0) for record in existing.values())
    actual_calls = sum(int(record.get("modelCalls") or 0) for record in existing.values())
    stop_reason = None

    with start_isolated_workbench(layer="L2", data_dir=run_data_dir) as wb:
        # Configure explicit quota ceilings on the isolated benchmark user.
        try:
            wb.app.state.control_store.configure_agent_meta(
                wb.user_id,
                daily_turn_limit=max_calls,
                daily_token_limit=1_000_000_000,
                daily_cost_nusd_limit=max(1, int(round(budget_usd * 1_000_000_000))),
                execution_limit=max(1, concurrency * 2),
                stream_limit=max(1, concurrency),
                burst_60s_limit=max(20, max_calls * 2),
            )
        except Exception as exc:
            stop_reason = f"quota_configuration_failed:{type(exc).__name__}"

        if stop_reason is None:
            pending_iter = iter(pending)
            while True:
                if stop_reason is None:
                    if actual_cost >= budget_usd:
                        stop_reason = "budget_exhausted_actual_cost"
                    elif actual_calls >= max_calls:
                        stop_reason = "budget_exhausted_actual_calls"
                batch: list[tuple[int, dict[str, Any]]] = []
                if stop_reason is None:
                    for _ in range(max(1, concurrency)):
                        try:
                            batch.append(next(pending_iter))
                        except StopIteration:
                            break
                if stop_reason is not None:
                    # Remaining planned tasks stay in the denominator as blocked.
                    for order, task in list(pending_iter) + batch:
                        record = {
                            "taskId": task["task_id"],
                            "order": order,
                            "title": task.get("title"),
                            "domain": task.get("domain"),
                            "taskType": task.get("task_type"),
                            "budgetClass": task.get("budget_class"),
                            "difficulty": task.get("difficulty"),
                            "split": task.get("split"),
                            "status": "blocked",
                            "delivered": False,
                            "usable": False,
                            "failureReasons": [stop_reason],
                            "deterministic": {"passed": False, "delivered": False, "checks": [], "failureReasons": [stop_reason]},
                            "judge": {"status": "not_run"},
                            "qualityScore": None,
                            "criticalFailureHit": None,
                            "totalMs": 0.0,
                            "firstContentMs": None,
                            "costUsd": 0.0,
                            "modelCalls": 0,
                            "toolCalls": 0,
                            "totalTokens": 0,
                            "settled": False,
                            "protocolChecks": [],
                            "execution": {"taskId": task["task_id"], "status": "blocked", "blocked": True, "failureReasons": [stop_reason], "turns": []},
                        }
                        store.save_task(record)
                    break
                if not batch:
                    break

                def work(item: tuple[int, dict[str, Any]]) -> dict[str, Any]:
                    order, task = item
                    task_client = PaClient(
                        base_url=wb.origin,
                        cookie=wb.client.cookie,
                        csrf=wb.client.csrf,
                        origin=wb.origin,
                        timeout_s=max(timeout_s + 30.0, 90.0),
                    )
                    try:
                        return _execute_and_record(
                            task=task,
                            rubric=rubrics[task["task_id"]],
                            order=order,
                            dataset_root=dataset_root,
                            workbench=wb,
                            run_store=store,
                            layer=layer,
                            options={
                                "timeout_s": timeout_s,
                                "deep_research_timeout_s": deep_research_timeout_s,
                                "engine_configured": preflight.get("engineConfigured", False),
                            },
                            source_snapshotter=snapshotter,
                            judge_config=judge_config,
                            judge_transport=judge_transport,
                            client=task_client,
                        )
                    finally:
                        task_client.close()

                if len(batch) == 1:
                    results = [work(batch[0])]
                else:
                    with ThreadPoolExecutor(max_workers=len(batch)) as pool:
                        results = list(pool.map(work, batch))
                for record in results:
                    actual_cost += float(record.get("costUsd") or 0.0)
                    actual_calls += int(record.get("modelCalls") or 0)

    records = store.load_tasks()
    selected_ids = {t["task_id"] for t in selected}
    records = [r for r in records if r["taskId"] in selected_ids]
    manifest = store.load_manifest()
    manifest["finishedAt"] = now_iso()
    manifest["actual"] = {"costUsd": actual_cost, "modelCalls": actual_calls, "stopReason": stop_reason}
    write_json(store.manifest_path, manifest)
    summary = build_summary(manifest, records)
    store.save_summary(summary)
    store.save_report(render_report(manifest, summary, records))
    return {"runDir": str(store.run_dir), "summary": summary, "report": str(store.report_path()), "preflight": preflight}
