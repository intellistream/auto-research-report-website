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


def test_preview_legacy_empty_and_changed_selection_replay(runs, judgments, paper, enabled):
    card, _ = cards.create(judgments)
    original = lib.post(runs, [paper]).json()
    assert lib.post(runs, [paper], judgmentRefs=[]).json() == original
    assert lib.post(runs, [paper], judgmentRefs=refs(card)).status_code == 409
    chosen = lib.post(runs, [paper], judgmentRefs=refs(card), requestKey="chosen")
    assert chosen.status_code == 201
    assert (
        lib.post(runs, [paper], judgmentRefs=refs(card), requestKey="chosen").json()
        == chosen.json()
    )
    assert lib.post(runs, [paper], judgmentRefs=[], requestKey="chosen").status_code == 409


@pytest.fixture
def selected_turn(runs, judgments, paper, enabled, go):
    card, pin = cards.create(judgments)
    dossier.mock(go)
    data = lib.post(runs, [paper], judgmentRefs=refs(card)).json()
    parent = wf.get(runs, lib.confirm(runs, data, workflowVersion="research-v2").json()).json()
    aid = parent["artifacts"][-1]
    url = f"/api/agent/sessions/{parent['sessionId']}/research-turns"
    item = pins.call(runs, "GET", url).json()["items"][0]
    assert item["scopeDigest"] == data["scopeDigest"]
    body = dict(
        ref=dict(runId=parent["id"], artifactId=aid["id"], revision=aid["revision"], blockId="b1"),
        query="调整实验条件",
        requestKey="new",
        expectedRevision=aid["revision"],
        intent="revise",
        judgmentRefs=item["judgmentRefs"],
        expectedDigest=item["scopeDigest"],
    )
    go.payloads.clear()
    return card, pin, parent, url, body


@pytest.mark.parametrize("intent", ["ask", "challenge", "revise", "append_ablation"])
def test_turn_requires_exact_selection_and_isolates_receipts(runs, selected_turn, go, intent):
    card, _, parent, url, body = selected_turn
    body["intent"] = intent
    bare = {k: v for k, v in body.items() if k not in {"judgmentRefs", "expectedDigest"}}
    for invalid in (
        bare,
        body | dict(judgmentRefs=[]),
        body | dict(expectedDigest=None),
        body | dict(expectedDigest="0" * 64),
        body | dict(judgmentRefs=refs(card | {"revision": 2})),
    ):
        denied = pins.call(runs, "POST", url, json=invalid)
        assert (
            denied.status_code == 409
            and denied.json()["detail"]["code"] == "judgment_confirmation_required"
        )
    assert not go.payloads and len(pins.call(runs, "GET", url).json()["items"]) == 1
    initial = pins.call(runs, "POST", url, json=body).json()
    assert initial["state"] == "queued"
    assert all(r["status"] == "not_sent" and not r["consumedDigest"] for r in initial["receipts"])
    result = wf.get(runs, initial).json()
    assert result["state"] == "completed", result
    assert result["receipts"][0]["status"] == "consumed"
    assert pins.call(runs, "POST", url, json=body).json()["id"] == result["id"]
    assert len(go.payloads) == 1 and go.model_calls == 0
    assert (
        json.loads(go.payloads[0]["messages"][1]["content"])["projectJudgments"][0]["claim"]
        == card["claim"]
    )
    assert wf.get(runs, parent).json()["receipts"] == parent["receipts"]


@pytest.mark.parametrize("when", ["admission", "save", "revoke", "source"])
def test_turn_drift_preserves_actual_charge_without_replay(
    runs, judgments, selected_turn, go, monkeypatch, when, env, paper
):
    card, pin, parent, url, body = selected_turn
    name = "admit_model_request" if when == "admission" else "finish_stage"
    original = getattr(runs.runs, name)
    before = len(dossier.nature.calls(runs))

    def change(*args):
        if when == "admission":
            result = original(*args)
        if when == "source":
            env.kb._record_revocation(wf.OWNER, "local_file", paper["fileId"])
        elif when == "revoke":
            assert (
                cards.call(judgments, "DELETE", cards.endpoint(env) + "/" + card["id"]).status_code
                == 204
            )
        else:
            assert cards.revise(judgments, card, pin, claim="New scope").status_code == 200
        return result if when == "admission" else original(*args)

    monkeypatch.setattr(runs.runs, name, change)
    initial = pins.call(runs, "POST", url, json=body).json()
    result = wf.get(runs, initial).json()
    assert not result["artifacts"] and result["state"] in ("failed", "revoked", "partial"), result
    assert (
        result["sourceRedacted"] if when in ("revoke", "source") else result["judgmentsNeedReview"]
    )
    if when == "save":
        assert result["errorCode"] == "judgment_changed" and result["nextStage"] is None
    assert pins.call(runs, "POST", url, json=body).status_code == 409
    rid = initial["id"]
    # A parent artifact ID cannot make a failed child exportable.
    aid = body["ref"]["artifactId"]
    export = f"/api/agent/skill-runs/{rid}/artifacts/{aid}/export?revision={body['expectedRevision']}&format=md"
    assert pins.call(runs, "GET", export).status_code in (404, 409)
    for path, rev in (
        (f"research-turns/{rid}/accept", body["expectedRevision"]),
        (f"skill-runs/{rid}/resume", result["revision"]),
    ):
        assert (
            pins.call(
                runs,
                "POST",
                "/api/agent/" + path,
                json=dict(requestKey="retry", expectedRevision=rev),
            ).status_code
            == 409
        )
    assert len(go.payloads) == int(when != "admission")
    assert len(dossier.nature.calls(runs)) == before + 1
    (attempt,) = [r for r in dossier.nature.attempts(runs) if r["run_id"] == rid]
    if when == "admission":
        assert attempt["billing_state"] == "none" and attempt["cost_units"] == 0
        assert result["receipts"][0]["status"] == "not_sent"
    else:
        assert (
            attempt["billing_state"] == "settled" and attempt["cost_units"] == dossier.nature.COST
        )
    assert go.model_calls == 0


def test_single_v2_parent_keeps_consumption_off_shared_manifest(runs, selected_turn):
    _, _, parent, _, _ = selected_turn
    assert parent["receipts"][0]["status"] == "consumed"
    view = mm.read(runs, {"id": parent["manifestId"]}).json()
    assert view["receipts"] == view["manifest"]["receipts"]
    assert all(r["status"] == "not_sent" and not r["consumedDigest"] for r in view["receipts"])


def test_parallel_siblings_cancel_and_legacy_receipts(runs, selected_turn, go, env):
    import asyncio
    from concurrent.futures import ThreadPoolExecutor

    _, _, parent, url, body = selected_turn
    executor, runs.runner.executor = runs.runner.executor, None

    def queue(key):
        return pins.call(
            runs, "POST", url, json=body | dict(requestKey=key, query="对照 " + key)
        ).json()

    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(queue, ["first", "second"])
    assert first["id"] != second["id"]
    assert all(r["receipts"][0]["status"] == "not_sent" for r in (first, second))
    runs.runner.executor = executor
    asyncio.run(runs.runner.execute(runs.actor, first["id"]))
    sent = wf.get(runs, first).json()
    assert sent["receipts"][0]["status"] == "consumed"
    with env.kb.transaction(wf.OWNER) as db:
        # A previously deployed writer may have persisted a sibling's status.
        db.execute(
            "UPDATE agent_material_manifests SET body_json=json_set(body_json,'$.receipts',json(?)) WHERE manifest_id=?",
            (json.dumps(sent["receipts"]), parent["manifestId"]),
        )
    cancelled = pins.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{second['id']}/cancel",
        json=dict(expectedRevision=second["revision"]),
    ).json()
    assert cancelled["state"] == "cancelled" and cancelled["receipts"][0]["status"] == "not_sent"
    assert wf.get(runs, parent).json()["receipts"] == parent["receipts"]
    assert wf.get(runs, first).json()["receipts"] == sent["receipts"]
    assert len(go.payloads) == 1


def test_unconfirmed_delivery_does_not_claim_consumption(runs, selected_turn, go):
    import httpx

    _, _, parent, url, body = selected_turn

    def interrupted(key):
        raise httpx.ReadTimeout("offline")

    go.failure = interrupted
    initial = pins.call(runs, "POST", url, json=body).json()
    result = wf.get(runs, initial).json()
    (receipt,) = result["receipts"]
    assert receipt["status"] == "failed" and receipt["reason"] == "delivery_unconfirmed"
    assert not receipt["consumedDigest"] and not receipt["consumerStage"]
    assert pins.call(runs, "POST", url, json=body).json()["id"] == initial["id"]
    recovered = pins.call(runs, "POST", url, json=body | dict(requestKey="other-tab"))
    assert recovered.status_code == 409 and recovered.json()["detail"]["runId"] == initial["id"]
    assert wf.get(runs, parent).json()["receipts"] == parent["receipts"]
    assert len(go.payloads) == 1 and not go.model_calls


def test_cross_tab_recovery_and_explicit_repeat(runs, selected_turn, go, judgments, env):
    from concurrent.futures import ThreadPoolExecutor

    card, pin, _, url, body = selected_turn

    def race(after=""):
        def submit(key):
            path = url + ("?after=" + after if after else "")
            return pins.call(runs, "POST", path, json=body | dict(requestKey=key + after))

        with ThreadPoolExecutor(2) as pool:
            win, match = sorted(pool.map(submit, ["A", "B"]), key=lambda r: r.status_code)
        assert win.status_code == 202 and match.status_code == 409, (win.text, match.text)
        rid = win.json()["id"]
        assert match.json()["detail"]["code"] == "matching_turn"
        assert match.json()["detail"]["runId"] == rid
        assert body["query"] not in match.text and body["expectedDigest"] not in match.text
        return rid

    first = race()
    assert len(go.payloads) == 1
    for owner in [pins.OTHER, pins.ADMIN]:
        assert pins.call(runs, "POST", url, owner=owner, json=body).status_code == 404
    project = pins.second_project(env)
    other = env.kb.create_session(wf.OWNER, study_id=project)
    wrong = pins.call(runs, "POST", f"/api/agent/sessions/{other}/research-turns", json=body)
    assert wrong.status_code == 404 and first not in wrong.text
    changed = body | dict(query="另一组对照")
    assert pins.call(runs, "POST", url + "?after=" + first, json=changed).status_code == 409
    assert len(go.payloads) == 1
    second = race(first)
    assert first != second and len(go.payloads) == 2
    stale = pins.call(runs, "POST", url + "?after=" + first, json=body)
    assert stale.json()["detail"]["runId"] == second
    assert cards.revise(judgments, card, pin, claim="已改版").status_code == 200
    denied = pins.call(runs, "POST", url, json=body)
    assert denied.status_code == 409 and second not in denied.text
    assert len(go.payloads) == 2


def test_recovery_after_judgment_deletion_hides_original(runs, selected_turn, judgments, env, go):
    card, _, _, url, body = selected_turn
    original = pins.call(runs, "POST", url, json=body).json()["id"]
    path = cards.endpoint(env) + "/" + card["id"]
    assert cards.call(judgments, "DELETE", path).status_code == 204
    retry = pins.call(runs, "POST", url, json=body | dict(requestKey="new-tab"))
    assert retry.status_code in (404, 409) and original not in retry.text
    assert "matching_turn" not in retry.text and len(go.payloads) == 1


def _pre_upgrade_ready(card, evidence):
    """Explicit ready gate. Draft parsing stays permissive; nothing is invented.

    The service must supply evidence already resolved under the owner's current
    permissions. This pure check cannot authorize a source or read private files.
    """
    from research_workbench.research_contracts import JudgmentValidationError

    errors = []

    def required(field: str) -> None:
        errors.append(
            JudgmentValidationError(field=field, code="required", message="A value is required")
        )

    for field, value in card.route.model_dump().items():
        if not value.strip():
            required(f"route.{field}")
    if not card.claim.strip():
        required("claim")
    for field in ("baseline", "intervention", "metric", "decisionRule"):
        if card.experiment is None or not getattr(card.experiment, field).strip():
            required(f"experiment.{field}")
    if not any(
        item.id in card.supportingEvidenceIds
        and item.projectId == card.projectId
        and item.locator.is_resolvable()
        for item in evidence
    ):
        errors.append(
            JudgmentValidationError(
                field="supportingEvidenceIds",
                code="support_locator_required",
                message="Resolved supporting evidence with a source locator is required",
            )
        )
    return errors


def mixed_locators(judgments, side):
    good = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1}, conditions=cards.CONDITIONS)
    bad = pins.pin(judgments, conditions=cards.CONDITIONS)
    assert not any(bad["locator"].values())
    ids = [good["id"], bad["id"]] if side == "supportingEvidenceIds" else [bad["id"]]
    from research_workbench.project_judgments import store

    denied = cards.call(judgments, "POST", json=cards.body(good, **{side: ids}))
    assert denied.status_code == 422
    expected = (
        "support_locator_required"
        if side == "supportingEvidenceIds"
        else "counter_locator_required"
    )
    assert denied.json()["detail"]["errors"][0]["code"] == expected
    # Seed only the pre-upgrade record. All subsequent calls use today's validator.
    with pytest.MonkeyPatch.context() as seed:
        seed.setattr(store, "validate_ready_judgment", _pre_upgrade_ready)
        card, _ = cards.create(judgments, good, **{side: ids})
    assert card["lifecycle"] == "active" and card["readiness"] == "ready"
    assert not card["needsReview"] and not card["dependencyIssues"]
    return card, good


@pytest.mark.parametrize("side", ["supportingEvidenceIds", "counterEvidenceIds"])
@pytest.mark.parametrize("skill", list(wf.WORKFLOWS))
def test_mixed_locators_block_before_reservation(
    runs, judgments, paper, enabled, go, side, skill, monkeypatch, env
):
    card, good = mixed_locators(judgments, side)
    dossier.mock(go)
    with monkeypatch.context() as guard:
        guard.setattr(env.control.site_budget, "reserve", lambda *a, **k: pytest.fail("reserved"))
        denied = lib.post(runs, [paper], judgmentRefs=refs(card))
        assert denied.status_code == 409 and denied.json()["detail"]["code"] == "judgment_changed"
        assert cards.call(judgments).json()["items"] == [card]
        assert not go.payloads and not dossier.nature.calls(runs)
    # A corrected revision can be used without upgrading the original in place.
    fixed = cards.revise(judgments, card, good).json()
    assert fixed["revision"] == 2
    preview = lib.post(runs, [paper], judgmentRefs=refs(fixed), requestKey="corrected").json()
    result = lib.confirm(runs, preview, skillKey=skill, workflowVersion="research-v2")
    assert result.status_code == 202, result.text
    assert wf.get(runs, result.json()).json()["state"] == "completed"
    assert go.payloads and not go.model_calls


@pytest.mark.parametrize("status", ["refuted", "inconclusive"])
def test_located_counter_only_is_usable(runs, judgments, paper, enabled, go, status):
    pin = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1}, conditions=cards.CONDITIONS)
    # This checkout's old ready writer requires support. Its draft path accepts
    # the same counter-only relations without changing the shared write contract.
    card, _ = cards.create(
        judgments,
        pin,
        supportingEvidenceIds=[],
        counterEvidenceIds=[pin["id"]],
        epistemicStatus=status,
        readiness="draft",
    )
    dossier.mock(go)
    preview = lib.post(runs, [paper], judgmentRefs=refs(card)).json()
    result = lib.confirm(runs, preview, workflowVersion="research-v2")
    assert result.status_code == 202, result.text
    assert wf.get(runs, result.json()).json()["state"] == "completed"
    for request in go.payloads:
        (selected,) = json.loads(request["messages"][1]["content"])["projectJudgments"]
        assert selected["epistemicStatus"] == status and not selected["supportingEvidenceIds"]
        assert selected["counterEvidenceIds"] == [pin["id"]]


@pytest.mark.parametrize("phase", ["previewed", "queued", "completed"])
def test_legacy_mixed_locators_never_reenter_execution(
    runs, judgments, paper, enabled, go, monkeypatch, env, phase
):
    import asyncio

    from research_workbench.agent_skills import judgment_context

    card, _ = mixed_locators(judgments, "counterEvidenceIds")
    dossier.mock(go)
    # Seed pre-upgrade states through HTTP. Restore the gate before testing
    # confirmation, queued dispatch, historical reads and all four new turns.
    with monkeypatch.context() as legacy:
        legacy.setattr(judgment_context, "_located", lambda *_: True)
        preview = lib.post(runs, [paper], judgmentRefs=refs(card)).json()
        if phase == "queued":
            legacy.setattr(runs.runner, "executor", None)
        if phase != "previewed":
            run = lib.confirm(runs, preview, workflowVersion="research-v2").json()
            if phase == "completed":
                run = wf.get(runs, run).json()
                assert run["state"] == "completed"
    go.payloads.clear()
    before = len(dossier.nature.calls(runs))
    monkeypatch.setattr(env.control.site_budget, "reserve", lambda *a, **k: pytest.fail("reserved"))
    if phase == "previewed":
        rejected = lib.confirm(runs, preview, workflowVersion="research-v2")
        assert rejected.status_code == 409 and "judgment_changed" in rejected.text
    elif phase == "queued":
        asyncio.run(runs.runner.execute(runs.actor, run["id"]))
        blocked = wf.get(runs, run).json()
        assert blocked["judgmentsNeedReview"] and not blocked["artifacts"]
    else:
        assert wf.get(runs, run).json()["judgmentsNeedReview"]
        assert "仅供追溯" in artifact(runs, run).text
        url = f"/api/agent/sessions/{run['sessionId']}/research-turns"
        (item,) = pins.call(runs, "GET", url).json()["items"]
        assert item["judgmentsNeedReview"] and item["nextAction"] is None
        aid = run["artifacts"][-1]
        for intent in ["ask", "challenge", "revise", "append_ablation"]:
            body = dict(
                ref=dict(
                    runId=run["id"], artifactId=aid["id"], revision=aid["revision"], blockId="b1"
                ),
                query="验证边界",
                requestKey=intent,
                expectedRevision=aid["revision"],
                intent=intent,
                judgmentRefs=refs(card),
                expectedDigest=preview["scopeDigest"],
            )
            denied = pins.call(runs, "POST", url, json=body)
            assert denied.status_code == 409 and "judgment_changed" in denied.text
        assert cards.call(judgments).json()["items"] == [card]
        assert (
            cards.call(judgments, "DELETE", cards.endpoint(env) + "/" + card["id"]).status_code
            == 204
        )
        assert pins.call(runs, "GET", url).json()["items"] == []
    assert not go.payloads and len(dossier.nature.calls(runs)) == before


@pytest.mark.parametrize("status", ["hypothesis", "refuted", "inconclusive"])
def test_required_relation_missing(runs, judgments, paper, enabled, go, status):
    pin = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1}, conditions=cards.CONDITIONS)
    card, _ = cards.create(
        judgments,
        pin,
        readiness="draft",
        epistemicStatus=status,
        supportingEvidenceIds=[pin["id"]] if status == "refuted" else [],
        counterEvidenceIds=[pin["id"]] if status == "hypothesis" else [],
    )
    result = lib.post(runs, [paper], judgmentRefs=refs(card))
    assert result.status_code == 409 and "judgment_changed" in result.text
    assert not go.payloads
