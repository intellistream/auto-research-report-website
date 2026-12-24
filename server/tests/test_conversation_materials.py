"""Real HTTP, owner store and worker, no network or paid model."""

import json
from types import SimpleNamespace
from uuid import uuid4

import pytest
import test_fulltext_paragraph_answers as full
import test_local_files as h
import test_project_evidence as pins

env, files, no_network = h.env, h.files, h.no_network
project_evidence = pins.evidence


def pair(files, env):
    full.project_with_switches(files, env, True)
    target = dict(studyId=env.studies[h.OWNER])
    paragraphs = [f"附录段落 {i} 普通描述。" for i in range(40)]
    paragraphs[10] = "实验局限，仅在固定并发下测试。"
    paragraphs[25] = "性能结果：运行延迟从 120 降至 84 毫秒。"
    a = h.ready(files, target=target, text="\n\n".join(paragraphs), filename="A_论文.txt")
    b = h.ready(
        files,
        target=target,
        text="实验补充记录，预热时间是五分钟。SupplementMarker",
        filename="B_记录.txt",
    )
    return a, b


@pytest.mark.parametrize("loop", ["legacy", "unified"])
def test_selection_never_whitelists_and_citations_point_to_actual_supplement(
    files, env, monkeypatch, loop
):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", loop)
    a, b = pair(files, env)
    observed = []

    # Search can find A again. Check deduplication only after the actual
    # selected segments have been budgeted and the final request is encoded.
    file_ids = {
        row["resourceId"]: file["fileId"]
        for file in (a, b)
        for row in files[1].content(h.OWNER, file["fileId"], session_id=files[-1])["segments"]
    }

    def provider(request):
        packet = json.loads(json.loads(request.content)["messages"][-1]["content"])
        (registry,) = [
            state.answer_source_catalog
            for state in files[3].states.values()
            if getattr(state, "answer_source_catalog", None)
        ]
        selected = [
            dict(segment, fileId=file["fileId"])
            for file in full.inspect_wire_files(packet, files)
            for segment in file["segments"]
        ]
        others = [
            dict(hit, fileId=file_ids[registry[hit["citationSourceId"]]["resourceId"]])
            for group in packet["evidence"].get("sources", [])
            for hit in group.get("data", {}).get("hits", [])
            if hit.get("sourceType") == "local_file"
        ]
        observed.append((selected, others))
        hit = next((s for s in others if s["fileId"] == b["fileId"]), None)
        sources = [hit["citationSourceId"]] if hit else []
        return full.response(
            full.markdown_fixture(dict(paragraphs=[dict(text="离线回执", sources=sources)]))
        )

    client = full.model(files, provider)
    files[3].answer_generator.plan_query = None
    try:
        for query in ("“SupplementMarker”", "“预热”", "实验前每轮预热多久？"):
            ev, info, msgs = full.ask(files, [a], query)
            assert info["state"] == "completed", ev.text[-500:]
            selected, others = observed[-1]
            assert {s["fileId"] for s in selected} == {a["fileId"]}
            assert any(s["fileId"] == b["fileId"] for s in others), others
            assert not any(s["fileId"] == a["fileId"] for s in others)
            assert msgs[0]["citations"][0]["fileId"] == b["fileId"]
        ev, info, _ = full.ask(files, [a], "我上传的论文有什么优势？")
        assert info["state"] == "completed", ev.text[-500:]
        assert any("降至 84" in s["text"] for s in observed[-1][0])
        ev, info, _ = full.ask(files, [], "“延迟”")
        assert info["state"] == "completed", ev.text[-500:]
        assert any("降至 84" in s["text"] for s in observed[-1][1])
    finally:
        files[0].portal.call(client.aclose)


def reserve(files, message, **options):
    return files[0].post(
        f"/api/agent/sessions/{files[-1]}/turns",
        json=dict(
            message=message,
            tool="auto_retrieval",
            arguments=dict(query=message, automatic=True),
            **options,
        ),
        headers={"Idempotency-Key": str(uuid4())},
    )


def run(files, message, **options):
    created = reserve(files, message, **options)
    assert created.status_code == 201, created.text
    turn = created.json()
    ev = files[0].get(turn["eventsUrl"])
    info = files[0].get("/api/agent/turns/" + turn["turnId"]).json()
    assert info["state"] == "completed" and info["settlementState"] == "settled", ev.text[-700:]
    return info


@pytest.mark.parametrize("loop", ["legacy", "unified"])
def test_turn_restrictions_apply_to_actual_wire_and_history(files, env, monkeypatch, loop):
    from research_workbench.agent_runtime import answer_policy

    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", loop)
    a, b = pair(files, env)
    sent, inputs = [], []

    async def classify(context, query):
        scope = context.state.material_scope
        inputs.append((scope["origin"], [c["fileId"] for c in context.state.references], query))
        return answer_policy.AnswerPolicy(answer_policy.GROUNDED)

    monkeypatch.setattr(answer_policy, "classify", classify)

    def provider(request):
        messages = json.loads(request.content)["messages"]
        data = json.loads(messages[-1]["content"])
        docs = full.inspect_wire_files(data, files) if data["evidence"].get("selectedFiles") else []
        sent.append((json.dumps(messages, ensure_ascii=False), [d["fileId"] for d in docs]))
        return full.response(
            full.markdown_fixture(
                dict(paragraphs=[dict(text="FROM_PRIOR", sources=[full.first_source(data)])])
            )
        )

    client = full.model(files, provider)
    files[3].answer_generator.plan_query = None
    path = f"/api/agent/sessions/{files[-1]}/materials"
    both = [local_chip(a), local_chip(b)]
    try:
        patch = dict(studyId=env.studies[h.OWNER], add=both, remove=[])
        assert files[0].patch(path, json=patch).is_success
        run(files, "这篇论文有什么局限？", references=both)
        assert inputs[-1][0] == "explicit" and sent[-1][1] == [a["fileId"], b["fileId"]]
        run(files, "有什么优势呢？")
        assert inputs[-1][0] == "inherited" and "降至 84" in sent[-1][0]
        run(
            files,
            "只看 A，实验前预热多久？“SupplementMarker”",
            references=[both[0]],
            excludedFileIds=[b["fileId"]],
        )
        assert inputs[-1][1] == [a["fileId"]]
        assert sent[-1][1] == [a["fileId"]] and "FROM_PRIOR" not in sent[-1][0]
        assert "五分钟" not in sent[-1][0]
        run(files, "这次别用 A，查预热记录。", excludedFileIds=[a["fileId"]])
        assert sent[-1][1] == [b["fileId"]] and "附录段落" not in sent[-1][0]
        assert "FROM_PRIOR" not in sent[-1][0]
        run(files, "继续。", excludedFileIds=[b["fileId"]])
        assert sent[-1][1] == [a["fileId"]] and "SupplementMarker" not in sent[-1][0]
        assert len(files[0].get(path).json()["references"]) == 2
        run(files, "换选", references=[local_chip(b)])
        assert sent[-1][1] == [b["fileId"]]
        run(files, "“SupplementMarker”", references=[])
        assert inputs[-1][0] == "empty" and not sent[-1][1]
        assert (
            files[0]
            .patch(path, json=dict(patch, add=[], remove=[a["fileId"], b["fileId"]]))
            .is_success
        )
        assert not files[0].get(path).json()["references"]
        run(files, "“SupplementMarker”")
        assert not sent[-1][1]
        assert len(sent) == len(inputs) == 8
    finally:
        files[0].portal.call(client.aclose)


def test_invalid_selection_and_exclusion_are_rejected(files):
    a = h.ready(files)
    for options in (
        dict(references=[local_chip(a)], excludedFileIds=[a["fileId"]]),
        dict(selectionOrigin="inherited"),
        dict(references=[local_chip(a, page=42)]),
    ):
        assert not reserve(files, "test", **options).is_success, options


def test_page_focus_skips_history_and_preserves_source_denials():
    from research_workbench.agent_runtime.material_scope import restrict_plan, turn_scope

    state = SimpleNamespace(
        references=[dict(kind="local_file", fileId="a", page=5)], excluded_file_ids=()
    )
    state.material_scope = turn_scope(state, "explicit")
    plan = dict(
        sources=[
            dict(tool=s) for s in ("kb_decision_search", "public_daily_search", "note_lookup")
        ],
        excluded=["public_daily_search", "note_lookup"],
        warnings=[],
    )
    restrict_plan(state, plan)
    assert plan["sources"] == [dict(tool="kb_decision_search")]
    assert state.material_scope["skip_history"]


def test_compare_and_scope_commands_keep_separate_documents(files, env):
    a, b = pair(files, env)
    seen = []

    def answer(*, context, query, evidence):
        seen.append([doc["fileId"] for doc in evidence.data.get("selectedFiles", [])])
        return dict(text="已按范围读取", citations=[])

    files[3].answer_generator = answer
    for selected, text in (
        ([a, b], "请分别比较 A 和 B 的实验结果，有什么特别之处？"),
        ([a], "只看 A 和 B，比较实验条件。"),
        ([a], "把上面压缩成一句话"),
        ([a], "今天社区动态"),
        ([], "只看 A 和 B，分别说明实验条件。"),
    ):
        ev, info, _ = full.ask(files, selected, text)
        assert info["state"] == "completed", ev.text[-500:]
        assert seen[-1] == [item["fileId"] for item in selected], text


def test_exact_location_survives_reopen_separately_from_retrieved_siblings(files, env):
    a, b = pair(files, env)
    c, service, _, runtime, sid = files
    segment = service.content(h.OWNER, a["fileId"], session_id=sid)["segments"][10]
    chip = dict(
        id="pin",
        kind="local_file",
        label="选段",
        fileId=a["fileId"],
        parseVersion=a["parseVersion"],
        locationId=segment["locationId"],
    )
    path = f"/api/agent/sessions/{sid}/materials"
    response = c.patch(path, json=dict(studyId=env.studies[h.OWNER], add=[chip], remove=[]))
    assert response.status_code == 200, response.text
    refs = c.get(path).json()["references"]
    assert refs[0]["locationId"] == segment["locationId"]
    seen = []

    def provider(request):
        data = json.loads(json.loads(request.content)["messages"][-1]["content"])
        (doc,) = full.inspect_wire_files(data, files)
        (chosen,) = doc["segments"]
        assert chosen["resourceId"] == segment["resourceId"] and "84 毫秒" not in chosen["text"]
        seen.append(data["evidence"]["sources"])
        return full.response(
            full.markdown_fixture(
                dict(paragraphs=[dict(text="已定位", sources=[chosen["citationSourceId"]])])
            )
        )

    client = full.model(files, provider)
    runtime.answer_generator.plan_query = None
    try:
        ev, info, _ = full.ask(files, [], "实验延迟“降至”多少？", refs)
        assert info["state"] == "completed", ev.text[-600:]
    finally:
        c.portal.call(client.aclose)
    (supplements,) = seen
    assert "84 毫秒" in json.dumps(supplements, ensure_ascii=False)
    sibling = service.content(h.OWNER, a["fileId"], session_id=sid)["segments"][25]
    saved = c.get("/api/agent/turns/" + info["turnId"] + "/sources").json()
    assert {item["locationId"] for item in saved["hits"] if item.get("fileId") == a["fileId"]} == {
        segment["locationId"],
        sibling["locationId"],
    }
    assert c.get(path).json()["references"] == refs


def test_stale_pointer_never_selects_a_new_revision_or_resurrects_deleted_bytes(files, env):
    a = h.ready(files)
    c, service, _, _, sid = files
    path = f"/api/agent/sessions/{sid}/materials"
    ref = dict(
        id="a",
        kind="local_file",
        fileId=a["fileId"],
        label=a["filename"],
        parseVersion=a["parseVersion"],
    )
    saved = c.patch(path, json=dict(studyId=None, add=[ref], remove=[]))
    assert saved.status_code == 200, saved.text
    with env.kb.transaction(h.OWNER) as db:
        db.execute("UPDATE local_files SET parse_version='changed' WHERE file_id=?", (a["fileId"],))
    stale = c.get(path).json()["references"][0]
    assert stale["unavailable"] and "版本" in stale["label"] and "parseVersion" not in stale
    with env.kb.transaction(h.OWNER) as db:
        db.execute(
            "UPDATE local_files SET parse_version=? WHERE file_id=?",
            (a["parseVersion"], a["fileId"]),
        )
    assert c.delete("/api/agent/local-files/" + a["fileId"]).is_success
    missing = c.get(path).json()["references"][0]
    assert missing["unavailable"] and a["filename"] not in str(missing)
    assert c.patch(path, json=dict(studyId=None, add=[], remove=["a"])).json()["references"] == []


def test_pinned_daily_identity_survives_lexical_miss_and_detects_revision(files, env):
    full.project_with_switches(files, env, True)
    project = env.studies[h.OWNER]
    c, _, _, runtime, sid = files
    key = "daily-record"
    env.kb.upsert_kb_source(
        h.OWNER, key, source_type="public_daily", study_id=project, source_version=3
    )
    env.kb.upsert_kb_node(
        h.OWNER,
        key + ":leaf",
        key,
        level=3,
        body="DailyOriginal",
        source_version=3,
        study_id=project,
    )
    path = f"/api/agent/sessions/{sid}/materials"
    ref = dict(id="daily", kind="daily_report", dailyReportId=key, label="日报", studyId=project)
    saved = c.patch(path, json=dict(studyId=project, add=[ref], remove=[]))
    assert saved.status_code == 200, saved.text
    refs = c.get(path).json()["references"]
    assert refs[0]["dailyVersion"] == "3"
    received = []

    def answer(*, context, query, evidence):
        selected = context.state.required_answer_data["selectedMaterials"]["hits"]
        received.extend(selected)
        return dict(text="Read", citations=[dict(resourceId=selected[0]["resourceId"])])

    runtime.answer_generator = answer
    ev, status, _ = full.ask(files, [], "概述所选资料", refs)
    assert status["state"] == "completed", ev.text[-500:]
    assert [row["text"] for row in received] == ["DailyOriginal"]
    env.kb.upsert_kb_source(
        h.OWNER, key, source_type="public_daily", study_id=project, source_version=4
    )
    assert c.get(path).json()["references"][0]["unavailable"]


def local_chip(file, **position):
    return dict(
        kind="local_file",
        id=file["fileId"],
        label="untrusted",
        fileId=file["fileId"],
        parseVersion=file["parseVersion"],
        **position,
    )


def page_file(files, **options):
    from io import BytesIO

    from reportlab.pdfgen.canvas import Canvas

    data = BytesIO()
    pdf = Canvas(data, pagesize=(595, 842))
    for page in range(1, 7):
        for index in range(3):
            description = "latency from 120 to 84 ms" if page == 5 else "UNRELATED_A"
            if (page, index) == (4, 1):
                description = "Warmup: OUTSIDE_PAGE"
            if (page, index) == (5, 1):
                description = "Warmup: SAME_PAGE"
            pdf.drawString(42, 760 - 210 * index, f"PAGE_{page}_ROW_{index} {description}")
        pdf.showPage()
    pdf.save()
    return h.ready(files, filename="A.pdf", text=data.getvalue(), **options)


@pytest.mark.parametrize("loop", ["legacy", "unified"])
def test_page_five_reaches_actual_request(files, monkeypatch, loop):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", loop)
    a = page_file(files)
    h.ready(files, filename="B.txt", text="PRIVATE_OTHER_FILE")
    sent = []

    def provider(request):
        messages = json.loads(request.content)["messages"]
        data = json.loads(messages[-1]["content"])
        sent.append(
            (
                messages,
                full.inspect_wire_files(data, files)
                if data["evidence"].get("selectedFiles")
                else [],
            )
        )
        return full.response(
            full.markdown_fixture(
                dict(
                    paragraphs=[
                        dict(
                            text="Synthetic",
                            sources=[full.first_source(data)] if sent[-1][1] else [],
                        )
                    ]
                )
            )
        )

    client = full.model(files, provider)
    files[3].answer_generator.plan_query = None
    try:
        question = "解释一下 A.pdf 的实验结果"
        ev, info, messages = full.ask(files, [], question, [local_chip(a, page=5)])
        assert info["state"] == "completed", ev.text[-800:]
        assert len(sent) == 1
        wire, (document,) = sent[0]
        assert document["filename"] == "A.pdf"
        assert document["parseVersion"] == a["parseVersion"]
        assert {segment["location"]["page"] for segment in document["segments"]} == {5}
        assert "PAGE_5_ROW_0" in str(wire) and "PAGE_4_" not in str(wire)
        assert "PRIVATE_OTHER_FILE" not in str(wire)
        assert messages[0]["citations"][0]["location"]["page"] == 5
    finally:
        files[0].portal.call(client.aclose)


def test_receipt_and_idempotent_replay_cannot_restore_revoked_binding(files):
    c, service, worker, _, sid = files
    key = str(uuid4())
    target = dict(sessionId=sid, referenceSessionId=sid)
    original = h.upload(files, key=key, target=target).json()["file"]
    assert worker.run_once()
    service.unbind(h.OWNER, original["fileId"], original["bindings"][0]["bindingId"])
    receipt = c.get(
        "/api/agent/local-files/upload-receipt",
        params=dict(sessionId=sid),
        headers={"Idempotency-Key": key},
    )
    assert receipt.status_code == 403
    assert h.upload(files, key=key, target=target).status_code == 403
    assert not service.list(h.OWNER, session_id=sid)["files"]


def test_batch_admission_receipts_are_per_owner_per_target_and_independent(files, env):
    from fastapi.testclient import TestClient

    c, service, worker, _, sid = files
    full.project_with_switches(files, env, True)
    study = env.studies[h.OWNER]
    other_study = str(uuid4())
    with env.control.transaction() as db:
        db.execute(
            "INSERT INTO wb_research_studies VALUES(?,?,?,?,?,?,1)",
            (other_study, h.OWNER, "Other study", "", env.clock(), env.clock()),
        )
    elsewhere = env.kb.create_session(h.OWNER, study_id=other_study)
    other = env.kb.create_session(h.OTHER, study_id=env.studies[h.OTHER])
    target = dict(studyId=study, referenceSessionId=sid)
    path = f"/api/agent/sessions/{sid}/materials"
    receipt = "/api/agent/local-files/upload-receipt"
    keys = [str(uuid4()) for _ in range(3)]
    ids = []
    for index, key in enumerate(keys):
        if index == 1:
            assert h.upload(files, text="too large" * 300000, target=target).status_code == 413
        response = h.upload(
            files, filename=f"{index}.txt", text=f"PrivateBatch_{index}", key=key, target=target
        )
        assert response.status_code == 202, response.text
        ids.append(response.json()["file"]["fileId"])
        recovered = c.get(receipt, params={"studyId": study}, headers={"Idempotency-Key": key})
        assert recovered.json()["file"]["fileId"] == ids[-1]
        assert "no-store" in recovered.headers["Cache-Control"]
    assert len(set(ids)) == 3
    assert c.get(path).json()["pending"]
    for _ in ids:
        assert worker.run_once()
    saved = c.get(path).json()
    assert not saved["pending"] and [r["fileId"] for r in saved["references"]] == ids
    assert all(r["parseVersion"] == "v1" for r in saved["references"])
    assert service.usage(h.OWNER)["usage"]["files"] == 3
    assert not c.get(f"/api/agent/sessions/{elsewhere}/materials").json()["references"]
    assert not reserve((*files[:-1], elsewhere), "test", references=saved["references"]).is_success
    assert not c.get(
        receipt, params=dict(studyId=other_study), headers={"Idempotency-Key": keys[0]}
    ).is_success
    assert not h.upload(files, target=dict(target, referenceSessionId=elsewhere)).is_success
    assert not h.upload(files, target=dict(target, referenceSessionId=other)).is_success
    assert service.usage(h.OWNER)["usage"]["files"] == 3
    assert service.receipt(h.OTHER, keys[0], dict(scope="session", sessionId=other)) == {
        "file": None
    }
    assert c.get(f"/api/agent/sessions/{other}/materials").status_code == 404
    app, runtime = h.harness.app_for(env, owner=h.OTHER)
    with TestClient(
        app, base_url=h.harness.ORIGIN, headers=h.harness.headers(env, h.OTHER)
    ) as other_client:
        assert other_client.get(path).status_code == 404
        attempted = reserve((other_client, other), "test", references=saved["references"])
        assert not attempted.is_success and "PrivateBatch_" not in attempted.text
        other_client.portal.call(runtime.aclose)
    assert c.delete("/api/agent/local-files/" + ids[0]).is_success
    deleted = c.get(receipt, params=dict(studyId=study), headers={"Idempotency-Key": keys[0]})
    assert not deleted.is_success or deleted.json() == {"file": None}
    assert "PrivateBatch_" not in deleted.text
    assert not reserve(files, "test").is_success
    assert c.patch(
        path, json=dict(studyId=study, add=[], remove=[saved["references"][0]["id"]])
    ).is_success
    assert [r["fileId"] for r in c.get(path).json()["references"]] == ids[1:]


@pytest.mark.parametrize("loop", ["legacy", "unified"])
def test_failure_recovery_freezes_positions_and_rechecks_authorization(
    files, env, monkeypatch, loop
):
    from research_workbench.agent_runtime.sse import fail

    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", loop)
    c, service, _, runtime, sid = files
    a, b = h.ready(files), h.ready(files, text="unrelated")
    segment = service.content(h.OWNER, a["fileId"], session_id=sid)["segments"][0]
    ref = local_chip(a, locationId=segment["locationId"])
    path = f"/api/agent/sessions/{sid}/materials"
    assert c.patch(path, json=dict(studyId=None, add=[ref], remove=[])).is_success

    def unavailable(**kwargs):
        raise fail("provider_unavailable")

    runtime.answer_generator = unavailable
    turn = reserve(files, "test", excludedFileIds=[b["fileId"]]).json()
    assert c.patch(
        path, json=dict(studyId=None, add=[local_chip(b)], remove=[ref["id"]])
    ).is_success
    c.get(turn["eventsUrl"])
    url = "/api/agent/turns/" + turn["turnId"]
    failure = c.get(url).json()
    assert failure["state"] == "failed" and failure["retryable"], failure
    retry = failure["retryInput"]
    assert retry["excludedFileIds"] == [b["fileId"]]
    assert retry["references"][0]["locationId"] == segment["locationId"]
    assert retry["references"][0]["fileId"] == a["fileId"]
    runtime.answer_generator = h.controlled_file_answer
    again = c.post(
        f"/api/agent/sessions/{sid}/turns", json=retry, headers={"Idempotency-Key": str(uuid4())}
    )
    assert again.status_code == 201, again.text
    ev = c.get(again.json()["eventsUrl"])
    assert c.get("/api/agent/turns/" + again.json()["turnId"]).json()["state"] == "completed", (
        ev.text[-1000:]
    )
    assert c.get(path).json()["references"][0]["fileId"] == b["fileId"]
    with env.kb.transaction(h.OWNER) as db:
        db.execute("UPDATE local_files SET parse_version='v2' WHERE file_id=?", (a["fileId"],))
    assert c.get(url).json()["retryInput"] is None
    assert not reserve(files, "test", references=[ref]).is_success
    with env.kb.transaction(h.OWNER) as db:
        db.execute(
            "UPDATE local_files SET parse_version=? WHERE file_id=?",
            (a["parseVersion"], a["fileId"]),
        )
    service.unbind(h.OWNER, a["fileId"], a["bindings"][0]["bindingId"])
    denied = c.get(url).json()
    assert denied["referencesUnavailable"] and denied["retryInput"] is None
    assert not reserve(files, "test", references=[ref]).is_success
    assert not c.get(url + "/sources").json().get("hits")


def test_legacy_owner_upgrade_readonly_backup_and_table_validation(files, env):
    from research_workbench.agent_storage.recovery import OperationError, _verify_private

    c, service, _, _, sid = files
    a = h.ready(files)
    before = service.content(h.OWNER, a["fileId"], session_id=sid)
    with env.kb.transaction(h.OWNER) as db:
        db.execute("DROP TABLE agent_session_materials")
    assert env.kb.pool.evict(h.OWNER)
    with env.kb.existing_readonly_connection(h.OWNER) as db:
        _verify_private(db, h.OWNER)
        assert not db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='agent_session_materials'"
        ).fetchone()
    path = f"/api/agent/sessions/{sid}/materials"
    assert not c.get(path).json()["references"]
    assert c.patch(path, json=dict(studyId=None, add=[local_chip(a)], remove=[])).is_success
    assert service.content(h.OWNER, a["fileId"], session_id=sid) == before
    with env.kb.existing_readonly_connection(h.OWNER) as db:
        _verify_private(db, h.OWNER)
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    with env.kb.transaction(h.OWNER) as db:
        db.execute("ALTER TABLE agent_session_materials ADD COLUMN extra TEXT")
    with env.kb.existing_readonly_connection(h.OWNER) as db:
        with pytest.raises(OperationError, match="private_schema_invalid"):
            _verify_private(db, h.OWNER)


@pytest.mark.parametrize("loop", ["legacy", "unified"])
def test_scoped_page_keeps_supplementary_sources_and_original_question(
    files, env, monkeypatch, loop
):
    from unittest.mock import AsyncMock

    from research_workbench.agent_runtime import answer_policy

    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", loop)
    full.project_with_switches(files, env, True)
    a = page_file(files)
    b = h.ready(files, filename="B.txt", text="Warmup: FIVE_MINUTES")
    h.ready(files, filename="unrelated.txt", text="NOT_A_MATCH")
    selected = [local_chip(a, page=5)]
    runtime = files[3]
    sent, inputs = [], []
    policy = answer_policy.GROUNDED

    async def classify(context, query):
        inputs.append([c.get("page") for c in context.state.references])
        return answer_policy.AnswerPolicy(policy)

    monkeypatch.setattr(answer_policy, "classify", classify)

    def provider(request):
        messages = json.loads(request.content)["messages"]
        data = json.loads(messages[-1]["content"])
        docs = full.inspect_wire_files(data, files) if data["evidence"].get("selectedFiles") else []
        sent.append((json.dumps(messages, ensure_ascii=False), [d["fileId"] for d in docs]))
        sources = [full.first_source(data)] if docs and policy != answer_policy.GENERAL else []
        return full.response(
            full.markdown_fixture(dict(paragraphs=[dict(text="Synthetic", sources=sources)]))
        )

    client = full.model(files, provider)
    # A factual or hybrid search may use the upstream keyword planner.
    planner = AsyncMock(return_value='{"queries":["Warmup"]}')
    runtime.answer_generator.plan_query = planner
    call = AsyncMock(wraps=runtime.skills.call)
    monkeypatch.setattr(runtime.skills, "call", call)
    try:
        query = "实验延迟降幅是多少，预热“Warmup”多久？"
        for policy in (answer_policy.GROUNDED, answer_policy.HYBRID):
            run(files, query, references=selected)
            text, ids = sent[-1]
            assert inputs[-1] == [5] and ids == [a["fileId"]]
            assert "120 to 84" in text and "FIVE_MINUTES" in text
            assert "OUTSIDE_PAGE" in text and "NOT_A_MATCH" not in text
            assert "UNRELATED_A" not in text
            assert call.await_count > 0
            call.reset_mock()
        original = "只看 A，" + query
        run(files, original, references=selected)
        assert original in sent[-1][0]
        assert "FIVE_MINUTES" in sent[-1][0] and "OUTSIDE_PAGE" in sent[-1][0]
        assert call.await_count > 0
        call.reset_mock()
        run(files, query, references=selected, excludedFileIds=[b["fileId"]])
        assert "FIVE_MINUTES" not in sent[-1][0] and "OUTSIDE_PAGE" in sent[-1][0]
        call.reset_mock()
        planner.reset_mock()
        policy = answer_policy.GENERAL
        run(files, "120 降到 84，降幅百分比是多少？", references=[])
        assert inputs[-1] == [] and not sent[-1][1]
        call.assert_not_awaited()
        planner.assert_not_awaited()
        run(files, "120 降到 84，降幅百分比是多少？", references=selected)
        assert inputs[-1] == [5] and sent[-1][1] == [a["fileId"]]
        assert "OUTSIDE_PAGE" not in sent[-1][0] and "FIVE_MINUTES" not in sent[-1][0]
        call.assert_not_awaited()
        planner.assert_not_awaited()
        assert len(sent) == len(inputs) == 6
    finally:
        files[0].portal.call(client.aclose)


@pytest.mark.parametrize("loop", ["legacy", "unified"])
def test_focus_and_inherited_segment_keep_independent_hit_citations(files, env, monkeypatch, loop):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", loop)
    c, service, _, runtime, sid = files
    full.project_with_switches(files, env, True)
    a = page_file(files)
    b = h.ready(files, filename="B.txt", text="Warmup: FIVE_MINUTES")
    h.ready(
        files,
        filename="private.txt",
        text="Warmup: FOREIGN_SESSION",
        target=dict(sessionId=env.kb.create_session(h.OWNER)),
    )

    def segments(file):
        return service.content(h.OWNER, file["fileId"], session_id=sid)["segments"]

    rows = segments(a)
    chosen = next(row for row in rows if "PAGE_5_ROW_0" in row["text"])
    other = next(row for row in rows if "OUTSIDE_PAGE" in row["text"])
    sibling = next(row for row in rows if "SAME_PAGE" in row["text"])
    (supplement,) = segments(b)
    seen = []

    def provider(request):
        messages = json.loads(request.content)["messages"]
        data = json.loads(messages[-1]["content"])
        (direct,) = full.inspect_wire_files(data, files)
        assert direct["fileId"] == a["fileId"] and direct["parseVersion"] == a["parseVersion"]
        explicit_page = not seen
        selected = direct["segments"]
        expected = (
            [row for row in rows if row["location"].get("page") == 5] if explicit_page else [chosen]
        )
        assert [row["resourceId"] for row in selected] == [row["resourceId"] for row in expected]
        text = json.dumps(messages, ensure_ascii=False)
        assert "FOREIGN_SESSION" not in text and "UNRELATED_A" not in text
        assert "PAGE_4_ROW_0" not in text and "PAGE_4_ROW_2" not in text
        if not explicit_page:
            assert "PAGE_5_ROW_2" not in text
        hits = next(
            source["data"]["hits"]
            for source in data["evidence"]["sources"]
            if source["tool"] == "kb_decision_search"
        )
        by_text = {hit["text"]: hit for hit in hits}
        expected_hits = [other, supplement] if explicit_page else [other, supplement, sibling]
        assert set(by_text) == {row["text"] for row in expected_hits}
        assert len(hits) == len(expected_hits)
        direct_file = data["evidence"]["selectedFiles"][0]["file"]
        assert by_text[other["text"]]["file"] == direct_file
        assert by_text[other["text"]]["position"] == [4]
        assert by_text[supplement["text"]]["file"] != direct_file
        if not explicit_page:
            assert by_text[sibling["text"]]["file"] == direct_file
            assert by_text[sibling["text"]]["position"] == [5]
        sources = [selected[0]["citationSourceId"]] + [
            by_text[row["text"]]["citationSourceId"] for row in expected_hits
        ]
        assert len(set(sources)) == len(sources)
        seen.append(sources)
        return full.response(
            full.markdown_fixture(dict(paragraphs=[dict(text="Verified", sources=sources)]))
        )

    client = full.model(files, provider)
    runtime.answer_generator.plan_query = None
    path = f"/api/agent/sessions/{sid}/materials"
    query = "对照“Warmup”"
    try:
        for inherited in (False, True):
            if inherited:
                segment = local_chip(a, page=5, locationId=chosen["locationId"])
                assert c.patch(
                    path, json=dict(studyId=env.studies[h.OWNER], add=[segment], remove=[])
                ).is_success
                info = run(files, query)
            else:
                info = run(files, query, references=[local_chip(a, page=5)])
            messages = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
            (reply,) = [
                msg
                for msg in messages
                if msg["turnId"] == info["turnId"] and msg["role"] == "assistant"
            ]
            expected = [(a, chosen), (a, other), (b, supplement)]
            if inherited:
                expected.append((a, sibling))
            assert len(reply["citations"]) == len(expected)
            for citation, (file, row), source in zip(
                reply["citations"], expected, seen[-1], strict=True
            ):
                assert citation["citationSourceId"] == source
                assert citation["fileId"] == file["fileId"]
                assert citation["parseVersion"] == file["parseVersion"]
                assert citation["locationId"] == row["locationId"]
                assert citation["location"] == row["location"]
                assert citation["resourceId"] == row["resourceId"]
        assert len(seen) == 2
        (saved,) = c.get(path).json()["references"]
        assert saved["fileId"] == a["fileId"] and saved["page"] == 5
        assert saved["locationId"] == chosen["locationId"]
    finally:
        c.portal.call(client.aclose)


def test_project_locator_stays_bounded_when_other_file_matches(files, env, project_evidence):
    full.project_with_switches(files, env, True)
    a = page_file(files, target=dict(studyId=env.studies[h.OWNER]))
    h.ready(files, filename="B.txt", text="Warmup: FIVE_MINUTES")
    rows = files[1].content(h.OWNER, a["fileId"], session_id=files[-1])["segments"]
    chosen = next(row for row in rows if "PAGE_5_ROW_0" in row["text"])
    pin = pins.pin(
        project_evidence,
        sourceKey="local_file:" + a["fileId"],
        pinnedRevision=a["parseVersion"],
        locator=dict(
            page=5, locationId=chosen["locationId"], parseVersion=a["parseVersion"], section=None
        ),
    )
    ref = dict(
        kind="project",
        id=pin["id"],
        label="project",
        evidenceId=pin["id"],
        pinnedRevision=pin["pinnedRevision"],
    )
    sent = []

    def provider(request):
        data = json.loads(json.loads(request.content)["messages"][-1]["content"])
        (direct,) = full.inspect_wire_files(data, files)
        assert [row["resourceId"] for row in direct["segments"]] == [chosen["resourceId"]]
        sent.append(request.content)
        return full.response(
            full.markdown_fixture(
                dict(paragraphs=[dict(text="Pinned", sources=[full.first_source(data)])])
            )
        )

    client = full.model(files, provider)
    files[3].answer_generator.plan_query = None
    try:
        run(files, "对照“Warmup”", references=[ref])
        (wire,) = sent
        assert b"FIVE_MINUTES" in wire
        assert all(
            term not in wire
            for term in (b"OUTSIDE_PAGE", b"SAME_PAGE", b"PAGE_5_ROW_2", b"UNRELATED_A")
        )
    finally:
        files[0].portal.call(client.aclose)


def test_related_note_needs_an_in_range_locator(files, env):
    from research_workbench.agent_notes import build_agent_notes_router

    a, _ = pair(files, env)
    c, service, _, runtime, sid = files
    c.app.include_router(
        build_agent_notes_router(
            member_dependency=lambda request: env.members[h.OWNER],
            control_store=env.control,
            kb_store=env.kb,
            research_store=env.research,
            auth_config=h.AuthConfig(h.harness.ORIGIN),
            clock=env.clock,
        )
    )
    segments = service.content(h.OWNER, a["fileId"], session_id=sid)["segments"]
    segment = segments[10]
    path = "/api/notes/v1/items/bounded-note?sourceApp=workbench"
    event = dict(
        externalNoteId="bounded-note",
        sourceApp="workbench",
        version=1,
        operation="upsert",
        visibility="private",
        createdAt="2026-12-01T09:00:00Z",
        updatedAt="2026-12-01T09:00:00Z",
        tags=[],
        color="yellow",
        target=dict(
            fileId=a["fileId"],
            parseVersion=a["parseVersion"],
            locationId=segment["locationId"],
            sessionId=sid,
            selection=dict(start=0, end=4),
        ),
        highlightText=segment["text"][:4],
        noteMarkdown="NOTE_ON_LIMITATION",
    )
    put = c.put(path, json=event, headers={"Idempotency-Key": str(uuid4())})
    assert put.is_success, put.text
    note = dict(id="sel", kind="note", label="note", noteId=c.get(path).json()["noteId"])
    observed = []

    def answer(*, context, query, evidence):
        observed.append(context.state.required_answer_data)
        return dict(text="Synthetic", citations=[])

    runtime.answer_generator = answer
    ref = local_chip(a, locationId=segment["locationId"])
    run(files, "请对照说明", references=[ref, note])
    assert "NOTE_ON_LIMITATION" in str(observed)
    other = local_chip(a, locationId=segments[25]["locationId"])
    turn = reserve(files, "请对照说明", references=[other, note]).json()
    c.get(turn["eventsUrl"])
    assert c.get("/api/agent/turns/" + turn["turnId"]).json()["state"] == "failed"
    assert len(observed) == 1
