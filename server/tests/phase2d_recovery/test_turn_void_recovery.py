"""Versioned control-fence migration and official backup/restore persistence."""

import sqlite3
from contextlib import closing

import pytest
from test_agent_v4_storage_and_kb import NOW, OWNER
from test_turn_void_tombstone import DECISION, reserve, void

from research_workbench.agent_storage import (
    ControlPlaneStore,
    ControlSchemaError,
    ControlStoreError,
    migrate_control_plane_to_v4,
    recovery,
    verify_control_plane_v4,
)
from research_workbench.agent_storage import control_schema as schema
from research_workbench.archive_backup import backup_v4
from research_workbench.restore import restore_v4

from ._support import COMMIT


def configure(control):
    control.configure_agent_meta(
        OWNER,
        daily_turn_limit=100,
        daily_token_limit=100000,
        daily_cost_nusd_limit=1000000,
        execution_limit=100,
        stream_limit=2,
        burst_60s_limit=100,
    )


def legacy_v4(control):
    """Exact pre-extension schema, retaining the old v4 auth and user versions."""
    with control.transaction() as db:
        for sql in schema.TURN_VOID_TRIGGERS:
            db.execute("DROP TRIGGER " + sql.split()[2])
        db.execute("DROP TABLE wb_agent_turn_void_tombstones")
        db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (schema.TURN_VOID_SCHEMA_KEY,))


def dump(path):
    with closing(sqlite3.connect(path)) as db:
        return list(db.iterdump())


def test_pr526_control_upgrade_is_atomic_preserves_sessions_and_is_read_only_on_rerun(control):
    token = control.create_v4_session(OWNER)
    legacy_v4(control)
    path = control.database_path
    with closing(sqlite3.connect(path)) as db:
        before = db.execute("SELECT * FROM wb_auth_sessions").fetchall()
        versions = db.execute("PRAGMA user_version").fetchone()
    raw = path.read_bytes()
    assert len(verify_control_plane_v4(path).tables) == 36
    assert path.read_bytes() == raw
    result = migrate_control_plane_to_v4(path)
    assert result.upgraded and len(result.status.tables) == 37
    assert result.sessions_invalidated == result.session_epochs_reset == 0
    with closing(sqlite3.connect(path)) as db:
        assert schema.verify_turn_void_schema(db)
        assert db.execute("SELECT * FROM wb_auth_sessions").fetchall() == before
        assert db.execute("PRAGMA user_version").fetchone() == versions
    assert control.verify_session_authz(token) is not None
    raw = path.read_bytes()
    assert not migrate_control_plane_to_v4(path).upgraded
    assert path.read_bytes() == raw


def test_opening_old_live_store_upgrades_before_any_admission(control):
    legacy_v4(control)
    live = ControlPlaneStore(control.database_path, clock=lambda: NOW)
    configure(live)
    assert void(live) == DECISION
    with pytest.raises(ControlStoreError) as caught:
        reserve(live)
    assert caught.value.code == "turn_submission_voided"


def test_failed_extension_install_rolls_back_every_schema_and_marker_change(control, monkeypatch):
    legacy_v4(control)
    before = dump(control.database_path)
    original = schema._execute_schema

    def interrupted(db, ddl):
        original(db, ddl)
        if ddl == schema.TURN_VOID_DDL:
            raise sqlite3.OperationalError("synthetic migration interruption")

    monkeypatch.setattr(schema, "_execute_schema", interrupted)
    with pytest.raises(ControlSchemaError):
        migrate_control_plane_to_v4(control.database_path)
    assert dump(control.database_path) == before


@pytest.mark.parametrize(
    "damage",
    [
        "missing-table",
        "missing-marker",
        "wrong-version",
        "missing-trigger",
        "changed-trigger",
        "wrong-index",
        "extra-column",
    ],
)
def test_incomplete_or_tampered_extension_is_never_repaired_by_verification(control, damage):
    with control.transaction() as db:
        if damage == "missing-table":
            db.execute("DROP TABLE wb_agent_turn_void_tombstones")
        elif damage == "missing-marker":
            db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (schema.TURN_VOID_SCHEMA_KEY,))
        elif damage == "wrong-version":
            db.execute(
                "UPDATE wb_runtime_meta SET value='2' WHERE key=?", (schema.TURN_VOID_SCHEMA_KEY,)
            )
        elif damage.endswith("trigger"):
            db.execute("DROP TRIGGER wb_agent_turn_void_no_delete")
            if damage == "changed-trigger":
                db.execute(
                    "CREATE TRIGGER wb_agent_turn_void_no_delete BEFORE DELETE ON wb_agent_turn_void_tombstones BEGIN SELECT 1; END"
                )
        elif damage == "wrong-index":
            db.execute(
                "CREATE INDEX unexpected_void_index ON wb_agent_turn_void_tombstones(request_digest)"
            )
        else:
            db.execute("ALTER TABLE wb_agent_turn_void_tombstones ADD COLUMN prompt TEXT")
    before = control.database_path.read_bytes()
    for action in (verify_control_plane_v4, migrate_control_plane_to_v4):
        with pytest.raises(ControlSchemaError):
            action(control.database_path)
        assert control.database_path.read_bytes() == before


def test_official_backup_verify_restore_retains_fence_and_immutable_triggers(enrolled, tmp_path):
    configure(enrolled)
    assert void(enrolled) == DECISION
    backup, target = tmp_path / "backup", tmp_path / "restored"
    saved = backup_v4(enrolled.database_path.parent, backup, source_commit=COMMIT, dry_run=False)
    assert saved["ok"]
    result = restore_v4(
        backup,
        target,
        manifest_sha256=saved["result"]["manifest_sha256"],
        revocation_dir=enrolled.database_path.parent / "revocations",
        dry_run=False,
    )
    assert result["ok"] and result["recovery_ready"]
    assert recovery.verify_v4(target)["ok"]
    assert recovery.version_inventory(target)["agent_turn_void"] == 1
    restored = ControlPlaneStore(target / "workbench.sqlite3", clock=lambda: NOW)
    # Restore globally fences authorization. The tombstone remains regardless
    # of that independent epoch change or the generation-blocked wallet guard.
    with restored.connection() as db:
        tombstone = dict(db.execute("SELECT * FROM wb_agent_turn_void_tombstones").fetchone())
    assert tombstone["authz_version"] == 1
    for sql in (
        "DELETE FROM wb_agent_turn_void_tombstones",
        "UPDATE wb_agent_turn_void_tombstones SET authz_version=2",
    ):
        with pytest.raises(sqlite3.IntegrityError), restored.transaction() as db:
            db.execute(sql)
    epoch = restored.get_member_authz(OWNER)["authz_version"]
    from test_turn_receipt_contract import BODY

    from research_workbench.agent_runtime.ledger import request_digests

    digest, request = request_digests("session", BODY, "original-key")
    with pytest.raises(ControlStoreError) as caught:
        restored.reserve_agent_turn(
            OWNER,
            "session",
            idempotency_digest=digest,
            request_digest=request,
            authz_version=epoch,
            reserved_tokens=0,
            reserved_cost_nusd=0,
            price_version="synthetic",
        )
    assert caught.value.code == "turn_submission_voided"
    with restored.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_usage_ledger").fetchone()
