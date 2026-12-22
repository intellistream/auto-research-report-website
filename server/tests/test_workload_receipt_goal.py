import pytest
from fastapi import HTTPException
from test_workload_receipts import receipt

from research_workbench.workload_receipts import Receipt, normalized, save


def test_goal_roundtrip_and_conflicts(tmp_path):
    d = receipt()
    d.update(version=2, submitted=d["planned"], finished=d["planned"])
    old = Receipt(**d)
    assert "goal" not in normalized(old)
    good = Receipt(**d, goal="success:100")
    assert normalized(good)["goal"] == "success:100"
    db = tmp_path / "records.sqlite"
    assert not save(db, "r", good)["duplicate"]
    assert save(db, "r", good)["duplicate"]
    with pytest.raises(HTTPException) as err:
        save(db, "r", Receipt(**d, goal="ttft:1"))
    assert err.value.status_code == 409
    for bad in ("success:101", "correct:0", "x:20", "tail:-1", "ttft:1.5"):
        with pytest.raises(ValueError):
            Receipt(**d, goal=bad)


def test_diagnostic_requires_single_token_evidence(tmp_path):
    d = receipt()
    d.update(
        version=3,
        diagnostic="prefill-1",
        at_limit=1,
        input_tokens=78,
        output_tokens=2,
        success=2,
        tpot_ms=None,
        correct=None,
        goal="ttft:300",
    )
    r = Receipt(**d)
    assert normalized(r) == d
    assert not save(tmp_path / "records.sqlite", "r", r)["duplicate"]
    assert save(tmp_path / "records.sqlite", "r", r)["duplicate"]
    for change in (
        {"at_limit": 3},
        {"diagnostic": None},
        {"version": 2},
        {"input_tokens": 1},
        {"correct": 1},
        {"goal": "throughput:10"},
        {"output_tokens": 3},
        {"tpot_ms": 0},
    ):
        with pytest.raises(ValueError):
            Receipt(**{**d, **change})
