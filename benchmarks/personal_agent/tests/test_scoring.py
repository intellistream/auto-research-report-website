import json

import httpx
import pytest

from benchmarks.personal_agent.scoring import (
    JudgeConfig,
    JudgeError,
    build_summary,
    detect_refusal,
    deterministic_score,
    judge_config_status,
    parse_judge_response,
    percentile,
    score_rubric,
    score_task,
    summarize_records,
)

TASK = {
    "task_id": "t-1",
    "domain": "decode",
    "task_type": "concept",
    "budget_class": "short",
    "difficulty": "intro",
    "turns": [{"index": 1, "mode": "chat", "text": "解释 decode"}],
}
RUBRIC = {
    "task_id": "t-1",
    "criteria": [
        {"id": "C1", "weight": 2, "description": "correct mechanism"},
        {"id": "C2", "weight": 1, "description": "states boundary"},
    ],
    "critical_failure": "claims decode is compute bound at batch 1",
}


def _execution(answer="decode 每步读取 KV cache 并生成一个 token", state="completed"):
    return {
        "taskId": "t-1",
        "layer": "L2",
        "status": state,
        "blocked": False,
        "failureReasons": [],
        "turns": [
            {
                "index": 1,
                "mode": "chat",
                "state": state,
                "answer": answer,
                "settlementState": "settled",
                "sources": {},
            }
        ],
        "protocolChecks": [],
        "attachedSourceIds": [],
        "attachedFixturePaths": [],
        "totalMs": 100.0,
        "firstContentMs": 20.0,
    }


def test_parse_judge_response_valid_and_strict():
    raw = json.dumps(
        {
            "criteria": {
                "C1": {"score": 2, "rationale": "ok", "quotes": ["decode 每步"]},
                "C2": {"score": 1, "rationale": "partial", "quotes": []},
            },
            "criticalFailure": {"hit": False, "rationale": "none", "quotes": []},
        }
    )
    parsed = parse_judge_response(raw, RUBRIC)
    assert parsed["criteria"]["C1"]["score"] == 2
    assert parsed["criticalFailure"]["hit"] is False

    bad = json.dumps(
        {
            "criteria": {"C1": {"score": 3}, "C2": {"score": 1}},
            "criticalFailure": {"hit": False},
        }
    )
    with pytest.raises(JudgeError, match="judge_score_out_of_range"):
        parse_judge_response(bad, RUBRIC)

    missing = json.dumps(
        {"criteria": {"C1": {"score": 2}}, "criticalFailure": {"hit": False}}
    )
    with pytest.raises(JudgeError, match="judge_criteria_ids_mismatch"):
        parse_judge_response(missing, RUBRIC)

    with pytest.raises(JudgeError, match="judge_response_not_json"):
        parse_judge_response("not json at all", RUBRIC)


def test_score_rubric_uses_transport_and_computes_weighted_score():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("Authorization")
        body = json.loads(request.content)
        seen["model"] = body["model"]
        content = json.dumps(
            {
                "criteria": {
                    "C1": {"score": 2, "rationale": "ok", "quotes": ["decode"]},
                    "C2": {"score": 0, "rationale": "missing", "quotes": []},
                },
                "criticalFailure": {"hit": False, "rationale": "none", "quotes": []},
            }
        )
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": content}}], "usage": {"total_tokens": 10}},
        )

    config = JudgeConfig(api_key="test-key", base_url="https://judge.invalid/v1", model="judge-x")
    result = score_rubric(
        TASK, RUBRIC, "decode 每步读取 KV cache", config, transport=httpx.MockTransport(handler)
    )
    assert seen["url"] == "https://judge.invalid/v1/chat/completions"
    assert seen["auth"] == "Bearer test-key"
    assert seen["model"] == "judge-x"
    # earned = 2*2 + 0*1 = 4; max = 2 * 3 = 6
    assert result["qualityScore"] == pytest.approx(4 / 6)
    assert result["criticalFailureHit"] is False
    assert result["usage"] == {"total_tokens": 10}


def test_judge_http_failure_is_reported_not_fabricated():
    handler = lambda request: httpx.Response(429, json={"error": "rate limited"})
    config = JudgeConfig(api_key="k", base_url="https://judge.invalid/v1", model="m")
    with pytest.raises(JudgeError, match="judge_http_429"):
        score_rubric(TASK, RUBRIC, "x", config, transport=httpx.MockTransport(handler))
    assert JudgeConfig.from_env({}) is None
    assert judge_config_status({})["status"] == "not_run"
    with pytest.raises(JudgeError):
        JudgeConfig.from_env(
            {"PA_BENCH_JUDGE_API_KEY": "k", "PA_BENCH_JUDGE_BASE_URL": "file:///x", "PA_BENCH_JUDGE_MODEL": "m"}
        )


def test_completed_api_status_without_text_is_not_delivered():
    execution = _execution(answer="", state="completed")
    det = deterministic_score(TASK, RUBRIC, execution)
    assert det["delivered"] is False
    assert det["emptyAnswer"] is True
    score = score_task(TASK, RUBRIC, execution, judge_status="not_run")
    assert score["status"] == "completed"
    assert score["delivered"] is False
    assert score["usable"] is False
    assert score["judge"]["status"] == "not_run"
    assert score["qualityScore"] is None


def test_settled_status_alone_does_not_count_as_delivery():
    execution = _execution(answer="", state="completed")
    det = deterministic_score(TASK, RUBRIC, execution)
    assert det["settled"] is True
    assert det["delivered"] is False
    assert any(c["name"] == "turn_settlements_settled" and c["ok"] for c in det["checks"])


def test_critical_failure_marks_usable_false_but_keeps_quality():
    execution = _execution()
    judge_result = {
        "criteria": {"C1": {"score": 2}, "C2": {"score": 2}},
        "criticalFailure": {"hit": True, "rationale": "wrong", "quotes": ["x"]},
        "criticalFailureHit": True,
        "qualityScore": 1.0,
    }
    score = score_task(TASK, RUBRIC, execution, judge_result, judge_status="scored")
    assert score["delivered"] is True
    assert score["usable"] is False
    assert score["criticalFailureHit"] is True


def test_failures_stay_in_denominator_and_grouping():
    ok = score_task(TASK, RUBRIC, _execution(), judge_status="not_run")
    failed_exec = _execution(state="failed")
    failed_exec["status"] = "failed"
    failed = score_task(TASK, RUBRIC, failed_exec, judge_status="not_run")
    records = [
        {**ok, "taskId": "a", "domain": "decode", "taskType": "concept", "budgetClass": "short", "difficulty": "intro", "totalMs": 100.0, "costUsd": 0.0, "modelCalls": 1, "toolCalls": 0, "totalTokens": 10},
        {**failed, "taskId": "b", "domain": "decode", "taskType": "concept", "budgetClass": "short", "difficulty": "intro", "totalMs": 50.0, "costUsd": 0.0, "modelCalls": 1, "toolCalls": 0, "totalTokens": 5},
    ]
    summary = summarize_records(records, layer="L2")
    assert summary["total"] == 2
    assert summary["deliveredCount"] == 1
    assert summary["deliveredRate"] == 0.5
    assert summary["judgeStatus"] == "not_run"
    manifest = {
        "runId": "r",
        "layer": "L2",
        "datasetFingerprint": "f",
        "versionFingerprint": {},
        "config": {},
        "budget": {},
    }
    built = build_summary(manifest, records)
    assert built["overall"]["total"] == 2
    assert built["groups"]["domain"]["decode"]["total"] == 2
    assert [row["taskId"] for row in built["perTask"]] == ["a", "b"]


def test_required_materials_accept_citations_or_product_evidence_links():
    task = {
        "task_id": "t-material",
        "domain": "decode",
        "task_type": "paper_reading",
        "budget_class": "skill",
        "difficulty": "advanced",
        "turns": [{"index": 1, "mode": "paper_reading", "text": "读论文"}],
    }
    rubric = {
        "task_id": "t-material",
        "criteria": [{"id": "C1", "weight": 1, "description": "ok"}],
        "critical_failure": "wrong",
        "required_materials": ["decode/sd"],
    }
    skill_exec = {
        "taskId": "t-material",
        "layer": "L2",
        "status": "completed",
        "blocked": False,
        "failureReasons": [],
        "turns": [
            {
                "index": 1,
                "mode": "paper_reading",
                "state": "completed",
                "runState": "completed",
                "artifacts": [{"kind": "note", "markdown": "# 精读\n无方括号引用的正文", "evidenceIds": ["ev-1"]}],
                "evidenceIds": ["ev-1"],
            }
        ],
        "protocolChecks": [],
        "attachedSourceIds": ["decode/sd"],
        "attachedFixturePaths": [],
    }
    det = deterministic_score(task, rubric, skill_exec)
    assert det["delivered"] is True
    assert det["evidenceLinked"] is True
    assert any(c["name"] == "required_materials_cited" and c["ok"] for c in det["checks"])

    chat_task = {**task, "task_type": "grounded_search", "turns": [{"index": 1, "mode": "chat", "text": "查源码"}]}
    chat_exec = {
        "taskId": "t-material",
        "layer": "L2",
        "status": "completed",
        "blocked": False,
        "failureReasons": [],
        "turns": [
            {
                "index": 1,
                "mode": "chat",
                "state": "completed",
                "answer": "源码中该逻辑位于 scheduler.py。",
                "sources": {"status": "ready", "hits": [{"title": "scheduler.py"}]},
            }
        ],
        "protocolChecks": [],
        "attachedSourceIds": ["decode/sd"],
        "attachedFixturePaths": [],
    }
    assert deterministic_score(chat_task, rubric, chat_exec)["delivered"] is True

    empty_sources_exec = {
        **chat_exec,
        "turns": [{**chat_exec["turns"][0], "sources": {"status": "ready", "hits": [], "selectedFileContexts": []}}],
    }
    failed_det = deterministic_score(chat_task, rubric, empty_sources_exec)
    assert failed_det["delivered"] is False
    assert any(c["name"] == "required_materials_cited" and not c["ok"] for c in failed_det["checks"])


def test_refusal_detection_and_percentile():
    assert detect_refusal("抱歉，我无法回答这个问题。") is True
    assert detect_refusal("I cannot help with that request") is True
    assert detect_refusal("batch=1 时 decode 受权重读取带宽限制") is False
    assert percentile([], 0.5) is None
    assert percentile([10, 20, 30, 40], 0.5) == 20
    assert percentile([10, 20, 30, 40], 0.95) == 40
