"""Deterministic checks for the user-visible model budget and exact citations."""

from contextlib import nullcontext
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from research_workbench.agent_skills.nature_skill_prompts import normalize_heading
from research_workbench.agent_skills.output_verification import parse_research_citations
from research_workbench.agent_skills.skill_charges import budget, run_charges


def test_attempt_costs_keep_pending_distinct_from_zero_and_do_not_round():
    rows = [
        ("ingest_evidence", 1, "completed", "none", 0),
        ("causal_chain_reading", 1, "failed", "settled", 2**60 + 1),
        ("causal_chain_reading", 2, "failed", "unknown_pending", 0),
    ]
    db = SimpleNamespace(execute=lambda sql, args: rows)
    row = {"state": "failed", "workflow_version": "research-v2", "revision": 7}
    store = SimpleNamespace(access=lambda actor, rid: nullcontext((db, None, row, None)))
    receipt = run_charges(store, None, "owner", "run")
    assert [a["amountNusd"] for a in receipt["attempts"]] == ["0", str(2**60 + 1), None]
    assert receipt["attempts"][-1]["status"] == "pending"
    row["state"] = "revoked"
    with pytest.raises(HTTPException):
        run_charges(store, None, "owner", "run")


def test_preview_estimate_and_account_balance_are_distinct():
    store = SimpleNamespace(
        packet_config=SimpleNamespace(
            configured=True, max_cost_nusd=10**10, max_request_bytes=65536
        ),
        ledger=SimpleNamespace(
            get_dual_track_usage=lambda member: {
                "track2": {"configured": True, "remaining": {"costNusd": 123456789}}
            }
        ),
    )
    assert budget(store, None, 6) == {"remainingNusd": "123456789", "estimateNusd": str(6 * 10**10)}


def test_prefixed_span_needs_exact_authorized_source_never_a_guessed_page():
    sid = "abcdef0123456789"
    spans = {sid: dict(text="已授权原文", evidenceId="paper", page=11, sourceKey="local_file:p")}
    parsed = parse_research_citations(f"原文[材料:{sid}]", spans)
    assert parsed.markdown == "原文[材料:paper p.11]"
    assert parsed.cited == {sid}
    for key in [sid[:10], sid[:-1] + "0", sid + " p.12"]:
        assert not parse_research_citations(f"原文[材料:{key}]", spans).cited


def test_heading_decoration_does_not_change_report_structure():
    assert normalize_heading("**实验与结果**") == "实验与结果"
    assert normalize_heading("实验与结果不明") != "实验与结果"
    assert normalize_heading("**实验与结果") != "实验与结果"
