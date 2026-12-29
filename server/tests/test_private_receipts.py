"""Offline private projection vectors. No engine, model, network or site ledger."""

import hashlib
import sqlite3
from contextlib import contextmanager
from dataclasses import replace
from types import SimpleNamespace

import pytest

from research_workbench.agent_skills import deep_materials
from research_workbench.agent_skills.material_manifest import _initial_receipt
from research_workbench.agent_skills.private_query_host import (
    Attempt,
    PrivateQueryHost,
    PrivateUnavailable,
    _snapshot,
)
from research_workbench.agent_skills.private_receipts import (
    Evidence,
    Grant,
    PrivateCall,
    PrivateReceipts,
)
from research_workbench.agent_storage import private_query_fence as fence
from research_workbench.agent_storage.private_query_schema import install_private_queries
from research_workbench.project_evidence.store import canonical
from research_workbench.research_contracts import (
    MaterialSelection,
    ResearchRunMaterialManifest,
    compute_manifest_digest,
)

digest = deep_materials.digest
ACTOR = ("owner", 1, "synthetic-login")
REF = Attempt("00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002")
CALL = "00000000-0000-4000-8000-000000000003"
TEXT = {"a": "同名.pdf 第一版", "b": "同名.pdf 第二版", "c": "作者原话 <&>\n中文", "d": "笔记.md"}


class Store:
    def __init__(self, tmp_path):
        self.kb = SimpleNamespace(data_dir=tmp_path)
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.control = sqlite3.connect(":memory:")
        self.control.execute("CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT)")
        self.db.execute(
            "CREATE TABLE agent_material_manifests(manifest_id TEXT PRIMARY KEY,state TEXT)"
        )
        self.db.execute("INSERT INTO agent_material_manifests VALUES ('m','confirmed')")
        install_private_queries(self.db)

    @contextmanager
    def writer_transaction(self, *, owner, authz_version, auth_session_hash):
        if (owner, authz_version, auth_session_hash) != ACTOR:
            raise PrivateUnavailable()
        with self.db, self.control:
            yield self

    def verify_manifest_before_consume(self, mid, fingerprint, revision, **kwargs):
        assert (mid, fingerprint, revision) == ("m", self.manifest.digest, 1)
        return self

    def _row(self, db, mid):
        return dict(
            body_json=canonical(
                dict(
                    _confirmation=dict(
                        requestKey="confirmed",
                        digest=self.manifest.digest,
                        revision=1,
                        authzVersion=1,
                    )
                )
            )
        )


def material(key, kind):
    text = TEXT.get(key)
    item = MaterialSelection(
        evidenceId=key,
        sourceKey="source-" + key,
        kind=kind,
        pinnedRevision=str(ord(key)),
        selected=key != "e",
        expectedUse="public_lookup" if key == "f" else "private_context",
        locator=dict(page=1, section=None, locationId=key, parseVersion="v1"),
        textDigest=digest(text) if text else None,
        textBytes=len(text.encode()) if text else None,
        contentDigest=digest("source-" + key),
        exclusionReason=None,
    )
    return item


@pytest.fixture
def case(tmp_path, monkeypatch):
    store = Store(tmp_path)
    monkeypatch.setattr(deep_materials, "file_text", lambda db, m, p: TEXT[m.evidenceId])
    monkeypatch.setattr(
        deep_materials, "resolve_statement", lambda *args: (None, TEXT[args[-1].evidenceId])
    )
    materials = [
        material(k, t)
        for k, t in zip(
            "abcdef", ("file", "file", "author_fact", "project_note", "file", None), strict=True
        )
    ]
    m = store.manifest = ResearchRunMaterialManifest(
        schemaVersion=1,
        id="m",
        ownerId="owner",
        projectId="p",
        sessionId="s",
        revision=1,
        authzVersion=1,
        query="对照研究",
        days=30,
        mode="deep_research",
        digest="0" * 64,
        materials=materials,
        receipts=[_initial_receipt(i, "deep_research") for i in materials],
    )
    m.digest = compute_manifest_digest(m)
    store.db.execute(
        """INSERT INTO private_query_attempts VALUES (?,?, 'm',1,?,'s','p',1,'confirmed','running','unknown',NULL,NULL)""",
        (REF.run_id, REF.attempt_id, m.digest),
    )
    key = fence.identity("owner", REF.run_id)
    for fact in ("approval", "claimed", "admitted"):
        fence.record(store.control, key, fact, REF.attempt_id)
    store.db.commit()
    store.control.commit()
    snap = _snapshot(store, store, m)
    store.grant = Grant(REF, "m", 1, m.digest, digest(canonical([m.query, m.days, snap])))
    store.public = dict(query=m.query, abstract="摘要", sections=[], references=[dict(id="ref")])
    store.items = [{k: v for k, v in i.items() if k != "authorized"} for i in snap["items"]]
    store.host = PrivateQueryHost(store)
    store.service = PrivateReceipts(
        store.host, authority=lambda writer, actor, ref: (writer.grant, writer.proof)
    )
    prepare(store)
    yield store
    store.db.close()
    store.control.close()


def prepare(s, outcome="consumed", excluded=(), sent=True, fee="pending"):
    if not sent:
        s.control.execute(
            "DELETE FROM wb_runtime_meta WHERE key=?",
            (fence.identity("owner", REF.run_id) + ":admitted",),
        )
        s.db.execute("UPDATE private_query_attempts SET delivery='not_sent'")
    selected = [i for i in s.items if i["evidenceId"] not in excluded]
    synthesis = None
    if outcome == "consumed":
        synthesis = dict(
            findings=[
                dict(evidenceId=i["evidenceId"], analysis="私有分析", sourceIds=["ref"])
                for i in selected
            ]
        )
    rows = []
    for i in s.items:
        skip = i["evidenceId"] in excluded
        status = (
            "excluded" if skip else "consumed" if synthesis else "failed" if sent else "not_sent"
        )
        rows.append(
            dict(
                evidenceId=i["evidenceId"],
                pinnedRevision=i["pinnedRevision"],
                contentDigest=i["contentDigest"],
                consumerStage="private_synthesis",
                status=status,
                reason="credential_detected" if skip else None if synthesis else outcome,
                consumedDigest=i["textDigest"] if status == "consumed" else None,
            )
        )
    s.report = dict(
        **s.public,
        requestedDays=30,
        manifestDigest=s.manifest.digest,
        materialReceipts=rows,
        privateSynthesis=synthesis,
    )
    s.proof = Evidence(
        s.grant,
        "",
        excluded,
        outcome,
        digest(canonical(dict(public=s.public, materials=selected))) if sent else None,
        digest(canonical(synthesis)) if synthesis else None,
        CALL if fee != "no_call" else None,
        fee,
    )


def encode(s):
    report = dict(s.report, version=digest(canonical(s.report) + "\n"))
    raw = canonical(dict(privateReport=report, privateTrace=[{"secret": "私有标记"}])).encode()
    s.proof = replace(s.proof, result_digest=hashlib.sha256(raw).hexdigest())
    return raw


def seal(s):
    s.service.seal(ACTOR, REF, encode(s))


def test_private_only_and_one_batch(case):
    before = case.manifest.model_dump_json()
    seal(case)
    view = case.service.read(ACTOR, REF)
    assert view.attempt == REF and view.batch.evidence_ids == tuple("abcd")
    assert view.batch.identity == CALL and view.batch.fee_state == "pending"
    assert [r.status for r in view.receipts] == ["consumed"] * 4 + ["not_sent"] * 2
    assert [r.reason for r in view.receipts[-2:]] == ["user_excluded", "public_lookup_pending"]
    assert set(view.receipts[0].model_dump()) == {
        "evidenceId",
        "status",
        "reason",
        "consumedDigest",
        "consumerStage",
    }
    assert "私有" not in repr(view) + repr(case.proof)
    case.proof = replace(case.proof, fee_state="settled")
    assert case.service.read(ACTOR, REF).batch.fee_state == "settled"
    assert case.manifest.model_dump_json() == before
    with pytest.raises(PrivateUnavailable):
        seal(case)


@pytest.mark.parametrize(
    "reason",
    [
        "usage_unknown",
        "provider_rejected",
        "deadline_after_response",
        "delivery_unknown",
        "response_invalid",
    ],
)
def test_failed_is_not_a_refund(case, reason):
    prepare(case, reason, ("a",), fee="settled")
    seal(case)
    view = case.service.read(ACTOR, REF)
    assert view.batch.fee_state == "settled" and view.batch.evidence_ids == tuple("bcd")
    assert view.receipts[0].status == "excluded"
    assert all(
        r.status == "failed" and r.reason == reason and r.consumedDigest is None
        for r in view.receipts[1:4]
    )


@pytest.mark.parametrize(
    "reason",
    [
        "model_unavailable",
        "request_not_sent",
        "not_sent_context_limit",
        "not_sent_context_unavailable",
        "deadline",
        "all_excluded",
    ],
)
def test_no_send_proof(case, reason):
    prepare(case, reason, tuple("abcd") if reason == "all_excluded" else (), False, "no_call")
    seal(case)
    view = case.service.read(ACTOR, REF)
    assert view.batch is None
    assert view.receipts[0].reason == (
        "credential_detected" if reason == "all_excluded" else reason
    )


@pytest.mark.parametrize(
    "change",
    [
        lambda r: r.update(query="其他研究"),
        lambda r: r.update(manifestDigest="a" * 64),
        lambda r: r.update(requestedDays=True),
        lambda r: r.update(privateSynthesis=None),
        lambda r: r["materialReceipts"].reverse(),
        lambda r: r["materialReceipts"].pop(),
        lambda r: r["materialReceipts"][0].update(evidenceId="b"),
        lambda r: r["materialReceipts"][0].update(pinnedRevision=97),
        lambda r: r["materialReceipts"][0].update(contentDigest=digest(TEXT["a"])),
        lambda r: r["materialReceipts"][0].update(consumedDigest=digest("source-a")),
        lambda r: r["materialReceipts"][0].update(status="received"),
        lambda r: r["materialReceipts"][0].update(reason="fake"),
        lambda r: r["materialReceipts"][0].update(
            status="failed", reason="response_invalid", consumedDigest=None
        ),
        lambda r: r["materialReceipts"][0].update(consumerStage="public"),
        lambda r: r["materialReceipts"][0].update(extra=True),
        lambda r: r["privateSynthesis"]["findings"].reverse(),
        lambda r: r["privateSynthesis"]["findings"][0].update(analysis=" "),
        lambda r: r["privateSynthesis"]["findings"][0].update(sourceIds=["ref", "ref"]),
        lambda r: r["privateSynthesis"]["findings"][0].update(sourceIds=["fake"]),
        lambda r: r["privateSynthesis"]["findings"][0].update(analysis="替换结果"),
        lambda r: r["references"].append(dict(id="fake")),
    ],
)
def test_forgery_even_with_rehashed_envelope(case, change):
    change(case.report)
    with pytest.raises(PrivateUnavailable) as exc:
        seal(case)
    assert not str(exc.value) and exc.value.__context__ is None
    assert case.db.execute("SELECT result FROM private_query_attempts").fetchone()[0] is None


@pytest.mark.parametrize(
    "field,value",
    [
        ("request_digest", None),
        ("identity", None),
        ("fee_state", "void"),
        ("synthesis_digest", None),
        ("excluded", ("a",)),
        ("outcome", "delivery_unknown"),
        ("result_digest", "0" * 64),
    ],
)
def test_missing_or_inconsistent_evidence(case, field, value):
    raw = encode(case)
    case.proof = replace(case.proof, **{field: value})
    with pytest.raises(PrivateUnavailable):
        case.service.seal(ACTOR, REF, raw)


@pytest.mark.parametrize("variant", ["duplicate", "oversize", "version", "bad_utf8"])
def test_invalid_bytes(case, variant):
    raw = encode(case)
    raw = {
        "duplicate": raw.replace(b'"analysis":', b'"analysis":"fake","analysis":', 1),
        "oversize": raw + b" " * (8 * 1024 * 1024),
        "version": raw.replace(b'"version":"', b'"version":"f'),
        "bad_utf8": b"\xff",
    }[variant]
    case.proof = replace(case.proof, result_digest=hashlib.sha256(raw).hexdigest())
    with pytest.raises(PrivateUnavailable):
        case.service.seal(ACTOR, REF, raw)


@pytest.mark.parametrize(
    "variant",
    [
        "login",
        "attempt",
        "grant",
        "authority",
        "result",
        "source",
        "cancel",
        "revoke",
        "retired",
        "unmounted",
        "input",
        "receipts",
        "order",
        "locator",
        "bytes",
        "fee",
    ],
)
def test_live_read_gate(case, variant, monkeypatch):
    seal(case)
    actor, ref, service = ACTOR, REF, case.service
    if variant == "login":
        actor = ("owner", 1, "stale")
    elif variant == "attempt":
        ref = Attempt(REF.run_id, CALL)
    elif variant == "grant":
        case.proof = replace(
            case.proof, grant=replace(case.grant, attempt=Attempt(CALL, REF.attempt_id))
        )
    elif variant == "authority":
        case.grant = None
    elif variant == "unmounted":
        service = PrivateReceipts(case.host)
    elif variant == "result":
        case.db.execute("UPDATE private_query_attempts SET result=x'41'")
    elif variant == "source":
        monkeypatch.setitem(TEXT, "a", "过期")
    elif variant == "cancel":
        case.host.cancel(ACTOR, REF)
    elif variant == "revoke":
        case.db.execute("UPDATE agent_material_manifests SET state='revoked'")
        case.db.commit()
    elif variant == "retired":
        fence.record(case.control, fence.identity("owner", REF.run_id), "retired", REF.attempt_id)
    elif variant == "input":
        case.grant = replace(case.grant, input_digest=case.grant.manifest_digest)
        case.proof = replace(case.proof, grant=case.grant)
    elif variant == "receipts":
        case.manifest.receipts[0].reason = "fake"
    elif variant == "order":
        case.manifest.materials.reverse()
        case.manifest.receipts.reverse()
    elif variant == "locator":
        case.manifest.materials[0].locator.page = 2
    elif variant == "bytes":
        case.manifest.materials[0].textBytes += 1
    elif variant == "fee":
        case.proof = replace(case.proof, identity=REF.run_id)
    with pytest.raises(PrivateUnavailable):
        service.read(actor, ref)
    if variant in {"cancel", "revoke", "retired"}:
        assert tuple(
            case.db.execute("SELECT result,binding FROM private_query_attempts").fetchone()
        ) == (None, None)


def test_legacy_read_cannot_bypass_authority(case):
    seal(case)
    case.grant = None
    with pytest.raises(PrivateUnavailable):
        case.host.read_json(ACTOR, REF)


@pytest.mark.parametrize("token", [b"NaN", b"1e999", b"Infinity", b"-Infinity"])
def test_trace_still_requires_json(case, token):
    raw = encode(case).replace(b'"privateTrace":[', b'"privateTrace":[' + token + b",")
    case.proof = replace(case.proof, result_digest=hashlib.sha256(raw).hexdigest())
    with pytest.raises(PrivateUnavailable):
        case.service.seal(ACTOR, REF, raw)


@pytest.mark.parametrize(
    "variant",
    [
        "not_sent",
        "unknown",
        "missing",
        "legacy",
        "crash",
        "failed_digest",
        "excluded",
        "bad_reason",
    ],
)
def test_conflicting_or_missing_terminal_evidence(case, variant):
    if variant == "not_sent":
        prepare(case, "request_not_sent", sent=False, fee="no_call")
        case.db.execute("UPDATE private_query_attempts SET delivery='unknown'")
        fence.record(case.control, fence.identity("owner", REF.run_id), "admitted", REF.attempt_id)
    elif variant == "unknown":
        prepare(case, "unrecognized")
    elif variant == "missing":
        case.proof = None
        with pytest.raises(PrivateUnavailable):
            case.service.seal(ACTOR, REF, b"{}")
        return
    elif variant == "legacy":
        with pytest.raises(PrivateUnavailable):
            PrivateReceipts(case.host).seal(ACTOR, REF, encode(case))
        return
    elif variant == "crash":
        with pytest.raises(PrivateUnavailable):
            case.service.read(ACTOR, REF)
        return
    elif variant == "failed_digest":
        prepare(case, "response_invalid")
        case.report["materialReceipts"][0]["consumedDigest"] = digest(TEXT["a"])
    elif variant == "excluded":
        prepare(case, excluded=("a",))
        case.proof = replace(case.proof, excluded=())
    else:
        prepare(case, excluded=("a",))
        case.report["materialReceipts"][0]["reason"] = "unsupported_kind"
    with pytest.raises(PrivateUnavailable):
        seal(case)


def test_two_attempts_for_same_manifest_never_replace_each_other(case):
    seal(case)
    first = case.grant, case.proof
    second = Attempt("00000000-0000-4000-8000-000000000004", "00000000-0000-4000-8000-000000000005")
    case.db.execute(
        """INSERT INTO private_query_attempts
        SELECT ?,?,manifest_id,revision,digest,session_id,project_id,epoch,confirmation_key,
        'running','unknown',NULL,NULL FROM private_query_attempts""",
        (second.run_id, second.attempt_id),
    )
    for fact in ("approval", "claimed", "admitted"):
        fence.record(case.control, fence.identity("owner", second.run_id), fact, second.attempt_id)
    case.grant = replace(case.grant, attempt=second)
    prepare(case, "usage_unknown")
    case.proof = replace(case.proof, identity="00000000-0000-4000-8000-000000000006")
    case.service.seal(ACTOR, second, encode(case))
    assert case.service.read(ACTOR, second).receipts[0].status == "failed"
    with pytest.raises(PrivateUnavailable):
        case.service.read(ACTOR, REF)
    case.grant, case.proof = first
    assert case.service.read(ACTOR, REF).receipts[0].status == "consumed"


def pre_headers(case, phase="settled"):
    prepare(case, "request_not_sent", fee="void" if phase == "settled" else "pending")
    for row in case.report["materialReceipts"]:
        row["status"] = "not_sent"
    case.proof = replace(
        case.proof,
        before_headers_failure=True,
        call=PrivateCall(REF.run_id, REF.attempt_id, CALL, "private", phase, 0, 0, True),
    )
    return encode(case)


@pytest.mark.parametrize("phase,fee", [("pending", "pending"), ("settled", "void")])
def test_admission_survives_proven_pre_headers_failure(case, phase, fee):
    raw = pre_headers(case, phase)
    case.service.seal(ACTOR, REF, raw)
    view = case.service.read(ACTOR, REF)
    assert view.batch.identity == CALL and view.batch.fee_state == fee
    assert view.batch.evidence_ids == tuple("abcd")
    assert all(
        (r.status, r.reason, r.consumedDigest) == ("not_sent", "request_not_sent", None)
        for r in view.receipts[:4]
    )
    assert case.host.status(ACTOR, REF) == ("sealed", "unknown")
    assert (
        case.db.execute("SELECT result FROM private_query_attempts")
        .fetchone()[0]
        .split(b"\n", 1)[1]
        == raw
    )
    with pytest.raises(PrivateUnavailable):
        case.service.seal(ACTOR, REF, raw)
    case.proof = replace(case.proof, before_headers_failure=False)
    with pytest.raises(PrivateUnavailable):
        case.service.read(ACTOR, REF)


@pytest.mark.parametrize(
    "changes",
    [
        dict(before_headers_failure=False),
        dict(before_headers_failure=1),
        dict(call=None),
        dict(identity=None),
        dict(request_digest=None),
        dict(request_digest="0" * 64),
        dict(fee_state="settled"),
        dict(fee_state="pending"),
        dict(synthesis_digest="0" * 64),
    ],
)
def test_no_inference_from_gate_or_fee(case, changes):
    raw = pre_headers(case)
    case.proof = replace(case.proof, **changes)
    with pytest.raises(PrivateUnavailable):
        case.service.seal(ACTOR, REF, raw)
    assert case.host.status(ACTOR, REF) == ("running", "unknown")


@pytest.mark.parametrize(
    "changes",
    [
        dict(run_id=CALL),
        dict(attempt_id=CALL),
        dict(identity=REF.run_id),
        dict(purpose="public"),
        dict(phase="sent_unknown"),
        dict(not_sent=False),
        dict(not_sent=1),
        dict(tokens=False),
        dict(cost_nusd=0.0),
        dict(tokens=1),
        dict(cost_nusd=1),
        dict(tokens=None, cost_nusd=None, not_sent=None),
    ],
)
def test_pre_headers_requires_same_private_zero_receipt(case, changes):
    raw = pre_headers(case, "pending")
    case.proof = replace(case.proof, call=replace(case.proof.call, **changes))
    with pytest.raises(PrivateUnavailable):
        case.service.seal(ACTOR, REF, raw)


@pytest.mark.parametrize("outcome", ["delivery_unknown", "consumed", "provider_rejected"])
def test_sent_or_unknown_conflicts_with_pre_headers_proof(case, outcome):
    prepare(case, outcome)
    case.proof = replace(
        case.proof,
        before_headers_failure=True,
        call=PrivateCall(REF.run_id, REF.attempt_id, CALL, "private", "pending", 0, 0, True),
    )
    with pytest.raises(PrivateUnavailable):
        seal(case)


@pytest.mark.parametrize("action", ["cancel", "revoke"])
def test_pre_headers_view_erased(case, action):
    case.service.seal(ACTOR, REF, pre_headers(case))
    if action == "cancel":
        case.host.cancel(ACTOR, REF)
    else:
        case.db.execute("UPDATE agent_material_manifests SET state='revoked'")
        case.db.commit()
    with pytest.raises(PrivateUnavailable):
        case.service.read(ACTOR, REF)
    assert tuple(
        case.db.execute("SELECT result,binding FROM private_query_attempts").fetchone()
    ) == (None, None)


def test_zero_receipt_acknowledgment_changes_only_fee(case):
    case.service.seal(ACTOR, REF, pre_headers(case, "pending"))
    view = case.service.read(ACTOR, REF)
    case.proof = replace(
        case.proof, fee_state="void", call=replace(case.proof.call, phase="settled")
    )
    final = case.service.read(ACTOR, REF)
    assert final.receipts == view.receipts
    assert final.batch == replace(view.batch, fee_state="void")
    assert case.host.status(ACTOR, REF) == ("sealed", "unknown")


def test_headers_failure_stays_unknown_with_sent_index(case):
    prepare(case, "delivery_unknown")
    case.proof = replace(
        case.proof,
        call=PrivateCall(
            REF.run_id, REF.attempt_id, CALL, "private", "sent_unknown", None, None, None
        ),
    )
    seal(case)
    view = case.service.read(ACTOR, REF)
    assert all((r.status, r.reason) == ("failed", "delivery_unknown") for r in view.receipts[:4])
    assert view.batch.fee_state == "pending"
    case.proof = replace(case.proof, call=replace(case.proof.call, not_sent=True))
    with pytest.raises(PrivateUnavailable):
        case.service.read(ACTOR, REF)
