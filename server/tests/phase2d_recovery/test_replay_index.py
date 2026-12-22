"""Warm online reads must retain all durable revocation and rollback checks."""

import mmap
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from types import SimpleNamespace
from uuid import uuid4

import pytest
from test_agent_v4_storage_and_kb import ADMIN, NOW, OWNER, REPORT

from research_workbench.agent_storage import replay_index as index
from research_workbench.agent_storage import revocation_log as log
from research_workbench.agent_storage.cold_retention import _append_private_journal
from research_workbench.agent_storage.control_pool import ControlConnections
from research_workbench.agent_storage.control_schema import ControlPathError


@contextmanager
def warm(store):
    data = store.database_path.parent
    cfg = SimpleNamespace(data_dir=data, revocation_dir=data / "revocations")
    with index.installed(cfg):
        with store.connection() as db:
            assert index.replayed(data, db)
        yield cfg


def test_private_rollback_and_new_owner_do_not_reuse_applied_state(enrolled, private):
    sid = private.create_session(OWNER, title="secret")
    data = private.data_dir
    with warm(enrolled):
        log.record_revocation(data, kind="session", owner_user_id=OWNER, target_id=sid)
        with private.connection(OWNER) as db:
            assert db.execute("SELECT deleted_at FROM agent_sessions").fetchone()[0] is not None
            assert index.replayed(data, db, owner=OWNER)
            # A restored payload needs replay even if all cursor rows survived.
            db.execute("UPDATE agent_sessions SET deleted_at=NULL,title='stale'")
        with private.connection(OWNER) as db:
            assert (
                db.execute(
                    "SELECT count(*) FROM agent_sessions WHERE deleted_at IS NULL OR title!=''"
                ).fetchone()[0]
                == 0
            )
        other = private.create_session(ADMIN, title="other")
        log.record_revocation(data, kind="session", owner_user_id=ADMIN, target_id=other)
        with private.connection(ADMIN) as db:
            assert db.execute("SELECT deleted_at FROM agent_sessions").fetchone()[0] is not None


def test_recheck_control_effects_and_new_epoch(enrolled):
    data = enrolled.database_path.parent
    with warm(enrolled):
        assert enrolled.set_member_role(OWNER, "viewer") == 2
        assert enrolled.get_member_authz(OWNER)["role"] == "viewer"
        with enrolled.connection() as db:
            assert index.replayed(data, db)
            db.execute(
                "UPDATE wb_auth_members SET role='researcher',authz_version=1 WHERE user_id=?",
                (OWNER,),
            )
        assert enrolled.get_member_authz(OWNER)["role"] == "viewer"
        enrolled.set_member_role(OWNER, "researcher")
        assert enrolled.get_member_authz(OWNER)["authz_version"] == 3


def test_private_journal_before_and_after_first_delete(enrolled, private):
    private.upsert_kb_source(OWNER, REPORT, readable_until=NOW + 100)
    data = private.data_dir
    path = data / "private-agents" / OWNER / "private-deletions.jsonl"
    path.touch(mode=0o600)
    with warm(enrolled):
        with private.connection(OWNER) as db:
            assert index.replayed(data, db, owner=OWNER)
        _append_private_journal(private, OWNER, REPORT, NOW)
        with enrolled.connection() as db:
            assert index.replayed(data, db)
        with private.connection(OWNER) as db:
            assert (
                db.execute("SELECT state FROM kb_sources WHERE source_id=?", (REPORT,)).fetchone()[
                    0
                ]
                == "deleted"
            )
            assert index.replayed(data, db, owner=OWNER)
            db.execute(
                "DELETE FROM note_sync_cursors WHERE source_app GLOB ?", (log.PREFIX + "legacy:*",)
            )
            assert not index.replayed(data, db, owner=OWNER)
        with private.connection(OWNER) as db:
            assert index.replayed(data, db, owner=OWNER)
        with path.open("ab") as stream:
            stream.write(b"partial")
        with pytest.raises(log.RevocationError):
            enrolled.get_member_authz(OWNER)


@pytest.mark.parametrize("damage", ["append", "replace", "mode", "pending", "legacy", "binding"])
def test_unchanged_checkpoint_cannot_hide_authority_changes(enrolled, damage):
    with warm(enrolled) as cfg:
        path = cfg.revocation_dir / "control" / "revocations.jsonl"
        if damage == "append":
            with path.open("ab") as f:
                f.write(b"incomplete")
        elif damage == "replace":
            alternate = path.with_suffix(".next")
            alternate.write_bytes(b"corrupt")
            alternate.chmod(0o600)
            os.replace(alternate, path)
        elif damage == "mode":
            path.chmod(0o644)
        elif damage == "pending":
            (cfg.data_dir / "restore-pending.json").symlink_to("unavailable")
        elif damage == "legacy":
            legacy = cfg.data_dir / "workbench.deletions.jsonl"
            legacy.write_bytes(b"partial")
            legacy.chmod(0o600)
        else:
            (cfg.data_dir / "recovery-layout.json").write_bytes(b"{}")
        with pytest.raises(log.RevocationError):
            enrolled.get_member_authz(OWNER)


@pytest.mark.parametrize("failure", ["overflow", "unavailable", "capacity"])
def test_loss_of_cache_never_suppresses_new_revocation(enrolled, monkeypatch, failure):
    with warm(enrolled):
        if failure == "unavailable":

            def exhausted():
                raise OSError("no watcher")

            monkeypatch.setattr(index, "_inotify_functions", exhausted)
        elif failure == "overflow":
            monkeypatch.setattr(index._Watch, "clean", lambda self: False)
        else:
            monkeypatch.setattr(index, "_MAX_BYTES", 1)
        assert enrolled.set_member_role(OWNER, "viewer") == 2
        assert enrolled.get_member_authz(OWNER)["role"] == "viewer"


def test_changed_authority_without_a_watch_event_is_revalidated(enrolled, monkeypatch):
    with warm(enrolled) as cfg:
        monkeypatch.setattr(index._Watch, "clean", lambda self: True)
        with (cfg.revocation_dir / "control" / "head.json").open("r+b") as f:
            with mmap.mmap(f.fileno(), 0) as view:
                view[0] = ord("!")
                view.flush()
        with pytest.raises(log.RevocationError):
            enrolled.get_member_authz(OWNER)


def test_source_check_in_writer_does_not_contend_with_own_replay(enrolled):
    """An unrelated owner enrolls while a turn completes inside the writer."""
    with warm(enrolled) as cfg, ThreadPoolExecutor(1) as other:
        with pytest.raises(ValueError, match="abort"), enrolled.transaction() as db:
            db.execute("UPDATE wb_auth_members SET role='viewer' WHERE user_id=?", (OWNER,))
            assert other.submit(enrolled.get_member_authz, OWNER).result(2)["role"] == "researcher"
            log.record_revocation(
                cfg.data_dir, kind="local_file", owner_user_id=ADMIN, target_id=str(uuid4())
            )
            assert enrolled.get_member_authz(OWNER)["role"] == "viewer"
            with pytest.raises(RuntimeError, match="nested"), enrolled.transaction():
                pytest.fail("must not acquire another write lease")
            raise ValueError("abort")
        assert enrolled.get_member_authz(OWNER)["role"] == "researcher"
        with enrolled.connection() as db:
            assert index.replayed(cfg.data_dir, db)


def test_running_pool_leases_are_exclusive_and_cleanup_on_error(enrolled):
    with closing(ControlConnections(enrolled.database_path, keep=2)) as pool:
        with pool.borrow() as writer:
            writer.execute("BEGIN IMMEDIATE")
            writer.execute("INSERT INTO wb_runtime_meta VALUES('temp-write','pending')")
            with pool.borrow() as observer:
                assert (
                    observer.execute(
                        "SELECT 1 FROM wb_runtime_meta WHERE key='temp-write'"
                    ).fetchone()
                    is None
                )
                observer.execute("PRAGMA query_only=ON")

        def writer_job(i):
            with pool.borrow() as db:
                assert not db.in_transaction
                assert db.execute("PRAGMA query_only").fetchone()[0] == 0
                db.execute("INSERT INTO wb_runtime_meta VALUES(?,?)", (f"test-{i}", "ok"))

        with ThreadPoolExecutor(4) as workers:
            list(workers.map(writer_job, range(32)))
        with pytest.raises(ValueError), pool.borrow() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT INTO wb_runtime_meta VALUES('failed-write','pending')")
            raise ValueError
        with pool.borrow() as db:
            assert (
                db.execute(
                    "SELECT count(*) FROM wb_runtime_meta WHERE key GLOB 'test-*'"
                ).fetchone()[0]
                == 32
            )
            assert not db.execute(
                "SELECT 1 FROM wb_runtime_meta WHERE key IN ('failed-write','temp-write')"
            ).fetchone()
            held = db
    with pytest.raises(sqlite3.ProgrammingError):
        held.execute("SELECT 1")


def test_warm_checkout_refuses_main_database_replacement_even_if_name_restored(enrolled):
    path = enrolled.database_path
    with closing(ControlConnections(path)) as pool:
        with pool.borrow():
            pass
        saved = path.with_suffix(".retired")
        path.rename(saved)
        saved.rename(path)
        with pytest.raises(ControlPathError):
            with pool.borrow():
                pytest.fail("lost the continuity of a pinned path")
