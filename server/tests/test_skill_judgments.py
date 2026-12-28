"""Offline project judgment selection, dispatch and privacy through real HTTP routes."""

import json

import pytest
import test_dossier_inheritance as dossier
import test_library_preview as lib
import test_material_manifest as mm
import test_project_evidence as pins
import test_project_judgments as cards
import test_skill_workflow as wf

env, evidence, manifests, runs, no_network = (
    wf.env,
    wf.evidence,
    wf.manifests,
    wf.runs,
    wf.no_network,
)
judgments, paper, enabled, go = cards.judgments, lib.paper, dossier.enabled, dossier.go


def refs(card):
    return [dict(judgmentId=card["id"], revision=card["revision"])]


def artifact(runs, run, **kwargs):
    return pins.call(
        runs,
        "GET",
        f"/api/agent/skill-runs/{run['id']}/artifacts/{run['artifacts'][0]['id']}",
        **kwargs,
    )


@pytest.mark.parametrize("skill", list(wf.WORKFLOWS))
def test_explicit_selection_in_real_packet_no_implicit_materials_or_writes(
    runs, judgments, paper, enabled, go, skill
):
    card, pin = cards.create(judgments)
    dossier.mock(go)
    preview = lib.post(runs, [paper], judgmentRefs=refs(card))
    assert preview.status_code == 201, preview.text
    data = preview.json()
    assert data["view"]["manifest"]["judgmentRefs"] == refs(card)
    assert card["claim"] not in preview.text
    assert lib.post(runs, [paper]).status_code == 409
    response = lib.confirm(runs, data, skillKey=skill, workflowVersion="research-v2")
    assert response.status_code == 202, response.text
    run = wf.get(runs, response.json()).json()
    assert run["state"] == "completed", run
    assert run["judgmentRefs"] == refs(card) and not run["judgmentsNeedReview"]
    assert go.payloads and go.model_calls == 0
    for request in go.payloads:
        payload = json.loads(request["messages"][1]["content"])
        (selected,) = payload["projectJudgments"]
        for key in (
            "id",
            "revision",
            "claim",
            "conditions",
            "epistemicStatus",
            "counterEvidenceIds",
        ):
            assert selected[key] == card[key]
        assert pin["sourceKey"] not in str(payload["authorizedExcerpts"])
    result = artifact(runs, run).json()
    assert result["judgmentIds"] == [card["id"]] and result["judgmentRefs"] == refs(card)
    assert pin["id"] not in result["evidenceIds"]
    assert cards.call(judgments).json()["items"] == [card]
    assert artifact(runs, run, owner=wf.OTHER).status_code in (403, 404)
    go.payloads.clear()
    plain = dossier.start(runs, paper, key="plain", skill=skill)
    assert plain["judgmentRefs"] == []
    assert go.payloads and "projectJudgments" not in str(go.payloads)
    assert "前次推断" not in go.payloads[0]["messages"][1]["content"]


def test_scope_digest_and_invalid_selections(runs, judgments, env):
    card, _ = cards.create(judgments)
    plain = mm.draft(runs, items=[], mode="local_skill")
    chosen = mm.draft(runs, items=[], mode="local_skill", judgmentRefs=refs(card))
    assert plain["manifest"]["digest"] != chosen["manifest"]["digest"]
    mm.assert_conflict(lambda: mm.gate(runs, chosen, digest=plain["manifest"]["digest"]))
    project = pins.second_project(env)
    pin = pins.pin(
        judgments, project, locator=pins.LOCATOR | {"page": 1}, conditions=cards.CONDITIONS
    )
    foreign = cards.call(judgments, "POST", cards.endpoint(env, project), json=cards.body(pin))
    assert foreign.status_code == 201
    for selected in (
        refs(foreign.json()),
        refs(card) * 2,
        refs(card | {"revision": True}),
        refs(card | {"revision": 2}),
        [refs(card)[0] | {"claim": "spoof"}],
    ):
        response = mm.create(runs, items=[], mode="local_skill", judgmentRefs=selected)
        assert response.status_code in (404, 409, 422), response.text
        assert card["claim"] not in response.text
    assert mm.create(runs, items=[], judgmentRefs=refs(card)).status_code == 422


def test_revisions_keep_trace_block_dispatch_and_erase_every_version(runs, judgments, env):
    card, pin = cards.create(judgments)
    view = wf.manifest(runs, judgmentRefs=refs(card))
    old, _ = wf.create(runs, view=view)
    old, fake = wf.execute(runs, old)
    assert fake.inputs[0].judgments[0]["claim"] == card["claim"]
    runs.runner.executor = None
    waiting, _ = wf.create(runs, view=view)
    revised = cards.revise(judgments, card, pin, claim="narrower").json()
    assert revised["revision"] == 2
    stopped, fake = wf.execute(runs, waiting)
    assert not fake.inputs and stopped["errorCode"] == "judgment_changed"
    assert wf.get(runs, old).json()["judgmentsNeedReview"]
    historic = artifact(runs, old).json()
    assert historic["judgmentRefs"] == refs(card)
    assert "复核" in str(historic["readLimitations"])
    assert mm.read(runs, view).json()["invalidationReason"] == "judgment_changed"
    assert mm.create(runs, items=[], mode="local_skill", judgmentRefs=refs(card)).status_code == 409
    runs.runner.executor = None
    latest, _ = wf.create(runs, view=wf.manifest(runs, judgmentRefs=refs(revised)))
    latest, fake = wf.execute(runs, latest)
    assert fake.inputs[0].judgments[0]["claim"] == "narrower"
    retracted = cards.revise(judgments, revised, pin, lifecycle="retracted").json()
    assert (
        mm.create(runs, items=[], mode="local_skill", judgmentRefs=refs(retracted)).status_code
        == 409
    )
    assert (
        cards.call(judgments, "DELETE", cards.endpoint(env) + "/" + card["id"]).status_code == 204
    )
    for run in (old, latest):
        assert wf.get(runs, run).json()["sourceRedacted"]
        assert artifact(runs, run).json()["markdown"] == ""
    with env.kb.connection(wf.OWNER) as db:
        for table in ("agent_material_manifests", "agent_skill_artifacts"):
            assert all(card["id"] not in r[0] for r in db.execute(f"SELECT body_json FROM {table}"))


def test_judgment_only_source_unlink_and_privacy_replay(runs, judgments, env):
    fid, source = pins.local_source(env)
    pin = pins.pin(judgments, **source)
    card, _ = cards.create(judgments, pin)
    run, _ = wf.create(runs, view=wf.manifest(runs, judgmentRefs=refs(card)))
    run, _ = wf.execute(runs, run)
    assert artifact(runs, run).json()["markdown"]
    assert (
        pins.call(
            runs, "DELETE", pins.endpoint(env) + "/" + pin["id"], headers={"If-Match": "1"}
        ).status_code
        == 204
    )
    assert wf.get(runs, run).json()["judgmentsNeedReview"]
    assert mm.create(runs, items=[], mode="local_skill", judgmentRefs=refs(card)).status_code == 409
    env.kb._record_revocation(wf.OWNER, "local_file", fid)
    assert wf.get(runs, run).json()["sourceRedacted"]
    assert "offline artifact body" not in artifact(runs, run).text


def test_revision_between_prompt_and_admission_sends_nothing(
    runs, judgments, paper, enabled, go, monkeypatch
):
    card, pin = cards.create(judgments)
    preview = lib.post(runs, [paper], judgmentRefs=refs(card)).json()
    admit = runs.runs.admit_model_request
    attempts = []

    def change(*args):
        attempts.append(args[-1])
        assert cards.revise(judgments, card, pin, claim="changed").status_code == 200
        return admit(*args)

    monkeypatch.setattr(runs.runs, "admit_model_request", change)
    response = lib.confirm(runs, preview, workflowVersion="research-v2")
    run = wf.get(runs, response.json()).json()
    assert attempts and not go.calls and not run["artifacts"]
    assert run["judgmentsNeedReview"] and run["state"] != "completed"


def test_v2_deletion_purges_dossier_and_artifact(runs, judgments, paper, enabled, go, env):
    card, _ = cards.create(judgments)
    dossier.mock(go)
    preview = lib.post(runs, [paper], judgmentRefs=refs(card)).json()
    response = lib.confirm(runs, preview, workflowVersion="research-v2")
    run = wf.get(runs, response.json()).json()
    assert run["state"] == "completed"
    assert pins.call(runs, "GET", dossier.url(run)).json()["judgmentRefs"] == refs(card)
    assert (
        cards.call(judgments, "DELETE", cards.endpoint(env) + "/" + card["id"]).status_code == 204
    )
    assert artifact(runs, run).status_code == 409
    assert pins.call(runs, "GET", dossier.url(run)).status_code == 404
    with env.kb.connection(wf.OWNER) as db:
        for table in ("research_stage_record", "research_dossier", "agent_skill_artifacts"):
            assert not db.execute(f"SELECT 1 FROM {table} WHERE run_id=?", (run["id"],)).fetchone()


def test_confirmation_rechecks_revision_before_creating_run(runs, judgments, paper, enabled, go):
    card, pin = cards.create(judgments)
    preview = lib.post(runs, [paper], judgmentRefs=refs(card)).json()
    assert cards.revise(judgments, card, pin, claim="New scope").status_code == 200
    denied = lib.confirm(runs, preview, workflowVersion="research-v2")
    assert denied.status_code == 409 and denied.json()["detail"]["code"] == "judgment_changed"
    assert not go.calls
    with runs.env.kb.connection(wf.OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_skill_runs").fetchone()


def test_historical_export_warns_and_followup_cannot_reuse_stale_claim(
    runs, judgments, paper, enabled, go
):
    card, pin = cards.create(judgments)
    dossier.mock(go)
    preview = lib.post(runs, [paper], judgmentRefs=refs(card)).json()
    response = lib.confirm(runs, preview, workflowVersion="research-v2")
    run = wf.get(runs, response.json()).json()
    aid = run["artifacts"][-1]
    assert cards.revise(judgments, card, pin, claim="New scope").status_code == 200
    url = f"/api/agent/sessions/{run['sessionId']}/research-turns"
    item = pins.call(runs, "GET", url).json()["items"][0]
    assert item["judgmentsNeedReview"] and item["judgmentRefs"] == refs(card)
    assert item["nextAction"] is None
    path = f"/api/agent/skill-runs/{run['id']}/artifacts/{aid['id']}/export?revision={aid['revision']}&format=md"
    assert "仅供追溯" in pins.call(runs, "GET", path).text
    go.calls.clear()
    denied = pins.call(
        runs,
        "POST",
        url,
        json=dict(
            ref=dict(runId=run["id"], artifactId=aid["id"], revision=aid["revision"], blockId="b1"),
            query="调整实验条件",
            requestKey="revision",
            expectedRevision=aid["revision"],
            intent="revise",
        ),
    )
    assert denied.status_code == 409 and denied.json()["detail"]["code"] == "judgment_changed"
    assert not go.calls


def test_artifact_binding_mismatch_fails_closed(runs, judgments, env):
    card, _ = cards.create(judgments)
    run, _ = wf.create(runs, view=wf.manifest(runs, judgmentRefs=refs(card)))
    run, _ = wf.execute(runs, run)
    with env.kb.transaction(wf.OWNER) as db:
        db.execute(
            "UPDATE agent_skill_artifacts SET body_json=json_set(body_json,'$.judgmentRefs[0].revision',99)"
        )
    assert artifact(runs, run).json()["markdown"] == ""
    assert wf.get(runs, run).json()["sourceRedacted"]
