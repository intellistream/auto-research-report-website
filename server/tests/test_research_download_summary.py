"""Run the bundled download handler with no external MCP service or credentials."""

import asyncio
import json
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPT = Path(__file__).parents[1] / "src/research_workbench/sage_research_mcp.py.txt"
JOB = "00000000-0000-0000-0000-000000000001"


@pytest.fixture
def adapter(monkeypatch):
    # The stdio SDK is installed by the local user, not by the public web server.
    def register(name, **_):
        assert name == "sage-research"
        return SimpleNamespace(tool=lambda **_: lambda function: function)

    for name, attrs in {
        "mcp.server": {"MCPServer": register},
        "mcp.server.mcpserver.exceptions": {"ToolError": RuntimeError},
        "mcp.types": {"ToolAnnotations": SimpleNamespace},
    }.items():
        monkeypatch.setitem(sys.modules, name, SimpleNamespace(**attrs))
    return runpy.run_path(str(SCRIPT))


def card(ready):
    return {
        "hypothesisId": "hyp-" + ("a" if ready else "b") * 64,
        "status": "ready_for_manual_review" if ready else "needs_completion",
        "needsCompletion": []
        if ready
        else ["device", "reported_measurement", "falsification_threshold"],
        "missingConditions": [] if ready else ["device"],
        "evidenceGroups": [
            {"reportedMeasurements": [{"effectType": "absolute", "valueText": "10"}]}
        ]
        if ready
        else [],
        "sourceConclusions": [
            {
                "status": "source_reported" if ready else "needs_review",
                "statement": "PRIVATE_CONTENT_SENTINEL",
            }
        ],
    }


def document(*cards):
    return {
        "schemaVersion": 1,
        "exporterVersion": "hypotheses-v1",
        "policy": {
            "suggestionsOnly": True,
            "executesCommands": False,
            "publishesConclusions": False,
            "requiresHumanReview": True,
        },
        "report": {"jobId": JOB, "reportDigest": "e" * 64, "query": "PRIVATE_CONTENT_SENTINEL"},
        "sources": [],
        "citations": [],
        "hypotheses": list(cards),
        "reviewSnapshot": {"quality": {"status": "limited"}},
    }


def test_only_one_download_no_text_in_receipt(adapter, tmp_path, monkeypatch):
    calls = []
    raw = json.dumps(document(card(True), card(False))).encode()

    async def invoke(method, job, path):
        calls.append((method, job))
        path.write_bytes(raw if method == "download_hypotheses" else b"PRIVATE_CONTENT_SENTINEL")

    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setitem(adapter["download"].__globals__, "invoke", invoke)
    result = asyncio.run(adapter["sage_download_hypotheses"](JOB))
    assert calls == [("download_hypotheses", JOB)]
    assert result["requiresReview"] is True and result["bytes"] == len(raw)
    assert result["id"] == JOB and Path(result["artifact"]).read_bytes() == raw
    assert "PRIVATE_CONTENT_SENTINEL" not in json.dumps(result)
    assert result["reviewSummary"] == {
        "quality": "limited",
        "status": "available",
        "nextReview": "manual_review",
        "hypotheses": 2,
        "readyForManualReview": 1,
        "needsCompletion": 1,
        "sourceClaimsToCheck": 1,
        "missingSourceConditions": 1,
        "missingNumericEvidence": 1,
        "missingFalsificationThreshold": 1,
        "humanReviewRequired": True,
        "publishAuthorized": False,
        "executionAuthorized": False,
    }
    md = asyncio.run(adapter["sage_download_markdown"](JOB))
    assert set(md) == {"artifact", "id", "bytes", "requiresReview"}
    assert calls[1:] == [("download_markdown", JOB)]


@pytest.mark.parametrize("scenario", ["none", "untrusted", "missing", "pending"])
def test_coverage_and_quality(adapter, tmp_path, scenario):
    data = document(*([card(False)] if scenario == "pending" else []))
    if scenario == "untrusted":
        data["reviewSnapshot"]["quality"]["status"] = "PRIVATE_CONTENT_SENTINEL"
    if scenario == "missing":
        data["reviewSnapshot"] = {}
    file = tmp_path / "receipt.json"
    file.write_text(json.dumps(data))
    summary = adapter["review_summary"](file, JOB)
    assert summary["quality"] == ("unknown" if scenario in ("missing", "untrusted") else "limited")
    assert summary["status"] == ("available" if scenario == "pending" else "empty")
    assert summary["nextReview"] == (
        "inspect_evidence_and_local_conditions"
        if scenario == "pending"
        else "inspect_report_coverage"
    )
    assert summary["readyForManualReview"] == 0 and not summary["executionAuthorized"]
    assert "PRIVATE_CONTENT_SENTINEL" not in json.dumps(summary)


@pytest.mark.parametrize(
    "scenario",
    [
        "unknown_version",
        "no_evidence",
        "wrong_policy",
        "other_job",
        "extra_policy",
        "bad_id",
        "bad_shape",
        "bad_status",
        "unknown_claim",
        "inconsistent",
        "duplicate",
        "duplicate_key",
        "too_large",
        "too_many",
        "legacy",
        "malformed",
        "symlink",
        "missing",
    ],
)
def test_never_return_partial_counts(adapter, tmp_path, scenario):
    data = document(card(True))
    item = data["hypotheses"][0]
    match scenario:
        case "no_evidence":
            item["evidenceGroups"] = []
        case "unknown_version":
            data["exporterVersion"] = "other"
        case "wrong_policy":
            data["policy"]["executesCommands"] = 0
        case "other_job":
            data["report"]["jobId"] = "PRIVATE_CONTENT_SENTINEL"
        case "extra_policy":
            data["policy"]["approved"] = True
        case "bad_id":
            item["hypothesisId"] = "PRIVATE_CONTENT_SENTINEL"
        case "bad_shape":
            item["needsCompletion"] = None
        case "bad_status":
            item["status"] = "PRIVATE_CONTENT_SENTINEL"
        case "unknown_claim":
            item["sourceConclusions"][0]["status"] = "PRIVATE_CONTENT_SENTINEL"
        case "inconsistent":
            item["needsCompletion"] = ["reported_measurement"]
        case "duplicate":
            data["hypotheses"].append(item)
        case "too_many":
            data["hypotheses"] = [item] * 257
        case "legacy":
            del item["sourceConclusions"]
    file = tmp_path / "input"
    raw = json.dumps(data).encode()
    if scenario == "duplicate_key":
        raw = b'{"PRIVATE_CONTENT_SENTINEL":0,"PRIVATE_CONTENT_SENTINEL":1,' + raw[1:]
    if scenario == "malformed":
        raw = b"\xff"
    if scenario == "too_large":
        with file.open("wb") as stream:
            stream.truncate(16 * 1024 * 1024 + 1)
    elif scenario == "symlink":
        target = tmp_path / "real"
        target.write_bytes(raw)
        try:
            file.symlink_to(target)
        except OSError:
            pytest.skip("symlink creation unavailable")
    elif scenario != "missing":
        file.write_bytes(raw)
    expected = {
        "too_large": "too_large",
        "too_many": "too_large",
        "unknown_version": "unsupported_version",
    }.get(scenario, "invalid")
    assert adapter["review_summary"](file, JOB) == {
        "status": expected,
        "humanReviewRequired": True,
        "executionAuthorized": False,
        "publishAuthorized": False,
        "nextReview": "inspect_download",
    }
