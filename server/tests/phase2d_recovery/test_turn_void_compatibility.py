"""Current and genuine pre-extension v4 gates retain exact read-only contracts."""

import runpy
from pathlib import Path

import pytest
from test_agent_v4_storage_and_kb import ADMIN, OWNER

from research_workbench.agent_storage.control_schema import EXPECTED_WEBSITE_V4_TABLES
from research_workbench.archive_contract import (
    WORKSPACE_TABLES,
    ArchiveMigrationRequired,
    require_archive_schema,
)

from .test_turn_void_recovery import legacy_v4


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("workspace", [False, True])
def test_archive_gate_accepts_exact_current_and_pre_void_v4_without_writing(
    control, legacy, workspace
):
    if legacy:
        legacy_v4(control)
    if not workspace:
        with control.transaction() as db:
            for table in WORKSPACE_TABLES:
                db.execute(f"DROP TABLE {table}")
    before = control.database_path.read_bytes()
    assert require_archive_schema(control.database_path, website=True) == 3
    assert control.database_path.read_bytes() == before


@pytest.mark.parametrize("workspace", [False, True])
def test_archive_gate_rejects_partial_void_schema_without_repair(control, workspace):
    with control.transaction() as db:
        db.execute("DELETE FROM wb_runtime_meta WHERE key='agent_turn_void_schema_version'")
        if not workspace:
            for table in WORKSPACE_TABLES:
                db.execute(f"DROP TABLE {table}")
    before = control.database_path.read_bytes()
    with pytest.raises(ArchiveMigrationRequired):
        require_archive_schema(control.database_path, website=True)
    assert control.database_path.read_bytes() == before


@pytest.mark.parametrize("fallback", [False, True])
def test_candidate_verifies_current_exact_set_and_refuses_extra_table(
    enrolled, monkeypatch, fallback
):
    import sys

    root = Path(__file__).resolve().parents[3]
    monkeypatch.syspath_prepend(str(root))
    from scripts.phase2d import _common as common
    from scripts.phase2d import verify_candidate

    for owner in (OWNER, ADMIN):
        enrolled.configure_agent_meta(owner, **common.QUOTAS)
    data = enrolled.database_path.parent
    (data / "private-agents").mkdir(mode=0o700, exist_ok=True)
    if fallback:
        original = common.optional_module
        monkeypatch.setattr(
            common,
            "optional_module",
            lambda name: None if name.endswith("control_schema") else original(name),
        )
    assert common.V4_TABLES == EXPECTED_WEBSITE_V4_TABLES
    result = verify_candidate.verify(data)
    assert result["ok"], result
    assert result["summary"]["table_count"] == len(EXPECTED_WEBSITE_V4_TABLES)
    with enrolled.transaction() as db:
        db.execute("CREATE TABLE unexpected_table(id TEXT)")
    assert not verify_candidate.verify(data)["ok"]
    assert "scripts.phase2d.verify_candidate" in sys.modules


def test_deployment_startup_reports_exact_current_count(control, monkeypatch, capsys):
    root = Path(__file__).resolve().parents[3]
    data = control.database_path.parent
    (data / "private-agents").mkdir(mode=0o700, exist_ok=True)
    startup = runpy.run_path(str(root / "deploy/phase2d/check_v4_startup.py"))
    original = Path
    startup["main"].__globals__["Path"] = (
        lambda value: data if str(value) == "/root/workbench/data" else original(value)
    )
    assert startup["main"]() == 0
    import json

    assert json.loads(capsys.readouterr().out) == {
        "ok": True,
        "table_count": len(EXPECTED_WEBSITE_V4_TABLES),
        "schema_version": 4,
    }
