"""Synthetic v4 rollback across a private send and cancellation."""

import hashlib
import json

import pytest
import test_private_query_host as host
from fastapi import HTTPException

from research_workbench.agent_skills.material_manifest import revoke_manifest_records
from research_workbench.agent_skills.private_query_host import PrivateQueryHost, PrivateUnavailable
from research_workbench.agent_storage import private_query_fence as fence
from research_workbench.agent_storage import revocation_log
from research_workbench.archive_backup import backup_v4, reconcile_archive_recovery
from research_workbench.archive_contract import RECOVERY_GENERATION_BLOCK
from research_workbench.research_contracts import CreateMaterialManifest
from research_workbench.restore import restore_v4

fx, OWNER = host.fx, host.OWNER
env, worlds, no_network = host.env, host.worlds, host.no_network


def login(control):
    return OWNER, 1, host.fingerprint(control.create_v4_session(OWNER, absolute_seconds=86400))


def file_selection(env, http):
    file = fx.files.ready(
        (http, env.local, fx.files.LocalFileWorker(env.local), None, env.session),
        filename="original.md",
        text="private segment",
        target=dict(studyId=env.study["id"]),
    )
    (location,) = env.private_rows(
        "SELECT location_id,page_number,body FROM local_file_locations JOIN kb_nodes USING(node_id) WHERE file_id=?",
        (file["fileId"],),
    )
    assert location["body"] == "private segment"
    pin = http.post(
        "/api/agent/projects/" + env.study["id"] + "/evidence",
        json=dict(
            sourceKey="local_file:" + file["fileId"],
            pinnedRevision=file["parseVersion"],
            locator=dict(
                page=location["page_number"],
                locationId=location["location_id"],
                parseVersion=file["parseVersion"],
                section=None,
            ),
        ),
    )
    assert pin.status_code == 201, pin.text
    return dict(
        evidenceId=pin.json()["id"],
        pinnedRevision=file["parseVersion"],
        expectedUse="private_context",
    )


def confirmed_scope(env, actor, token, *, source=None):
    with env.client(token=token) as http:
        if source == "file":
            items = [file_selection(env, http)]
        elif source == "message":
            items = [fx.original(env)]
        elif source == "note":
            items = [fx.note(env)]
        else:
            items = [fx.note(env), fx.original(env)]
        view = fx.create(env, http, *items).json()
    mid, digest = view["id"], view["manifest"]["digest"]
    with env.manifests.writer_transaction(
        owner=OWNER, authz_version=1, auth_session_hash=actor[2]
    ) as writer:
        env.manifests.confirm_manifest(mid, digest, 1, "confirm", writer=writer, owner=OWNER)
    return dict(
        session=env.session,
        project=env.study["id"],
        manifest_id=mid,
        revision=1,
        digest=digest,
        allow_private=True,
    )


@pytest.mark.parametrize(
    "current,source",
    [(True, None), (False, None), (True, "file"), (True, "message"), (True, "note")],
)
def test_restored_attempts_are_retired_before_publication(
    env, tmp_path, current, source, monkeypatch
):
    monkeypatch.setattr(fence, "time", env.now)
    root = env.root
    authority = tmp_path / "authority"
    revocation_log.write_recovery_layout(root, revocation_dir=authority)
    token = env.control.create_v4_session(OWNER, absolute_seconds=86400)
    actor = (OWNER, 1, host.fingerprint(token))
    adapter = host.Local()
    service = PrivateQueryHost(env.manifests, adapter=adapter)
    args = confirmed_scope(env, actor, token, source=source)
    pending = service.approve(actor, run_id="pending", **args)
    untouched = service.approve(actor, run_id="unused", **args)
    sealed = service.approve(actor, run_id="sealed", **args)
    assert service.execute(actor, sealed) == ("sealed", "unknown")
    assert b"trace-SECRET" in service.read_json(actor, sealed)
    env.kb.pool.close_all()
    bundle, target = tmp_path / "bundle", tmp_path / "restored"
    backup = backup_v4(
        root, bundle, source_commit="7c41322b871d8fc6dd4e31144bcdf242e016f9fa", dry_run=False
    )
    assert backup["ok"]
    env.kb.pool = fx.track.UserKBStore(root, clock=env.now).pool
    service.cancel(actor, sealed)
    assert service.execute(actor, pending) == ("sealed", "unknown")
    later = service.approve(actor, run_id="post-backup", **args)
    assert service.execute(actor, later) == ("sealed", "unknown")
    env.kb.pool.close_all()
    restored = restore_v4(
        bundle,
        target,
        manifest_sha256=backup["result"]["manifest_sha256"],
        revocation_dir=authority,
        current_data_dir=root if current else None,
        dry_run=False,
    )
    assert restored["ok"]
    assert (
        b"trace-SECRET" not in (target / "private-agents" / OWNER / "agent_kb.sqlite3").read_bytes()
    )
    marker = target / RECOVERY_GENERATION_BLOCK
    assert marker.exists()
    control = fx.track.ControlPlaneStore(target / "workbench.sqlite3", clock=env.now)
    kb = fx.track.UserKBStore(target, clock=env.now)
    try:
        router = fx.build_material_manifest_router(
            access=fx.AgentAccess(
                fx.AgentLedgerManager(control, kb, clock=env.now), env.auth_config
            ),
            resolver=fx.EvidenceResolver(kb, env.research, clock=env.now),
            member_dependency=lambda: None,
        )
        recovered = PrivateQueryHost(router.service, adapter=adapter)
        with kb.connection(OWNER) as db:
            assert [
                tuple(row)
                for row in db.execute(
                    "SELECT state,delivery,result,binding FROM private_query_attempts"
                )
            ] == [("revoked", "unknown", None, None)] * 3
        with control.connection() as db:
            if current:
                assert (
                    fence.facts(db, fence.identity(OWNER, "sealed"))["cancelled"]
                    == sealed.attempt_id
                )
                for ref in (pending, sealed, later):
                    facts = fence.facts(db, fence.identity(OWNER, ref.run_id))
                    assert facts["admitted"] == facts["retired"] == ref.attempt_id
        for blocked in (True, False):
            if not blocked:
                marker.unlink()
                with control.transaction() as db:
                    db.execute(
                        "DELETE FROM wb_runtime_meta WHERE key IN ('generation_blocked','recovery_requires_engine_reconciliation')"
                    )
            fresh = login(control)
            for ref in (pending, sealed, later, untouched):
                with pytest.raises(PrivateUnavailable):
                    recovered.read_json(fresh, ref)
                with pytest.raises(PrivateUnavailable):
                    recovered.execute(fresh, ref)
                with pytest.raises(PrivateUnavailable):
                    recovered.approve(fresh, run_id=ref.run_id, **args)
            assert len(adapter.sent) == 3
            if blocked or not current:
                with pytest.raises(PrivateUnavailable):
                    recovered.approve(fresh, run_id="fresh", **args)
            else:
                new = recovered.approve(fresh, run_id="fresh", **args)
                assert recovered.execute(fresh, new) == ("sealed", "unknown")
                assert len(adapter.sent) == 4
        with control.connection() as db:
            assert not db.execute("SELECT 1 FROM wb_research_usage").fetchone()
    finally:
        kb.pool.close_all()


case = host.case


@pytest.mark.parametrize("phase", ["approval", "execute", "send"])
@pytest.mark.parametrize(
    "block", ["file", "generation_blocked", "recovery_requires_engine_reconciliation"]
)
def test_generation_fences(case, phase, block):
    c = case

    def stop():
        if block == "file":
            (c.env.root / RECOVERY_GENERATION_BLOCK).touch()
        else:
            with c.env.control.transaction() as db:
                db.execute("INSERT OR REPLACE INTO wb_runtime_meta VALUES(?,'1')", (block,))

    if phase == "send":
        c.adapter.hook = lambda where: stop() if where == "before" else None
    else:
        stop()
    with pytest.raises(PrivateUnavailable):
        if phase == "approval":
            c.host.approve(c.actor, **(c.args | dict(run_id="blocked")))
        else:
            c.host.execute(c.actor, c.ref)
    assert not c.adapter.sent
    assert c.env.private_rows("SELECT delivery FROM private_query_attempts") == [
        dict(delivery="not_sent")
    ]


@pytest.mark.parametrize("cancelled", [True, False])
def test_control_facts_alone_fence_owner_rollback(case, cancelled):
    c = case
    assert c.host.execute(c.actor, c.ref) == ("sealed", "unknown")
    if cancelled:
        c.host.cancel(c.actor, c.ref)
    # Simulate rollback of just the KB, with no restore marker or coordinator.
    with c.env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE private_query_attempts SET state='approved',delivery='not_sent',result=NULL,binding=NULL"
        )
    fresh = login(c.env.control)
    with pytest.raises(PrivateUnavailable):
        c.host.approve(fresh, **c.args)
    with pytest.raises(PrivateUnavailable):
        c.host.execute(fresh, c.ref)
    assert len(c.adapter.sent) == 1


def test_missing_authority_does_not_adopt_legacy_approval(case):
    c = case
    with c.env.control.transaction() as db:
        db.execute("DELETE FROM wb_runtime_meta WHERE key GLOB ?", (fence.PREFIX + "*",))
    with pytest.raises(PrivateUnavailable):
        c.host.approve(c.actor, **c.args)
    with pytest.raises(PrivateUnavailable):
        c.host.execute(c.actor, c.ref)
    assert not c.adapter.sent


def update_note(kb, args):
    """Apply an actual new note version and require a new server confirmation."""
    with kb.connection(OWNER) as db:
        nid = db.execute("SELECT note_id FROM highlight_notes").fetchone()[0]
    key = "note:" + nid
    kb.upsert_kb_source(
        OWNER,
        nid,
        source_key=key,
        source_type="note",
        study_id=args["project"],
        source_version=2,
        expected_source_version=1,
    )
    kb.upsert_highlight_note(
        OWNER,
        note_id=nid,
        source_app="reader",
        external_note_id=nid,
        source_id=key,
        version=2,
        note_markdown="new version only",
    )
    with kb.connection(OWNER) as db:
        assert tuple(
            db.execute(
                "SELECT n.version,n.note_markdown,s.source_version FROM highlight_notes n "
                "JOIN kb_sources s ON n.source_id=s.source_key WHERE n.note_id=?",
                (nid,),
            ).fetchone()
        ) == (2, "new version only", "2")
    return nid


def reconfirm_version_two(kb, store, actor, args):
    nid = update_note(kb, args)
    body = CreateMaterialManifest(
        projectId=args["project"],
        query=fx.track.QUERY,
        days=30,
        mode="deep_research",
        selections=[
            dict(
                kind="project_note",
                evidenceId=nid,
                pinnedRevision="2",
                expectedUse="private_context",
            )
        ],
    )
    view = store.create(actor, args["session"], body)
    assert view.id != args["manifest_id"] and view.manifest.digest != args["digest"]
    fresh = args | dict(manifest_id=view.id, revision=view.revision, digest=view.manifest.digest)
    with pytest.raises(HTTPException):
        PrivateQueryHost(store).approve(actor, run_id="unconfirmed", **fresh)
    with store.writer_transaction(
        owner=OWNER, authz_version=1, auth_session_hash=actor[2]
    ) as writer:
        store.confirm_manifest(
            view.id,
            view.manifest.digest,
            view.revision,
            "new-confirmation",
            writer=writer,
            owner=OWNER,
        )
    return fresh


@pytest.mark.parametrize(
    "change",
    [
        "version",
        "direct",
        "missing",
        "no-current",
        "unobserved",
        "rejected",
        "message",
        "file-body",
        "file-grant",
        "file-version",
        "note-body",
        "note-project",
        "note-setting",
    ],
)
def test_manifest_denial_survives_repeated_restore_and_fresh_runs(
    env, tmp_path, change, monkeypatch
):
    monkeypatch.setattr(fence, "time", env.now)
    authority = tmp_path / "authority"
    root = env.root
    revocation_log.write_recovery_layout(root, revocation_dir=authority)
    token = env.control.create_v4_session(OWNER, absolute_seconds=86400)
    actor = OWNER, 1, host.fingerprint(token)
    source = None
    if change.startswith("file-"):
        source = "file"
    elif change == "message":
        source = "message"
    elif change == "unobserved" or change.startswith("note-"):
        source = "note"
    args = confirmed_scope(env, actor, token, source=source)
    mid = args["manifest_id"]
    adapter = host.Local()
    service = PrivateQueryHost(env.manifests, adapter=adapter)
    old = None
    # Direct revocation also needs to work without any private attempt table.
    if change in {"version", "no-current"}:
        old = service.approve(actor, run_id="old", **args)
        assert service.execute(actor, old) == ("sealed", "unknown")
    with env.kb.connection(OWNER) as db:
        original = db.execute(
            "SELECT body_json FROM agent_material_manifests WHERE manifest_id=?", (mid,)
        ).fetchone()[0]
    env.kb.pool.close_all()
    bundle = tmp_path / "bundle"
    backup = backup_v4(
        root, bundle, source_commit="8c79a390660df491053774f945e950db7eac3606", dry_run=False
    )
    assert backup["ok"]
    env.kb.pool = fx.track.UserKBStore(root, clock=env.now).pool
    mutations = {
        "file-body": "UPDATE kb_nodes SET body='changed' WHERE body='private segment'",
        "file-grant": "DELETE FROM local_file_bindings",
        "file-version": "UPDATE local_files SET parse_version='changed' WHERE parse_version!='changed'",
        "message": "UPDATE agent_messages SET body='changed' WHERE role='user'",
        "note-body": "UPDATE highlight_notes SET note_markdown='changed' WHERE note_markdown='笔记正文'",
        "note-project": "UPDATE kb_sources SET study_id=NULL WHERE source_type='note'",
    }
    if change in {"unobserved", "rejected"}:
        update_note(env.kb, args)
    if change == "note-setting":
        env.control.upsert_project_settings(OWNER, args["project"], use_notes=False)
    with env.kb.transaction(OWNER) as db:
        if change in mutations:
            assert db.execute(mutations[change]).rowcount == 1
        if change == "version":
            db.execute("UPDATE highlight_notes SET version=version+1")
        elif change == "direct":
            revoke_manifest_records(db, [mid], reason="source_unavailable")
        elif change == "missing":
            db.execute("DELETE FROM agent_material_manifests WHERE manifest_id=?", (mid,))
    if change == "version":
        with env.client(token=token) as http:
            assert http.get("/api/agent/material-manifests/" + mid).json()["state"] == "revoked"
    if change == "rejected":
        with pytest.raises(HTTPException) as exc:
            service.approve(actor, run_id="live", **args)
        assert exc.value.detail["reason"] == "source_unavailable"
    if change == "rejected" or source:
        with env.kb.connection(OWNER) as db:
            assert tuple(
                db.execute(
                    "SELECT state,body_json FROM agent_material_manifests WHERE manifest_id=?",
                    (mid,),
                ).fetchone()
            ) == ("confirmed", original)
        assert not adapter.sent
    env.kb.pool.close_all()
    for round_id in range(2):
        target = tmp_path / f"restore-{round_id}"
        current_paths = (
            root / "workbench.sqlite3",
            root / "private-agents" / OWNER / "agent_kb.sqlite3",
        )
        before = [hashlib.sha256(path.read_bytes()).digest() for path in current_paths]
        result = restore_v4(
            bundle,
            target,
            manifest_sha256=backup["result"]["manifest_sha256"],
            revocation_dir=authority,
            current_data_dir=None if change == "no-current" and round_id == 0 else root,
            dry_run=False,
        )
        assert result["ok"]
        assert before == [hashlib.sha256(path.read_bytes()).digest() for path in current_paths]
        control = fx.track.ControlPlaneStore(target / "workbench.sqlite3", clock=env.now)
        kb = fx.track.UserKBStore(target, clock=env.now)
        try:
            store = fx.build_material_manifest_router(
                access=fx.AgentAccess(
                    fx.AgentLedgerManager(control, kb, clock=env.now), env.auth_config
                ),
                resolver=fx.EvidenceResolver(kb, env.research, clock=env.now),
                member_dependency=lambda: None,
            ).service
            recovered = PrivateQueryHost(store, adapter=adapter)
            with kb.connection(OWNER) as db:
                state, body = db.execute(
                    "SELECT state,body_json FROM agent_material_manifests WHERE manifest_id=?",
                    (mid,),
                ).fetchone()
                assert state == "revoked" and "query" not in json.loads(body)
            assert reconcile_archive_recovery(target, None, execute=True)["generationBlockRemoved"]
            with control.transaction() as db:
                assert fence.manifest_denied(db, OWNER, mid)
                db.execute(
                    "DELETE FROM wb_runtime_meta WHERE key IN ('generation_blocked','recovery_requires_engine_reconciliation')"
                )
                assert fence.blocked(db, target) == (change == "no-current")
            fresh = login(control)
            if old:
                with pytest.raises(PrivateUnavailable):
                    recovered.read_json(fresh, old)
            with pytest.raises(PrivateUnavailable):
                recovered.approve(fresh, run_id=f"fresh-{round_id}", **args)
            if not round_id:
                # Roll back just the owner row again. The independent denial
                # must still reject the original confirmation on both paths.
                with kb.transaction(OWNER) as db:
                    db.execute(
                        "UPDATE agent_material_manifests SET state='confirmed',body_json=? WHERE manifest_id=?",
                        (original, mid),
                    )
                with pytest.raises(PrivateUnavailable):
                    recovered.approve(fresh, run_id="replayed", **args)
            with pytest.raises(HTTPException) as error:
                with store.writer_transaction(
                    owner=OWNER, authz_version=1, auth_session_hash=fresh[2]
                ) as writer:
                    store.confirm_manifest(
                        mid, args["digest"], args["revision"], "confirm", writer=writer, owner=OWNER
                    )
            assert error.value.status_code == 409
            assert len(adapter.sent) == int(old is not None)
            if round_id and change in {"version", "unobserved", "rejected"}:
                new_scope = reconfirm_version_two(kb, store, fresh, args)
                ref = recovered.approve(fresh, run_id="new-version", **new_scope)
                assert recovered.execute(fresh, ref) == ("sealed", "unknown")
                assert [item["text"] for item in adapter.sent[-1]["items"]] == ["new version only"]
            with control.connection() as db:
                assert not db.execute("SELECT 1 FROM wb_research_usage").fetchone()
        finally:
            kb.pool.close_all()
        root = target
