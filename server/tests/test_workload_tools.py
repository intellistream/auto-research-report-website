import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import test_workbench_auth as auth
import test_workload_receipts as receipts
from fastapi import HTTPException

from research_workbench import workload_tools as wt

members = receipts.members

ROOT = "/api/workloads/v1/"


def test_capture_only_accepts_numeric_data_once_for_owner(members):
    a, b, cli = members
    start = ROOT + "traffic/start"
    assert b.post(start, json={}).status_code == 403
    slot = b.post(start, json={}, headers=auth.csrf(b)).json()
    read = ROOT + "traffic/read"
    payload = {"slot": slot["slot"]}
    assert a.post(read, json=payload, headers=auth.csrf(a)).status_code == 404
    assert b.post(read, json=payload, headers=auth.csrf(b)).json() == {"capture": None}
    send = ROOT + "traffic/send"
    headers = {"Origin": auth.ORIGIN, "Authorization": "Trace " + slot["proof"]}
    row = [0, 10, 1, 0] + [None] * 12
    data = {"layer": 0, "rows": [row]}
    assert cli.post(send, json=data).status_code == 403
    for bad in [
        dict(data, prompt="secret"),
        dict(data, rows=[["user"] + row[1:]]),
        dict(data, layer=2),
        dict(data, rows=[row] * 129),
    ]:
        res = cli.post(send, json=bad, headers=headers)
        assert res.status_code == 422 and "secret" not in res.text
    assert cli.post(send, json=data, headers=headers).status_code == 200
    assert cli.post(send, json=data, headers=headers).status_code == 409
    assert b.post(read, json=payload, headers=auth.csrf(b)).json()["capture"] == data
    assert b.post(read, json=payload, headers=auth.csrf(b)).status_code == 404
    assert cli.post(send, json=data, headers=headers).status_code == 409


def test_no_automatic_model_or_leak(members):
    _, b, _ = members
    endpoint = ROOT + "suggest"
    assert b.post(endpoint, json={"request": "my api_key"}, headers=auth.csrf(b)).status_code == 400
    assert b.post(endpoint, json={"request": "长文档问答"}, headers=auth.csrf(b)).status_code == 503


def test_only_reviewed_model_reply_shape(monkeypatch):
    from dataclasses import dataclass

    from research_workbench.agent_runtime import answer_llm as llm

    @dataclass
    class Settings:
        max_tokens: int = 1024
        max_cost_nusd: int = 100

    class Fake:
        answer = {"recipe": "GSM8K 4条", "reason": "短问题"}

        def __init__(self, config):
            assert config.max_tokens == 512

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def complete(self, messages, json_mode, before_send):
            assert json_mode
            await before_send()
            return SimpleNamespace(
                text=json.dumps(self.answer),
                cost_nusd=10,
                input_tokens=3,
                output_tokens=4,
            )

    monkeypatch.setattr(llm, "OpenAICompatibleAnswerLLMClient", Fake)
    budget = Mock()
    config = SimpleNamespace(answer_llm=Settings())
    assert asyncio.run(wt.suggest(config, budget, "short")) == Fake.answer
    assert budget.sent.call_count == budget.settle.call_count == 1
    Fake.answer = {"shell": "invalid"}
    with pytest.raises(HTTPException):
        asyncio.run(wt.suggest(config, budget, "short"))


def test_selective_schema_matches_site_and_blocks_bad_or_unselected_fields():
    from pathlib import Path

    spec = json.loads(
        (Path(__file__).resolve().parents[2] / "workloads" / "collection-fields.json").read_text()
    )
    assert {k: t for choices in spec.values() for k, _, __, t in choices} == wt.BUSINESS_FIELDS
    good = dict(version=2, fields=["output_tokens"], scope="accepted", skipped=0, rows=[[20]])
    assert wt.validate_capture(good) == good
    for change in [
        {"fields": ["prompt"]},
        {"fields": ["cached_tokens"]},
        {"fields": ["output_tokens", "output_tokens"], "rows": [[1, 2]]},
        {"rows": [[1, "raw"]]},
        {"rows": [["raw"]]},
        {"rows": [[True]]},
        {"rows": [[None]]},
        {"fields": ["stream", "first_ms"], "rows": [[0, 1]]},
        {"scope": "personal"},
        {"fields": ["first_ms", "end_ms"], "rows": [[2, 1]]},
        {"rows": [[1]] * 129},
        {"fields": ["session"], "rows": [[0]]},
        {"authorization": "bad"},
    ]:
        with pytest.raises(ValueError):
            wt.validate_capture({**good, **change})


@pytest.mark.parametrize(
    "selection",
    [
        {"output_tokens": "count"},
        {
            "input_tokens": "count",
            "output_tokens": "count",
            "session": "group",
            "turn": "count",
            "tool_ms": "time",
            "image_count": "count",
            "prefix": "group",
            "first_ms": "time",
            "admitted_ms": "time",
            "attempt": "count",
        },
        {
            "arrival_ms": "time",
            "business": "group",
            "model": "group",
            "status": "status",
            "search_ms": "time",
            "score": "score",
        },
    ],
)
def test_downloaded_selection_anonymizes_and_delivers_to_its_browser(
    tmp_path, monkeypatch, members, selection
):
    import re
    import types
    from pathlib import Path

    source = Path(__file__).resolve().parents[2] / "workloads" / "collector.py"
    code = re.sub(
        r'(?ms)^SELECTED = .*?^SCOPE = "unknown"',
        "SELECTED = " + json.dumps(selection) + '\nSCOPE = "sample"',
        source.read_text(encoding="utf-8"),
    )
    module = types.ModuleType("example")
    exec(compile(code, "collector.py", "exec"), module.__dict__)
    assert module.SELECTED == selection
    _, owner, cli = members
    slot = owner.post(ROOT + "traffic/start", json={}, headers=auth.csrf(owner)).json()
    monkeypatch.chdir(tmp_path)

    class Local:
        def __init__(self, host, timeout):
            assert host == "workbench.sage.org.ai"

        def request(self, method, url, raw, headers):
            assert b"private" not in raw
            headers["Origin"] = auth.ORIGIN
            self.r = cli.post(url, content=raw, headers=headers)

        def getresponse(self):
            return SimpleNamespace(status=self.r.status_code)

        def close(self):
            pass

    monkeypatch.setattr(module, "HTTPSConnection", Local)
    monkeypatch.setattr(module, "getpass", lambda prompt: slot["proof"])
    monkeypatch.setattr(
        module, "os", SimpleNamespace(**{**vars(module.os), "isatty": lambda _: True})
    )
    for n in range(2):
        with module.request(
            input_tokens=128,
            session="private-session",
            turn=n + 1,
            prefix="private-user",
            prompt="private text",
        ) as m:
            m.update(
                output_tokens=12,
                tool_ms=4,
                image_count=0,
                first_ms=0,
                admitted_ms=0,
                attempt=n,
                business="private-customer",
                model="private-model",
                search_ms=60,
                score=80,
                batch_size=6,
                cached_tokens=44,
                queue_ms=1,
            )
    module.finish()
    result = owner.post(
        ROOT + "traffic/read", json={"slot": slot["slot"]}, headers=auth.csrf(owner)
    ).json()["capture"]
    assert result == json.loads(next(tmp_path.glob("traffic-*.json")).read_text())
    assert result["fields"] == list(selection) and result["scope"] == "sample"
    assert len(result["rows"]) == 2
    assert "private" not in json.dumps(result)
    for i, values in enumerate(result["rows"]):
        row = dict(zip(result["fields"], values, strict=True))
        assert len(values) == len(selection)
        if "session" in selection:
            assert row["session"] == row["prefix"] == 1
            assert row["turn"] == i + 1 and row["tool_ms"] == 4
        if "business" in selection:
            assert row["business"] == row["model"] == 1 and row["score"] == 80
        if "output_tokens" in selection:
            assert row["output_tokens"] == 12


def test_selected_capture_shared_call_namespace():
    data = dict(version=2, scope="all", fields=["call", "parent", "session"], skipped=0)
    valid = dict(data, rows=[[19_999, 20_000, 10_000]])
    assert wt.validate_selected(valid) == valid
    for row in [[20_001, 1, 1], [1, 20_001, 1], [1, 1, 10_001], [0, 1, 1]]:
        with pytest.raises(ValueError):
            wt.validate_selected(dict(data, rows=[row]))
