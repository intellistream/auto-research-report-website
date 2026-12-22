"""Phase 2D recovery acceptance and fault injection."""

import json
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest
from test_agent_v4_storage_and_kb import ADMIN, NOW, OWNER, REPORT

from research_workbench.agent_storage import (
    EXPECTED_WEBSITE_V4_TABLES,
    get_writer_metrics_snapshot,
    reset_writer_metrics,
    writer_metrics,
)
from research_workbench.auth import AuthStore
from research_workbench.research import ResearchStore

METRIC_KEYS = {"count", "busy_count", "busy_rate", "wait_ms_p50", "wait_ms_p95", "wait_ms_max"}


def test_real_multithreaded_sqlite_busy_contention_has_exact_metrics(tmp_path):
    path = tmp_path / "writers.sqlite3"
    with closing(sqlite3.connect(path, isolation_level=None)) as holder:
        holder.execute("CREATE TABLE private_rows(value TEXT)")
        barrier = threading.Barrier(2)

        def contend():
            with closing(sqlite3.connect(path, isolation_level=None, timeout=0)) as db:
                barrier.wait(timeout=5)
                with pytest.raises(sqlite3.OperationalError) as error:
                    with writer_metrics.writer_transaction(db):
                        pytest.fail("contender acquired a held writer")
                return error.value.sqlite_errorcode & 0xFF

        reset_writer_metrics()
        with writer_metrics.writer_transaction(holder):
            holder.execute("INSERT INTO private_rows VALUES('sensitive-content-and-sql')")
            with ThreadPoolExecutor(max_workers=2) as workers:
                futures = [workers.submit(contend) for _ in range(2)]
                assert [future.result(timeout=5) for future in futures] == [sqlite3.SQLITE_BUSY] * 2
        snapshot = get_writer_metrics_snapshot()
    assert set(snapshot) == METRIC_KEYS
    assert snapshot["count"] == 3 and snapshot["busy_count"] == 2
    assert snapshot["busy_rate"] == 2 / 3
    assert 0 <= snapshot["wait_ms_p50"] <= snapshot["wait_ms_p95"] <= snapshot["wait_ms_max"]
    assert "sensitive" not in json.dumps(snapshot) and "private_rows" not in json.dumps(snapshot)


def test_real_sqlite_locked_and_busy_during_commit_are_counted_once(tmp_path):
    uri = "file:phase2d-metrics-shared?mode=memory&cache=shared"
    with (
        closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as holder,
        closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as blocked,
    ):
        holder.execute("CREATE TABLE test(value TEXT)")
        holder.execute("BEGIN IMMEDIATE")
        reset_writer_metrics()
        with pytest.raises(sqlite3.OperationalError) as error:
            with writer_metrics.writer_transaction(blocked):
                pass
        assert error.value.sqlite_errorcode & 0xFF == sqlite3.SQLITE_LOCKED
        assert get_writer_metrics_snapshot()["busy_count"] == 1
        holder.rollback()
    path = tmp_path / "commit.sqlite3"
    with (
        closing(sqlite3.connect(path, isolation_level=None, timeout=0)) as writer,
        closing(sqlite3.connect(path, isolation_level=None, timeout=0)) as reader,
    ):
        writer.execute("CREATE TABLE test(value TEXT)")
        reader.execute("BEGIN")
        reader.execute("SELECT * FROM test").fetchall()
        reset_writer_metrics()
        with pytest.raises(sqlite3.OperationalError):
            with writer_metrics.writer_transaction(writer):
                writer.execute("INSERT INTO test VALUES('private')")
        assert (
            get_writer_metrics_snapshot()["count"]
            == get_writer_metrics_snapshot()["busy_count"]
            == 1
        )
        reader.rollback()


@pytest.mark.parametrize("entrypoint", ["control", "private", "auth", "research"])
def test_every_owned_store_instruments_outermost_writers_only(control, private, entrypoint):
    private.create_session(OWNER)
    auth = AuthStore(control.database_path, clock=lambda: NOW)
    research = ResearchStore(control.database_path, clock=lambda: NOW)
    reset_writer_metrics()
    if entrypoint == "private":
        with private.transaction(OWNER) as db:
            with private.transaction(OWNER) as nested:
                assert db is nested
                nested.execute("SELECT 1")
    elif entrypoint == "research":
        with research._connection(write=True) as db:
            db.execute("SELECT 1")
    else:
        with (control if entrypoint == "control" else auth).transaction() as db:
            db.execute("SELECT 1")
    assert get_writer_metrics_snapshot()["count"] == 1


def test_reset_generation_excludes_a_real_pre_reset_transaction(tmp_path):
    path = tmp_path / "reset.sqlite3"
    acquired, finish = threading.Event(), threading.Event()

    def transaction():
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            with writer_metrics.writer_transaction(db):
                acquired.set()
                assert finish.wait(timeout=5)
                db.execute("CREATE TABLE private_content(value TEXT)")

    reset_writer_metrics()
    with ThreadPoolExecutor(max_workers=1) as worker:
        future = worker.submit(transaction)
        try:
            assert acquired.wait(timeout=5)
            assert get_writer_metrics_snapshot()["count"] == 1
            reset_writer_metrics()
        finally:
            finish.set()
        future.result(timeout=5)
    assert get_writer_metrics_snapshot() == dict(
        count=0, busy_count=0, busy_rate=0.0, wait_ms_p50=0.0, wait_ms_p95=0.0, wait_ms_max=0.0
    )


def test_control_and_private_reopen_keep_search_data_isolated(control, private):
    # Reuse the same report and node IDs. Only one owner's data is committed.
    for owner in (OWNER, ADMIN):
        private.upsert_kb_source(owner, REPORT, readable_until=NOW + 3600)
        private.upsert_kb_node(owner, "same", REPORT, body="rollbackmarker", source_version=1)
    with pytest.raises(ValueError), private.transaction(ADMIN):
        private.upsert_kb_node(ADMIN, "same", REPORT, body="newmarker", source_version=1)
        raise ValueError("roll back search change")
    private.upsert_kb_node(OWNER, "same", REPORT, body="newmarker", source_version=1)
    with control.connection() as db:
        public = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        assert public == set(EXPECTED_WEBSITE_V4_TABLES)
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    for owner in (OWNER, ADMIN):
        assert private.pool.evict(owner)
        assert private.verify_fts_integrity(owner)
        assert bool(private.search_kb_nodes(owner, "newmarker")) == (owner == OWNER)
        assert bool(private.search_kb_nodes(owner, "rollbackmarker")) == (owner == ADMIN)
        with private.connection(owner) as db:
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
            assert public.isdisjoint(tables)
            assert not db.execute("PRAGMA foreign_key_check").fetchall()


def test_writer_generation_busy_and_quantiles(monkeypatch):
    ticks = iter([value for i in range(4100) for value in (0, (i + 1) * 1_000_000)])
    monkeypatch.setattr(writer_metrics, "perf_counter_ns", lambda: next(ticks))
    with closing(sqlite3.connect(":memory:", isolation_level=None)) as db:
        reset_writer_metrics()
        for _ in range(4100):
            with writer_metrics.writer_transaction(db):
                pass
        result = get_writer_metrics_snapshot()
        assert result == dict(
            count=4100,
            busy_count=0,
            busy_rate=0.0,
            wait_ms_p50=2052.0,
            wait_ms_p95=3896.0,
            wait_ms_max=4100.0,
        )
        monkeypatch.setattr(writer_metrics, "perf_counter_ns", lambda: 0)
        with pytest.raises(sqlite3.OperationalError):
            with writer_metrics.writer_transaction(db):
                reset_writer_metrics()
                exc = sqlite3.OperationalError("private SQL must never enter telemetry")
                exc.sqlite_errorcode = 517  # extended SQLITE_BUSY
                raise exc
        assert get_writer_metrics_snapshot()["count"] == 0
        with pytest.raises(sqlite3.OperationalError):
            with writer_metrics.writer_transaction(db):
                raise exc
        assert get_writer_metrics_snapshot()["busy_count"] == 1
        assert get_writer_metrics_snapshot()["busy_rate"] == 1.0
