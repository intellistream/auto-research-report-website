"""Independent facts are immutable and share the actual wallet transaction."""

import json
from uuid import uuid4

import pytest
import test_private_approval as a

from research_workbench.agent_skills.private_control import PrivateControl
from research_workbench.agent_skills.private_wire import ChannelUnavailable
from research_workbench.agent_skills.private_witness import PrivateWitness

ctx, env, worlds, no_network = a.ctx, a.env, a.worlds, a.no_network


def setup(c):
    card = a.issue(c)
    reservation = c.svc.confirm(c.actor, card, "user")
    witness = PrivateWitness(
        c.e.manifests, c.actor, card, reservation.attempt, reservation.input_digest
    )
    control = PrivateControl(
        c.svc,
        reconcile=lambda ref: None,
        attest=witness.proof,
        budget_witness=witness.lookup,
        witness_commit=witness.atomic,
    )
    binding, _ = control.claim(c.actor, card)
    return card, reservation, witness, control, binding


def event(w, phase, **values):
    with w.store.control.connection() as db:
        count = len(w.events(db)[0])
    return dict(
        run=w.ref.run_id,
        attempt=w.ref.attempt_id,
        confirmation=w.card.confirmation_hash,
        input=w.input,
        policy=w.card.policy.version,
        commit=count + 1,
        phase=phase,
        **values,
    )


def test_atomic_reservation_and_no_sensitive_fields(ctx):
    _, _, w, control, binding = setup(ctx)
    identity = str(uuid4())
    reserve = event(
        w,
        "reserve",
        identity=identity,
        sequence=1,
        purpose="public",
        wire="a" * 64,
        request=None,
        tokens=40,
        cost_nusd=100,
    )
    assert w.observe(reserve, control, binding)
    with ctx.e.control.connection() as db:
        assert len(w.events(db)[0]) == 1
        assert w.lookup(w.ref, identity, "reserve").cost_nusd == 100
        values = list(
            db.execute("SELECT value FROM wb_runtime_meta WHERE key GLOB ?", (w.root + "*",))
        )
        encoded = json.dumps([r[0] for r in values], ensure_ascii=False)
        assert all(
            s not in encoded
            for s in (ctx.actor[2], "笔记正文", "作者原文", ctx.view["manifest"]["query"])
        )
    with pytest.raises(ChannelUnavailable):
        w.observe(reserve, control, binding)
    with ctx.e.control.connection() as db:
        assert len(w.events(db)[0]) == 1


def test_atomic_failure_rolls_back_wallet(ctx, monkeypatch):
    _, _, w, control, binding = setup(ctx)
    identity = str(uuid4())
    with ctx.e.control.connection() as db:
        before = list(db.execute("SELECT key,value FROM wb_runtime_meta ORDER BY key"))
    monkeypatch.setattr(w, "commit", lambda *args: (_ for _ in ()).throw(ChannelUnavailable()))
    with pytest.raises(Exception):
        w.observe(
            event(
                w,
                "reserve",
                identity=identity,
                sequence=1,
                purpose="public",
                wire="a" * 64,
                request=None,
                tokens=40,
                cost_nusd=100,
            ),
            control,
            binding,
        )
    with ctx.e.control.connection() as db:
        assert [
            tuple(r) for r in db.execute("SELECT key,value FROM wb_runtime_meta ORDER BY key")
        ] == [tuple(r) for r in before]
        assert w.events(db)[0] == []


@pytest.mark.parametrize(
    "token,cost,valid",
    [
        ("0.00000005", 50, True),
        ('"0.00000005"', 50, True),
        ("0.00000005000000000000000000000000000000001", 50, False),
        ("1e-999999999", 0, False),
        ("1e999999999", 0, False),
        ("NaN", 0, False),
        ("true", 1, False),
        ("-1", -1, False),
    ],
)
def test_fee_is_independently_exact(token, cost, valid):
    row = dict(
        tokens=30,
        cost_nusd=cost,
        not_sent=False,
        source=dict(
            parser="strict-json-nusd-v1",
            prompt_tokens=10,
            completion_tokens=20,
            billing_source="go",
            list_cost_token=token,
        ),
    )
    if valid:
        PrivateWitness.verify_price(row)
    else:
        with pytest.raises(Exception):
            PrivateWitness.verify_price(row)


@pytest.mark.parametrize("change", ["missing", "conflict", "head", "wallet-only"])
def test_cannot_reconstruct_missing_observation(ctx, change):
    _, _, w, control, binding = setup(ctx)
    uid = str(uuid4())
    if change != "wallet-only":
        w.observe(
            event(
                w,
                "reserve",
                identity=uid,
                sequence=1,
                purpose="public",
                wire="a" * 64,
                request=None,
                tokens=40,
                cost_nusd=100,
            ),
            control,
            binding,
        )
        with ctx.e.control.transaction() as db:
            if change == "missing":
                db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (w.root + ":event:00000001",))
            elif change == "conflict":
                db.execute(
                    "UPDATE wb_runtime_meta SET value=json_set(value,'$.cost_nusd',1) WHERE key=?",
                    (w.root + ":event:00000001",),
                )
            else:
                db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (w.root,))
    with pytest.raises(ChannelUnavailable):
        w.lookup(w.ref, uid, "settle")


def test_restore_conflicting_independent_fact_freezes_authority(tmp_path):
    import sqlite3

    from research_workbench.agent_storage import private_query_fence as fence

    stage, original, current = [tmp_path / name for name in ("stage", "original", "current")]
    for directory in (stage, original, current):
        directory.mkdir(mode=0o700)
        path = directory / "workbench.sqlite3"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
            db.execute(
                "INSERT INTO wb_runtime_meta VALUES(?,?)",
                (fence.WITNESS_PREFIX + "conflict", "older" if directory == stage else "newer"),
            )
        path.chmod(0o600)
    fence.quarantine(stage, current, original)
    with sqlite3.connect(stage / "workbench.sqlite3") as db:
        assert (
            db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?", (fence.MISSING_CURRENT,)
            ).fetchone()[0]
            == "1"
        )
        assert (
            db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?",
                (fence.WITNESS_PREFIX + "conflict",),
            ).fetchone()[0]
            == "older"
        )
