"""Exact optional card schemas and offline backup/restore of issued cards."""

import json
from types import SimpleNamespace

import pytest
import test_private_control as control_fx
import test_private_query_restore as restore_fx
import test_private_research_api as api_fx

from research_workbench.agent_skills.material_manifest import revoke_manifest_records
from research_workbench.agent_skills.private_approval import PrivateApproval
from research_workbench.agent_skills.private_control import PrivateControl
from research_workbench.agent_skills.private_query_host import Attempt, PrivateUnavailable
from research_workbench.agent_skills.private_witness import PrivateWitness
from research_workbench.agent_storage import recovery, revocation_log
from research_workbench.agent_storage.private_query_schema import install_private_queries
from research_workbench.archive_backup import backup_v4, reconcile_archive_recovery
from research_workbench.restore import restore_v4
from research_workbench.site_budget import SiteBudget

env, worlds, no_network = api_fx.env, api_fx.worlds, control_fx.no_network
private = api_fx.private
OWNER = control_fx.OWNER
SOURCE_COMMIT = "5827f87cca43fa5b181b88111318eff41ddbd228"


@pytest.fixture
def issued(private, monkeypatch):
    e = private
    api_fx.enable(e, monkeypatch)
    token = e.control.create_v4_session(OWNER, absolute_seconds=86400)
    actor = OWNER, 1, control_fx.approval.host.fingerprint(token)
    with e.client(token=token) as http:
        view = api_fx.fx.create(e, http, api_fx.fx.note(e), api_fx.fx.original(e)).json()
        response = http.post(api_fx.url(e), json=api_fx.body(view))
        assert response.status_code == 201, response.text
        dto = response.json()
    with e.kb.connection(OWNER) as db, e.control.connection() as control:
        row = db.execute(
            "SELECT * FROM private_query_cards WHERE call_id=?", (dto["callId"],)
        ).fetchone()
        card, _ = e.private.load(actor, db, control, row)
        assert row["run_id"] is None and row["attempt_id"] is None
        assert db.execute("SELECT count(*) FROM private_query_attempts").fetchone()[0] == 0
    return SimpleNamespace(e=e, actor=actor, token=token, card=card, dto=dto)


class CardDuplex(control_fx.Duplex):
    """Reuse the offline protocol double after real HTTP issue/confirmation."""

    def __init__(self, issued):
        e = issued.e
        with e.client(token=issued.token) as http:
            response = http.post(
                f"/api/agent/private-research/cards/{issued.card.call_id}/confirm",
                json=dict(
                    challenge=issued.dto["challenge"],
                    confirmationHash=issued.dto["confirmationHash"],
                ),
            )
        assert response.status_code == 202, response.text
        self.c = SimpleNamespace(e=e, actor=issued.actor, svc=e.private.approval)
        self.card = issued.card
        self.ref = Attempt(response.json()["runId"], response.json()["attemptId"])
        self.wallet = e.research.site_budget
        self.witnesses = {}
        self.calls = []
        self.status = "running"
        self.proof = None
        self.control = self.restart()


def verify_image(image, logs, artifacts, verifier):
    if verifier == "private":
        with recovery._open_control(image / "private-agents" / OWNER / "agent_kb.sqlite3") as db:
            recovery._verify_private(db, OWNER)
    else:
        result = recovery.verify_candidate(image, revocation_dir=logs, artifact_root=artifacts)
        assert result["candidate_ready"] and all(result["checks"].values())


@pytest.mark.parametrize("verifier", ["private", "candidate"])
@pytest.mark.parametrize("state", ["unconfirmed", "sealed", "revoked"])
def test_issued_card_schema_is_accepted(issued, tmp_path, state, verifier):
    e = issued.e
    if state != "unconfirmed":
        duplex = CardDuplex(issued).start()
        assert duplex.admit()
        duplex.finish()
        duplex.seal()
        assert duplex.read().batch.fee_state == "settled"
        if state == "revoked":
            with e.kb.transaction(OWNER) as db:
                revoke_manifest_records(db, [issued.card.manifest_id], reason="source_unavailable")
            assert e.private_rows("SELECT state,result,binding FROM private_query_attempts") == [
                dict(state="revoked", result=None, binding=None)
            ]
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(e.root, revocation_dir=authority)
    e.kb.pool.close_all()
    assert revocation_log.replay_revocations(e.root, revocation_dir=authority)["ready"]
    with recovery.isolated_snapshot(e.root, revocation_dir=authority) as image:
        verify_image(*image, verifier)


@pytest.mark.parametrize("verifier", ["private", "candidate"])
@pytest.mark.parametrize("attempts", [False, True], ids=["legacy-empty", "attempts-only"])
def test_pre_card_schemas_remain_accepted(env, tmp_path, attempts, verifier):
    if attempts:
        with env.kb.transaction(OWNER) as db:
            install_private_queries(db)
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(env.root, revocation_dir=authority)
    env.kb.pool.close_all()
    assert revocation_log.replay_revocations(env.root, revocation_dir=authority)["ready"]
    with recovery.isolated_snapshot(env.root, revocation_dir=authority) as image:
        verify_image(*image, verifier)


@pytest.mark.parametrize("verifier", ["private", "candidate"])
@pytest.mark.parametrize(
    "damage",
    [
        "missing-attempts",
        "cards-fk",
        "attempts-fk",
        "missing-trigger",
        "changed-trigger",
        "missing-index",
        "changed-index",
        "cards-check",
        "cards-column",
        "extra-table",
    ],
)
def test_malformed_card_schemas_are_rejected(issued, tmp_path, damage, verifier):
    e = issued.e
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(e.root, revocation_dir=authority)
    e.kb.pool.close_all()
    assert revocation_log.replay_revocations(e.root, revocation_dir=authority)["ready"]
    with recovery.isolated_snapshot(e.root, revocation_dir=authority) as image:
        data, logs, artifacts = image
        path = data / "private-agents" / OWNER / "agent_kb.sqlite3"
        with recovery._open_control(path) as db, db:
            if damage == "missing-attempts":
                db.execute("DROP TABLE private_query_attempts")
            elif damage in {"cards-fk", "attempts-fk", "cards-check", "cards-column"}:
                table = (
                    "private_query_attempts" if damage == "attempts-fk" else "private_query_cards"
                )
                ddl = db.execute("SELECT sql FROM sqlite_master WHERE name=?", (table,)).fetchone()[
                    0
                ]
                rows = db.execute(f"SELECT * FROM {table}").fetchall()
                if damage.endswith("-fk"):
                    ddl = ddl.replace("ON DELETE CASCADE", "ON DELETE RESTRICT")
                elif damage == "cards-check":
                    ddl = ddl.replace("CHECK(json_valid(card_meta_json))", "CHECK(1)")
                else:
                    ddl = ddl.replace("expires_at REAL NOT NULL", "expires_at TEXT NOT NULL")
                assert (
                    ddl
                    != db.execute(
                        "SELECT sql FROM sqlite_master WHERE name=?", (table,)
                    ).fetchone()[0]
                )
                db.execute(f"DROP TABLE {table}")
                db.execute(ddl)
                if rows:
                    db.executemany(
                        f"INSERT INTO {table} VALUES({','.join('?' for _ in rows[0])})", rows
                    )
                if damage == "attempts-fk":
                    install_private_queries(db)
            elif damage.endswith("trigger"):
                db.execute("DROP TRIGGER private_queries_revoke")
                if damage == "changed-trigger":
                    db.execute("""CREATE TRIGGER private_queries_revoke
                        AFTER UPDATE OF state ON agent_material_manifests WHEN NEW.state='revoked'
                        BEGIN SELECT 1; END""")
            elif damage.endswith("index"):
                db.execute("DROP INDEX private_queries_manifest")
                if damage == "changed-index":
                    db.execute(
                        "CREATE INDEX private_queries_manifest ON private_query_attempts(session_id)"
                    )
            else:
                db.execute("CREATE TABLE unexpected_extra_table(value TEXT)")
        with pytest.raises(recovery.OperationError, match="^private_schema_invalid$"):
            verify_image(data, logs, artifacts, verifier)


def test_issued_cards_backup_verify_restore_preserves_denials_and_unknown_fees(issued, tmp_path):
    e = issued.e
    duplex = CardDuplex(issued).start()
    assert duplex.admit()
    duplex.finish("delivery_unknown", "pending")
    duplex.seal()
    assert duplex.read().batch.fee_state == "pending"
    assert duplex.control.account(duplex.ref).unresolved == 1
    with e.control.connection() as db:
        pending = SiteBudget._read(db, "call:" + duplex.private["identity"])
        record = json.loads(
            control_fx.approval.a._read(db, control_fx.approval.a._key(OWNER, duplex.card.call_id))
        )
    witness = PrivateWitness(e.manifests, issued.actor, duplex.card, duplex.ref, record["input"])
    # A runner result and wallet alone must never substitute for host witnesses.
    with pytest.raises(PrivateUnavailable):
        duplex.restart().read_history(issued.actor, duplex.ref, card=duplex.card, witness=witness)
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(e.root, revocation_dir=authority)
    e.kb.pool.close_all()
    bundle = tmp_path / "bundle"
    backup = backup_v4(e.root, bundle, source_commit=SOURCE_COMMIT, dry_run=False)
    assert backup["ok"], backup
    with recovery.isolated_snapshot(bundle) as image:
        verify_image(*image, "candidate")
    e.kb.pool = control_fx.approval.fx.track.UserKBStore(e.root, clock=e.now).pool
    with e.kb.transaction(OWNER) as db:
        revoke_manifest_records(db, [duplex.card.manifest_id], reason="source_unavailable")
    e.kb.pool.close_all()
    target = tmp_path / "restored"
    restored = restore_v4(
        bundle,
        target,
        manifest_sha256=backup["result"]["manifest_sha256"],
        revocation_dir=authority,
        current_data_dir=e.root,
        dry_run=False,
    )
    assert restored["ok"], restored
    assert reconcile_archive_recovery(target, None, execute=True)["generationBlockRemoved"]
    fx = control_fx.approval.fx
    control = fx.track.ControlPlaneStore(target / "workbench.sqlite3", clock=e.now)
    kb = fx.track.UserKBStore(target, clock=e.now)
    try:
        with kb.connection(OWNER) as db:
            assert tuple(
                db.execute(
                    "SELECT state,delivery,result,binding FROM private_query_attempts"
                ).fetchone()
            ) == ("revoked", "unknown", None, None)
            assert db.execute("SELECT count(*) FROM private_query_cards").fetchone()[0] == 1
            assert (
                db.execute(
                    "SELECT state FROM agent_material_manifests WHERE manifest_id=?",
                    (duplex.card.manifest_id,),
                ).fetchone()[0]
                == "revoked"
            )
        with control.transaction() as db:
            db.execute(
                "DELETE FROM wb_runtime_meta WHERE key IN ('generation_blocked','recovery_requires_engine_reconciliation')"
            )
            assert SiteBudget._read(db, "call:" + duplex.private["identity"]) == pending
            assert tuple(
                db.execute("SELECT charged,refunded FROM wb_research_usage").fetchone()
            ) == (1, 0)
        store = fx.build_material_manifest_router(
            access=fx.AgentAccess(fx.AgentLedgerManager(control, kb, clock=e.now), e.auth_config),
            resolver=fx.EvidenceResolver(kb, e.research, clock=e.now),
            member_dependency=lambda: None,
        ).service
        fresh = restore_fx.login(control)
        reader = PrivateControl(
            PrivateApproval(store, policy=duplex.card.policy), reconcile=duplex.index
        )
        missing = PrivateWitness(store, fresh, duplex.card, duplex.ref, record["input"])
        with control.connection() as db:
            assert missing.events(db)[0] == []
        with pytest.raises(PrivateUnavailable):
            reader.read_history(fresh, duplex.ref, card=duplex.card, witness=missing)
        with pytest.raises(PrivateUnavailable):
            reader.claim(fresh, duplex.card)
        assert reader.account(duplex.ref).unresolved == 1
        with control.connection() as db:
            assert SiteBudget._read(db, "call:" + duplex.private["identity"]) == pending
            assert tuple(
                db.execute("SELECT charged,refunded FROM wb_research_usage").fetchone()
            ) == (1, 0)
    finally:
        kb.pool.close_all()


@pytest.mark.parametrize("verifier", ["private", "candidate"])
@pytest.mark.parametrize("variant", ["formatting", "literal-case", "literal-space"])
def test_private_revoke_trigger_literals_are_exact(issued, tmp_path, variant, verifier):
    e = issued.e
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(e.root, revocation_dir=authority)
    e.kb.pool.close_all()
    assert revocation_log.replay_revocations(e.root, revocation_dir=authority)["ready"]
    with recovery.isolated_snapshot(e.root, revocation_dir=authority) as image:
        data, logs, artifacts = image
        path = data / "private-agents" / OWNER / "agent_kb.sqlite3"
        with recovery._open_control(path) as db, db:
            original = db.execute(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='private_queries_revoke'"
            ).fetchone()[0]
            if variant == "formatting":
                ddl = (
                    original.replace("AFTER UPDATE OF", "after   update   of")
                    .replace(
                        " ON agent_material_manifests WHEN ",
                        " on   agent_material_manifests\nwhen   ",
                    )
                    .replace("BEGIN", "begin")
                    .replace("END", "end")
                )
            else:
                literal = "Revoked" if variant == "literal-case" else "revoked "
                ddl = original.replace("WHEN NEW.state='revoked'", f"WHEN NEW.state='{literal}'", 1)
            assert ddl != original
            db.execute("DROP TRIGGER private_queries_revoke")
            db.execute(ddl)
            actual = db.execute(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='private_queries_revoke'"
            ).fetchone()[0]
            assert actual != original
        if variant == "formatting":
            verify_image(data, logs, artifacts, verifier)
        else:
            with pytest.raises(recovery.OperationError, match="^private_schema_invalid$"):
                verify_image(data, logs, artifacts, verifier)
