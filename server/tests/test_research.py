"""Controlled real TCP/HTTP + SQLite, no upstream import and no model calls."""

import hashlib
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass, replace
from itertools import count
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from engine_fixture import CONFIG, TOKEN, EngineRig
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from research_workbench.engine_protocol import EngineConfig, request_digest
from research_workbench.research import (
    RemoteDispatcher,
    ResearchConfig,
    ResearchError,
    ResearchService,
    ResearchStore,
)
from research_workbench.research.artifact_client import EngineClient
from research_workbench.research.engine_client import EngineError

SECRET = "PRIVATE_QUESTION_928347"
FIXTURES = Path(__file__).parent / "fixtures"


@dataclass
class Environment:
    store: ResearchStore
    clock: list
    engine: EngineRig
    client: EngineClient
    dispatcher: RemoteDispatcher
    keys: object

    def member(self, owner, **changes):
        with closing(sqlite3.connect(self.store.path)) as c, c:
            for field, value in changes.items():
                assert field in {"status", "daily_generation_limit", "active_job_limit"}
                c.execute(f"UPDATE wb_test_members SET {field}=? WHERE user_id=?", (value, owner))

    def study(self, owner="A"):
        return self.store.create_study(owner, SECRET, idempotency_key=f"s-{next(self.keys)}")[0]

    def job(self, study, owner="A", query=SECRET, **kwargs):
        return self.store.enqueue(
            owner, study["id"], query, idempotency_key=f"j-{next(self.keys)}", **kwargs
        )[0]

    def tick(self):
        self.clock[0] += 3
        return self.dispatcher.run_once()

    def accept(self, job):
        for _ in range(30):
            if self.engine.row(job["id"]):
                return
            self.tick()
        pytest.fail("controlled execution was not accepted")

    def finish(self, job, **kwargs):
        self.accept(job)
        self.clock[0] += 1
        raw = self.engine.complete(job["id"], **kwargs)
        for _ in range(30):
            self.tick()
            state = self.store.get_job(
                "A" if job.get("testOwner") is None else job["testOwner"], job["studyId"], job["id"]
            )
            if state["status"] == "complete":
                return raw
        pytest.fail("controlled result was not archived")


@pytest.fixture
def env(tmp_path):
    clock = [1795892400.0]
    engine = EngineRig(tmp_path / "engine.sqlite3", lambda: clock[0]).start()
    path = tmp_path / "website.sqlite3"
    with closing(sqlite3.connect(path)) as c, c:
        c.execute(
            "CREATE TABLE wb_test_members(user_id TEXT PRIMARY KEY,status TEXT,daily_generation_limit INTEGER,active_job_limit INTEGER)"
        )
        c.executemany(
            "INSERT INTO wb_test_members VALUES (?,'active',50,10)", [(u,) for u in ("A", "B", "M")]
        )

    def resolver(owner, *, connection):
        row = connection.execute(
            "SELECT * FROM wb_test_members WHERE user_id=?", (owner,)
        ).fetchone()
        if row is None or row["status"] != "active":
            raise ValueError("not active")
        return SimpleNamespace(**dict(row), is_admin=owner == "M")

    store = ResearchStore(
        path,
        member_resolver=resolver,
        clock=lambda: clock[0],
        config=ResearchConfig(study_retention_seconds=180 * 86400),
    )
    client = EngineClient(EngineConfig(engine.origin, TOKEN, CONFIG))
    dispatcher = RemoteDispatcher(store, client, clock=lambda: clock[0])
    try:
        yield Environment(store, clock, engine, client, dispatcher, count())
    finally:
        dispatcher.stop()
        client.close()
        engine.stop()


def error(code, fn):
    with pytest.raises(ResearchError) as caught:
        fn()
    assert caught.value.code == code


class ReadyQueue:
    def ready(self):
        return True

    def notify(self):
        pass


def website(env):
    sessions = {"a1": "A", "a2": "A", "b": "B", "m": "M"}

    def member(request: Request):
        token = request.cookies.get("test-session")
        owner = sessions.get(token)
        if owner is None:
            raise HTTPException(401, {"code": "unauthenticated", "message": "login"})
        if request.method not in {"GET", "HEAD"} and request.headers.get("x-csrf-token") != token:
            raise HTTPException(403, {"code": "csrf_invalid", "message": "rejected"})
        return owner

    app = FastAPI()
    app.include_router(
        ResearchService(
            env.store, member_dependency=member, admin_dependency=member, worker=ReadyQueue()
        ).router
    )

    def client(token="a1"):
        return TestClient(app, cookies={"test-session": token}, headers={"X-CSRF-Token": token})

    return client, sessions


@pytest.mark.parametrize("ttl", [None, 7 * 86400, 7 * 86400 - 1, 6 * 86400, 60])
def test_new_request_deadline_leaves_five_minutes_below_protocol_maximum(env, ttl):
    if ttl is not None:
        env.store.configure_execution(CONFIG, ttl)
    env.clock[0] += 0.25
    study = env.study()
    job = env.job(study)
    delivery = env.store.claim_delivery()
    row, payload, action = env.store.prepare_delivery(job["id"], delivery["lease_token"])
    requested = env.client.config.request_ttl_seconds if ttl is None else ttl
    assert action == "reconcile"
    assert payload["expiresAt"] == int(env.clock[0]) + min(requested, 7 * 86400 - 300)
    assert row["execution_id"] == job["id"]
    assert payload["requestDigest"] == request_digest(
        query=SECRET,
        days=30,
        generation_config=CONFIG,
        expires_at=payload["expiresAt"],
    )


def test_existing_request_keeps_original_deadline_digest_and_charge_after_restart(env):
    study = env.study()
    job, _ = env.store.enqueue("A", study["id"], SECRET, idempotency_key="legacy-deadline")
    # Represent a request persisted before the clock margin policy was introduced.
    original_expires = int(env.clock[0]) + 7 * 86400
    original_digest = request_digest(
        query=SECRET, days=30, generation_config=CONFIG, expires_at=original_expires
    )
    with closing(sqlite3.connect(env.store.path)) as conn, conn:
        conn.execute(
            "UPDATE wb_research_deliveries SET expires_at=?,request_digest=? WHERE job_id=?",
            (original_expires, original_digest, job["id"]),
        )
    env.clock[0] += 2
    restarted = ResearchStore(
        env.store.path,
        member_resolver=env.store.member_resolver,
        config=env.store.config,
        clock=lambda: env.clock[0],
    )
    restarted.configure_execution(CONFIG, env.client.config.request_ttl_seconds)
    same, reused = restarted.enqueue("A", study["id"], SECRET, idempotency_key="legacy-deadline")
    assert reused and same["id"] == job["id"]
    delivery = restarted.claim_delivery()
    row, payload, _ = restarted.prepare_delivery(job["id"], delivery["lease_token"])
    assert row["execution_id"] == job["id"]
    assert payload["expiresAt"] == original_expires
    assert payload["requestDigest"] == original_digest
    assert restarted.usage("A")["accepted"] == restarted.usage("A")["charged"] == 1
    assert env.engine.count() == 0


def test_same_transaction_saves_owner_job_charge_and_outbox_or_nothing(env):
    study = env.study()
    with closing(sqlite3.connect(env.store.path)) as c, c:
        c.execute(
            "CREATE TRIGGER fail_delivery BEFORE INSERT ON wb_research_deliveries BEGIN SELECT RAISE(ABORT,'controlled'); END"
        )
    with pytest.raises(sqlite3.DatabaseError):
        env.job(study)
    assert env.store.usage("A")["accepted"] == 0
    assert env.store.list_jobs("A", study["id"])["total"] == 0
    with closing(sqlite3.connect(env.store.path)) as c, c:
        assert (
            c.execute(
                "SELECT next_number FROM wb_research_studies WHERE id=?", (study["id"],)
            ).fetchone()[0]
            == 1
        )
        c.execute("DROP TRIGGER fail_delivery")
    job = env.job(study)
    assert env.store.usage("A")["charged"] == 1
    assert env.engine.count() == 0  # acceptance never performs network I/O
    with closing(sqlite3.connect(env.store.path)) as c, c:
        assert (
            c.execute(
                "SELECT execution_id FROM wb_research_deliveries WHERE job_id=?", (job["id"],)
            ).fetchone()[0]
            == job["id"]
        )


def test_lost_acceptance_response_and_restart_reconcile_same_execution(env):
    study = env.study()
    job = env.job(study)
    env.engine.lose_put = True
    env.tick()
    assert env.engine.count() == 1
    assert env.store.usage("A")["charged"] == 1
    env.member("A", daily_generation_limit=1)
    restarted = ResearchStore(
        env.store.path,
        member_resolver=env.store.member_resolver,
        config=env.store.config,
        clock=lambda: env.clock[0],
    )
    assert restarted.recover_interrupted() == 0
    env.store = restarted
    env.dispatcher = RemoteDispatcher(restarted, env.client, clock=lambda: env.clock[0])
    env.tick()
    assert env.engine.count() == 1
    assert sum(method == "PUT" for method, path in env.engine.received) == 1
    env.finish(job)
    assert env.store.get_study("A", study["id"])["reportCount"] == 1
    assert env.store.usage("A")["accepted"] == 1


def test_real_http_boundary_and_client_never_sends_browser_credentials(env):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    root = env.engine.origin + "/internal/v1/executions/" + job["id"]
    for method, suffix in [
        ("GET", ""),
        ("PUT", ""),
        ("GET", "/artifacts/json"),
        ("POST", "/cancel"),
        ("POST", "/ack"),
    ]:
        with httpx.Client(trust_env=False) as http:
            assert http.request(method, root + suffix, json={}).status_code == 401
            assert (
                http.request(
                    method,
                    root + suffix,
                    headers={"Authorization": f"Bearer {TOKEN}", "Cookie": "browser=session"},
                    json={},
                ).status_code
                == 401
            )
            assert (
                http.request(
                    method,
                    root + suffix,
                    headers={"Authorization": f"Bearer {TOKEN}", "Origin": "https://website.test"},
                    json={},
                ).status_code
                == 401
            )
    assert TOKEN not in str(env.store.admin_queue("M"))
    assert (
        env.client.get(job["id"], env.engine.row(job["id"])["digest"], CONFIG)["status"] == "queued"
    )


def test_multiple_studies_reports_retry_quality_and_formats_preserved(env):
    a, a2, b = env.study(), env.study(), env.study("B")
    first = env.job(a)
    raw_first = env.finish(first)
    second = env.job(a, query="another question")
    env.finish(second, pdf=False)
    failing = env.job(a)
    env.accept(failing)
    env.engine.fail(failing["id"], started=True)
    env.tick()
    retry, reused = env.store.retry("A", a["id"], failing["id"], idempotency_key="retry")
    assert not reused and retry["studyId"] == a["id"] and retry["retryOf"] == failing["id"]
    env.finish(retry)
    assert env.store.get_study("A", a["id"])["reportCount"] == 3
    assert env.store.get_job("A", a["id"], first["id"])["reviewStatus"] == "needs_revision"
    assert env.store.artifacts("A", a["id"], first["id"])[1].encode() == raw_first["html"]
    assert not env.store.get_job("A", a["id"], second["id"])["hasPdf"]
    for owner, parent in [("B", b), ("A", a2), ("M", a)]:
        error("not_found", lambda: env.store.get_job(owner, parent["id"], first["id"]))
        error("not_found", lambda: env.store.artifacts(owner, parent["id"], first["id"]))
        error("not_found", lambda: env.store.delete_job(owner, parent["id"], first["id"]))
    assert env.store.usage("A")["accepted"] == 4


@pytest.mark.parametrize(
    "fmt,method,download",
    [
        ("html", "GET", "0"),
        ("html", "HEAD", "1"),
        ("json", "GET", "1"),
        ("json", "HEAD", "0"),
        ("pdf", "GET", "0"),
        ("pdf", "HEAD", "1"),
    ],
)
def test_every_direct_format_checks_login_owner_parent_and_admin(env, fmt, method, download):
    study, wrong = env.study(), env.study()
    job = env.job(study)
    raw = env.finish(job)
    make, sessions = website(env)
    url = f"/api/research/studies/{study['id']}/jobs/{job['id']}/report.{fmt}?download={download}"
    for token, expected in [("a1", 200), ("b", 404), ("m", 404), ("unknown", 401)]:
        with make(token) as http:
            response = http.request(method, url)
            assert response.status_code == expected
            assert response.headers["cache-control"] == "no-store"
            if expected != 200:
                assert "PRIVATE_RESULT" not in response.text
            elif method == "GET":
                assert response.content == raw[fmt]
    with make() as http:
        assert http.request(method, url.replace(study["id"], wrong["id"])).status_code == 404


@pytest.mark.parametrize("daily,active,expected", [(3, 50, 3), (50, 2, 2)])
def test_atomic_personal_limits_across_studies_and_idempotent_races(env, daily, active, expected):
    env.member("A", daily_generation_limit=daily, active_job_limit=active)
    studies = [env.study() for _ in range(8)]

    def attempt(item):
        i, study = item
        try:
            return env.store.enqueue(
                "A", study["id"], f"question {i}", idempotency_key=f"race-{i}"
            )[0]
        except ResearchError as exc:
            assert exc.code in {"daily_limit", "active_limit"}
            return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(attempt, enumerate(studies)))
    assert sum(x is not None for x in results) == expected
    assert env.store.usage("A")["charged"] == expected
    with closing(sqlite3.connect(env.store.path)) as c, c:
        assert c.execute("SELECT COUNT(*) FROM wb_research_deliveries").fetchone()[0] == expected


def test_idempotency_scope_and_same_topic_inflight_only(env):
    a, a2, b = env.study(), env.study(), env.study("B")
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(
            pool.map(
                lambda _: env.store.enqueue("A", a["id"], SECRET, idempotency_key="same"), range(4)
            )
        )
    assert len({job["id"] for job, reused in results}) == 1
    job = results[0][0]
    assert sum(not reused for job, reused in results) == 1
    merged, reused = env.store.enqueue("A", a["id"], SECRET, idempotency_key="merged")
    assert reused and merged["id"] == job["id"]
    error(
        "idempotency_conflict",
        lambda: env.store.enqueue("A", a2["id"], SECRET, idempotency_key="same"),
    )
    error(
        "idempotency_conflict",
        lambda: env.store.enqueue("A", a["id"], "changed", idempotency_key="same"),
    )
    other = env.job(a2)
    foreign = env.job(b, "B")
    assert len({job["id"], other["id"], foreign["id"]}) == 3
    env.finish(job)
    replay, reused = env.store.enqueue("A", a["id"], SECRET, idempotency_key="merged", ready=False)
    assert reused and replay["id"] == job["id"]
    new = env.job(a)
    assert new["id"] != job["id"]


def test_lease_expiration_stale_and_out_of_order_receipts_cannot_change_job(env):
    study = env.study()
    job = env.job(study)
    claim = env.store.claim_delivery()
    assert env.store.claim_delivery() is None
    env.clock[0] += env.store.config.delivery_lease_seconds + 1
    successor = env.store.claim_delivery()
    assert successor["lease_token"] != claim["lease_token"]
    prepared = env.store.prepare_delivery(job["id"], successor["lease_token"])
    queued = env.client.submit(job["id"], prepared[1])
    env.engine.running(job["id"])
    running = env.client.get(job["id"], queued["requestDigest"], CONFIG)
    assert not env.store.record_snapshot(job["id"], claim["lease_token"], queued)
    env.store.record_snapshot(job["id"], successor["lease_token"], running)
    assert not env.store.record_snapshot(job["id"], successor["lease_token"], queued)
    assert env.store.get_job("A", study["id"], job["id"])["status"] == "running"
    tampered = {**running, "started": False, "startedAt": None, "revision": running["revision"] + 1}
    with pytest.raises(EngineError):
        env.store.record_snapshot(job["id"], successor["lease_token"], tampered)


def test_engine_restart_running_fails_once_without_automatic_rerun(env):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    env.engine.running(job["id"])
    env.tick()
    env.engine.restart()
    env.tick()
    state = env.store.get_job("A", study["id"], job["id"])
    assert state["status"] == "failed" and state["errorCode"] == "interrupted"
    assert env.store.usage("A")["charged"] == 1 and env.store.usage("A")["refunded"] == 0
    for _ in range(3):
        env.tick()
    assert env.engine.count() == 1
    retry, _ = env.store.retry("A", study["id"], job["id"], idempotency_key="explicit-retry")
    assert retry["id"] != job["id"]


@pytest.mark.parametrize("when", ["pending", "after_get", "during_artifact"])
def test_disable_races_block_access_dispatch_or_late_archive(env, when):
    study = env.study()
    job = env.job(study)
    make, sessions = website(env)
    if when == "pending":
        env.member("A", status="disabled")
    elif when == "after_get":
        env.engine.before_get = lambda: env.member("A", status="disabled")
    else:
        env.accept(job)
        env.engine.complete(job["id"])
        env.engine.before_artifact = lambda: env.member("A", status="disabled")
    for _ in range(4):
        env.tick()
    with make() as http:
        assert http.get("/api/research/studies").status_code == 403
    env.member("A", status="active")
    result = env.store.get_job("A", study["id"], job["id"])
    assert result["status"] == "failed" and not result["report"]
    assert env.store.usage("A")["refunded"] == (0 if when == "during_artifact" else 1)
    if when in {"pending", "after_get"}:
        assert not any(method == "PUT" for method, path in env.engine.received)


def test_unknown_network_outcome_never_refunds_and_prestart_failure_refunds_once(env):
    study = env.study()
    job = env.job(study)
    original = env.client.get
    env.client.get = lambda *args: (_ for _ in ()).throw(EngineError("engine_unavailable"))
    env.tick()
    assert env.store.usage("A")["charged"] == 1 and env.store.usage("A")["refunded"] == 0
    assert env.store.get_job("A", study["id"], job["id"])["status"] == "queued"
    env.client.get = original
    env.accept(job)
    env.engine.fail(job["id"], started=False, code="configuration_changed")
    for _ in range(3):
        env.tick()
    assert env.store.usage("A")["charged"] == 0 and env.store.usage("A")["refunded"] == 1


def test_corrupted_artifact_does_not_publish_or_ack_then_corrected_result_is_once(env):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    raw = env.engine.complete(job["id"])
    env.engine.corrupt_format = "json"
    env.tick()
    assert env.store.get_study("A", study["id"])["reportCount"] == 0
    assert env.engine.row(job["id"])["state"] == "complete"
    env.engine.corrupt_format = None
    env.engine.lose_ack = True
    env.tick()
    assert env.store.get_study("A", study["id"])["reportCount"] == 1
    assert (
        env.store.artifacts("A", study["id"], job["id"], raw_json=True)[0].encode() == raw["json"]
    )
    for _ in range(3):
        env.tick()
    assert env.store.usage("A")["charged"] == 1
    with closing(sqlite3.connect(env.store.path)) as c, c:
        assert (
            c.execute(
                "SELECT COUNT(*) FROM wb_research_audit WHERE action='job.complete'"
            ).fetchone()[0]
            == 1
        )


def test_delete_expire_and_older_backup_replay_never_revive_late_result(env, tmp_path):
    study = env.study()
    job = env.job(study)
    backup = tmp_path / "queued-backup.sqlite3"
    with (
        closing(sqlite3.connect(env.store.path)) as src,
        src,
        closing(sqlite3.connect(backup)) as dst,
        dst,
    ):
        src.backup(dst)
    env.finish(job)
    env.store.delete_job("A", study["id"], job["id"])
    restored = ResearchStore(
        backup,
        member_resolver=env.store.member_resolver,
        config=replace(env.store.config, deletion_journal=env.store.journal),
        clock=lambda: env.clock[0],
    )
    RemoteDispatcher(restored, env.client, clock=lambda: env.clock[0]).run_once()
    error("not_found", lambda: restored.get_job("A", study["id"], job["id"]))
    assert env.engine.count() == 1
    assert restored.usage("A")["accepted"] == 1
    second = env.job(study, query="second")
    env.finish(second)
    env.clock[0] += 30 * 86400 + 1
    error("report_archived", lambda: env.store.artifacts("A", study["id"], second["id"]))
    env.store.prune()
    assert env.store.get_job("A", study["id"], second["id"])["reportExpired"]
    env.store.delete_study("A", study["id"])
    for _ in range(3):
        env.tick()
    assert env.store.list_studies("A")["total"] == 0
    with closing(sqlite3.connect(env.store.path)) as c, c:
        assert (
            c.execute("SELECT COUNT(*) FROM wb_research_usage WHERE owner_user_id='A'").fetchone()[
                0
            ]
            == 2
        )


def test_existing_report_and_login_revocation_work_while_engine_offline(env):
    study = env.study()
    job = env.job(study)
    env.finish(job)
    make, sessions = website(env)
    sessions.pop("a1")
    with make("a1") as http:
        assert http.get("/api/research/studies").status_code == 401
    with make("a2") as http:
        assert http.get("/api/research/studies").status_code == 200
    unconfigured = EngineClient(None)
    dispatcher = RemoteDispatcher(env.store, unconfigured)
    assert not dispatcher.ready()
    assert env.store.artifacts("A", study["id"], job["id"])[1]
    error("not_ready", lambda: env.job(study))
    assert env.store.usage("A")["accepted"] == 1


def test_old_fixed_program_database_preserves_ids_report_bytes_usage_and_confirmations(tmp_path):
    manifest = json.loads((FIXTURES / "research_v1.json").read_text())
    sql = (FIXTURES / "research_v1.sql").read_text()
    assert hashlib.sha256(sql.encode()).hexdigest() == manifest["sqlSha256"]
    path = tmp_path / "website.sqlite3"
    journal = tmp_path / "deletions.jsonl"
    journal.write_bytes((FIXTURES / "research_v1.deletions.jsonl").read_bytes())
    with closing(sqlite3.connect(path)) as c, c:
        c.executescript(sql)
        c.execute("PRAGMA user_version=37")

    def resolver(owner, *, connection):
        return SimpleNamespace(
            user_id=owner,
            status="active",
            is_admin=owner == "M",
            daily_generation_limit=50,
            active_job_limit=5,
        )

    config = ResearchConfig(deletion_journal=journal)
    from research_workbench.archive_contract import ArchiveMigrationRequired
    from research_workbench.research.catalog_migration import (
        finalize_legacy_catalog,
        stage_legacy_catalog,
        verify_legacy_catalog,
    )

    path.chmod(0o600)
    journal.chmod(0o600)
    tmp_path.chmod(0o700)
    with pytest.raises(ArchiveMigrationRequired):
        ResearchStore(path, member_resolver=resolver, config=config)
    stage_legacy_catalog(
        path, tmp_path / "report-artifacts", deletion_journal=journal, now=manifest["clock"]
    )
    assert (
        verify_legacy_catalog(
            path, tmp_path / "report-artifacts", deletion_journal=journal, now=manifest["clock"]
        )["reports"]
        == 3
    )
    store = ResearchStore(
        path, member_resolver=resolver, config=config, clock=lambda: manifest["clock"]
    )
    assert store.list_studies("A")["total"] == 1
    assert store.get_study("A", manifest["studyA"])["reportCount"] == 2
    assert store.usage("A")["accepted"] == 3
    error(
        "content_gone",
        lambda: store.enqueue(
            "A", manifest["studyA"], "Legacy deleted", idempotency_key="legacy-deleted"
        ),
    )
    replay, reused = store.enqueue(
        "A", manifest["studyA"], "Legacy first", idempotency_key="Legacy-first", ready=False
    )
    assert reused and replay["id"] == manifest["Legacy first"]
    with closing(sqlite3.connect(path)) as c, c:
        assert c.execute("PRAGMA user_version").fetchone()[0] == 37
        assert c.execute("SELECT COUNT(*) FROM wb_research_deliveries").fetchone()[0] == 0
        for table, digest in manifest["tableHashes"].items():
            if table in {"wb_research_meta", "wb_research_jobs", "wb_research_audit"}:
                continue
            assert (
                hashlib.sha256(
                    repr(
                        c.execute("SELECT * FROM " + table + " ORDER BY rowid").fetchall()
                    ).encode()
                ).hexdigest()
                == digest
            )
    for label in ("Legacy first", "Legacy second"):
        report = store.artifacts("A", manifest["studyA"], manifest[label], raw_json=True)
        assert report[0] and report[1] and report[2]
    finalize_legacy_catalog(
        path, tmp_path / "report-artifacts", deletion_journal=journal, now=manifest["clock"]
    )
    with closing(sqlite3.connect(path)) as c, c:
        assert (
            c.execute(
                "SELECT count(*) FROM wb_research_jobs WHERE report_json IS NOT NULL OR html IS NOT NULL OR pdf IS NOT NULL"
            ).fetchone()[0]
            == 0
        )
    # A legacy active attempt is never guessed to be an unexecuted remote request.
    with closing(sqlite3.connect(path)) as c, c:
        c.execute(
            "UPDATE wb_research_jobs SET status='running' WHERE id=?", (manifest["Legacy first"],)
        )
    with pytest.raises(ValueError, match="explicit handoff"):
        ResearchStore(
            path, member_resolver=resolver, config=config, clock=lambda: manifest["clock"]
        )


def test_admin_views_and_audit_are_safe_and_unauthenticated_default_is_closed(env, caplog):
    study = env.study()
    env.job(study)
    assert SECRET not in str(env.store.admin_queue("M"))
    assert SECRET not in str(env.store.admin_usage("M"))
    error("admin_required", lambda: env.store.admin_queue("A"))
    with closing(sqlite3.connect(env.store.path)) as c, c:
        for table in (
            "wb_research_audit",
            "wb_research_keys",
            "wb_research_usage",
            "wb_research_deliveries",
        ):
            assert SECRET not in str(c.execute("SELECT * FROM " + table).fetchall())
    assert TOKEN not in caplog.text and SECRET not in caplog.text
    app = FastAPI()
    app.include_router(ResearchService(env.store).router)
    with TestClient(app) as http:
        assert http.get("/api/research/studies", headers={"X-User-Id": "A"}).status_code == 401


def test_restore_before_acceptance_preserves_deleted_confirmation_and_charge(env, tmp_path):
    study = env.study()
    backup = tmp_path / "before-acceptance.sqlite3"
    with (
        closing(sqlite3.connect(env.store.path)) as src,
        src,
        closing(sqlite3.connect(backup)) as dst,
        dst,
    ):
        src.backup(dst)
    job, _ = env.store.enqueue("A", study["id"], SECRET, idempotency_key="lost-after-backup")
    env.finish(job)
    env.store.delete_job("A", study["id"], job["id"])
    restored = ResearchStore(
        backup,
        member_resolver=env.store.member_resolver,
        config=replace(env.store.config, deletion_journal=env.store.journal),
        clock=lambda: env.clock[0],
    )
    restored.configure_execution(CONFIG, 7 * 86400)
    error(
        "content_gone",
        lambda: restored.enqueue("A", study["id"], SECRET, idempotency_key="lost-after-backup"),
    )
    assert restored.usage("A")["accepted"] == 1 and restored.usage("A")["charged"] == 1
    RemoteDispatcher(restored, env.client, clock=lambda: env.clock[0]).run_once()
    assert env.engine.count() == 1
    journal = env.store.journal.read_text()
    assert "confirmations" in journal and "accounting" in journal and SECRET not in journal


def test_web_restart_does_not_fail_running_engine_or_resubmit(env):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    env.engine.running(job["id"])
    env.tick()
    reopened = ResearchStore(
        env.store.path,
        member_resolver=env.store.member_resolver,
        config=env.store.config,
        clock=lambda: env.clock[0],
    )
    assert reopened.recover_interrupted() == 0
    env.store = reopened
    env.dispatcher = RemoteDispatcher(reopened, env.client, clock=lambda: env.clock[0])
    env.tick()
    assert env.store.get_job("A", study["id"], job["id"])["status"] == "running"
    assert env.engine.row(job["id"])["state"] == "running"
    assert sum(method == "PUT" for method, path in env.engine.received) == 1
    env.finish(job)


def test_empty_study_limits_crud_and_user_cannot_forge_owner(env):
    env.member("A", daily_generation_limit=0)
    make, sessions = website(env)
    with make() as http:
        root = "/api/research/studies"
        assert (
            http.post(
                root,
                json={"name": "empty", "owner_user_id": "B"},
                headers={"Idempotency-Key": "spoof"},
            ).status_code
            == 422
        )
        assert http.post(root, json={"name": "empty"}).status_code == 422
        result = http.post(root, json={"name": "empty"}, headers={"Idempotency-Key": "create"})
        assert result.status_code == 201
        study = result.json()
        assert study["reportCount"] == study["activeJobCount"] == 0
        assert env.store.usage("A")["accepted"] == 0
        url = root + "/" + study["id"]
        assert (
            http.patch(url, json={"name": "renamed", "description": "controlled"}).json()["name"]
            == "renamed"
        )
        assert (
            http.post(
                url + "/jobs", json={"query": SECRET}, headers={"Idempotency-Key": "quota"}
            ).status_code
            == 429
        )
        assert http.delete(url).status_code == 204
        assert (
            http.post(
                root, json={"name": "empty"}, headers={"Idempotency-Key": "create"}
            ).status_code
            == 410
        )
    assert env.engine.count() == 0


def test_global_capacity_and_queued_deletion_are_not_quota_loopholes(env):
    env.store.config = replace(env.store.config, max_active_jobs=1)
    a, b = env.study(), env.study("B")
    job = env.job(a)
    error("active_jobs", lambda: env.store.delete_job("A", a["id"], job["id"]))
    error("active_jobs", lambda: env.store.delete_study("A", a["id"]))
    error("queue_full", lambda: env.job(b, "B"))
    assert env.store.usage("B")["accepted"] == 0
    assert env.store.usage("A")["resetsAt"].endswith("16:00:00Z")


def test_authenticated_expired_request_rejection_refunds_only_once(env):
    study = env.study()
    job = env.job(study)
    env.clock[0] += 7 * 86400 + 1
    for _ in range(4):
        env.tick()
    state = env.store.get_job("A", study["id"], job["id"])
    assert state["errorCode"] == "execution_expired"
    assert env.store.usage("A")["active"] == 0
    with closing(sqlite3.connect(env.store.path)) as c, c:
        assert c.execute(
            "SELECT charged,refunded FROM wb_research_usage WHERE job_id=?", (job["id"],)
        ).fetchone() == (0, 1)
    assert not env.engine.row(job["id"])["started"]


@pytest.mark.parametrize(
    "field,value",
    [
        ("protocolVersion", 2),
        ("executionId", "00000000-0000-0000-0000-000000000001"),
        ("requestDigest", "0" * 64),
        ("generationConfig", "different"),
        ("status", ["running"]),
        ("revision", True),
        ("revision", 0),
        ("startedAt", 1),
        ("updatedAt", -1),
        ("artifacts", {"html": {"url": "https://invalid.test/private"}}),
    ],
)
def test_malformed_status_never_changes_binding_or_reports(env, field, value):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    claim = env.store.claim_delivery()
    if claim is None:
        env.clock[0] += 3
        claim = env.store.claim_delivery()
    snapshot = env.engine.snapshot(job["id"])
    changed = {**snapshot, field: value}
    with pytest.raises(EngineError):
        env.store.record_snapshot(job["id"], claim["lease_token"], changed)
    assert env.store.get_study("A", study["id"])["reportCount"] == 0
    assert env.store.usage("A")["charged"] == 1


def test_client_rejects_redirect_and_ignores_server_cookie_injection(env):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    snapshot = env.engine.snapshot(job["id"])
    seen = []

    def transport(request):
        seen.append(request)
        assert "cookie" not in request.headers and "origin" not in request.headers
        return httpx.Response(
            200, json=snapshot, headers={"Set-Cookie": "fake_browser=secret; Path=/"}
        )

    cfg = EngineConfig("https://fixed-engine.test", TOKEN, CONFIG)
    client = EngineClient(cfg, transport=httpx.MockTransport(transport))
    try:
        for _ in range(2):
            client.get(job["id"], snapshot["requestDigest"], CONFIG)
    finally:
        client.close()
    assert len(seen) == 2
    requests = []

    def redirect(request):
        requests.append(request)
        return httpx.Response(302, headers={"Location": "https://untrusted.test/report"}, json={})

    client = EngineClient(cfg, transport=httpx.MockTransport(redirect))
    try:
        with pytest.raises(EngineError):
            client.get(job["id"], snapshot["requestDigest"], CONFIG)
    finally:
        client.close()
    assert len(requests) == 1 and requests[0].url.host == "fixed-engine.test"


def test_threaded_dispatch_continues_after_browser_session_revocation(env):
    from threading import Event

    study = env.study()
    job = env.job(study)
    accepted, archived, first_released = Event(), Event(), Event()
    original_submit = env.client.submit
    original_archive = env.store.archive_result
    original_release = env.store.release_delivery

    def release(*args, **kwargs):
        original_release(*args, **kwargs)
        first_released.set()

    def submit(*args):
        result = original_submit(*args)
        accepted.set()
        return result

    def archive(*args):
        result = original_archive(*args)
        if result:
            archived.set()
        return result

    env.client.submit = submit
    env.store.archive_result = archive
    env.store.release_delivery = release
    make, sessions = website(env)
    env.dispatcher.start()
    try:
        assert accepted.wait(3)
        assert first_released.wait(3)
        with make("a1") as http:
            assert http.get("/api/research/studies").status_code == 200
        sessions.pop("a1")
        env.clock[0] += 4
        env.engine.complete(job["id"])
        env.dispatcher.notify()
        assert archived.wait(3)
        with make("a2") as http:
            status = http.get(f"/api/research/studies/{study['id']}/jobs/{job['id']}").json()
            assert status["status"] == "complete"
            assert http.get(status["report"]["html"]).status_code == 200
        with make("a1") as http:
            assert http.get("/api/research/studies").status_code == 401
    finally:
        env.dispatcher.stop()


def test_repeated_same_engine_revision_does_not_fabricate_new_progress_time(env):
    study = env.study()
    job = env.job(study)
    env.accept(job)
    before = env.store.get_job("A", study["id"], job["id"])["updatedAt"]
    for _ in range(3):
        env.tick()
    assert env.store.get_job("A", study["id"], job["id"])["updatedAt"] == before


def test_study_page_uses_one_wal_snapshot(env, monkeypatch):
    initial = {env.study()["id"] for _ in range(20)}
    resolve = env.store._member
    inserted = False

    def insert_after_identity(db, user):
        nonlocal inserted
        member = resolve(db, user)
        # The first authenticated read pins the WAL snapshot. Commit a
        # concurrent project before both the visible count and the page.
        if not inserted:
            inserted = True
            env.clock[0] += 1
            env.study()
        return member

    with monkeypatch.context() as patch:
        patch.setattr(env.store, "_member", insert_after_identity)
        page = env.store.list_studies("A")
    assert inserted and page["total"] == 20
    assert {item["id"] for item in page["studies"]} == initial
    assert env.store.list_studies("A")["total"] == 21
