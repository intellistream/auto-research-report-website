"""Restricted duplex doubles and actual temporary A1, user KB and wallet stores."""

import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import pytest
import test_private_approval as approval
import test_private_receipts as vectors

from research_workbench.agent_skills.private_control import (
    BudgetCall,
    BudgetReceipt,
    PrivateControl,
    Proof,
    _run_key,
)
from research_workbench.agent_skills.private_query_host import PrivateUnavailable
from research_workbench.agent_skills.private_receipts import Grant, PrivateCall
from research_workbench.agent_storage import revocation_log
from research_workbench.archive_backup import backup_v4, reconcile_archive_recovery
from research_workbench.restore import restore_v4

ctx, env, worlds, no_network = approval.ctx, approval.env, approval.worlds, approval.no_network
OWNER = approval.OWNER


class Duplex:
    def __init__(self, c, card=None):
        self.c = c
        self.wallet = c.e.research.site_budget
        self.card = card or approval.issue(c)
        self.ref = c.svc.confirm(c.actor, self.card, "user").attempt
        self.witnesses = {}
        self.control = self.restart()
        self.calls = []
        self.status = "running"
        self.proof = None

    def restart(self):
        return PrivateControl(
            self.c.svc, reconcile=self.index, attest=self.attest, budget_witness=self.witness
        )

    def witness(self, ref, uid, action):
        assert ref == self.ref
        return self.witnesses.get((uid, action))

    def index(self, ref):
        # External lookups cannot run under the site writer.
        assert ref == self.ref
        with self.c.e.control.connection() as db:
            assert not db.in_transaction
        settled = [i for i in self.calls if i["phase"] == "settled"]
        cost = sum(i["cost_nusd"] for i in settled)
        tokens = sum(i["tokens"] for i in settled)
        unknown = len(self.calls) - len(settled)
        return dict(
            run_id=ref.run_id,
            attempt_id=ref.attempt_id,
            status=self.status,
            calls=[dict(c) for c in self.calls],
            unresolved=unknown,
            settled_cost_nusd=cost,
            settled_tokens=tokens,
            total_cost_nusd=None if unknown else cost,
            total_tokens=None if unknown else tokens,
            bound_nusd=sum(i["bound_nusd"] for i in self.calls),
        )

    def attest(self, ref):
        assert ref == self.ref
        return self.proof

    def charge(self, purpose):
        uid = str(uuid4())
        self.witnesses[uid, "reserve"] = BudgetCall(
            self.ref, self.card.confirmation_hash, uid, len(self.calls) + 1, purpose, 40, 100
        )
        self.control.reserve(self.binding, uid)
        assert self.control.sent(self.binding, uid) is True
        row = dict(
            identity=uid,
            sequence=len(self.calls) + 1,
            purpose=purpose,
            phase="sent_unknown",
            reserved_tokens=40,
            reserved_cost_nusd=100,
            bound_nusd=100,
            tokens=None,
            cost_nusd=None,
            not_sent=None,
        )
        self.calls.append(row)
        return row

    def settle(self, row, void=False):
        actual = dict(tokens=0 if void else 10, cost_nusd=0 if void else 50, not_sent=void)
        uid = row["identity"]
        self.witnesses[uid, "settle"] = BudgetReceipt(self.witnesses[uid, "reserve"], **actual)
        self.control.settle(self.binding, uid)
        row.update(**actual, phase="settled", bound_nusd=actual["cost_nusd"])

    def start(self, *, private=True):
        self.binding, e = self.control.claim(self.c.actor, self.card)
        assert set(e) == {
            "run_id",
            "attempt_id",
            "confirmation_hash",
            "policy",
            "expires_at",
            "query",
            "days",
            "input_digest",
            "snapshot",
        }
        assert self.control.check(self.binding)
        self.settle(self.charge("public"))
        if private:
            self.private = self.charge("private")
        self.vector = SimpleNamespace(
            public=dict(
                query=e["query"], abstract="摘要", sections=[], references=[dict(id="ref")]
            ),
            items=[
                {k: v for k, v in item.items() if k != "authorized"}
                for item in e["snapshot"]["items"]
            ],
            manifest=SimpleNamespace(digest=self.card.manifest_digest),
            grant=Grant(
                self.ref,
                self.card.manifest_id,
                self.card.revision,
                self.card.manifest_digest,
                e["input_digest"],
            ),
        )
        vectors.prepare(self.vector)
        self.request = self.vector.proof.request_digest
        return self

    def admit(self):
        return self.control.admit(self.binding, self.private["identity"], self.request)

    def finish(self, outcome="consumed", fee="settled"):
        self.status = "complete"
        if fee != "pending":
            self.settle(self.private, void=fee == "void")
        vectors.prepare(self.vector, outcome=outcome, fee=fee)
        if outcome == "request_not_sent":
            for item in self.vector.report["materialReceipts"]:
                item["status"] = "not_sent"
        self.raw = vectors.encode(self.vector)
        self.proof = Proof(
            self.card.confirmation_hash,
            self.vector.proof.result_digest,
            self.vector.proof.excluded,
            outcome,
            self.vector.proof.request_digest,
            self.vector.proof.synthesis_digest,
            dict(self.private, run_id=self.ref.run_id, attempt_id=self.ref.attempt_id),
            before_headers_failure=fee == "void",
        )

    def seal(self):
        self.control.seal(self.binding, self.raw, self.proof)

    def read(self):
        return self.control.read(self.c.actor, self.binding)


@pytest.fixture
def run(ctx):
    return Duplex(ctx).start()


def test_claim_once(ctx):
    d = Duplex(ctx)

    def claim(_):
        try:
            return d.control.claim(ctx.actor, d.card)
        except PrivateUnavailable:
            return None

    with ThreadPoolExecutor(3) as pool:
        result = [x for x in pool.map(claim, range(3)) if x]
    assert len(result) == 1
    binding, _ = result[0]
    with pytest.raises(PrivateUnavailable):
        d.restart().check(binding)
    with pytest.raises(PrivateUnavailable):
        d.restart().claim(ctx.actor, d.card)
    with pytest.raises(PrivateUnavailable):
        d.control.check(d.ref)
    assert len(approval.usage(ctx)) == 1


def test_sealed_single_batch(run):
    d = run
    assert d.admit() and d.control.check(d.binding)
    with pytest.raises(PrivateUnavailable):
        d.admit()
    d.finish()
    d.seal()
    view = d.read()
    assert len(view.batch.evidence_ids) == 2 and view.batch.identity == d.private["identity"]
    assert sorted(r.status for r in view.receipts) == ["consumed", "consumed", "not_sent"]
    bill = d.control.account(d.ref)
    assert (bill.count, bill.settled_nusd, bill.private_state) == (2, 100, "settled")
    assert not d.c.e.rows("SELECT * FROM wb_research_jobs")
    assert not d.c.e.rows("SELECT * FROM wb_research_deliveries")
    assert not any(
        "私有标记" in r["value"] for r in d.c.e.rows("SELECT value FROM wb_runtime_meta")
    )
    with pytest.raises(PrivateUnavailable):
        d.seal()
    with pytest.raises(PrivateUnavailable):
        d.control.read(("other", 1, "login"), d.binding)
    with pytest.raises(PrivateUnavailable):
        d.restart().read(d.c.actor, d.binding)
    d.control.cancel(d.c.actor, d.binding)
    with pytest.raises(PrivateUnavailable):
        d.read()
    assert d.control.account(d.ref) == bill
    assert d.c.e.private_rows("SELECT result FROM private_query_attempts") == [{"result": None}]


@pytest.mark.parametrize(
    "case",
    [
        "missing",
        "public",
        "attempt",
        "confirmation",
        "wrong-stage",
        "wallet",
        "wrong-request",
        "forged",
        "body",
        "void",
        "headers",
        "unknown",
    ],
)
def test_proofs(run, case):
    d = run
    assert d.admit()
    if case == "void":
        d.finish("request_not_sent", "void")
        d.seal()
        assert d.read().batch.fee_state == "void"
        assert d.control.account(d.ref).private_state == "void"
        assert d.c.e.private_rows("SELECT state,delivery FROM private_query_attempts") == [
            dict(state="sealed", delivery="unknown")
        ]
        with pytest.raises(PrivateUnavailable):
            d.admit()
        return
    elif case == "headers":
        d.finish("delivery_unknown", "pending")
        d.seal()
        assert d.read().batch.fee_state == "pending"
        assert d.control.account(d.ref).unresolved == 1
        return
    else:
        d.finish()
    proof = d.proof
    if case == "missing":
        d.proof = None
    if case == "public":
        d.proof = replace(
            proof,
            call=dict(d.calls[0], run_id=d.ref.run_id, attempt_id=d.ref.attempt_id),
        )
    if case == "attempt":
        d.proof = replace(proof, call=proof.call | dict(attempt_id=str(uuid4())))
    if case == "confirmation":
        d.proof = replace(proof, confirmation_hash="0" * 64)
    if case == "wrong-stage":
        d.private["purpose"] = "public"
    if case == "wallet":
        d.private.update(cost_nusd=10, bound_nusd=10)
    if case == "unknown":
        d.proof = replace(proof, before_headers_failure=True)
    if case == "wrong-request":
        d.proof = replace(proof, request_digest="1" * 64)
    if case == "body":
        d.raw += b" "
    with pytest.raises(PrivateUnavailable):
        d.control.seal(
            d.binding,
            d.raw,
            replace(proof, confirmation_hash="bad") if case == "forged" else d.proof,
        )
    with pytest.raises(PrivateUnavailable):
        d.read()
    with pytest.raises(PrivateUnavailable):
        d.admit()
    assert d.c.e.private_rows("SELECT delivery,result FROM private_query_attempts") == [
        dict(delivery="unknown", result=None)
    ]


@pytest.mark.parametrize(
    "case",
    [
        "public",
        "disconnect",
        "cancel",
        "expired",
        "changed",
        "policy",
        "revoked",
        "generation",
        "budget",
    ],
)
def test_guard(run, case):
    d = run
    if case == "public":
        with pytest.raises(PrivateUnavailable):
            d.control.admit(d.binding, d.calls[0]["identity"], d.request)
        return
    if case == "disconnect":
        d.control.disconnect(d.binding)
    if case == "cancel":
        d.control.cancel(d.c.actor, d.binding)
    if case == "expired":
        d.c.e.clock[0] += 601
    if case == "policy":
        d.c.svc.policy = replace(approval.POLICY, window=8192)
    if case == "changed":
        with d.c.e.kb.transaction(OWNER) as db:
            db.execute("UPDATE highlight_notes SET version=2")
    if case == "revoked":
        with d.c.e.control.transaction() as db:
            db.execute("UPDATE wb_auth_members SET authz_version=2")
    if case == "generation":
        with d.c.e.control.transaction() as db:
            db.execute("INSERT INTO wb_runtime_meta VALUES ('generation_blocked','1')")
    if case == "budget":
        d.private["bound_nusd"] = 10**8
    with pytest.raises(PrivateUnavailable):
        d.admit()
    with pytest.raises(PrivateUnavailable):
        d.restart().claim(d.c.actor, d.card)
    assert d.control.account(d.ref).unresolved == 1


def test_after_revocation_only_account(run):
    d = run
    d.admit()
    d.finish()
    d.seal()
    with d.c.e.control.transaction() as db:
        db.execute("UPDATE wb_auth_members SET authz_version=2")
    with pytest.raises(PrivateUnavailable):
        d.read()
    assert d.control.account(d.ref).settled_nusd == 100


def test_twice_restore(run, tmp_path):
    d = run
    root = d.c.e.root
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(root, revocation_dir=authority)
    d.admit()
    d.finish()
    d.seal()
    d.c.e.kb.pool.close_all()
    backup = backup_v4(
        root,
        tmp_path / "bundle",
        source_commit="2f1ffa774f0063d5c04094a8b0b68b274106e6bc",
        dry_run=False,
    )
    for i in range(2):
        target = tmp_path / str(i)
        assert restore_v4(
            tmp_path / "bundle",
            target,
            manifest_sha256=backup["result"]["manifest_sha256"],
            revocation_dir=authority,
            current_data_dir=root,
            dry_run=False,
        )["ok"]
        control = approval.fx.track.ControlPlaneStore(target / "workbench.sqlite3", clock=d.c.e.now)
        with control.connection() as db:
            assert (
                json.loads(approval.a._read(db, approval.a._key(OWNER, d.card.call_id)))["state"]
                == "retired"
            )
            assert (
                approval.a.fence.facts(db, approval.a.fence.identity(OWNER, d.ref.run_id))[
                    "retired"
                ]
                == d.ref.attempt_id
            )
        kb = approval.fx.track.UserKBStore(target, clock=d.c.e.now)
        with kb.connection(OWNER) as db:
            assert tuple(
                db.execute(
                    "SELECT state,delivery,result,binding FROM private_query_attempts"
                ).fetchone()
            ) == ("revoked", "unknown", None, None)
        assert reconcile_archive_recovery(target, None, execute=True)["generationBlockRemoved"]
        with control.transaction() as db:
            db.execute(
                "DELETE FROM wb_runtime_meta WHERE key IN ('generation_blocked','recovery_requires_engine_reconciliation')"
            )
        fx = approval.fx
        store = fx.build_material_manifest_router(
            access=fx.AgentAccess(
                fx.AgentLedgerManager(control, kb, clock=d.c.e.now), d.c.e.auth_config
            ),
            resolver=fx.EvidenceResolver(kb, d.c.e.research, clock=d.c.e.now),
            member_dependency=lambda: None,
        ).service
        new = PrivateControl(
            approval.a.PrivateApproval(
                store, policy=approval.POLICY, verify_consent=d.c.svc.verify_consent
            ),
            reconcile=d.index,
            attest=d.attest,
        )
        fresh = (
            OWNER,
            1,
            approval.host.fingerprint(control.create_v4_session(OWNER, absolute_seconds=86400)),
        )
        with pytest.raises(PrivateUnavailable):
            new.claim(fresh, d.card)
        with pytest.raises(PrivateUnavailable):
            new.read(fresh, d.binding)
        assert new.account(d.ref).settled_nusd == 100
        kb.pool.close_all()
        root = target


@pytest.mark.parametrize("fault", ["absent", "other", "cost", "not-sent", "ok"])
def test_pending_before_headers(run, fault):
    d = run
    d.admit()
    d.private["phase"] = "pending"
    d.finish("request_not_sent", "pending")
    d.proof = replace(d.proof, before_headers_failure=True)
    receipt = PrivateCall(
        d.ref.run_id, d.ref.attempt_id, d.private["identity"], "private", "pending", 0, 0, True
    )
    if fault == "other":
        receipt = replace(receipt, identity=d.calls[0]["identity"])
    if fault == "cost":
        receipt = replace(receipt, cost_nusd=1)
    if fault == "not-sent":
        receipt = replace(receipt, not_sent=False)
    if fault != "absent":
        d.control._pending_receipt = lambda ref, uid: receipt
    if fault == "ok":
        d.seal()
        assert d.read().batch.fee_state == "pending"
        d.finish("request_not_sent", "void")
        assert d.read().batch.fee_state == "void"
    else:
        with pytest.raises(PrivateUnavailable):
            d.seal()
    assert d.c.e.private_rows("SELECT delivery FROM private_query_attempts") == [
        dict(delivery="unknown")
    ]


def test_revoke_during_lookup(run):
    d = run
    old = d.control._index

    def revoke(ref):
        index = old(ref)
        with d.c.e.control.transaction() as db:
            db.execute("UPDATE wb_auth_members SET authz_version=2")
        return index

    d.control._index = revoke
    with pytest.raises(PrivateUnavailable):
        d.admit()
    assert d.c.e.private_rows("SELECT delivery FROM private_query_attempts") == [
        dict(delivery="not_sent")
    ]


def test_duplicate_admit_concurrently(run):
    d = run

    def admit(_):
        try:
            return d.admit()
        except PrivateUnavailable:
            return False

    with ThreadPoolExecutor(3) as pool:
        assert sum(pool.map(admit, range(3))) == 1
    d.control.disconnect(d.binding)
    with pytest.raises(PrivateUnavailable):
        d.control.check(d.binding)
    with pytest.raises(PrivateUnavailable):
        d.restart().claim(d.c.actor, d.card)
    assert d.control.account(d.ref).private_state == "pending"


def prepare_public_only(d):
    d.status = "complete"
    vectors.prepare(d.vector, "not_sent_context_limit", fee="no_call")
    for item in d.vector.report["materialReceipts"]:
        item["status"] = "not_sent"
    d.raw = vectors.encode(d.vector)
    d.proof = Proof(
        d.card.confirmation_hash,
        d.vector.proof.result_digest,
        (),
        "not_sent_context_limit",
        None,
        None,
        None,
    )


def test_no_call_is_not_free_consumption(ctx):
    d = Duplex(ctx).start(private=False)
    # A private request has not been admitted. The only journal entry is public.
    prepare_public_only(d)
    d.seal()
    assert d.read().batch is None
    assert {i.status for i in d.read().receipts} == {"not_sent"}
    assert d.control.account(d.ref).settled_nusd == 50


@pytest.mark.parametrize("bad", ["usage", "grant", "login", "epoch", "site", "call", "receipt"])
def test_tamper_before_read(run, bad):
    d = run
    d.admit()
    d.finish()
    d.seal()
    c = d.c
    actor = c.actor
    if bad == "login":
        actor = (
            OWNER,
            1,
            approval.host.fingerprint(c.e.control.create_v4_session(OWNER, absolute_seconds=86400)),
        )
    if bad == "epoch":
        actor = OWNER, 2, c.actor[2]
    if bad == "receipt":
        d.proof = None
    if bad == "call":
        d.calls.reverse()
    with c.e.control.transaction() as db:
        if bad == "usage":
            db.execute("DELETE FROM wb_research_usage")
        if bad == "grant":
            db.execute(
                "DELETE FROM wb_runtime_meta WHERE key=?", (approval.a._key(OWNER, d.card.call_id),)
            )
        if bad == "site":
            db.execute(
                "UPDATE wb_runtime_meta SET value=json_set(value,'$.track','agent') WHERE key=?",
                ("site_budget:v1:call:" + d.private["identity"],),
            )
    with pytest.raises(PrivateUnavailable):
        d.control.read(actor, d.binding)


def test_public_uuid_cannot_change_purpose(run):
    d = run
    assert d.control.account(d.ref).private_identity == d.private["identity"]
    d.calls[0]["purpose"] = "private"
    d.calls.pop()
    with pytest.raises(PrivateUnavailable):
        d.control.account(d.ref)


def test_missing_authority_is_closed(ctx):
    c = ctx
    card = approval.issue(c)
    c.svc.confirm(c.actor, card, "user")
    with pytest.raises(PrivateUnavailable):
        PrivateControl(c.svc).claim(c.actor, card)
    assert c.e.private_rows("SELECT state FROM private_query_attempts") == [{"state": "approved"}]


@pytest.mark.parametrize("stage", ["admit", "seal", "read"])
def test_lookup_disconnect_is_final(run, stage):
    d = run
    if stage != "admit":
        d.admit()
        d.finish()
    if stage == "read":
        d.seal()

    def broken(ref):
        raise ConnectionError("secret")

    d.control._index = broken
    operation = {"admit": d.admit, "seal": d.seal, "read": d.read}[stage]
    with pytest.raises(PrivateUnavailable) as error:
        operation()
    assert "secret" not in str(error.value)
    d.control._index = d.index
    with pytest.raises(PrivateUnavailable):
        operation()
    with pytest.raises(PrivateUnavailable):
        d.restart().claim(d.c.actor, d.card)
    assert d.control.account(d.ref).count == 2


@pytest.mark.parametrize("lost", [False, True])
def test_terminal_slot(run, lost):
    d = run
    c = d.c
    d.admit()
    d.finish()
    d.seal()
    if not lost:
        assert d.read().batch.identity == d.private["identity"]
    d.control.disconnect(d.binding)
    for _ in range(2):
        other = d.restart()
        assert c.e.research.usage(OWNER)["active"] == 0
        (row,) = approval.usage(c)
        assert (row["outcome"], row["charged"], row["refunded"], row["job_id"]) == (
            "complete",
            1,
            0,
            d.ref.run_id,
        )
        assert other.account(d.ref).settled_nusd == 100
        with pytest.raises(PrivateUnavailable):
            other.read(c.actor, d.binding)
        with pytest.raises(PrivateUnavailable):
            other.claim(c.actor, d.card)
        with pytest.raises(approval.HTTPException):
            c.svc.confirm(c.actor, d.card, "user")
        with pytest.raises(approval.ResearchError, match="idempotency_conflict"):
            approval.ordinary(c, key=d.card.request_key)


rollback = approval.rollback


def test_completed_before_restore(ctx, rollback):
    card, ref, scope, restore = rollback
    d = Duplex(ctx, card).start()
    assert d.ref == ref
    d.admit()
    d.finish()
    d.seal()
    d.control.disconnect(d.binding)
    for i in range(2):
        restore(i)
        with ctx.e.control.connection() as db:
            assert approval.a._read(db, scope) is None
            assert (
                approval.a._read(db, approval.a.fence.completed_scope(scope, ref.run_id))
                == ref.attempt_id
            )
            facts = approval.a.fence.facts(db, approval.a.fence.identity(OWNER, ref.run_id))
            assert facts["retired"] == facts["admitted"] == facts["claimed"] == ref.attempt_id
        assert ctx.e.research.usage(OWNER)["active"] == 0
        (row,) = approval.usage(ctx)
        assert (row["job_id"], row["charged"], row["refunded"], row["outcome"]) == (
            ref.run_id,
            1,
            0,
            "complete",
        )
        with pytest.raises(approval.ResearchError, match="idempotency_conflict"):
            approval.ordinary(ctx, key=card.request_key)
        assert ctx.e.private_rows("SELECT state,result FROM private_query_attempts") == [
            dict(state="revoked", result=None)
        ]


def test_new_confirmation_and_scope(run):
    from research_workbench.research_contracts import CreateMaterialManifest

    d = run
    c = d.c
    e = c.e
    card = d.card
    other = e.new_study()["id"]
    with e.control.connection() as db:
        e.research._exclude_private(db, OWNER, other, card.query, card.days, "new")
        with pytest.raises(approval.ResearchError):
            e.research._exclude_private(
                db, OWNER, card.project, card.query.upper(), card.days, "new"
            )
    d.admit()
    d.finish()
    d.seal()
    draft = e.manifests.create(
        c.actor,
        e.session,
        CreateMaterialManifest(
            projectId=card.project,
            query=card.query.upper(),
            days=card.days,
            mode="deep_research",
            selections=[approval.fx.note(e)],
        ),
    )
    c.args["manifest_id"] = draft.id
    c.decisions["old"] = c.decisions["user"]
    fresh = approval.issue(c)
    with pytest.raises(approval.HTTPException):
        c.svc.confirm(c.actor, fresh, "old")
    assert e.research.usage(OWNER)["active"] == 0
    new = c.svc.confirm(c.actor, fresh, "user")
    assert new.attempt != d.ref and fresh.request_key != card.request_key
    assert c.svc.confirm(c.actor, fresh, "user") == new
    assert d.read().batch.identity == d.private["identity"]
    assert d.restart().finalize_sealed(c.actor, card) is None
    assert e.research.usage(OWNER)["active"] == 1
    assert sum(row["charged"] for row in approval.usage(c)) == 2
    with pytest.raises(approval.ResearchError):
        approval.ordinary(c, key="new")


@pytest.mark.parametrize(
    "fault",
    ["none", "void", "pending", "unsealed", "wrong", "lost_slot", "altered", "no_auth", "partial"],
)
def test_legacy_terminal(run, monkeypatch, fault):
    d = run
    c = d.c
    e = c.e
    d.admit()
    if fault == "pending":
        d.finish("delivery_unknown", "pending")
    elif fault == "void":
        d.finish("request_not_sent", "void")
    else:
        d.finish()
    # Reproduce the previous successful seal, with no usage/scope transition.
    monkeypatch.setattr(d.control, "_complete", lambda *args: None)
    if fault != "unsealed":
        d.seal()
    d.control.disconnect(d.binding)
    if fault == "wrong":
        d.proof = replace(d.proof, call=d.proof.call | dict(identity=d.calls[0]["identity"]))
    if fault == "lost_slot":
        with e.control.transaction() as db:
            db.execute("DELETE FROM wb_runtime_meta WHERE key GLOB '*:slot:1'")
    if fault == "altered":
        with e.kb.transaction(OWNER) as db:
            db.execute("UPDATE private_query_attempts SET result=X'00'")
    if fault == "partial":
        with e.control.transaction() as db:
            db.execute(
                "UPDATE wb_runtime_meta SET value=json_set(value,'$.state','running') WHERE key=?",
                (approval.a._key(OWNER, d.card.call_id),),
            )
    if fault == "no_auth":
        d.proof = None
    saved = e.private_rows("SELECT * FROM private_query_attempts")
    assert e.research.usage(OWNER)["active"] == 1
    for _ in range(2):
        control = d.restart()
        if fault in {"none", "void"}:
            assert control.finalize_sealed(c.actor, d.card) is None
            assert e.research.usage(OWNER)["active"] == 0
        else:
            with pytest.raises(PrivateUnavailable):
                control.finalize_sealed(c.actor, d.card)
            assert e.research.usage(OWNER)["active"] == 1
            with pytest.raises(approval.ResearchError):
                approval.ordinary(c, key="new")
        with pytest.raises(PrivateUnavailable):
            control.read(c.actor, d.binding)
        with pytest.raises(PrivateUnavailable):
            control.claim(c.actor, d.card)
        assert e.private_rows("SELECT * FROM private_query_attempts") == saved
        (row,) = approval.usage(c)
        assert (row["charged"], row["refunded"]) == (1, 0)


def test_missing_admission_slot_cannot_close(run):
    d = run
    d.admit()
    d.finish()
    with d.c.e.control.transaction() as db:
        db.execute("DELETE FROM wb_runtime_meta WHERE key GLOB '*:slot:1'")
    with pytest.raises(PrivateUnavailable):
        d.seal()
    assert d.c.e.research.usage(OWNER)["active"] == 1
    assert d.c.e.private_rows("SELECT state,result FROM private_query_attempts") == [
        dict(state="running", result=None)
    ]


def test_pending_seal_requires_new_evidence(run):
    d = run
    d.admit()
    d.private["phase"] = "pending"
    d.finish(fee="pending")
    d.seal()
    assert d.c.e.research.usage(OWNER)["active"] == 1
    d.settle(d.private)
    control = d.restart()
    assert control.account(d.ref).unresolved == 0
    with pytest.raises(PrivateUnavailable):
        control.finalize_sealed(d.c.actor, d.card)
    assert d.c.e.research.usage(OWNER)["active"] == 1
    d.proof = replace(d.proof, call=d.proof.call | d.private)
    assert control.finalize_sealed(d.c.actor, d.card) is None
    assert d.c.e.research.usage(OWNER)["active"] == 0
    assert d.read().batch.fee_state == "settled"


def budget_snapshot(d):
    return d.c.e.rows(
        "SELECT key,value FROM wb_runtime_meta WHERE key GLOB '@private-query-v1:*' "
        "OR key GLOB 'site_budget:v1:*' ORDER BY key"
    ), approval.usage(d.c)


@pytest.mark.parametrize(
    "fault",
    ["none", "prior", "purpose", "sequence", "attempt", "confirmation", "missing", "conflicting"],
)
def test_reserve_witness(ctx, fault):
    d = Duplex(ctx)
    d.binding, _ = d.control.claim(ctx.actor, d.card)
    uid = str(uuid4())
    call = BudgetCall(d.ref, d.card.confirmation_hash, uid, 1, "public", 40, 100)
    if fault == "prior":
        d.wallet.reserve(uid, tokens=40, cost_nusd=100, track="research")
    if fault == "purpose":
        call = replace(call, purpose="other")
    if fault == "sequence":
        call = replace(call, sequence=2)
    if fault == "attempt":
        call = replace(call, attempt=replace(d.ref, attempt_id=str(uuid4())))
    if fault == "confirmation":
        call = replace(call, confirmation_hash="0" * 64)
    if fault == "conflicting":
        d.witnesses[uid, "reserve"] = call
        d.control.reserve(d.binding, uid)
        call = replace(call, purpose="private")
    if fault != "missing":
        d.witnesses[uid, "reserve"] = call
    if fault == "none":
        d.control.reserve(d.binding, uid)
    before = budget_snapshot(d)
    if fault == "none":
        d.control.reserve(d.binding, uid)
        assert d.wallet.summary()["reserved"] == dict(tokens=40, cost_nusd=100)
    else:
        with pytest.raises(PrivateUnavailable):
            d.control.reserve(d.binding, uid)
    assert budget_snapshot(d) == before


@pytest.mark.parametrize(
    "fault", ["slot", "charge", "receipt", "history", "tail", "wrong_call", "wallet_only"]
)
def test_no_repair_through_account(run, fault, monkeypatch):
    d = run
    d.admit()
    d.finish()
    monkeypatch.setattr(d.control, "_complete", lambda *args: None)
    d.seal()
    d.control.disconnect(d.binding)
    with d.c.e.control.transaction() as db:
        if fault in ("slot", "charge", "receipt", "history"):
            suffix = {
                "slot": "slot:1",
                "charge": "charge:*",
                "receipt": "receipt:*",
                "history": "reservations",
            }[fault]
            assert db.execute(
                "DELETE FROM wb_runtime_meta WHERE key GLOB ?", ("@private-query-v1:a2:*" + suffix,)
            ).rowcount
        elif fault == "tail":
            d.calls.pop()
            db.execute("DELETE FROM wb_runtime_meta WHERE key GLOB '*:slot:2'")
        elif fault == "wrong_call":
            d.calls[0]["identity"] = str(uuid4())
        else:
            db.execute(
                "UPDATE wb_runtime_meta SET value=json_remove(value,'$.private_not_sent') WHERE key GLOB 'site_budget:v1:call:*'"
            )
    before = budget_snapshot(d)
    for _ in range(2):
        control = d.restart()
        with pytest.raises(PrivateUnavailable):
            control.account(d.ref)
        with pytest.raises(PrivateUnavailable):
            control.finalize_sealed(d.c.actor, d.card)
        assert budget_snapshot(d) == before
        assert d.c.e.research.usage(OWNER)["active"] == 1


def test_zero_cost_is_not_unsent(run):
    d = run
    uid = d.private["identity"]
    call = d.witnesses[uid, "reserve"]
    receipt = BudgetReceipt(call, 0, 0, False)
    for unsent in (True, False):
        d.witnesses[uid, "settle"] = replace(receipt, not_sent=unsent)
        with pytest.raises(PrivateUnavailable):
            d.control.settle(d.binding, uid)
    d.admit()
    d.control.settle(d.binding, uid)
    d.private.update(phase="settled", tokens=0, cost_nusd=0, not_sent=False, bound_nusd=0)
    before = budget_snapshot(d)
    d.control.settle(d.binding, uid)
    assert d.control.account(d.ref).private_state == "settled"
    d.witnesses[uid, "settle"] = replace(receipt, not_sent=True)
    with pytest.raises(PrivateUnavailable):
        d.control.settle(d.binding, uid)
    d.private["not_sent"] = True
    with pytest.raises(PrivateUnavailable):
        d.control.account(d.ref)
    assert budget_snapshot(d) == before


def test_unadmitted_same_amount_swap(ctx):
    from research_workbench.research_contracts import CreateMaterialManifest

    d = Duplex(ctx).start(private=False)
    own = d.charge("public")
    e = ctx.e
    p = e.new_study()["id"]
    s = e.new_session(study_id=p)
    m = e.manifests.create(
        ctx.actor,
        s,
        CreateMaterialManifest(
            projectId=p,
            query=d.card.query,
            days=d.card.days,
            mode="deep_research",
            selections=[approval.fx.note(e, p)],
        ),
    )
    x = Duplex(
        SimpleNamespace(
            e=e,
            actor=ctx.actor,
            svc=ctx.svc,
            args=dict(session=s, project=p, manifest_id=m.id),
            decisions=ctx.decisions,
        )
    ).start(private=False)
    d.calls[1] = dict(x.calls[0], sequence=2)
    prepare_public_only(d)
    before = budget_snapshot(d)
    for _ in range(2):
        with pytest.raises(PrivateUnavailable):
            d.restart().account(d.ref)
        with pytest.raises(PrivateUnavailable):
            d.seal()
        assert x.control.account(x.ref).settled_nusd == 50
        assert budget_snapshot(d) == before
    d.calls[1] = own
    assert d.control.account(d.ref).unresolved == 1
    d.seal()
    assert e.research.usage(OWNER)["active"] == 2
    with e.control.connection() as db:
        assert approval.SiteBudget._read(db, "call:" + own["identity"])["state"] == "sent"


@pytest.mark.parametrize("operation", ["reserve", "settle"])
def test_budget_failure_rolls_back_with_owner(ctx, monkeypatch, operation):
    from research_workbench.agent_skills import private_control

    d = Duplex(ctx)
    d.binding, _ = d.control.claim(ctx.actor, d.card)
    uid = str(uuid4())
    call = BudgetCall(d.ref, d.card.confirmation_hash, uid, 1, "public", 40, 100)
    d.witnesses[uid, "reserve"] = call
    if operation == "settle":
        d.control.reserve(d.binding, uid)
        assert d.control.sent(d.binding, uid) is True
        d.witnesses[uid, "settle"] = BudgetReceipt(call, 12, 60, False)
    before = budget_snapshot(d)
    original = private_control._insert

    def fail(db, key, value):
        original(db, key, value)
        raise RuntimeError()

    monkeypatch.setattr(private_control, "_insert", fail)
    with pytest.raises(PrivateUnavailable):
        getattr(d.control, operation)(d.binding, uid)
    assert budget_snapshot(d) == before


@pytest.mark.parametrize(
    "fault", ["tail", "tail_and_origin", "duplicate", "reordered", "extra", "missing"]
)
def test_origin_set_must_match_before_release(ctx, fault):
    d = Duplex(ctx).start(private=False)
    pending = d.charge("public")
    uid = pending["identity"]
    key = _run_key(d.ref)
    origin = key + ":origin:"
    with ctx.e.control.transaction() as db:
        if fault.startswith("tail"):
            db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (key + ":slot:2",))
            db.execute(
                "UPDATE wb_runtime_meta SET value=json_remove(value,'$[1]') WHERE key=?",
                (key + ":reservations",),
            )
            d.calls.pop()
        if fault in ("missing", "tail_and_origin"):
            assert (
                db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (origin + uid,)).rowcount == 1
            )
        elif fault == "duplicate":
            db.execute("UPDATE wb_runtime_meta SET value='1' WHERE key=?", (origin + uid,))
        elif fault == "reordered":
            db.execute(
                "UPDATE wb_runtime_meta SET value=3-cast(value as integer) WHERE key GLOB ?",
                (origin + "*",),
            )
        elif fault == "extra":
            approval.a._insert(db, origin + str(uuid4()), "3")
    prepare_public_only(d)
    before = budget_snapshot(d)
    for _ in range(2):
        with pytest.raises(PrivateUnavailable):
            d.restart().account(d.ref)
        with pytest.raises(PrivateUnavailable):
            d.seal()
        assert budget_snapshot(d) == before
        assert ctx.e.research.usage(OWNER)["active"] == 1
        with ctx.e.control.connection() as db:
            assert approval.SiteBudget._read(db, "call:" + uid)["state"] == "sent"
        assert ctx.e.private_rows("SELECT state,result FROM private_query_attempts") == [
            dict(state="running", result=None)
        ]


def reserve_next(d, purpose="private"):
    uid = str(uuid4())
    d.witnesses[uid, "reserve"] = BudgetCall(
        d.ref, d.card.confirmation_hash, uid, len(d.calls) + 1, purpose, 40, 100
    )
    d.control.reserve(d.binding, uid)
    return uid


@pytest.mark.parametrize("purpose", ["public", "private"])
def test_sent_once_even_if_ack_lost(ctx, purpose):
    d = Duplex(ctx).start(private=False)
    uid = reserve_next(d, purpose)
    summary = d.wallet.summary()
    assert d.control.sent(d.binding, uid) is True
    assert d.wallet.summary() == summary
    before = budget_snapshot(d)
    for _ in range(2):
        for ctrl in (d.control, d.restart()):
            with pytest.raises(PrivateUnavailable):
                ctrl.sent(d.binding, uid)
        assert budget_snapshot(d) == before
    d.control.disconnect(d.binding)
    with pytest.raises(PrivateUnavailable):
        d.control.sent(d.binding, uid)
    with pytest.raises(PrivateUnavailable):
        d.restart().claim(ctx.actor, d.card)
    with ctx.e.control.connection() as db:
        assert approval.SiteBudget._read(db, "call:" + uid)["state"] == "sent"
    assert ctx.e.private_rows("SELECT delivery FROM private_query_attempts") == [
        dict(delivery="not_sent")
    ]
    assert ctx.e.research.usage(OWNER)["active"] == 1


@pytest.mark.parametrize(
    "fault",
    [
        "unknown",
        "order",
        "witness",
        "missing",
        "revoked",
        "expired",
        "cancelled",
        "disconnected",
        "origin",
        "wallet",
        "held",
        "blocked",
        "bypass",
        "rewind",
    ],
)
def test_sent_rejects_stale_or_incomplete_evidence(ctx, fault):
    d = Duplex(ctx).start(private=False)
    uid = reserve_next(d)
    if fault == "unknown":
        uid = str(uuid4())
    if fault == "order":
        uid = d.calls[0]["identity"]
    if fault == "witness":
        d.witnesses[uid, "reserve"] = replace(d.witnesses[uid, "reserve"], purpose="public")
    if fault == "missing":
        del d.witnesses[uid, "reserve"]
    if fault == "revoked":

        def revoke(ref, identity, action):
            with ctx.e.control.transaction() as db:
                db.execute("UPDATE wb_auth_members SET authz_version=2")
            return d.witness(ref, identity, action)

        d.control._budget_witness = revoke
    if fault == "expired":
        ctx.e.clock[0] += 601
    if fault == "cancelled":
        d.control.cancel(ctx.actor, d.binding)
    if fault == "disconnected":
        d.control.disconnect(d.binding)
    if fault == "bypass":
        d.wallet.sent(uid, track="research")
    if fault == "rewind":
        assert d.control.sent(d.binding, uid) is True
    with ctx.e.control.transaction() as db:
        if fault == "origin":
            db.execute(
                "DELETE FROM wb_runtime_meta WHERE key=?", (_run_key(d.ref) + ":origin:" + uid,)
            )
        if fault in ("wallet", "rewind"):
            row = approval.SiteBudget._read(db, "call:" + uid)
            if fault == "wallet":
                row["tokens"] += 1
            else:
                row["state"] = "reserved"
            approval.SiteBudget._write(db, "call:" + uid, row)
        if fault == "held":
            approval.SiteBudget._write(db, "held", dict(tokens=0, cost_nusd=0))
        if fault == "blocked":
            approval.SiteBudget._write(db, "breach", True)
    before = budget_snapshot(d)
    for _ in range(2):
        with pytest.raises(PrivateUnavailable):
            d.control.sent(d.binding, uid)
        assert budget_snapshot(d) == before


@pytest.mark.parametrize("fault", ["silent", "after_wallet", "timeout", "partial_marker"])
def test_sent_same_transaction_rollback(ctx, monkeypatch, fault):
    d = Duplex(ctx).start(private=False)
    uid = reserve_next(d)
    before = budget_snapshot(d)
    original = d.wallet.sent
    observed = []

    def interrupt(identity, *, track, db):
        with ctx.e.control.connection() as active:
            assert active is db and db.in_transaction
        observed.append(identity)
        if fault == "silent":
            return
        original(identity, track=track, db=db)
        if fault == "after_wallet":
            raise RuntimeError()
        if fault == "timeout":
            ctx.e.clock[0] += 601
        if fault == "partial_marker":
            db.execute("DELETE FROM wb_runtime_meta WHERE key GLOB ?", ("*:dispatch:" + uid,))

    monkeypatch.setattr(d.wallet, "sent", interrupt)
    with pytest.raises(PrivateUnavailable):
        d.control.sent(d.binding, uid)
    assert observed == [uid]
    assert budget_snapshot(d) == before
    with ctx.e.control.connection() as db:
        assert approval.SiteBudget._read(db, "call:" + uid)["state"] == "reserved"


def test_sent_waits_for_prior_settlement(ctx):
    d = Duplex(ctx).start(private=False)
    d.charge("public")
    uid = reserve_next(d)
    before = budget_snapshot(d)
    with pytest.raises(PrivateUnavailable):
        d.control.sent(d.binding, uid)
    assert budget_snapshot(d) == before
