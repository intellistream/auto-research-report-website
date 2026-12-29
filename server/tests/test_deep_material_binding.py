"""Real HTTP, private SQLite, Track 1 quota and offline delivery. No provider."""

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pymupdf
import pytest
import test_local_files as files
import test_research_skill_and_outbox as track
from fastapi import FastAPI, Request

from research_workbench.agent_runtime.access import AgentAccess
from research_workbench.agent_runtime.ledger import AgentLedgerManager
from research_workbench.agent_runtime.sse import EventJournal
from research_workbench.agent_skills.api import build_agent_skills_router
from research_workbench.agent_skills.material_manifest_api import build_material_manifest_router
from research_workbench.auth.security import cookie
from research_workbench.project_evidence.api import build_project_evidence_router
from research_workbench.project_evidence.resolver import EvidenceResolver

worlds, OWNER, no_network = track.worlds, track.OWNER, files.no_network


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


@pytest.fixture
def env(worlds):
    e = worlds()
    e.session = e.new_session(study_id=e.study["id"])
    e.app = FastAPI()

    def member(request: Request):
        return e.control.verify_session_authz(
            cookie(request, e.auth_config.cookie_prefix + "session")
        )

    router = build_material_manifest_router(
        access=AgentAccess(AgentLedgerManager(e.control, e.kb, clock=e.now), e.auth_config),
        resolver=EvidenceResolver(e.kb, e.research, clock=e.now),
        member_dependency=member,
    )
    e.app.include_router(router)
    e.manifests = router.service
    local = files.build_local_files_router(
        access=e.manifests.session_access, member_dependency=member
    )
    e.app.include_router(local)
    e.local = local.service
    e.app.include_router(
        build_project_evidence_router(
            access=e.manifests.session_access,
            resolver=e.manifests.resolver,
            member_dependency=member,
        )
    )
    e.app.include_router(
        build_agent_skills_router(
            control_store=e.control,
            kb_store=e.kb,
            research_store=e.research,
            auth_config=e.auth_config,
            member_dependency=member,
            clock=e.now,
            manifests=router.service,
            readiness_check=lambda: True,
            model_identity={"generationConfig": track.CONFIG},
        )
    )
    return e


def original(e, text="作者原文\nX", *, session=None, role="user"):
    session = session or e.session
    turn = e.kb.create_turn(OWNER, session, state="failed")
    mid = e.kb.append_message(
        OWNER, session, text, role=role, turn_id=turn, message_id=turn + ":user"
    )
    EventJournal(e.kb, clock=e.now).update_metadata(OWNER, turn, request={"message": text})
    return dict(
        kind="author_fact",
        confirmAuthor=True,
        evidenceId=mid,
        pinnedRevision=sha(text),
        expectedUse="private_context",
    )


def note(e, project=None):
    nid = str(uuid4())
    e.kb.upsert_kb_source(
        OWNER,
        nid,
        source_key="note:" + nid,
        source_type="note",
        source_version=1,
        study_id=project or e.study["id"],
    )
    e.kb.upsert_highlight_note(
        OWNER,
        note_id=nid,
        source_app="reader",
        external_note_id=nid,
        source_id="note:" + nid,
        version=1,
        note_markdown="笔记正文",
        highlight_text="不是笔记正文",
    )
    return dict(
        kind="project_note", evidenceId=nid, pinnedRevision="1", expectedUse="private_context"
    )


def create(e, http, *items, mode="deep_research"):
    return http.post(
        f"/api/agent/sessions/{e.session}/material-manifests",
        json=dict(
            projectId=e.study["id"], query=track.QUERY, days=30, mode=mode, selections=list(items)
        ),
    )


def bind(e, http, *items):
    response = create(e, http, *items)
    assert response.status_code == 201, response.text
    view = response.json()
    card = track.create_http_draft(e, http, manifestId=view["id"], manifestRevision=1)
    assert card["manifestDigest"] == view["manifest"]["digest"]
    return card, view


def test_replay_and_delivery(env):
    with env.client() as http:
        fact, entry = original(env), note(env)
        card, view = bind(env, http, fact, entry)
        by_kind = {m["kind"]: m for m in view["manifest"]["materials"]}
        for kind, text in [("author_fact", "作者原文\nX"), ("project_note", "笔记正文")]:
            assert by_kind[kind]["textDigest"] == sha(text)
            assert by_kind[kind]["contentDigest"] != sha(text)
            assert text not in json.dumps(view, ensure_ascii=False)
        assert len(view["unsupported"]) == 2
        assert track.confirm_http(http, card).status_code == 409
        assert track.confirm_http(http, card, manifestDigest="0" * 64).status_code == 409
        track.assert_no_submission(env)
        for reused in (False, True):
            response = track.confirm_http(http, card, manifestDigest=card["manifestDigest"])
            assert response.status_code == 200, response.text
            assert response.json()["reused"] is reused
            assert response.json()["privateContext"] == "not_sent"
        assert len(env.rows("SELECT * FROM wb_research_usage")) == 1
        delivery = env.research.claim_delivery()
        _, payload, _ = env.research.prepare_delivery(delivery["job_id"], delivery["lease_token"])
        assert payload["query"] == track.QUERY
        assert not any(
            v in json.dumps(payload, ensure_ascii=False)
            for v in ["作者原文", "笔记正文", card["manifestDigest"], fact["evidenceId"]]
        )
        with env.kb.transaction(OWNER) as db:
            db.execute("DELETE FROM agent_messages")
        stale = http.get(track.call_url(card)).json()
        assert stale["rebuildRequired"] and "confirmationHash" not in stale
        assert (
            track.confirm_http(http, card, manifestDigest=card["manifestDigest"]).status_code == 409
        )
        assert len(env.rows("SELECT * FROM wb_research_usage")) == 1


def test_explicit_selection_and_scope(env):
    with env.client() as http:
        fact, entry = original(env), note(env)
        for invalid in [
            fact | {"confirmAuthor": False},
            fact | {"text": "client"},
            fact | {"pinnedRevision": "old"},
            original(env, role="assistant"),
            original(env, session=env.new_session(study_id=env.study["id"])),
            note(env, env.new_study()["id"]),
            entry | {"expectedUse": "public_lookup"},
        ]:
            assert create(env, http, invalid).status_code in {404, 409, 422}
        assert create(env, http, entry, mode="local_skill").status_code == 422
        assert create(env, http, fact, fact).status_code == 422
        a = create(env, http, fact, entry | {"selected": False}).json()
        b = create(env, http, fact | {"selected": False, "confirmAuthor": False}, entry).json()
        assert a["manifest"]["digest"] != b["manifest"]["digest"]
        for view in (a, b):
            assert len(view["unsupported"]) == 1
            assert len([r for r in view["receipts"] if r["reason"] == "user_excluded"]) == 1
            excluded = next(m for m in view["manifest"]["materials"] if not m["selected"])
            assert "textDigest" not in excluded
        track.assert_no_submission(env)


def test_byte_limits(env):
    with env.client() as http:
        assert create(env, http, original(env, "甲" * 4001)).status_code == 422
        a, b = original(env, "甲" * 4000), original(env, "乙" * 4000)
        assert create(env, http, a, b).status_code == 201
        assert create(env, http, a, b, original(env, "x")).status_code == 422
        assert create(env, http, *(original(env, str(i)) for i in range(17))).status_code == 422


def test_revocation_between_validation_and_reservation(env, monkeypatch):
    with env.client() as http:
        card, _ = bind(env, http, note(env))
        enqueue = track.ResearchStore.enqueue

        def revoke(*args, **kwargs):
            with env.kb.transaction(OWNER) as db:
                db.execute("UPDATE highlight_notes SET deleted_at=1")
            return enqueue(*args, **kwargs)

        monkeypatch.setattr(track.ResearchStore, "enqueue", revoke)
        response = track.confirm_http(http, card, manifestDigest=card["manifestDigest"])
        assert response.status_code == 409, response.text
        track.assert_no_submission(env)


def file_pin(e, http, version, text):
    identity, loc, node = [str(uuid4()) for _ in range(3)]
    key = "local_file:" + identity
    e.kb.upsert_kb_source(
        OWNER, identity, source_key=key, source_type="local_file", source_version=version
    )
    with e.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO local_files VALUES(?,'same.pdf','pdf',10,?,'ready','complete',?,NULL,?,?,NULL)",
            (identity, sha("file" + text), version, e.now(), e.now()),
        )
        db.execute(
            "INSERT INTO local_file_versions VALUES(?,?,?)",
            (identity, version, json.dumps(dict(totalPages=1, usablePages=[1], missing=[]))),
        )
        db.execute("INSERT INTO local_file_pages VALUES(?,?,1,'{}')", (identity, version))
        db.execute(
            "INSERT INTO local_file_bindings VALUES(?,?,'study',?,?)",
            (str(uuid4()), identity, e.study["id"], e.now()),
        )
        db.execute(
            "INSERT INTO local_file_locations VALUES(?,?,?,?,0,'{}','native',0,1,0)",
            (loc, identity, version, node),
        )
        db.execute(
            "INSERT INTO kb_nodes(node_id,source_id,level,kind,retention_class,body,created_at,updated_at) VALUES(?,?,3,'local_file_segment','source_excerpt',?,?,?)",
            (node, key, text, e.now(), e.now()),
        )
    response = http.post(
        "/api/agent/projects/" + e.study["id"] + "/evidence",
        json=dict(
            sourceKey=key,
            pinnedRevision=version,
            locator=dict(page=1, locationId=loc, parseVersion=version, section=None),
        ),
    )
    assert response.status_code == 201, response.text
    return dict(
        evidenceId=response.json()["id"], pinnedRevision=version, expectedUse="private_context"
    )


@pytest.mark.parametrize(
    "change", ["page", "body", "grant", "version", "setting", "note", "message"]
)
def test_same_filename_mixed_scope_rechecked(env, change):
    with env.client() as http:
        a, b = file_pin(env, http, "v1", "first"), file_pin(env, http, "v2", "second")
        fact, entry = original(env), note(env)
        card, view = bind(env, http, a, b, entry, fact)
        materials = {m["evidenceId"]: m for m in view["manifest"]["materials"]}
        assert len(view["unsupported"]) == len(materials) == 4
        for item, text in [(a, "first"), (b, "second")]:
            row = materials[item["evidenceId"]]
            assert row["kind"] == "file" and row["textDigest"] == sha(text)
            assert row["locator"]["parseVersion"] == item["pinnedRevision"]
        if change == "setting":
            env.control.upsert_project_settings(OWNER, env.study["id"], use_notes=False)
        else:
            with env.kb.transaction(OWNER) as db:
                db.execute(
                    {
                        "page": "DELETE FROM local_file_pages WHERE parse_version='v1'",
                        "body": "UPDATE kb_nodes SET body='mutated' WHERE body='second'",
                        "grant": "DELETE FROM local_file_bindings",
                        "version": "UPDATE local_files SET parse_version='v3'",
                        "note": "UPDATE highlight_notes SET version=2",
                        "message": "UPDATE agent_messages SET body='changed'",
                    }[change]
                )
        stale = http.get(track.cards_url(env)).json()["cards"][0]
        assert stale["rebuildRequired"]
        assert (
            track.confirm_http(http, card, manifestDigest=card["manifestDigest"]).status_code == 409
        )
        track.assert_no_submission(env)


def test_reselect_and_idempotent_draft(env):
    with env.client() as http:
        a, b = file_pin(env, http, "v1", "first"), file_pin(env, http, "v2", "second")
        old, view = bind(env, http, a, b | dict(selected=False))
        repeat = dict(callId=old["callId"], manifestId=view["id"], manifestRevision=1)
        assert (
            track.create_http_draft(env, http, **repeat)["confirmationHash"]
            == old["confirmationHash"]
        )
        card, new = bind(env, http, b, a | dict(selected=False))
        assert len(new["unsupported"]) == 1
        assert new["manifest"]["digest"] != view["manifest"]["digest"]
        assert (
            track.confirm_http(http, old, manifestDigest=old["manifestDigest"]).status_code == 409
        )
        assert (
            track.confirm_http(http, card, manifestDigest=old["manifestDigest"]).status_code == 409
        )
        for patch in [
            {"manifestRevision": True},
            {"manifestId": None},
            {"manifestRevision": 2},
            {"days": 7},
            {"query": "another query"},
            {"callId": old["callId"]},
        ]:
            resp = http.post(
                track.draft_url(env),
                json=dict(
                    projectId=env.study["id"],
                    query=track.QUERY,
                    manifestId=new["id"],
                    manifestRevision=1,
                )
                | patch,
            )
            assert resp.status_code in {409, 422}, resp.text
        track.assert_no_submission(env)
        assert (
            track.confirm_http(http, card, manifestDigest=card["manifestDigest"]).status_code == 200
        )
        assert (
            track.create_http_draft(
                env, http, callId=card["callId"], manifestId=new["id"], manifestRevision=1
            )["status"]
            == "confirmed"
        )
        assert len(env.rows("SELECT * FROM wb_research_usage")) == 1


@pytest.mark.parametrize("fmt", ["pdf", "md"])
def test_real_parser_exact_first_location(env, fmt):
    line = "Original measurement 26 ms under fixed load with 32 concurrent users."
    if fmt == "md":
        raw = line + "\n\nExcluded paragraph."
    else:
        with pymupdf.open() as doc:
            for text in (
                line,
                "Excluded page. Another measurement 55 ms with 64 concurrent users.",
            ):
                doc.new_page().insert_text((60, 110), text)
            raw = doc.tobytes()
    with env.client() as http:
        file = files.ready(
            (http, env.local, files.LocalFileWorker(env.local), None, env.session),
            filename="original." + fmt,
            text=raw,
            target=dict(studyId=env.study["id"]),
        )
        location = env.private_rows(
            "SELECT location_id,page_number,body AS text FROM local_file_locations JOIN kb_nodes USING(node_id) WHERE file_id=? ORDER BY ordinal",
            (file["fileId"],),
        )[0]
        assert line in location["text"] and "Excluded" not in location["text"]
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
        card, view = bind(
            env,
            http,
            dict(
                evidenceId=pin.json()["id"],
                pinnedRevision=file["parseVersion"],
                expectedUse="private_context",
            ),
        )
        assert view["manifest"]["materials"][0]["textDigest"] == sha(location["text"])
        assert line not in json.dumps([view, card])
        assert (
            track.confirm_http(http, card, manifestDigest=card["manifestDigest"]).status_code == 200
        )


def test_simultaneous_replays_share_one_reservation(env):
    with env.client() as http:
        card, _ = bind(env, http, original(env))

        def submit(_):
            result = track.confirm_http(http, card, manifestDigest=card["manifestDigest"])
            assert result.status_code == 200, result.text
            return result.json()

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(submit, range(4)))
        assert len({r["jobId"] for r in results}) == 1
        assert sum(not r["reused"] for r in results) == 1
        assert env.research.usage(OWNER)["charged"] == 1


@pytest.mark.parametrize("change", ["request", "receipt", "tombstone"])
def test_missing_proof_or_fabricated_receipt_is_not_reusable(env, change):
    with env.client() as http:
        fact = original(env)
        card, view = bind(env, http, fact)
        with env.kb.transaction(OWNER) as db:
            if change == "request":
                db.execute("DELETE FROM agent_tool_calls WHERE tool_name='_runtime'")
            elif change == "tombstone":
                db.execute(
                    "INSERT INTO kb_tombstones VALUES('message',?,1,1,?)",
                    (fact["evidenceId"], env.now()),
                )
            else:
                db.execute(
                    "UPDATE agent_material_manifests SET body_json=json_set(body_json,'$.receipts[0].status','consumed')"
                )
        assert (
            track.confirm_http(http, card, manifestDigest=card["manifestDigest"]).status_code == 409
        )
        revoked = http.get("/api/agent/material-manifests/" + view["id"]).json()
        assert revoked["state"] == "revoked" and revoked["receipts"][0]["status"] == "not_sent"
        track.assert_no_submission(env)
