"""One changed constraint at a time, before Top-K."""

import asyncio
import runpy
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from test_reader_lookup import ORIGIN, PATH, _Client, _lookup_script, _Response, edition

from research_workbench.app import _BoundaryFastAPI
from research_workbench.reader_delivery import reader_router
from research_workbench.reader_lookup import LookupRequest
from research_workbench.security import StaticCacheToken
from research_workbench.web import negotiate_encoding

bench = runpy.run_path(str(Path(__file__).parents[2] / "scripts/benchmark_reader_conditions.py"))
frozen = bench["frozen"]
target = bench["TARGET"]


def query(idx, conditions):
    return idx.query(LookupRequest(keywords="attention kernel", conditions=conditions))


def test_manual_labels_before_limit():
    out = bench["run"](10)
    assert out["legacy"]["top3"] == [1, 2, 3]
    assert out["conditional"]["top3"] == [4, 5, 6]
    assert out["transfer_as_hard_conflict"] == 0
    for row in bench["ROWS"]:
        idx = frozen([row])
        item = query(idx, target)["sources"][0]
        assert item["match"]["grade"] == row[-1]
        assert item["match"]["version"].endswith(idx.snapshot)
        assert "match" not in query(idx, None)["sources"][0]
        for field in item["match"]["fields"].values():
            assert field["end"] > field["start"] and field["paragraph"] in (1, 2)


@pytest.mark.parametrize(
    ("field", "one", "two"),
    [("device", "h100", "910b2"), ("model", "llama3", "qwen3.5"), ("input_tokens", 512, 8192)],
)
def test_single_axis(field, one, two):
    idx = frozen([bench["ROWS"][1], bench["ROWS"][3]])
    for n, value in enumerate((one, two), 1):
        first = query(idx, {field: value})["sources"][0]
        assert first["id"].endswith("#" + str(n))
        assert first["match"]["matched"] == [field]


def test_separate_groups_unknown_and_ranges():
    match = query(frozen([bench["ROWS"][-1]]), target)["sources"][0]["match"]
    assert set(match["matched"]) != {"device", "model", "input_tokens"}
    assert match["different"]
    idx = frozen([("要求输入长度超过4096词元。", "未披露设备。", "")])

    def assess(n):
        return query(idx, dict(input_tokens=n))["sources"][0]["match"]

    assert assess(4096)["conflict"] == ["input_tokens"]
    assert assess(4097)["matched"] == ["input_tokens"]
    assert assess([4096, 4100])["partial"] == ["input_tokens"]
    assert query(idx, {"device": "a5"})["sources"][0]["match"]["unknown"] == ["device"]
    assert edition(incomplete=True).query(LookupRequest(keywords="prefill", conditions=target))[
        "partial"
    ]
    assert idx.query(LookupRequest(keywords="unrelated", conditions=target))["status"] == "miss"


@pytest.mark.parametrize(
    "bad",
    [
        {},
        {"device": "not a tag"},
        {"other": "secret"},
        {"tp": True},
        {"concurrency": 0},
        {"input_tokens": [None, None]},
        {"output_tokens": [6, 2]},
        {"input_tokens": [1, 2, 3]},
        {"pp": "2"},
    ],
)
def test_invalid_conditions(bad):
    with pytest.raises(ValidationError):
        LookupRequest(keywords="prefill", conditions=bad)


def test_schema_and_real_http_projection():
    view = SimpleNamespace(lookup=frozen())
    app = _BoundaryFastAPI(
        boundary_config=SimpleNamespace(origin=ORIGIN, host="workbench.example"),
        static_token=StaticCacheToken(),
    )
    app.include_router(reader_router(lambda: view, negotiate_encoding))
    with TestClient(app, base_url=ORIGIN) as client:
        assert "conditions" in client.get(PATH + "/schema").json()["inputSchema"]["properties"]
        response = client.post(
            PATH,
            json={"keywords": "attention kernel", "conditions": target},
            headers={"Origin": ORIGIN},
        )
        assert response.status_code == 200
        assert response.json() == query(view.lookup, target)


def test_mcp_conditions_and_old_server():
    module = _lookup_script()
    answer = query(frozen(), target)
    for http, expected in ((200, "hit"), (422, "conditions_rejected")):
        client = _Client([_Response(http, answer)])
        call = module.build_server(client).tools["sage_lookup"]
        result = asyncio.run(call("attention kernel", conditions=target))
        assert result["status"] == expected
        assert len(client.calls) == 1 and client.calls[0][0].payload["conditions"] == target


def test_unrelated_metric_does_not_hide_known_mismatch():
    idx = frozen([("算法。", "实测 910B2。吞吐提升。", "")])
    match = query(idx, {"device": "gb200"})["sources"][0]["match"]
    assert match["grade"] == "transfer" and match["different"] == ["device"]


def test_legacy_label_uses_only_the_sealed_body():
    from research_workbench.lookup_ranking import evidence
    from research_workbench.public_daily_index import _legacy_role

    entry = SimpleNamespace(
        work="test",
        roles=(),
        legacy_roles=(_legacy_role([{"text": "效果与边界：实测 H100"}]), None),
    )
    groups = evidence(entry, "current", {0: "实测 910B2。", 1: "实测 GB200。"})
    assert len(groups) == 1 and groups[0]["facts"]["device"][0]["value"] == "910b2"
