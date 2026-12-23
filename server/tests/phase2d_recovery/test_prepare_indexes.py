import sqlite3
from contextlib import closing

import pytest
from test_agent_v4_storage_and_kb import ADMIN, OWNER

from research_workbench import prepare_indexes
from research_workbench.agent_storage import recovery
from research_workbench.agent_storage.control_schema import CONTROL_INDEXES, verify_control_plane_v4
from research_workbench.agent_storage.user_kb_store import PRIVATE_INDEXES, PROJECT_INDEXES
from research_workbench.feedback_store import FeedbackStore
from research_workbench.runtime import InstanceLock


def _old_store(private, owner):
    with private.transaction(owner) as db:
        for name in PROJECT_INDEXES.current:
            db.execute(f"DROP INDEX {name}")
        db.execute("DROP INDEX session_messages")
        db.execute("DROP INDEX notes_head_sequence")
        db.execute("DROP INDEX notes_wire_target")
        db.execute(
            "CREATE INDEX notes_export_sequence ON note_sync_cursors(updated_at,source_app) WHERE source_app GLOB '@notes-v1:item:*'"
        )
        db.execute("CREATE INDEX custom_session_index ON agent_sessions(session_id,last_active_at)")
        db.execute(
            "INSERT INTO note_sync_cursors VALUES(?,?,?)",
            ("@notes-v1:item:demo", '{"operation":"delete"}', 951),
        )
    assert private.pool.evict(owner)
    return private.data_dir / "private-agents" / owner / "agent_kb.sqlite3"


def _snapshot(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        return (
            {name for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='index'")},
            db.execute("SELECT * FROM agent_kb_meta").fetchall(),
            db.execute("SELECT * FROM note_sync_cursors ORDER BY source_app").fetchall(),
        )


def test_fenced_upgrade_preserves_content_and_feedback_authority(control, private):
    data = private.data_dir
    path = _old_store(private, OWNER)
    feedback = FeedbackStore(data)
    with feedback.transaction(write=True) as db:
        db.execute("DROP INDEX reaction_authors")
    with control.transaction() as db:
        for index in CONTROL_INDEXES.current:
            db.execute(f"DROP INDEX {index}")
    owner_before = _snapshot(path)
    journal = feedback.journal.read_bytes()
    plan = prepare_indexes.prepare(data)
    assert plan == dict(
        databases=3,
        changed=0,
        pending=3,
        creates=4 + len(PROJECT_INDEXES.current) + len(CONTROL_INDEXES.current),
        drops=1,
    )
    assert _snapshot(path) == owner_before
    with InstanceLock(data), pytest.raises(recovery.OperationError) as failure:
        prepare_indexes.prepare(data, apply=True)
    assert failure.value.exit_code == 6
    assert _snapshot(path) == owner_before
    with feedback.transaction(write=True), pytest.raises(recovery.OperationError) as failure:
        prepare_indexes.prepare(data, apply=True)
    assert failure.value.exit_code == 6
    assert _snapshot(path) == owner_before
    assert prepare_indexes.prepare(data, apply=True) == {**plan, "pending": 0, "changed": 3}
    verify_control_plane_v4(control.database_path)
    with control.connection() as db:
        assert not CONTROL_INDEXES.changes(db)
    indexes, metadata, records = _snapshot(path)
    assert "custom_session_index" in indexes and "notes_export_sequence" not in indexes
    assert set(PRIVATE_INDEXES.current) | set(PROJECT_INDEXES.current) <= indexes
    assert (metadata, records) == owner_before[1:]
    assert prepare_indexes.prepare(data, apply=True)["changed"] == 0
    assert prepare_indexes.prepare(data)["pending"] == 0
    assert feedback.journal.read_bytes() == journal
    with feedback.transaction() as db:
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name='reaction_authors'").fetchone()
    with private.connection(OWNER) as db:
        assert db.total_changes == 0


@pytest.mark.parametrize("damage", ["identity", "collision", "restore", "missing", "control"])
def test_preflight_all_stores_before_changing_any(control, private, damage):
    data = private.data_dir
    paths = sorted((_old_store(private, OWNER), _old_store(private, ADMIN)))
    if damage == "control":
        with control.transaction() as db:
            db.execute("DROP INDEX wb_calls_by_turn")
            db.execute("CREATE INDEX wb_calls_by_turn ON wb_agent_calls(call_id)")
    elif damage == "restore":
        (data / "restore-pending.json").touch()
    elif damage == "missing":
        (data / ".quality-feedback-initialized").touch()
    else:
        with closing(sqlite3.connect(paths[1])) as db, db:
            if damage == "identity":
                db.execute("UPDATE agent_kb_meta SET owner_user_id=?", (paths[0].parent.name,))
            else:
                db.execute("CREATE INDEX session_messages ON agent_messages(message_id)")
    before = [_snapshot(path) for path in paths]
    with pytest.raises(recovery.OperationError):
        prepare_indexes.prepare(data, apply=True)
    assert [_snapshot(path) for path in paths] == before


def test_failed_index_build_rolls_back_and_retries(control, private, monkeypatch):
    path = _old_store(private, OWNER)
    before = _snapshot(path)
    check = prepare_indexes._check

    def interrupt(db):
        if db.in_transaction:
            raise sqlite3.OperationalError("simulated interruption")
        check(db)

    with monkeypatch.context() as patch:
        patch.setattr(prepare_indexes, "_check", interrupt)
        with pytest.raises(recovery.OperationError):
            prepare_indexes.prepare(private.data_dir, apply=True)
    assert _snapshot(path) == before
    assert prepare_indexes.prepare(private.data_dir, apply=True)["changed"] == 1
    assert prepare_indexes.prepare(private.data_dir)["pending"] == 0
