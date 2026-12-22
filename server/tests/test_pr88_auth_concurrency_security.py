"""PR88 regressions for SQLite contention, OAuth session safety and bounded abuse."""

import asyncio
import inspect
import secrets
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from dataclasses import replace

import httpx
import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from test_workbench_auth import ORIGIN, ControlledGitHub, admit, csrf, finish, login, start

from research_workbench import admin
from research_workbench.app import create_app
from research_workbench.archive_contract import EXPECTED_WEBSITE_TABLES
from research_workbench.auth import AuthConfig, AuthError, AuthService, AuthStore, require_member
from research_workbench.auth.rate_limit import BoundedRateLimiter
from research_workbench.auth.security import fingerprint
from research_workbench.config import WorkbenchConfig


@pytest.fixture
def auth(tmp_path):
    now = [1800000000.0]
    config = AuthConfig(ORIGIN, "client", "secret", bootstrap_github_id=101)
    store = AuthStore(tmp_path / "auth.sqlite3", clock=lambda: now[0])
    github = ControlledGitHub()
    service = AuthService(config, store, github)
    app = FastAPI()
    service.install(app)

    @app.get("/api/protected")
    def protected(member=Depends(require_member)):
        return {"user_id": member.user_id}

    client = TestClient(app, base_url=ORIGIN, follow_redirects=False)
    assert login(client, github, "admin").status_code == 200
    return service, store, github, now, client


def counts(store):
    with store.connection() as conn:
        return {
            table: conn.execute(f"SELECT COUNT(*) FROM wb_auth_{table}").fetchone()[0]
            for table in ("oauth", "notices", "audit", "invitations")
        }


def session_row(store, token):
    with store.connection() as conn:
        return conn.execute(
            "SELECT last_seen_at,revoked_at,revoke_reason FROM wb_auth_sessions WHERE token_hash=?",
            (fingerprint(token),),
        ).fetchone()


def test_same_event_loop_stays_responsive_during_sqlite_write_contention(tmp_path):
    async def exercise():
        now = [1800000000.0]
        config = WorkbenchConfig(ORIGIN, tmp_path / "private", minimum_free_bytes=0)
        auth_config = AuthConfig(ORIGIN, "client", "secret", bootstrap_github_id=101)
        github = ControlledGitHub()
        app = create_app(
            config=config, auth_config=auth_config, github=github, clock=lambda: now[0]
        )
        async with app.router.lifespan_context(app):
            service = app.state.workbench_auth
            store = service.store
            token = store.create_session(
                github.accounts["admin"], auth_config.session_absolute_seconds
            )
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                cookies={service._name("session"): token},
            ) as client:
                for needs_touch in (False, True):
                    if needs_touch:
                        now[0] += auth_config.session_touch_interval_seconds + 1
                    locked, release, touching = (
                        threading.Event(),
                        threading.Event(),
                        threading.Event(),
                    )
                    original_transaction = store.transaction

                    @contextmanager
                    def observed_transaction():
                        touching.set()
                        with original_transaction() as conn:
                            yield conn

                    store.transaction = observed_transaction

                    def hold_lock():
                        with closing(sqlite3.connect(store.database_path)) as conn:
                            conn.execute("BEGIN IMMEDIATE")
                            locked.set()
                            assert release.wait(10), (
                                "session read or health probe stalled behind the writer"
                            )
                            conn.rollback()

                    holder = asyncio.create_task(asyncio.to_thread(hold_lock))
                    try:
                        assert await asyncio.to_thread(locked.wait, 5)
                        request = asyncio.create_task(client.get("/api/session"))
                        if needs_touch:
                            assert await asyncio.to_thread(touching.wait, 2)
                        assert (await client.get("/healthz")).status_code == 200
                        if needs_touch:
                            assert not request.done()
                            release.set()
                        assert (await asyncio.wait_for(request, 5)).status_code == 200
                        assert touching.is_set() is needs_touch
                    finally:
                        release.set()
                        store.transaction = original_transaction
                        await holder
            with store.connection() as conn:
                tables = {
                    row[0]
                    for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
                }
                assert tables == set(EXPECTED_WEBSITE_TABLES)

    asyncio.run(exercise())


def test_read_only_throttle_touch_false_and_pragmas(auth, monkeypatch):
    service, store, _, now, client = auth
    token = client.cookies.get(service._name("session"))
    original = store.transaction
    writes = []

    @contextmanager
    def counted():
        writes.append(True)
        with original() as conn:
            yield conn

    monkeypatch.setattr(store, "transaction", counted)
    initial = session_row(store, token)[0]
    for _ in range(4):
        assert store.authenticate(token, 1000)[1] == initial + 1000
        assert client.get("/api/session").status_code == 200
    assert not writes and session_row(store, token)[0] == initial
    now[0] += 121
    assert store.authenticate(token, 1000, touch=False)[1] == initial + 1000
    assert not writes and session_row(store, token)[0] == initial
    assert client.get("/api/session").status_code == 200
    assert len(writes) == 1 and session_row(store, token)[0] == now[0]
    with store.connection() as conn:
        assert conn.execute("PRAGMA foreign_keys").fetchone() == (1,)
        assert conn.execute("PRAGMA busy_timeout").fetchone() == (10000,)
        assert conn.execute("PRAGMA journal_mode").fetchone() == ("wal",)


@pytest.mark.parametrize(
    "change,code,status", [("revoke", "session_revoked", 401), ("disable", "member_disabled", 403)]
)
def test_throttle_does_not_cache_revocation_or_member_status(auth, change, code, status):
    service, store, github, _, client = auth
    member = admit(client, "alice")
    assert login(client, github, "alice").status_code == 200
    token = client.cookies.get(service._name("session"))
    if change == "revoke":
        store.revoke(token)
    else:
        with store.connection() as conn:
            actor = conn.execute("SELECT user_id FROM wb_auth_members WHERE is_admin=1").fetchone()[
                0
            ]
        store.update_member(actor, member["user_id"], {"status": "disabled"})
    response = client.get("/api/session")
    assert response.status_code == status
    assert response.json()["detail"]["code"] == code
    with pytest.raises(AuthError) as error:
        store.authenticate(token, 1000)
    assert error.value.detail["code"] == code


def test_short_idle_period_and_zero_interval_remain_renewable(auth):
    service, store, _, now, client = auth
    token = client.cookies.get(service._name("session"))
    initial = now[0]
    now[0] += 10
    assert store.authenticate(token, 20)[1] == now[0] + 20
    assert session_row(store, token)[0] == initial + 10
    now[0] += 1
    store.authenticate(token, 20, touch_interval_seconds=0)
    assert session_row(store, token)[0] == now[0]


def assert_session_untouched(response, service, store, token):
    assert not any(
        h.startswith(service._name("session") + "=")
        for h in response.headers.get_list("set-cookie")
    )
    assert session_row(store, token)[1:] == (None, None)
    store.authenticate(token, service.config.session_idle_seconds)


def test_unsolicited_callback_and_login_preserve_existing_session(auth):
    service, store, _, _, client = auth
    token = client.cookies.get(service._name("session"))
    before = counts(store)
    response = client.get("/auth/github/callback?state=fake&code=fake")
    assert response.status_code == 303 and counts(store) == before
    assert not response.headers.get_list("set-cookie")
    assert_session_untouched(response, service, store, token)
    assert client.get("/api/session").status_code == 200
    response = client.get("/auth/github/login")
    assert response.status_code == 302
    assert_session_untouched(response, service, store, token)
    assert client.get("/api/session").status_code == 200


@pytest.mark.parametrize(
    "failure",
    [
        "malformed",
        "duplicate_state",
        "wrong_state",
        "expired",
        "binding",
        "replay",
        "missing_code",
        "duplicate_code",
        "provider",
        "error",
    ],
)
def test_failed_oauth_never_revokes_or_clears_previous_session(auth, failure):
    service, store, _, now, client = auth
    token = client.cookies.get(service._name("session"))
    state = start(client)
    params = [("state", state), ("code", "fake")]
    if failure == "malformed":
        params[0] = ("state", "wrong")
    elif failure == "duplicate_state":
        params.append(("state", state))
    elif failure == "wrong_state":
        params[0] = ("state", secrets.token_urlsafe(32))
    elif failure == "expired":
        now[0] += service.config.oauth_seconds + 1
    elif failure == "binding":
        with store.transaction() as conn:
            conn.execute(
                "UPDATE wb_auth_oauth SET binding_hash=?", (fingerprint(secrets.token_urlsafe(32)),)
            )
    elif failure == "replay":
        store.consume_oauth(state, client.cookies.get(service._name("oauth")))
    elif failure == "missing_code":
        params.pop()
    elif failure == "duplicate_code":
        params.append(("code", "fake"))
    elif failure == "error":
        params.append(("error", "denied"))
    response = client.get("/auth/github/callback", params=params)
    assert response.status_code == 303
    assert_session_untouched(response, service, store, token)
    assert any(
        h.startswith(service._name("oauth") + "=") and "Max-Age=0" in h
        for h in response.headers.get_list("set-cookie")
    )
    assert client.get("/api/protected").status_code == 200


@pytest.mark.parametrize(
    "account,reason",
    [
        ("alice", "session_replaced"),
        ("outsider", "oauth_account_rejected"),
        ("disabled", "oauth_account_rejected"),
    ],
)
def test_verified_account_switch_atomically_revokes_prior_session(auth, account, reason):
    service, store, github, _, client = auth
    member = admit(client, "alice")
    if account == "disabled":
        with store.transaction() as conn:
            conn.execute(
                "UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (member["user_id"],)
            )
        account = "alice"
    old = client.cookies.get(service._name("session"))
    response = finish(client, github, start(client), account)
    assert response.status_code == 303
    assert session_row(store, old)[2] == reason
    with pytest.raises(AuthError) as error:
        store.authenticate(old, 86400)
    assert error.value.detail["code"] == "session_revoked"
    if reason == "session_replaced":
        assert client.cookies.get(service._name("session")) != old
        assert client.get("/api/session").json()["member"]["github_id"] == 201
    else:
        assert client.cookies.get(service._name("session")) is None
        assert client.get("/api/session").status_code == 403


def assert_limited(response):
    assert response.status_code == 429
    assert response.json()["detail"]["code"] == "rate_limited"
    assert int(response.headers["retry-after"]) > 0
    assert "no-store" in response.headers["cache-control"]
    assert "Cookie" in response.headers["vary"]


@pytest.mark.parametrize(
    "route,limiter_name,table",
    [
        ("/auth/github/login", "login", "oauth"),
        ("/auth/github/callback?state=bad", "invalid_callback", "notices"),
        ("/api/admin/members/resolve", "resolve", "invitations"),
    ],
)
def test_rate_limits_cap_writes_calls_and_recover_after_window(
    auth, monkeypatch, route, limiter_name, table
):
    service, store, github, now, client = auth
    service._rate_limits[limiter_name] = BoundedRateLimiter(
        3, 60, global_limit=30, clock=store.clock
    )
    calls = []
    original = github.resolve_identity

    async def resolve(name):
        calls.append(name)
        return await original(name)

    monkeypatch.setattr(github, "resolve_identity", resolve)
    headers = csrf(client)
    if limiter_name == "invalid_callback":
        client.cookies.clear()

    def send():
        if limiter_name == "resolve":
            return client.post(route, json={"github_login": "alice"}, headers=headers)
        return client.get(route)

    before = counts(store)
    for _ in range(3):
        assert send().status_code in (200, 302, 303)
    capped = counts(store)
    assert capped[table] == before[table] + 3
    for _ in range(5):
        assert_limited(send())
    assert counts(store) == capped
    if limiter_name == "resolve":
        assert len(calls) == 3
    now[0] += 61
    assert send().status_code in (200, 302, 303)
    service.reset_rate_limits()
    assert all(not limiter.buckets for limiter in service._rate_limits.values())


def test_callback_limit_precedes_consume_and_provider(auth, monkeypatch):
    service, _, github, _, client = auth
    service._rate_limits["callback"] = BoundedRateLimiter(1, clock=service.store.clock)
    state = start(client)
    assert (
        client.get("/auth/github/callback", params={"state": state, "code": "bad"}).status_code
        == 303
    )
    state = start(client)
    before = counts(service.store)
    response = client.get("/auth/github/callback", params={"state": state, "code": "bad"})
    assert_limited(response)
    assert (
        counts(service.store) == before and len(github.exchanges) == 2
    )  # Initial login + first callback.


def test_limiter_bounds_lru_global_ceiling_and_atomic_threads():
    now = [1000.0]
    limiter = BoundedRateLimiter(2, max_keys=8, clock=lambda: now[0])
    for i in range(24):
        assert limiter.check(str(i)) == (True, 0)
        assert len(limiter.buckets) <= 8
    assert list(limiter.buckets) == [str(i) for i in range(16, 24)]
    limiter.check("16")
    limiter.check("new")
    assert "16" in limiter.buckets and "17" not in limiter.buckets
    now[0] += 61
    limiter.check("fresh")
    assert list(limiter.buckets) == ["fresh"]
    limiter = BoundedRateLimiter(100, global_limit=25, max_keys=8, clock=lambda: now[0])
    with ThreadPoolExecutor(max_workers=16) as pool:
        results = list(pool.map(lambda i: limiter.check(str(i)), range(200)))
    assert sum(allowed for allowed, _ in results) == 25
    assert len(limiter.buckets) <= 8 and len(limiter._global) == 25
    limiter = BoundedRateLimiter(7, clock=lambda: now[0])
    with ThreadPoolExecutor(max_workers=16) as pool:
        results = list(pool.map(lambda _: limiter.check("same"), range(100)))
    assert sum(allowed for allowed, _ in results) == 7
    now[0] += 60
    assert limiter.check("same") == (True, 0)
    limiter.reset()
    assert not limiter.buckets and not limiter._global


@pytest.mark.parametrize("limit", [0, 101, -1, True, 1.5])
def test_audit_limit_bounds(tmp_path, limit):
    with pytest.raises(ValueError, match="invalid audit limit"):
        admin.audit_page(tmp_path / "missing", limit=limit, offset=0)


@pytest.mark.parametrize("offset", [-1, 1_000_001, True, 1.5])
def test_audit_offset_bounds(tmp_path, offset):
    with pytest.raises(ValueError, match="invalid audit offset"):
        admin.audit_page(tmp_path / "missing", limit=1, offset=offset)


def test_indexes_real_audit_plans_and_exact_table_contract(auth, monkeypatch):
    _, store, _, _, _ = auth
    with store.connection() as conn:
        tables = {
            row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert tables == {
            "wb_auth_" + name
            for name in (
                "schema",
                "local_credentials",
                "members",
                "local_credentials",
                "sessions",
                "oauth",
                "invitations",
                "notices",
                "audit",
            )
        }
        queries = [
            (
                "SELECT * FROM wb_auth_members ORDER BY created_at,user_id LIMIT ? OFFSET ?",
                (10, 0),
                "wb_auth_members_created_user",
            ),
            (
                "SELECT * FROM wb_auth_audit WHERE created_at>=? ORDER BY created_at DESC,event_id",
                (0,),
                "wb_auth_audit_created_event",
            ),
            (
                "SELECT * FROM wb_auth_audit WHERE action=? ORDER BY created_at DESC,event_id",
                ("member.admit",),
                "wb_auth_audit_action_created",
            ),
            (
                "SELECT * FROM wb_auth_audit WHERE action >= 'member.' AND action < 'member/'",
                (),
                "wb_auth_audit_action_created",
            ),
        ]
        for sql, parameters, index in queries:
            plan = str(conn.execute("EXPLAIN QUERY PLAN " + sql, parameters).fetchall())
            assert index in plan and "TEMP B-TREE" not in plan
        # Audit helper also supports the old research projection without expanded columns.
        conn.execute(
            "CREATE TABLE wb_research_audit(sequence INTEGER,actor_user_id TEXT,action TEXT,study_id TEXT,job_id TEXT,at REAL,result TEXT)"
        )
    original_reader = admin._reader
    plans, statements = [], []

    class PlanReader:
        def __init__(self, conn):
            self.conn = conn

        def execute(self, sql, parameters=()):
            statements.append(sql)
            if "WITH recorded" in sql:
                plans.append(
                    " ".join(
                        row[3] for row in self.conn.execute("EXPLAIN QUERY PLAN " + sql, parameters)
                    )
                )
            return self.conn.execute(sql, parameters)

    @contextmanager
    def reader(database):
        with original_reader(database) as conn:
            assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 10000
            yield PlanReader(conn)

    monkeypatch.setattr(admin, "_reader", reader)
    for filters, index in [
        ({"action": "member.admit"}, "wb_auth_audit_action_created"),
        ({"action": "member"}, "wb_auth_audit_action_created"),
        ({"from_at": 0, "until_at": 2000000000}, "wb_auth_audit_created_event"),
    ]:
        plans.clear()
        admin.audit_page(store.database_path, limit=10, offset=0, **filters)
        assert len(plans) == 2 and all(index in plan for plan in plans)
    statements.clear()
    admin.audit_page(store.database_path, limit=1, offset=0, actor="@ADMIN", target="admin")
    count_sql = next(sql for sql in statements if "SELECT COUNT(*) FROM facts" in sql)
    assert "JOIN wb_auth_members" not in count_sql
    assert len([sql for sql in statements if "WHERE github_login=" in sql]) == 2


@pytest.mark.parametrize("value", [-1, True, 1.5, "120"])
def test_touch_interval_validation(auth, value):
    service, store, _, _, _ = auth
    with pytest.raises(ValueError):
        replace(service.config, session_touch_interval_seconds=value)
    with pytest.raises(ValueError):
        AuthStore(store.database_path, touch_interval_seconds=value)


@pytest.mark.parametrize(
    "field",
    [
        "rate_limit_window_seconds",
        "rate_limit_max_keys",
        "oauth_login_rate_limit",
        "oauth_callback_rate_limit",
        "oauth_invalid_callback_rate_limit",
        "admin_resolve_rate_limit",
    ],
)
def test_rate_config_validation(auth, field):
    for value in (0, -1, True, 1.5):
        with pytest.raises(ValueError):
            replace(auth[0].config, **{field: value})


def test_auth_error_headers_and_sync_dependencies():
    from research_workbench.auth import require_admin

    error = AuthError(429, "rate_limited", "retry", headers={"Retry-After": "10", "vary": "Origin"})
    assert error.headers["retry-after"] == "10"
    assert error.headers["Cache-Control"] == "no-store"
    assert error.headers["Vary"] == "Origin, Cookie"
    assert not inspect.iscoroutinefunction(require_member)
    assert not inspect.iscoroutinefunction(require_admin)
