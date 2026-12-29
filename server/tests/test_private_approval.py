"""Offline A1 controls. No execution adapter, network or real wallet."""

import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from types import SimpleNamespace

import pytest
import test_private_query_host as host
from fastapi import HTTPException

from research_workbench.agent_skills import private_approval as a
from research_workbench.agent_skills.private_query_host import PrivateUnavailable
from research_workbench.research.errors import ResearchError
from research_workbench.site_budget import SiteBudget

env, worlds, no_network, OWNER, fx = host.env, host.worlds, host.no_network, host.OWNER, host.fx
POLICY = a.Policy("v1", "opencode-go", "offline", 128000, 5000000, 600)


@pytest.fixture
def ctx(env):
    token = env.control.create_v4_session(OWNER, absolute_seconds=86400)
    actor = (OWNER, 1, host.fingerprint(token))
    env.research.site_budget = SiteBudget(env.control, clock=env.now)
    decisions = {}

    def verify(actor, confirmation, proof):
        return decisions.get(proof)

    service = a.PrivateApproval(
        env.manifests, policy=POLICY, verify_consent=verify, verify_no_start=verify
    )
    with env.client(token=token) as http:
        view = fx.create(
            env, http, fx.note(env), fx.original(env), fx.note(env) | dict(selected=False)
        ).json()
    assert "id" in view, view
    args = dict(manifest_id=view["id"], session=env.session, project=env.study["id"])
    return SimpleNamespace(
        e=env, actor=actor, token=token, svc=service, args=args, decisions=decisions, view=view
    )


def issue(c):
    card = c.svc.issue(c.actor, **c.args)
    c.decisions["user"] = a.Consent(a.digest(c.actor), card.confirmation_hash, a.PURPOSE)
    return card


def usage(c):
    return c.e.rows("SELECT * FROM wb_research_usage")


def ordinary(c, query=fx.track.QUERY, key="normal"):
    return c.e.research.enqueue(
        OWNER, c.args["project"], query, 30, idempotency_key=key, model=fx.track.CONFIG
    )


def test_concurrent(ctx):
    c = ctx
    card = issue(c)
    assert len(json.loads(card.scope_json)) == 3
    with ThreadPoolExecutor(4) as pool:
        replies = list(pool.map(lambda _: c.svc.confirm(c.actor, card, "user"), range(6)))
    assert len(set(replies)) == 1
    result = replies[0]
    assert result.input_digest != card.manifest_digest
    with c.svc.host._writer(c.actor) as w:
        m = c.e.manifests.verify_manifest_before_consume(
            card.manifest_id, card.manifest_digest, 1, writer=w, owner=OWNER
        ).manifest
        snapshot = a._snapshot(c.e.manifests, w, m)
        assert len(snapshot["items"]) == 2
        assert result.input_digest == a.digest([card.query, card.days, snapshot])
        snapshot["items"].reverse()
        assert result.input_digest != a.digest([card.query, card.days, snapshot])
    assert not c.e.rows("SELECT * FROM wb_research_deliveries")
    (row,) = usage(c)
    assert row["job_id"] == result.attempt.run_id and row["charged"] == 1
    assert c.e.research.usage(OWNER)["active"] == 1
    assert not c.e.rows("SELECT * FROM wb_research_jobs")
    assert len(c.e.private_rows("SELECT * FROM private_query_attempts")) == 1
    with pytest.raises(PrivateUnavailable):
        c.svc.host.execute(c.actor, result.attempt)
    with pytest.raises(PrivateUnavailable):
        c.svc.host.approve(
            c.actor,
            **c.args,
            digest=card.manifest_digest,
            revision=1,
            run_id="other",
            allow_private=True,
        )
    with pytest.raises(ResearchError):
        ordinary(c)
    with pytest.raises(ResearchError):
        ordinary(c, "another query", card.request_key)
    assert len(usage(c)) == 1
    meta = c.e.rows("SELECT value FROM wb_runtime_meta WHERE key LIKE '@private-query-v1:%'")
    assert all(text not in str(meta) for text in (card.query, "笔记正文", "作者原文", c.actor[2]))


def test_only_explicit(ctx):
    c = ctx
    with pytest.raises(HTTPException):
        a.PrivateApproval(c.e.manifests).issue(c.actor, **c.args)
    card = issue(c)
    for proof in (True, card.request_key, card.confirmation_hash):
        with pytest.raises(HTTPException):
            c.svc.confirm(c.actor, card, proof)
    for field, value in (
        ("purpose", "public"),
        ("request_key", "other"),
        ("scope_json", "[]"),
        ("manifest_digest", "a" * 64),
        ("expires_at", card.expires_at + 1),
        ("nonce", "changed"),
        ("policy", replace(POLICY, max_cost_nusd=1)),
        ("query", "another query"),
        ("call_id", "other"),
    ):
        with pytest.raises(HTTPException):
            c.svc.confirm(c.actor, replace(card, **{field: value}), "user")
    c.svc.policy = replace(POLICY, version="v2")
    with pytest.raises(HTTPException):
        c.svc.confirm(c.actor, card, "user")
    c.svc.policy = POLICY
    c.e.clock[0] += 600
    with pytest.raises(HTTPException):
        c.svc.confirm(c.actor, card, "user")
    assert not usage(c)


@pytest.mark.parametrize(
    "kind",
    [
        "public",
        "standalone",
        "other-login",
        "edited",
        "block",
        "no-wallet",
        "intent",
        "missing-usage",
        "claimed",
    ],
)
def test_denied(ctx, kind, monkeypatch):
    c = ctx
    card = issue(c)
    actor = c.actor
    if kind == "public":
        with c.e.client(token=c.token) as http:
            old = fx.track.create_http_draft(
                c.e, http, manifestId=card.manifest_id, manifestRevision=1
            )
            with pytest.raises(HTTPException):
                c.svc.confirm(actor, old, "user")
            assert (
                fx.track.confirm_http(http, old, manifestDigest=card.manifest_digest).status_code
                == 200
            )
    if kind == "standalone":
        with c.svc.host._writer(actor) as w:
            c.e.manifests.confirm_manifest(
                card.manifest_id, card.manifest_digest, 1, "independent", writer=w, owner=OWNER
            )
    if kind == "other-login":
        actor = (
            OWNER,
            1,
            host.fingerprint(c.e.control.create_v4_session(OWNER, absolute_seconds=86400)),
        )
        c.decisions["user"] = a.Consent(a.digest(actor), card.confirmation_hash, a.PURPOSE)
    if kind == "edited":
        with c.e.kb.transaction(OWNER) as db:
            selected = next(
                i["evidenceId"]
                for i in json.loads(card.scope_json)
                if i["selected"] and i["kind"] == "project_note"
            )
            assert (
                db.execute(
                    "UPDATE highlight_notes SET version=2 WHERE note_id=?", (selected,)
                ).rowcount
                == 1
            )
    if kind == "block":
        with c.e.control.transaction() as db:
            db.execute("INSERT INTO wb_runtime_meta VALUES('generation_blocked','1')")
    if kind == "no-wallet":
        c.e.research.site_budget = None
    if kind == "intent":
        with monkeypatch.context() as patch:
            patch.setattr(c.svc, "_reserve", lambda *args: 1 / 0)
            with pytest.raises(ZeroDivisionError):
                c.svc.confirm(actor, card, "user")
    if kind in {"missing-usage", "claimed"}:
        ref = c.svc.confirm(actor, card, "user").attempt
        with c.e.control.transaction() as db:
            if kind == "missing-usage":
                db.execute("DELETE FROM wb_research_usage")
            else:
                a.fence.record(db, a.fence.identity(OWNER, ref.run_id), "claimed", ref.attempt_id)
    with pytest.raises(HTTPException):
        c.svc.confirm(actor, card, "user")
    assert len(usage(c)) == int(kind in {"public", "claimed"})


def test_refund(ctx):
    c = ctx
    card = issue(c)
    r = c.svc.confirm(c.actor, card, "user")
    for cost in (None, 1, False):
        c.decisions["no"] = a.NoStart(r.attempt, card.confirmation_hash, cost)
        with pytest.raises(HTTPException):
            c.svc.refund_unstarted(c.actor, card, "no")
    assert usage(c)[0]["charged"] == 1
    c.decisions["no"] = a.NoStart(r.attempt, card.confirmation_hash, 0)
    c.svc.refund_unstarted(c.actor, card, "no")
    with pytest.raises(HTTPException):
        c.svc.refund_unstarted(c.actor, card, "no")
    with pytest.raises(HTTPException):
        c.svc.confirm(c.actor, card, "user")
    assert usage(c)[0]["refunded"] == 1 and c.e.research.usage(OWNER)["active"] == 0
    ordinary(c)


@pytest.mark.parametrize("kind", ["same", "active", "daily", "site", "wallet", "private-first"])
def test_shared_capacity(ctx, kind):
    c = ctx
    card = issue(c)
    if kind == "site":
        c.e.research.config = replace(c.e.research.config, max_active_jobs=1)
    with c.e.control.transaction() as db:
        if kind == "wallet":
            c.e.research.site_budget._write(db, "breach", True)
        if kind in {"active", "private-first"}:
            db.execute("UPDATE wb_auth_members SET active_job_limit=1")
        if kind == "daily":
            db.execute("UPDATE wb_auth_members SET daily_generation_limit=1")
    if kind == "private-first":
        c.svc.confirm(c.actor, card, "user")
        with pytest.raises(ResearchError, match="active_limit"):
            ordinary(c, "different query")
        return
    if kind != "wallet":
        ordinary(c, fx.track.QUERY if kind == "same" else "different query")
    with pytest.raises((ResearchError, HTTPException)):
        c.svc.confirm(c.actor, card, "user")
    assert len(usage(c)) == int(kind != "wallet")


def test_owner_commit_without_control_is_frozen(ctx, monkeypatch):
    c = ctx
    card = issue(c)
    transaction = c.e.control.transaction
    calls = 0

    @contextmanager
    def broken_commit():
        nonlocal calls
        calls += 1
        with transaction() as db:
            yield db
            if calls == 2:
                raise RuntimeError("lost control commit")

    with monkeypatch.context() as patch:
        patch.setattr(c.e.control, "transaction", broken_commit)
        with pytest.raises(RuntimeError, match="lost control commit"):
            c.svc.confirm(c.actor, card, "user")
    assert not usage(c)
    (attempt,) = c.e.private_rows("SELECT run_id,attempt_id FROM private_query_attempts")
    ref = a.Attempt(**attempt)
    with pytest.raises(HTTPException):
        c.svc.confirm(c.actor, card, "user")
    with pytest.raises(PrivateUnavailable):
        c.svc.host.execute(c.actor, ref)
    with pytest.raises(ResearchError):
        ordinary(c)
    assert not usage(c)


def test_recovered_card_cannot_be_reused(ctx, tmp_path):
    from research_workbench.agent_storage import revocation_log
    from research_workbench.archive_backup import backup_v4
    from research_workbench.restore import restore_v4

    c = ctx
    root = c.e.root
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(root, revocation_dir=authority)
    card = issue(c)
    result = c.svc.confirm(c.actor, card, "user")
    c.e.kb.pool.close_all()
    backup = backup_v4(
        root,
        tmp_path / "bundle",
        source_commit="4428bc68632461a3e2a282c8478c340d4138e658",
        dry_run=False,
    )
    target = tmp_path / "restored"
    assert restore_v4(
        tmp_path / "bundle",
        target,
        manifest_sha256=backup["result"]["manifest_sha256"],
        revocation_dir=authority,
        current_data_dir=root,
        dry_run=False,
    )["ok"]
    control = fx.track.ControlPlaneStore(target / "workbench.sqlite3", clock=c.e.now)
    with control.connection() as db:
        assert json.loads(a._read(db, a._key(OWNER, card.call_id)))["state"] == "retired"
        assert (
            a.fence.facts(db, a.fence.identity(OWNER, result.attempt.run_id))["retired"]
            == result.attempt.attempt_id
        )
        assert tuple(
            db.execute(
                "SELECT charged,refunded FROM wb_research_usage WHERE job_id=?",
                (result.attempt.run_id,),
            ).fetchone()
        ) == (1, 0)


@pytest.mark.parametrize(
    "change", ["cancel", "revoked", "usage", "other-attempt", "login", "policy", "generation"]
)
def test_uncertain_or_stale_never_refunds(ctx, change):
    c = ctx
    card = issue(c)
    r = c.svc.confirm(c.actor, card, "user")
    ref = r.attempt
    if change == "other-attempt":
        ref = replace(ref, attempt_id="another")
    if change == "policy":
        c.svc.policy = replace(POLICY, version="new")
    if change == "login":
        c.actor = (
            OWNER,
            1,
            host.fingerprint(c.e.control.create_v4_session(OWNER, absolute_seconds=86400)),
        )
    with c.e.control.transaction() as db:
        if change in {"cancel", "revoked"}:
            a.fence.record(
                db,
                a.fence.identity(OWNER, ref.run_id),
                "cancelled" if change == "cancel" else "revoked",
                ref.attempt_id,
            )
        if change == "generation":
            db.execute("INSERT INTO wb_runtime_meta VALUES ('generation_blocked','1')")
        if change == "usage":
            db.execute("UPDATE wb_research_usage SET outcome='unknown'")
    c.decisions["no"] = a.NoStart(ref, card.confirmation_hash, 0)
    with pytest.raises(HTTPException):
        c.svc.refund_unstarted(c.actor, card, "no")
    assert usage(c)[0]["charged"] == 1 and not usage(c)[0]["refunded"]


@pytest.fixture
def rollback(ctx, tmp_path):
    from research_workbench.agent_storage import revocation_log
    from research_workbench.archive_backup import backup_v4, reconcile_archive_recovery
    from research_workbench.restore import restore_v4

    e = ctx.e
    auth, bundle = tmp_path / "authority", tmp_path / "bundle"
    revocation_log.write_recovery_layout(e.root, revocation_dir=auth)
    card = issue(ctx)
    ref = ctx.svc.confirm(ctx.actor, card, "user").attempt
    scope = e.research._private_scope(OWNER, card.project, card.query, card.days)
    e.kb.pool.close_all()
    backup = backup_v4(
        e.root, bundle, source_commit="2f1ffa774f0063d5c04094a8b0b68b274106e6bc", dry_run=False
    )
    assert backup["ok"]
    e.kb.pool = fx.track.UserKBStore(e.root, clock=e.now).pool
    ctx.decisions["no"] = a.NoStart(ref, card.confirmation_hash, 0)

    def restore(i):
        e.kb.pool.close_all()
        target = tmp_path / str(i)
        assert restore_v4(
            bundle,
            target,
            manifest_sha256=backup["result"]["manifest_sha256"],
            revocation_dir=auth,
            current_data_dir=e.root,
            dry_run=False,
        )["ok"]
        assert reconcile_archive_recovery(target, None, execute=True)["generationBlockRemoved"]
        e.root = target
        e.path = target / "workbench.sqlite3"
        e.control = fx.track.ControlPlaneStore(e.path, clock=e.now)
        # Simulate completed engine reconciliation only in these synthetic stores.
        with e.control.transaction() as db:
            db.execute(
                "DELETE FROM wb_runtime_meta WHERE key IN ('generation_blocked','recovery_requires_engine_reconciliation')"
            )
            assert not a.fence.blocked(db, target)
        e.kb = fx.track.UserKBStore(target, clock=e.now)
        e.research = fx.track.ResearchStore(
            e.path,
            member_resolver=e.resolve,
            clock=e.now,
            config=replace(
                e.research.config,
                artifact_root=target / "report-artifacts",
                deletion_journal=target / "research-deletions.jsonl",
            ),
            revocation_dir=auth,
        )
        e.research.configure_execution(fx.track.CONFIG, 86400)
        e.research.site_budget = SiteBudget(e.control, clock=e.now)

    return card, ref, scope, restore


@pytest.mark.parametrize("mode", ["private", "public", "race"])
def test_released_scope_after_repeated_restore(ctx, rollback, mode):
    from threading import Barrier

    from research_workbench.research_contracts import CreateMaterialManifest

    card, ref, scope, restore = rollback
    e = ctx.e
    ctx.svc.refund_unstarted(ctx.actor, card, "no")
    for i in range(2):
        restore(i)
        with e.control.connection() as db:
            assert a._read(db, scope) is None
            facts = a.fence.facts(db, a.fence.identity(OWNER, ref.run_id))
            assert facts["cancelled"] == facts["approval"] == facts["retired"] == ref.attempt_id
            assert json.loads(a._read(db, a._key(OWNER, card.call_id)))["state"] == "retired"
        (row,) = usage(ctx)
        assert (row["job_id"], row["charged"], row["refunded"], row["outcome"]) == (
            ref.run_id,
            0,
            1,
            "failed",
        )
        assert e.research.usage(OWNER)["active"] == 0
        with pytest.raises(ResearchError, match="idempotency_conflict"):
            ordinary(ctx, key=card.request_key)
    store = fx.build_material_manifest_router(
        access=fx.AgentAccess(fx.AgentLedgerManager(e.control, e.kb, clock=e.now), e.auth_config),
        resolver=fx.EvidenceResolver(e.kb, e.research, clock=e.now),
        member_dependency=lambda: None,
    ).service
    ctx.svc = a.PrivateApproval(
        store,
        policy=POLICY,
        verify_consent=ctx.svc.verify_consent,
        verify_no_start=ctx.svc.verify_no_start,
    )
    ctx.actor = (OWNER, 1, host.fingerprint(e.control.create_v4_session(OWNER)))
    ctx.decisions["user"] = a.Consent(a.digest(ctx.actor), card.confirmation_hash, a.PURPOSE)
    with pytest.raises(HTTPException):
        ctx.svc.confirm(ctx.actor, card, "user")
    with pytest.raises(HTTPException):
        ctx.svc.refund_unstarted(ctx.actor, card, "no")
    with pytest.raises(PrivateUnavailable):
        ctx.svc.host.execute(ctx.actor, ref)
    draft = store.create(
        ctx.actor,
        e.session,
        CreateMaterialManifest(
            projectId=card.project,
            query=card.query,
            days=card.days,
            mode="deep_research",
            selections=[fx.note(e)],
        ),
    )
    ctx.args["manifest_id"] = draft.id
    fresh = issue(ctx)
    assert fresh.request_key != card.request_key

    def confirm():
        return ctx.svc.confirm(ctx.actor, fresh, "user")

    if mode == "private":
        other = fx.track.OTHER
        e.new_session(other)
        e.control.configure_agent_meta(
            other,
            daily_turn_limit=10,
            daily_token_limit=1000,
            daily_cost_nusd_limit=10000,
            execution_limit=2,
            stream_limit=1,
            burst_60s_limit=5,
        )
        actor = (other, 1, host.fingerprint(e.control.create_v4_session(other)))
        ctx.decisions["other"] = a.Consent(a.digest(actor), fresh.confirmation_hash, a.PURPOSE)
        with pytest.raises(HTTPException):
            ctx.svc.confirm(actor, fresh, "other")
        with ThreadPoolExecutor(3) as pool:
            replies = list(pool.map(lambda _: confirm(), range(4)))
        assert len(set(replies)) == 1 and replies[0].attempt != ref
    elif mode == "public":
        ordinary(ctx)
        with pytest.raises(HTTPException):
            confirm()
    else:
        barrier = Barrier(2)

        def compete(private):
            barrier.wait(timeout=5)
            try:
                confirm() if private else ordinary(ctx, query=" " + card.query.upper() + " ")
                return 1
            except (ResearchError, HTTPException):
                return 0

        with ThreadPoolExecutor(2) as pool:
            assert sum(pool.map(compete, [True, False])) == 1
    assert len(usage(ctx)) == 2
    assert sum(r["charged"] for r in usage(ctx)) == e.research.usage(OWNER)["active"] == 1
    if mode == "private":
        restore("newer")
        with e.control.connection() as db:
            assert a._read(db, scope) == replies[0].attempt.run_id
        with pytest.raises(ResearchError, match="idempotency_conflict"):
            ordinary(ctx)
        assert len(usage(ctx)) == 2


@pytest.mark.parametrize(
    "change",
    [
        "claimed",
        "admitted",
        "missing-cancellation",
        "attempt",
        "project",
        "owner",
        "usage",
        "active",
        "card",
        "missing-attempt",
        "unknown",
        "other-scope",
        "lost-control",
        "pending",
        "missing-receipt",
    ],
)
def test_unproven_release_stays_frozen(ctx, rollback, change, monkeypatch):
    card, ref, scope, restore = rollback
    e = ctx.e
    key = a.fence.identity(OWNER, ref.run_id)
    card_key = a._key(OWNER, card.call_id)
    expected = ref.run_id
    if change == "lost-control":
        transaction = e.control.transaction

        @contextmanager
        def fail_commit():
            with transaction() as db:
                yield db
                raise RuntimeError("lost refund commit")

        with monkeypatch.context() as patch:
            patch.setattr(e.control, "transaction", fail_commit)
            with pytest.raises(RuntimeError, match="lost refund commit"):
                ctx.svc.refund_unstarted(ctx.actor, card, "no")
        assert e.private_rows("SELECT state FROM private_query_attempts")[0]["state"] == "cancelled"
    elif change != "pending":
        ctx.svc.refund_unstarted(ctx.actor, card, "no")
    if change == "missing-receipt":
        restore("first")
    with e.control.transaction() as db:
        if change in {"claimed", "admitted"}:
            a.fence.record(db, key, change, ref.attempt_id)
        if change == "missing-cancellation":
            db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (key + ":cancelled",))
        if change == "attempt":
            db.execute(
                "UPDATE wb_runtime_meta SET value='different' WHERE key=?", (key + ":cancelled",)
            )
        if change == "project":
            db.execute("UPDATE wb_research_usage SET study_id='different'")
        if change == "owner":
            db.execute("UPDATE wb_research_usage SET owner_user_id=?", (fx.track.OTHER,))
        if change == "usage":
            db.execute("DELETE FROM wb_research_usage")
        if change == "active":
            db.execute(
                "UPDATE wb_research_usage SET charged=1,refunded=0,outcome='private_reserved'"
            )
        if change == "card":
            db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (card_key,))
        if change == "missing-receipt":
            db.execute(
                "UPDATE wb_runtime_meta SET value=json_remove(value,'$.released_scope') WHERE key=?",
                (card_key,),
            )
        if change == "other-scope":
            expected = "newer-run"
            a._insert(db, scope, expected)
    if change in {"missing-attempt", "unknown"}:
        with e.kb.transaction(OWNER) as db:
            if change == "missing-attempt":
                db.execute("DELETE FROM private_query_attempts")
            else:
                db.execute("UPDATE private_query_attempts SET delivery='unknown'")
    before = usage(ctx)
    restore("last")
    with e.control.connection() as db:
        assert a._read(db, scope) == expected
        assert a.fence.facts(db, key)["retired"] == ref.attempt_id
    assert usage(ctx) == before
    with pytest.raises(ResearchError, match="idempotency_conflict"):
        ordinary(ctx)
