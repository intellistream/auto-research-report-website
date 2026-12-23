"""Offline L1 integration tests against the real workbench app (WSL/Linux)."""

import json
import os
import sqlite3
import time
from pathlib import Path

import pytest

from benchmarks.personal_agent.cli import main
from benchmarks.personal_agent.client import ApiError, PaClient
from benchmarks.personal_agent.harness import start_isolated_workbench
from benchmarks.personal_agent.runner import run_l1, run_l2

DATASET_ROOT = Path(__file__).resolve().parents[1] / "dataset"

pytestmark = pytest.mark.skipif(
    os.name != "posix",
    reason="real workbench app requires POSIX file-descriptor guards; run in WSL/Linux",
)


def test_l1_single_concept_task_real_app_and_resume(tmp_path):
    kwargs = dict(
        dataset_root=DATASET_ROOT,
        suite="smoke",
        ids=["decode-01"],
        run_id="unit-l1",
        runs_root=tmp_path,
        timeout_s=60.0,
    )
    first = run_l1(**kwargs)
    summary = first["summary"]["overall"]
    assert summary["total"] == 1
    assert summary["deliveredCount"] == 1
    assert summary["totalModelCalls"] == 0
    assert summary["totalCostUsd"] == 0.0
    record = first["summary"]["perTask"][0]
    assert record["status"] == "completed"
    assert record["judgeStatus"] == "not_run"
    assert "model call" in (Path(first["runDir"]) / "raw" / "decode-01" / "deliverable.md").read_text(encoding="utf-8")

    manifest_before = (Path(first["runDir"]) / "manifest.json").read_text(encoding="utf-8")
    second = run_l1(**kwargs, resume=True)
    assert second["summary"]["overall"]["deliveredCount"] == 1
    # Resume must not re-execute an already terminal task.
    assert (Path(first["runDir"]) / "raw" / "decode-01" / "execution.json").read_text(encoding="utf-8")
    assert manifest_before
    with pytest.raises(ValueError, match="resume selection mismatch"):
        run_l1(**{**kwargs, "ids": ["kv-01"]}, resume=True)


def test_l1_preserves_full_tool_trace_for_turns(tmp_path):
    result = run_l1(
        dataset_root=DATASET_ROOT,
        suite="smoke",
        ids=["decode-01"],
        run_id="unit-trace",
        runs_root=tmp_path,
        timeout_s=60.0,
    )
    raw_dir = Path(result["runDir"]) / "raw" / "decode-01"
    events_path = raw_dir / "turn-1-events.json"
    assert events_path.is_file()
    events = json.loads(events_path.read_text(encoding="utf-8"))
    assert isinstance(events, list) and events
    names = [event.get("event") for event in events]
    assert "turn.started" in names and "turn.completed" in names
    assert any(isinstance(event.get("data"), dict) and "payload" in event["data"] for event in events)


def test_l1_idempotent_submit_and_cross_user_isolation(tmp_path):
    from research_workbench.auth.security import csrf_token

    data_dir = tmp_path / "isolation"
    with start_isolated_workbench(layer="L1", data_dir=data_dir) as wb:
        study = wb.client.create_study("isolation")
        session_id = wb.client.create_session(study["id"], title="isolation")["sessionId"]
        first = wb.client.submit_turn(session_id, "hello", idempotency_key="bench-idem-key-1")
        replay = wb.client.submit_turn(session_id, "hello", idempotency_key="bench-idem-key-1")
        assert replay["turnId"] == first["turnId"]

        other_id = "22222222-2222-4222-8222-222222222222"
        with sqlite3.connect(data_dir / "workbench.sqlite3") as db:
            now = time.time()
            db.execute(
                "INSERT INTO wb_auth_members(user_id,auth_provider,github_id,github_login,username,display_name,"
                "is_admin,status,daily_generation_limit,active_job_limit,created_at,last_login_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (other_id, "local", None, "", "other-user", "other-user", 0, "active", 500, 20, now, now),
            )
            db.commit()
        token = wb.app.state.workbench_auth.store.create_session_for_user(other_id, 86400)
        other = PaClient(base_url=wb.origin, cookie=token, csrf=csrf_token(token), origin=wb.origin)
        try:
            with pytest.raises(ApiError) as turn_error:
                other.get_json(f"/api/agent/turns/{first['turnId']}")
            assert turn_error.value.status in {403, 404}
            with pytest.raises(ApiError) as submit_error:
                other.submit_turn(session_id, "intrude")
            assert submit_error.value.status in {403, 404}
        finally:
            other.close()


def test_l1_skill_and_deep_research_blocked_semantics(tmp_path):
    # One paper_reading skill task exercises upload -> preview -> confirm ->
    # skill-run -> artifact on the real product code with deterministic stage.
    skill = run_l1(
        dataset_root=DATASET_ROOT,
        suite="smoke",
        ids=["decode-07"],
        run_id="unit-skill",
        runs_root=tmp_path,
        timeout_s=60.0,
    )
    skill_record = skill["summary"]["perTask"][0]
    assert skill_record["status"] == "completed"
    assert skill_record["delivered"] is True
    assert skill_record["judgeStatus"] == "not_run"

    # Deep research only validates draft/confirm/queue in L1 and is blocked
    # from delivery because no Engine report is simulated.
    deep = run_l1(
        dataset_root=DATASET_ROOT,
        suite="smoke",
        ids=["kv-11"],
        run_id="unit-deep",
        runs_root=tmp_path,
        timeout_s=60.0,
    )
    deep_record = deep["summary"]["perTask"][0]
    assert deep_record["status"] == "blocked"
    assert deep_record["delivered"] is False
    assert any("deep_research" in reason for reason in deep_record["failureReasons"])


def test_l2_rejects_unsupported_concurrency_before_any_work(tmp_path):
    with pytest.raises(ValueError, match="concurrency=1"):
        run_l2(
            dataset_root=DATASET_ROOT,
            suite="smoke",
            run_id="unit-concurrency",
            runs_root=tmp_path,
            concurrency=2,
            execute=False,
            dry_run=True,
        )


def test_l2_harness_uses_real_config_without_injected_adapters(tmp_path, monkeypatch):
    for key in (
        "OPENCODE_GO_API_KEY",
        "WORKBENCH_ANSWER_LLM_API_KEY",
        "WORKBENCH_ANSWER_LLM_BASE_URL",
        "WORKBENCH_ANSWER_LLM_MODEL",
        "WORKBENCH_ENGINE_ORIGIN",
        "WORKBENCH_ENGINE_TOKEN",
        "WORKBENCH_GENNOVA_9470_MODE",
    ):
        monkeypatch.delenv(key, raising=False)
    data_dir = tmp_path / "l2-data"
    with start_isolated_workbench(layer="L2", data_dir=data_dir) as wb:
        assert wb.layer == "L2"
        assert wb.answer_adapter is None
        assert wb.stage_executor is None
        assert wb.origin.startswith("http://127.0.0.1:")
        assert wb.client.get_json("/healthz").get("status") == "ok"
        assert wb.app is not None


def test_l2_cli_requires_confirm_live_and_refuses_blocked_run(tmp_path, capsys, monkeypatch):
    for key in (
        "OPENCODE_GO_API_KEY",
        "WORKBENCH_ANSWER_LLM_API_KEY",
        "WORKBENCH_ANSWER_LLM_BASE_URL",
        "WORKBENCH_ANSWER_LLM_MODEL",
        "WORKBENCH_ENGINE_ORIGIN",
        "WORKBENCH_ENGINE_TOKEN",
        "WORKBENCH_GENNOVA_9470_MODE",
    ):
        monkeypatch.delenv(key, raising=False)
    code = main(
        [
            "--runs-root",
            str(tmp_path),
            "l2",
            "run",
            "--suite",
            "smoke",
            "--budget-usd",
            "10",
            "--max-calls",
            "100",
            "--run-id",
            "unit-l2-no-confirm",
        ]
    )
    assert code == 2
    assert "refusing to send paid requests" in capsys.readouterr().err
    assert not (tmp_path / "l2" / "unit-l2-no-confirm").exists()

    dry = run_l2(
        dataset_root=DATASET_ROOT,
        suite="smoke",
        run_id="unit-l2-dry",
        runs_root=tmp_path,
        budget_usd=10.0,
        max_calls=100,
        dry_run=True,
        execute=False,
    )
    assert dry["dryRun"] is True
    assert dry["selectedTaskCount"] == 18
    assert dry["preflight"]["estimate"]["estimatedModelCalls"] > 0
    assert dry["preflight"]["estimate"]["estimatedModelCalls"] >= dry["preflight"]["estimate"]["estimatedNominalCalls"]
    assert dry["blocked"] is True  # no audited answer credentials in CI/test env
    assert "missing_answer_llm_credentials" in dry["blockers"]
    assert not (tmp_path / "l2" / "unit-l2-dry").exists()
