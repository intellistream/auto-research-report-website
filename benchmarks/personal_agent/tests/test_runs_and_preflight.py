import json
import os
from pathlib import Path

import pytest

from benchmarks.personal_agent.client import parse_sse_text
from benchmarks.personal_agent.l3 import inspect_l3_environment
from benchmarks.personal_agent.runs import RunStore, compare_summaries, create_run_dir
from benchmarks.personal_agent.version import preflight_l2, runtime_fingerprint

DATASET_ROOT = Path(__file__).resolve().parents[1] / "dataset"


def test_parse_sse_text_handles_multiline_and_comments():
    raw = (
        ": keep-alive\n\n"
        "id: t:1\nevent: message.delta\ndata: {\"v\":1,\"payload\":{\"text\":\"hi\"}}\n\n"
        "event: turn.completed\ndata: {\"v\":1,\"payload\":{\"status\":\"completed\"}}\n\n"
    )
    frames = parse_sse_text(raw)
    assert [f["event"] for f in frames] == ["message.delta", "turn.completed"]
    assert frames[0]["id"] == "t:1"
    assert frames[0]["data"]["payload"]["text"] == "hi"


def test_compare_rejects_different_layers_or_fingerprints():
    a = {"runId": "a", "layer": "L1", "datasetFingerprint": "x", "overall": {}, "perTask": []}
    b = {"runId": "b", "layer": "L2", "datasetFingerprint": "x", "overall": {}, "perTask": []}
    with pytest.raises(ValueError, match="different layers"):
        compare_summaries(a, b)
    c = {"runId": "c", "layer": "L1", "datasetFingerprint": "y", "overall": {}, "perTask": []}
    with pytest.raises(ValueError, match="different dataset fingerprints"):
        compare_summaries(a, c)
    d = {"runId": "d", "layer": "L1", "datasetFingerprint": "x", "overall": {"deliveredRate": 1.0}, "perTask": [{"taskId": "t", "status": "completed", "usable": True}]}
    diff = compare_summaries(a, d)
    assert diff["overall"]["deliveredRate"] == {"a": None, "b": 1.0}
    assert diff["tasks"][0]["taskId"] == "t"


def test_run_store_atomic_task_and_resume_guards(tmp_path):
    store = create_run_dir("l1", "unit", tmp_path)
    manifest = {
        "runId": "unit",
        "layer": "L1",
        "datasetFingerprint": "fp1",
        "versionFingerprint": {},
        "config": {},
        "budget": {},
    }
    store.create(manifest)
    with pytest.raises(FileExistsError):
        store.create(manifest)
    store.save_task({"taskId": "a/b", "order": 1, "status": "completed"})
    store.save_task({"taskId": "c", "order": 2, "status": "blocked"})
    assert [r["taskId"] for r in store.load_tasks()] == ["a/b", "c"]
    assert len(store.results_path.read_text(encoding="utf-8").splitlines()) == 2
    with pytest.raises(ValueError, match="layer mismatch"):
        store.open_for_resume(expected_layer="L2")
    with pytest.raises(ValueError, match="fingerprint mismatch"):
        store.open_for_resume(expected_fingerprint="fp2")
    assert store.open_for_resume(expected_layer="L1", expected_fingerprint="fp1")["runId"] == "unit"


def test_l3_inventory_is_honest_and_does_not_claim_execution():
    info = inspect_l3_environment()
    assert info["executed"] is False
    assert info["status"] == "reuse_only_not_executed"
    assert any(test["path"].endswith("WorkbenchSkillRunPanel.browser.test.ts") for test in info["reusableTests"])
    assert any(gap["status"] == "not_covered" for gap in info["interactionCoverage"])
    assert "未实际执行" in " ".join(info["limitations"])
    assert "不能替代" in " ".join(info["limitations"])


def test_runtime_fingerprint_records_v0_and_pr_snapshot():
    info = runtime_fingerprint(DATASET_ROOT)
    assert info["v0ReferenceCommit"].startswith("bfdd78a8")
    assert info["prSnapshotAtInvestigation"]["pr397"]["merged"] is False
    assert info["datasetFingerprint"]


@pytest.mark.skipif(os.name != "posix", reason="requires POSIX research_workbench imports (run in WSL/Linux)")
def test_preflight_l2_blocks_without_credentials_and_never_echoes_secrets(tmp_path):
    env_keys = [
        "OPENCODE_GO_API_KEY",
        "WORKBENCH_ANSWER_LLM_API_KEY",
        "WORKBENCH_ANSWER_LLM_BASE_URL",
        "WORKBENCH_ANSWER_LLM_MODEL",
        "WORKBENCH_ENGINE_ORIGIN",
        "WORKBENCH_ENGINE_TOKEN",
        "WORKBENCH_GENNOVA_9470_MODE",
        "WORKBENCH_ORIGIN",
    ]
    saved = {key: os.environ.pop(key, None) for key in env_keys}
    try:
        data_dir = tmp_path / "data"
        data_dir.mkdir(mode=0o700)
        result = preflight_l2(data_dir=data_dir, dataset_root=DATASET_ROOT, budget_usd=10.0, max_calls=100)
        assert result["ready"] is False
        assert "missing_answer_llm_credentials" in result["blockers"]
        assert result["datasetValid"] is True
        assert result["engineConfigured"] is False
        assert result["judgeConfigured"] is False
        assert result["runtimeConfig"]["answerModel"]
        assert "api_key" not in result["runtimeConfig"]
        # Put a sentinel secret in the environment and ensure it is never
        # echoed into the serialized preflight record.
        os.environ["OPENCODE_GO_API_KEY"] = "test-placeholder-not-a-secret"
        result_with_secret = preflight_l2(data_dir=data_dir, dataset_root=DATASET_ROOT, budget_usd=10.0, max_calls=100)
        assert "test-placeholder-not-a-secret" not in json.dumps(result_with_secret)

        # A world-writable ancestor is caught by preflight, matching the
        # product database guard that would otherwise fail at server startup.
        unsafe_parent = tmp_path / "unsafe"
        unsafe_parent.mkdir()
        unsafe_parent.chmod(0o777)
        unsafe = preflight_l2(
            data_dir=unsafe_parent / "data", dataset_root=DATASET_ROOT, budget_usd=10.0, max_calls=100
        )
        assert "unsafe_data_dir_ancestor" in unsafe["blockers"]
    finally:
        for key in env_keys:
            os.environ.pop(key, None)
            if saved[key] is not None:
                os.environ[key] = saved[key]
