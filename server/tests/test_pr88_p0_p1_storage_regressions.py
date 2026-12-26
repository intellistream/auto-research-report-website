"""PR88 storage safety contracts: real SQLite/files, controlled clocks and no model calls."""

import errno
import hashlib
import io
import json
import os
import sqlite3
import sys
import tracemalloc
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from test_archive_app_boundary import auth, configuration
from test_archive_joint_operations import SOURCE_SHA, migrate
from test_research import env as source_env
from test_research import website
from test_research_archives import rows
from test_research_catalog_migration import candidate

from research_workbench import archive_backup, operations
from research_workbench.app import create_app
from research_workbench.archive_contract import (
    ARCHIVE_SCHEMA_VERSION,
    ONLINE_REPORT_SECONDS,
    RECOVERY_GENERATION_BLOCK,
    require_archive_schema,
)
from research_workbench.archive_retirement import retire_archive_backup
from research_workbench.engine_protocol import EngineConfig
from research_workbench.research import (
    ResearchConfig,
    ResearchError,
    artifact_client,
    engine_client,
    storage,
)
from research_workbench.research.catalog_migration import (
    finalize_legacy_catalog,
    stage_legacy_catalog,
)
from research_workbench.research.dispatcher import RemoteDispatcher
from research_workbench.research.engine_client import EngineError
from research_workbench.research.journal import (
    JournalError,
    frame,
    inspect_journal,
    records,
    recover_journal,
)
from research_workbench.restore import stage_restore

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture
def env(tmp_path):
    yield from source_env.__wrapped__(tmp_path)


def fact():
    return dict(
        kind="report",
        objectId=str(uuid4()),
        ownerUserId="A",
        studyId=str(uuid4()),
        at=1,
        reason="deleted",
    )


@pytest.mark.parametrize("damage", ["missing", "truncated", "same_size_and_mtime"])
def test_p0_partial_damage_then_all_formats_unavailable(env, damage):
    study = env.study()
    job = env.job(study)
    raw = env.finish(job)
    for fmt in ("pdf", "html", "json"):
        item = rows(env, "SELECT * FROM wb_research_artifacts WHERE format=?", (fmt,))[0]
        path = env.store.files.root / item["storage_key"]
        before = path.stat()
        if damage == "missing":
            path.unlink()
        elif damage == "truncated":
            path.write_bytes(raw[fmt][:-1])
        else:
            path.write_bytes(bytes([raw[fmt][0] ^ 1]) + raw[fmt][1:])
            os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        with pytest.raises(ResearchError, match="artifact_unavailable"):
            env.store.open_artifact("M", job["id"], fmt, admin=True)
        assert (
            rows(env, "SELECT state FROM wb_research_artifacts WHERE format=?", (fmt,))[0]["state"]
            == "unavailable"
        )
        remaining = {
            r["format"]
            for r in rows(env, "SELECT format FROM wb_research_artifacts WHERE state='ready'")
        }
        assert rows(env, "SELECT content_state FROM wb_research_reports")[0]["content_state"] == (
            "ready" if remaining else "unavailable"
        )
        assert set(env.store.admin_report("M", job["id"])["formats"]) == remaining
        for healthy in remaining:
            stream, _ = env.store.open_artifact("A", job["id"], healthy, study_id=study["id"])
            with stream:
                assert stream.read() == raw[healthy]


def test_p0_restore_recovers_unavailable_formats_and_report(tmp_path):
    target, info, _ = migrate(tmp_path)
    saved = archive_backup.backup_archive(
        target,
        tmp_path / "backups",
        source_commit=SOURCE_SHA,
        execute=True,
        clock=lambda: info["now"],
    )
    database = target / "workbench.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        entries = conn.execute("SELECT storage_key FROM wb_research_artifacts").fetchall()
        conn.execute("UPDATE wb_research_artifacts SET state='unavailable'")
        conn.execute("UPDATE wb_research_reports SET content_state='unavailable'")
    for (key,) in entries:
        (target / "report-artifacts" / key).unlink()
    restored = tmp_path / "restored"
    result = archive_backup.restore_archive(
        saved["receipt"],
        database,
        target / "revocations/research-deletions.jsonl",
        restored,
        execute=True,
        clock=lambda: info["now"],
    )
    assert result["filesRecoveredFromBackup"] == len(entries)
    with closing(sqlite3.connect(restored / "workbench.sqlite3")) as conn, conn:
        assert conn.execute("SELECT DISTINCT state FROM wb_research_artifacts").fetchall() == [
            ("ready",)
        ]
        assert conn.execute(
            "SELECT DISTINCT content_state FROM wb_research_reports"
        ).fetchall() == [("ready",)]
        for key, digest in conn.execute("SELECT storage_key,sha256 FROM wb_research_artifacts"):
            assert (
                hashlib.sha256((restored / "report-artifacts" / key).read_bytes()).hexdigest()
                == digest
            )


@pytest.mark.parametrize("change", ["missing_format", "different_hash"])
def test_p0_retirement_requires_exact_format_hash_coverage(tmp_path, change):
    target, info, _ = migrate(tmp_path)
    inventory = tmp_path / "backups"

    def backup():
        return archive_backup.backup_archive(
            target, inventory, source_commit=SOURCE_SHA, execute=True, clock=lambda: info["now"]
        )

    old = backup()
    database = target / "workbench.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        report, key = conn.execute(
            "SELECT report_id,storage_key FROM wb_research_artifacts WHERE format='pdf'"
        ).fetchone()
        if change == "missing_format":
            conn.execute("UPDATE wb_research_artifacts SET state='unavailable' WHERE format='pdf'")
        else:
            raw = b"%PDF-replacement-different-version"
            (target / "report-artifacts" / key).write_bytes(raw)
            conn.execute(
                "UPDATE wb_research_artifacts SET byte_length=?,sha256=? WHERE report_id=? AND format='pdf'",
                (len(raw), hashlib.sha256(raw).hexdigest(), report),
            )
    replacement = backup()
    with pytest.raises(ValueError, match="exact.*coverage"):
        retire_archive_backup(
            old["receipt"],
            replacement["receipt"],
            database,
            target / "revocations/research-deletions.jsonl",
            execute=True,
        )
    assert Path(old["receipt"]).is_file()
    assert not list(inventory.glob("*.retirement.json"))


def test_p1_recovery_marker_prevents_app_dispatcher_start(tmp_path, monkeypatch):
    data = tmp_path / "site"
    data.mkdir(mode=0o700)
    (data / RECOVERY_GENERATION_BLOCK).write_text("{}")
    config = configuration(data, engine=EngineConfig("http://127.0.0.1:1", "x" * 32))
    starts = []
    monkeypatch.setattr(RemoteDispatcher, "start", lambda self: starts.append(True))
    with TestClient(create_app(config=config, auth_config=auth(config))):
        assert starts == []


@pytest.mark.parametrize("method", ["submit", "cancel", "ack"])
def test_p1_dynamic_marker_blocks_every_remote_mutation(env, monkeypatch, method):
    env.job(env.study())
    called = []
    monkeypatch.setattr(env.client, method, lambda *args: called.append(args))
    (env.store.path.parent / RECOVERY_GENERATION_BLOCK).write_text("{}")
    env.dispatcher.start()
    assert not env.dispatcher.thread.is_alive()
    assert env.dispatcher.run_once() is False
    with pytest.raises(EngineError, match="recovery_blocked"):
        env.dispatcher._remote(method, "unused")
    assert called == []
    assert rows(env, "SELECT attempted FROM wb_research_deliveries")[0]["attempted"] == 0


def test_p1_marker_arriving_after_get_prevents_submit(env, monkeypatch):
    env.job(env.study())

    def get(*args):
        (env.store.path.parent / RECOVERY_GENERATION_BLOCK).write_text("{}")
        return None

    monkeypatch.setattr(env.client, "get", get)
    monkeypatch.setattr(env.client, "submit", lambda *args: pytest.fail("blocked submission"))
    assert env.tick()
    assert rows(env, "SELECT attempted,sync_error FROM wb_research_deliveries") == [
        dict(attempted=0, sync_error="recovery_blocked")
    ]


@pytest.mark.parametrize("known", ["attempted=1", "remote_revision=1", "remote_state='queued'"])
def test_p1_known_execution_404_quarantines_without_duplicate_submit(env, monkeypatch, known):
    job = env.job(env.study())
    with env.store._connection(write=True) as conn:
        conn.execute("UPDATE wb_research_deliveries SET " + known)
    monkeypatch.setattr(env.client, "submit", lambda *args: pytest.fail("duplicate submit"))
    assert env.tick()
    assert rows(env, "SELECT sync_error FROM wb_research_deliveries") == [
        dict(sync_error="engine_execution_missing")
    ]
    assert rows(
        env, "SELECT job_id FROM wb_research_audit WHERE action='job.reconciliation_quarantine'"
    ) == [dict(job_id=job["id"])]
    assert not env.tick()
    assert env.store.usage("A")["charged"] == 1


@pytest.mark.parametrize("fixture", ["research_v1.deletions.jsonl", "archive_v2.deletions.jsonl"])
def test_p1_journal_legacy_and_checksummed_frames(fixture):
    legacy = (FIXTURES / fixture).read_bytes()
    expected = [json.loads(line) for line in legacy.splitlines() if line.strip()]
    added = fact()
    envelope = json.loads(frame(added))
    payload = json.dumps(added, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    assert envelope["bytes"] == len(payload)
    assert envelope["sha256"] == hashlib.sha256(payload).hexdigest()
    assert [value for _, value in records(io.BytesIO(legacy + frame(added)))] == expected + [added]


@pytest.mark.parametrize("damage", ["truncated", "checksum", "length", "invalid_json"])
def test_p1_journal_corruption_explicit_recovery_preserves_original(tmp_path, damage):
    good, tail = frame(fact()), frame(fact())
    if damage == "truncated":
        broken = tail[:-1]
    elif damage == "invalid_json":
        broken = b"{broken}\n"
    else:
        value = json.loads(tail)
        value["sha256" if damage == "checksum" else "bytes"] = (
            "0" * 64 if damage == "checksum" else 1
        )
        broken = json.dumps(value).encode() + b"\n"
    journal, replacement = tmp_path / "deletions", tmp_path / "replacement"
    journal.write_bytes(good + broken)
    replacement.write_bytes(good + tail)
    with pytest.raises(JournalError, match="journal-inspect"):
        list(records(io.BytesIO(journal.read_bytes())))
    assert inspect_journal(journal)["validBytes"] == len(good)
    assert recover_journal(journal, replacement)["dryRun"]
    assert journal.read_bytes() == good + broken
    result = recover_journal(journal, replacement, execute=True)
    assert Path(result["quarantine"]).read_bytes() == good + broken
    assert journal.read_bytes() == good + tail
    assert inspect_journal(journal)["valid"]
    assert not list(tmp_path.glob("*.tmp"))


def test_p1_journal_recovery_cli_and_no_instruction_drop(tmp_path, monkeypatch, capsys):
    target, _, _ = migrate(tmp_path)
    journal = target / "revocations/research-deletions.jsonl"
    original, tail = journal.read_bytes(), frame(fact())
    journal.write_bytes(original + tail[:-5])
    replacement = tmp_path / "corrected.jsonl"
    replacement.write_bytes(original)
    replacement.chmod(0o600)
    with pytest.raises(ValueError, match="not drop"):
        recover_journal(journal, replacement, execute=True)
    monkeypatch.setattr(sys, "argv", ["ops", "journal-inspect", "--deletion-journal", str(journal)])
    operations.main()
    assert not json.loads(capsys.readouterr().out)["valid"]
    replacement.write_bytes(original + tail)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "ops",
            "journal-recover",
            "--current-db",
            str(target / "workbench.sqlite3"),
            "--deletion-journal",
            str(journal),
            "--replacement-journal",
            str(replacement),
            "--execute",
        ],
    )
    operations.main()
    result = json.loads(capsys.readouterr().out)
    assert Path(result["quarantine"]).read_bytes() == original + tail[:-5]
    assert inspect_journal(journal)["valid"]


@pytest.mark.parametrize("column", ["report_json", "html", "pdf"])
def test_p1_migration_rejects_unexportable_legacy_blobs(tmp_path, column):
    database, root, journal, info = candidate(tmp_path)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute(
            f"UPDATE wb_research_jobs SET {column}=? WHERE id=?",
            (b"unexported", info["ids"]["failed"]["job"]),
        )
    with pytest.raises(ValueError, match="unexported legacy blobs"):
        stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    assert not root.exists()


def test_p1_finalize_only_updates_verified_export_ids(tmp_path, monkeypatch):
    database, root, journal, info = candidate(tmp_path)
    stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    statements = []
    original = sqlite3.connect

    def connect(*args, **kwargs):
        conn = original(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(sqlite3, "connect", connect)
    finalize_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    clearing = [
        sql for sql in statements if sql.startswith("UPDATE wb_research_jobs SET report_json=NULL")
    ]
    assert clearing and all("WHERE job_id IN (" in sql for sql in clearing)
    for sql in clearing:
        assert info["ids"]["failed"]["job"] not in sql


def test_p1_finalize_refuses_new_unexported_payload(tmp_path):
    database, root, journal, info = candidate(tmp_path)
    stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute(
            "UPDATE wb_research_jobs SET pdf=? WHERE id=?", (b"lost", info["ids"]["failed"]["job"])
        )
    with pytest.raises(ValueError):
        finalize_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    with closing(sqlite3.connect(database)) as conn, conn:
        assert (
            conn.execute(
                "SELECT count(*) FROM wb_research_jobs WHERE report_json IS NOT NULL"
            ).fetchone()[0]
            == 2
        )
        assert (
            conn.execute(
                "SELECT pdf FROM wb_research_jobs WHERE id=?", (info["ids"]["failed"]["job"],)
            ).fetchone()[0]
            == b"lost"
        )


@pytest.mark.parametrize("elapsed,success", [(10, True), (181, False)])
def test_p1_stream_deadline_is_separate_from_idle_timeout(monkeypatch, elapsed, success):
    config = EngineConfig.from_env(
        dict(
            WORKBENCH_ENGINE_ORIGIN="http://127.0.0.1:1",
            WORKBENCH_ENGINE_TOKEN="x" * 32,
            WORKBENCH_ENGINE_TIMEOUT_SECONDS="2",
            WORKBENCH_ENGINE_STREAM_TIMEOUT_SECONDS="180",
        )
    )
    assert (config.timeout_seconds, config.stream_timeout_seconds) == (2, 180)
    now, seen = [0], []
    raw = b"x" * 65536
    digest = hashlib.sha256(raw).hexdigest()

    class Body(httpx.SyncByteStream):
        def __iter__(self):
            now[0] = elapsed
            yield raw

    def handle(request):
        seen.append(request.extensions["timeout"])
        return httpx.Response(
            200,
            headers={"Content-Type": "text/html", "Content-Length": str(len(raw)), "ETag": digest},
            stream=Body(),
        )

    monkeypatch.setattr(engine_client, "monotonic", lambda: now[0])
    monkeypatch.setattr(artifact_client, "monotonic", lambda: now[0])
    client = artifact_client.EngineClient(config)
    client.http.close()
    client.http = httpx.Client(
        base_url=config.origin,
        timeout=config.timeout_seconds,
        transport=httpx.MockTransport(handle),
    )
    snapshot = dict(
        status="complete",
        executionId=str(uuid4()),
        artifacts={"html": dict(bytes=len(raw), sha256=digest)},
    )
    try:
        if success:
            assert b"".join(client.artifact_chunks(snapshot, "html")) == raw
        else:
            with pytest.raises(EngineError):
                list(client.artifact_chunks(snapshot, "html"))
        assert seen[0]["connect"] == seen[0]["read"] == 2
        now[0] = 0
        with client._stream("GET", "/control") as (_, deadline):
            assert deadline == 2
    finally:
        client.close()
    assert ResearchConfig.from_env(
        {"WORKBENCH_RESEARCH_STRICT_ARTIFACT_VERIFICATION": "1"}
    ).strict_artifact_verification


@pytest.mark.parametrize("reason", ["disabled", "abnormal_finalized"])
def test_p1_interrupted_publish_residuals_are_purged(env, reason):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    with env.store._connection(write=True) as conn:
        env.store._operation(
            conn, "publish", job["id"], "A", study["id"], manifest={"pending": True}
        )
        if reason == "abnormal_finalized":
            conn.execute("UPDATE wb_research_deliveries SET finalized=1,cleaned=1")
            conn.execute(
                "UPDATE wb_research_jobs SET status='failed',finished_at=?", (env.clock[0],)
            )
    for category in ("staging", "objects"):
        directory = env.store.files.root / category / job["id"]
        directory.mkdir(mode=0o700)
        (directory / "partial").write_bytes(b"interrupted publication")
    if reason == "disabled":
        env.member("A", status="disabled")
        for _ in range(3):
            env.tick()
    for _ in range(2):
        env.store.process_artifact_operations()
        env.clock[0] += 3
    assert rows(env, "SELECT state FROM wb_artifact_operations WHERE kind='purge'") == [
        dict(state="complete")
    ]
    assert rows(env, "SELECT state FROM wb_artifact_operations WHERE kind='publish'") == [
        dict(state="complete")
    ]
    assert all(
        not (env.store.files.root / category / job["id"]).exists()
        for category in ("objects", "staging")
    )


def test_p1_hot_query_indexes_and_prune_subqueries(env):
    queries = [
        (
            "SELECT report_id FROM wb_research_reports WHERE study_id='s' AND delete_requested_at IS NULL",
            "wb_reports_study_delete",
        ),
        (
            "SELECT report_id FROM wb_research_reports WHERE owner_user_id='A' ORDER BY finished_at DESC,report_id DESC LIMIT 20",
            "wb_reports_owner_time",
        ),
        (
            "SELECT sequence FROM wb_research_audit WHERE action='report.read' ORDER BY at DESC,sequence DESC LIMIT 20",
            "wb_research_audit_action_time",
        ),
        (
            "SELECT sequence FROM wb_research_audit WHERE at<1 ORDER BY at LIMIT 100",
            "wb_research_audit_time",
        ),
        (
            "SELECT operation_id FROM wb_artifact_operations WHERE state!='complete' AND next_at<=1 ORDER BY next_at,created_at,operation_id LIMIT 20",
            "wb_artifact_ops_unfinished",
        ),
        (
            "SELECT owner_user_id FROM wb_research_usage WHERE day='2026-01-01'",
            "wb_research_usage_day_owner",
        ),
    ]
    with env.store._connection() as conn:
        for sql, index in queries:
            plan = " ".join(row[3] for row in conn.execute("EXPLAIN QUERY PLAN " + sql))
            assert index in plan
            assert "USE TEMP B-TREE" not in plan
        plan = [
            row[3]
            for row in conn.execute(
                "EXPLAIN QUERY PLAN SELECT id FROM wb_research_studies s WHERE updated_at<=1 AND NOT EXISTS (SELECT 1 FROM wb_research_jobs j WHERE j.study_id=s.id AND j.status IN ('queued','running')) AND NOT EXISTS (SELECT 1 FROM wb_research_reports r WHERE r.study_id=s.id AND r.delete_requested_at IS NULL AND r.user_readable_until>1) LIMIT 100"
            )
        ]
        assert not any("SCAN j" in row or "SCAN r" in row for row in plan)
        assert any("wb_research_job_study_status" in row for row in plan)
        assert any("wb_reports_study_delete" in row for row in plan)
    require_archive_schema(env.store.path)
    assert ARCHIVE_SCHEMA_VERSION == 3


def test_p1_journal_cursor_replay_batches_rotation_and_corrupt_tail(env, monkeypatch):
    content = b"".join(frame(fact()) for _ in range(205))
    env.store.journal.write_bytes(content)
    offsets, connections = [], []
    original_records, original_apply = storage.records, env.store._apply_fact

    def tracked(stream, offset=0):
        offsets.append(offset)
        yield from original_records(stream, offset)

    def apply(conn, value):
        connections.append(conn)
        return original_apply(conn, value)

    monkeypatch.setattr(storage, "records", tracked)
    monkeypatch.setattr(env.store, "_apply_fact", apply)
    env.store.prune()
    assert len(connections) == 205
    assert connections[0] is connections[99] and connections[99] is not connections[100]
    assert connections[100] is connections[199] and connections[199] is not connections[200]
    offsets.clear()
    connections.clear()
    env.store.prune()
    assert offsets == [len(content)] and connections == []
    assert json.loads(env.store.journal_cursor.read_text())["offset"] == len(content)
    replacement = env.store.journal.with_suffix(".replacement")
    replacement.write_bytes(content)
    replacement.replace(env.store.journal)
    offsets.clear()
    env.store.prune()
    assert offsets[0] == 0
    env.store.journal.write_bytes(frame(fact()))
    offsets.clear()
    env.store.prune()
    assert offsets[0] == 0
    with env.store.journal.open("ab") as stream:
        stream.write(frame(fact())[:-1])
    with pytest.raises(JournalError, match="truncated"):
        env.store.prune()


def test_p1_hot_reads_single_pass_strict_and_head_no_payload(env, monkeypatch):
    study = env.study()
    job = env.job(study)
    raw = env.finish(job)
    item = rows(env, "SELECT * FROM wb_research_artifacts WHERE format='html'")[0]
    assert item["storage_key"] in env.store.files._verified

    # A verified hot read must not allocate a verification snapshot or hash again.
    def forbidden(*args, **kwargs):
        pytest.fail("hot/HEAD read attempted full verification")

    from research_workbench.research import files

    original = files.tempfile.TemporaryFile
    monkeypatch.setattr(files.tempfile, "TemporaryFile", forbidden)
    stream, _ = env.store.open_artifact("A", job["id"], "html", study_id=study["id"])
    with stream:
        assert stream.tell() == 0
        assert stream.read() == raw["html"]
    env.store.files._verified.clear()
    stream, _ = env.store.open_artifact("A", job["id"], "html", study_id=study["id"], head=True)
    stream.close()
    snapshots = []

    def temporary(*args, **kwargs):
        snapshots.append(True)
        return original(*args, **kwargs)

    monkeypatch.setattr(files.tempfile, "TemporaryFile", temporary)
    env.store.config = replace(env.store.config, strict_artifact_verification=True)
    for _ in range(2):
        stream, _ = env.store.open_artifact("A", job["id"], "html", study_id=study["id"])
        with stream:
            assert stream.read() == raw["html"]
    assert len(snapshots) == 2


def test_transient_snapshot_error_does_not_retire_artifact(env, monkeypatch):
    from research_workbench.research import files

    study = env.study()
    job = env.job(study)
    raw = env.finish(job)
    env.store.files._verified.clear()

    def out_of_space(*args, **kwargs):
        raise OSError(errno.ENOSPC, "temporary storage full")

    with monkeypatch.context() as patch:
        patch.setattr(files.tempfile, "TemporaryFile", out_of_space)
        with pytest.raises(ResearchError, match="artifact_unavailable"):
            env.store.open_artifact("A", job["id"], "html", study_id=study["id"])
    stream, _ = env.store.open_artifact("A", job["id"], "html", study_id=study["id"])
    with stream:
        assert stream.read() == raw["html"]


def test_cold_pdf_range_verifies_bytes_outside_window(env):
    study = env.study()
    job = env.job(study)
    raw = env.finish(job)["pdf"]
    make, _ = website(env)
    url = f"/api/research/studies/{study['id']}/jobs/{job['id']}/report.pdf"
    path = (
        env.store.files.root
        / rows(env, "SELECT storage_key FROM wb_research_artifacts WHERE format='pdf'")[0][
            "storage_key"
        ]
    )
    with make() as client:
        env.store.files._verified.clear()
        for _ in range(2):
            response = client.get(url, headers={"Range": "bytes=1-3"})
            assert response.status_code == 206 and response.content == raw[1:4]
        path.write_bytes(raw[:-1] + bytes([raw[-1] ^ 1]))
        assert client.get(url, headers={"Range": "bytes=1-3"}).status_code == 503


def test_p1_etag_range_privacy_and_authorization_precedence(env):
    study = env.study()
    job = env.job(study)
    raw = env.finish(job)["pdf"]
    make, _ = website(env)
    url = f"/api/research/studies/{study['id']}/jobs/{job['id']}/report.pdf"
    with make() as client:
        full = client.get(url)
        etag = full.headers["etag"]
        for tag in (etag, "W/" + etag, "*", '"irrelevant", ' + etag):
            env.store.files._verified.clear()
            response = client.get(url, headers={"If-None-Match": tag})
            assert response.status_code == 304 and response.content == b""
            assert response.headers["cache-control"] == "no-store"
        for header, start, end in (
            ("bytes=0-3", 0, 3),
            ("bytes=3-", 3, len(raw) - 1),
            ("bytes=-4", len(raw) - 4, len(raw) - 1),
        ):
            env.store.files._verified.clear()
            response = client.get(url, headers={"Range": header})
            assert response.status_code == 206
            assert response.content == raw[start : end + 1]
            assert response.headers["content-range"] == f"bytes {start}-{end}/{len(raw)}"
            assert response.headers["content-length"] == str(end - start + 1)
            assert response.headers["accept-ranges"] == "bytes" and response.headers["etag"] == etag
            assert response.headers["cache-control"] == "no-store"
        for header in (f"bytes={len(raw)}-", "bytes=9-2", "bytes=-0"):
            env.store.files._verified.clear()
            response = client.get(url, headers={"Range": header})
            assert (
                response.status_code == 416
                and response.headers["content-range"] == f"bytes */{len(raw)}"
            )
        assert (
            client.get(url, headers={"Range": "bytes=0-1", "If-Range": '"stale"'}).status_code
            == 200
        )
    headers = {"If-None-Match": etag, "Range": "bytes=0-1"}
    for token, status in (("none", 401), ("b", 404)):
        with make(token) as client:
            assert client.get(url, headers=headers).status_code == status
    env.member("A", status="disabled")
    with make() as client:
        assert client.get(url, headers=headers).status_code == 403
    env.member("A", status="active")
    env.clock[0] = (
        rows(env, "SELECT finished_at FROM wb_research_reports")[0]["finished_at"]
        + ONLINE_REPORT_SECONDS
    )
    with make() as client:
        assert client.get(url, headers=headers).status_code == 410
    env.store.delete_archive("A", job["id"])
    with make("m") as client:
        admin = f"/api/admin/research/reports/{job['id']}/report.pdf"
        assert client.get(admin, headers=headers).status_code == 404


@pytest.mark.parametrize("days", [0, 90, 3651])
def test_p1_restore_dry_run_rejects_invalid_retention_early(tmp_path, days):
    with pytest.raises(ValueError):
        stage_restore(
            tmp_path / "missing-receipt",
            tmp_path / "missing-db",
            tmp_path / "missing-journal",
            tmp_path / "candidate",
            report_days=days,
        )
    assert not list(tmp_path.iterdir())


def test_p1_operations_restore_default_is_30_days(tmp_path, monkeypatch, capsys):
    from research_workbench import restore

    received = []

    def stage(*args, **kwargs):
        received.append(kwargs)
        return {"dryRun": True}

    monkeypatch.setattr(restore, "stage_restore", stage)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "ops",
            "restore-stage",
            "--receipt",
            str(tmp_path / "receipt"),
            "--current-db",
            str(tmp_path / "db"),
            "--deletion-journal",
            str(tmp_path / "journal"),
            "--target-dir",
            str(tmp_path / "candidate"),
        ],
    )
    operations.main()
    assert json.loads(capsys.readouterr().out)["dryRun"]
    assert received[0]["report_days"] == 30 and not received[0]["execute"]


def test_p1_large_cold_verification_keeps_memory_bounded(env):
    study = env.study()
    job = env.job(study)
    env.finish(job)
    item = rows(env, "SELECT * FROM wb_research_artifacts WHERE format='html'")[0]
    raw = b"x" * (8 * 1024 * 1024)
    path = env.store.files.root / item["storage_key"]
    path.write_bytes(raw)
    meta = dict(bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())
    del raw
    env.store.files._verified.clear()
    tracemalloc.start()
    try:
        with env.store.files.open(
            item["storage_key"], meta, report_id=job["id"], fmt="html", strict=True
        ) as stream:
            received = sum(len(chunk) for chunk in iter(lambda: stream.read(65536), b""))
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert received == meta["bytes"] and peak < 1024 * 1024


def test_p1_prune_bounds_each_audit_and_parent_transaction(env):
    with env.store._connection(write=True) as conn:
        for _ in range(205):
            env.store._audit(conn, "A", "controlled.old")
    env.clock[0] += env.store.config.audit_retention_seconds + 1
    for expected in (105, 5, 0):
        env.store.prune()
        assert (
            rows(env, "SELECT count(*) AS n FROM wb_research_audit WHERE action='controlled.old'")[
                0
            ]["n"]
            == expected
        )


def test_p1_corrupt_journal_blocks_new_deletion_until_repaired(env):
    study = env.study()
    job = env.job(study)
    env.finish(job)
    original = frame(fact())[:-5]
    env.store.journal.write_bytes(original)
    with pytest.raises(JournalError):
        env.store.delete_job("A", study["id"], job["id"])
    assert env.store.journal.read_bytes() == original
    assert env.store.get_job("A", study["id"], job["id"])["status"] == "complete"
    assert rows(env, "SELECT * FROM wb_research_tombstones") == []


def test_p1_restore_dry_run_rejects_schema2_without_candidate(tmp_path):
    database, _, journal, _ = candidate(tmp_path)
    receipt = tmp_path / "receipt.json"
    receipt.write_text(
        json.dumps(
            dict(
                format="workbench-backup-v1",
                role="workbench",
                integrity="ok",
                database=database.name,
                sha256=hashlib.sha256(database.read_bytes()).hexdigest(),
            )
        )
    )
    target = tmp_path / "restore-candidate"
    with pytest.raises(ValueError, match="migration"):
        stage_restore(receipt, database, journal, target)
    assert not target.exists()


@pytest.mark.parametrize("value", ["0", "nan", "inf", "3601"])
def test_p1_stream_timeout_rejects_invalid_environment(value):
    with pytest.raises(ValueError):
        EngineConfig.from_env(
            dict(
                WORKBENCH_ENGINE_ORIGIN="http://127.0.0.1:1",
                WORKBENCH_ENGINE_TOKEN="x" * 32,
                WORKBENCH_ENGINE_STREAM_TIMEOUT_SECONDS=value,
            )
        )
