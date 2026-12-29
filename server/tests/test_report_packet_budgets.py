"""Budget and CI regressions through real packers, without control-plane fixtures."""

import hashlib
import json
from dataclasses import replace
from types import SimpleNamespace as NS

import pytest
from test_gennova_9470_routes import FIX1_BAD_JSON

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.material_manifest import MaterialManifestStore
from research_workbench.agent_skills.nature_skill_prompts import build_prompt, coverage_input
from research_workbench.agent_skills.paper_index import evidence_groups, scan
from research_workbench.agent_skills.workflow_specs import WORKFLOWS
from research_workbench.project_evidence.store import canonical

SOURCE = "local_file:00000000-1111-4222-8333-444444444444"
EVIDENCE = "00000000-1111-4222-8333-444444444445"


@pytest.mark.parametrize(
    "missing", ["finalDraftRoute", "finalDraftRouteSchemaVersion", "finalDraftRouteDigest"]
)
def test_fix1_new_preview_incomplete_envelope_cannot_freeze(monkeypatch, missing):
    from fastapi import HTTPException

    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig

    spans, issues = paper_spans(1)
    store, db, manifest, _, specs, _ = packet_setup(monkeypatch, spans, issues)
    store.packet_config, store.final_draft_model = AnswerLLMConfig(), "kimi-k2.5"
    preview = packets.route_record(packets.current_final_draft_route(store))
    preview.pop(missing)
    with pytest.raises(HTTPException):
        packets.freeze(store, db, manifest, specs, preview)


@pytest.mark.parametrize("kind", FIX1_BAD_JSON)
def test_fix1_preview_freeze_rejects_raw_wrong_json_types(monkeypatch, kind):
    from fastapi import HTTPException
    from test_gennova_9470_routes import fix1_corrupt_json

    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig

    spans, issues = paper_spans(1)
    store, db, manifest, _, specs, _ = packet_setup(monkeypatch, spans, issues)
    store.packet_config, store.final_draft_model = AnswerLLMConfig(), "kimi-k2.5"
    preview = packets.route_record(packets.current_final_draft_route(store))
    fix1_corrupt_json(preview, kind)
    with pytest.raises(HTTPException):
        packets.freeze(store, db, manifest, specs, preview)


def test_fix1_explicit_configuration_snapshot_controls_frozen_output(monkeypatch, tmp_path):
    from research_workbench.config import WorkbenchConfig

    monkeypatch.setenv("NATURE_SKILL_MAX_OUTPUT_TOKENS", "1024")
    monkeypatch.setenv("NATURE_SKILL_MINIMAL_EXPERIMENT_PLAN_MAX_OUTPUT_TOKENS", "2048")
    config = WorkbenchConfig.from_env(
        dict(
            WORKBENCH_ORIGIN="https://example.com",
            WORKBENCH_DATA_DIR=str(tmp_path),
            WORKBENCH_NATURE_SKILL_FINAL_DRAFT_MODEL="kimi-k2.5",
            NATURE_SKILL_MINIMAL_EXPERIMENT_PLAN_MAX_OUTPUT_TOKENS="8192",
        )
    )
    spans, issues = paper_spans(1)
    store, db, manifest, _, _, _ = packet_setup(monkeypatch, spans, issues, skill="method_design")
    store.packet_config, store.final_draft_model = (
        config.answer_llm,
        config.nature_skill_final_draft_model,
    )
    store.nature_skill_output_tokens = config.nature_skill_output_tokens
    specs = packets.configured_stages(store, "method_design", "research-v2")
    preview = packets.route_record(packets.current_final_draft_route(store)) | dict(
        estimatedMaxCalls=100
    )
    plan, _ = packets.freeze(store, db, manifest, specs, preview)
    assert plan["output"]["minimal_experiment_plan"] == 8192
    assert plan["finalDraftRoute"]["outputs"]["minimal_experiment_plan"] == 8192
    assert (
        packets.frozen_spec(
            specs[-1], plan, limits=config.nature_skill_output_tokens
        ).max_output_tokens
        == 8192
    )


def test_fix1_turn_packet_build_ignores_parent_final_toggle(monkeypatch):
    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig

    spans, issues = paper_spans(1, 2)
    store, db, manifest, row, specs, plan = packet_setup(
        monkeypatch, spans, issues, skill="method_design"
    )
    store.packet_config, store.final_draft_model = AnswerLLMConfig(), "kimi-k2.5"
    preview = packets.route_record(packets.current_final_draft_route(store)) | dict(
        estimatedMaxCalls=100
    )
    plan, _ = packets.freeze(store, db, manifest, specs, preview)
    row["checkpoint_json"] = json.dumps(dict(paper=plan, turn=dict(spanIds=list(spans))))
    from test_gennova_9470_routes import _fix2_turn_metadata, _fix2_turn_request_digest

    info, edge, question = _fix2_turn_metadata(replace(specs[-1], turn="revise"))
    info["spanIds"] = list(spans)
    row.update(session_id="session", request_key="local-request")
    row["checkpoint_json"] = json.dumps(
        dict(
            paper=plan,
            turn=info,
            parents=[edge],
            requestDigest=_fix2_turn_request_digest(info, question),
        )
    )
    original_execute = db.execute

    def turn_execute(sql, *args):
        if "FROM research_parent" in sql:
            return NS(fetchall=lambda: [edge])
        if "part=-4" in sql:
            return NS(fetchone=lambda: (question,))
        return original_execute(sql, *args)

    db.execute = turn_execute

    def parent_row(parent_db, run_id):
        assert parent_db is db and run_id == edge[0]
        return dict(skill_key="method_design")

    store.run_row = parent_row
    monkeypatch.setattr(packets, "question", lambda *args: manifest.query)
    store.final_draft_model = ""
    items, cursor, _, _ = packets.build(store, db, manifest, row, replace(specs[-1], turn="revise"))
    assert items and cursor


class Rows(list):
    def fetchall(self):
        return self


class PacketDB:
    def __init__(self, name="paper.pdf", prior=""):
        self.name, self.prior, self.previous = name, prior, []

    def execute(self, query, *_):
        if "filename" in query:
            return NS(fetchone=lambda: (self.name,))
        if "agent_skill_artifacts" in query:
            return (
                Rows([(json.dumps(dict(markdown=self.prior, revision=1)),)])
                if self.prior
                else Rows()
            )
        if "part=-2" in query:
            return Rows((json.dumps(p),) for p in self.previous)
        return Rows()


def material():
    return NS(sourceKey=SOURCE, pinnedRevision="v1", evidenceId=EVIDENCE, selected=True)


def paper_spans(pages, lines=88):
    m = material()
    rows = [
        (
            f"loc-{page}",
            page,
            "\n".join(
                f"We evaluate throughput. Batch {page}-{line} uses A100 under fixed load and latency SLO."
                for line in range(lines)
            ),
            {},
        )
        for page in range(1, pages + 1)
    ]
    spans, issues = scan(m, rows, set(range(1, pages + 1)))
    return {s["sid"]: s for s in spans}, {EVIDENCE: issues}


def packet_setup(
    monkeypatch, spans, issues, skill="paper_reading", *, request=131072, output=12288
):
    monkeypatch.setattr(packets, "index", lambda *args: (spans, issues))
    manifest = NS(materials=[material()], query="延迟", digest="fixed-manifest-digest")
    store = NS(paper_window=128000, paper_request_bytes=request)
    specs = tuple(replace(s, max_output_tokens=output) for s in WORKFLOWS[skill])
    db = PacketDB()
    plan, _ = packets.freeze(store, db, manifest, specs, {"estimatedMaxCalls": 100})
    row = dict(checkpoint_json=json.dumps(dict(paper=plan)), run_id="run", skill_key=skill)
    return store, db, manifest, row, specs, plan


def test_final_route_preview_freeze_identity_is_separate_from_manifest_digest(monkeypatch):
    from fastapi import HTTPException

    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig

    spans, issues = paper_spans(2)
    store, db, manifest, _, specs, _ = packet_setup(monkeypatch, spans, issues)
    store.packet_config = AnswerLLMConfig()
    store.final_draft_model = "kimi-k2.5"
    route = packets.current_final_draft_route(store)
    preview = dict(estimatedMaxCalls=100, finalDraftRoute=route)
    preview.update(packets.route_record(route))
    plan, _ = packets.freeze(store, db, manifest, specs, preview)
    assert plan["scope"] == manifest.digest == "fixed-manifest-digest"
    assert plan["finalDraftRoute"] == route
    assert route["canonical"] == "moonshotai/kimi-k2.5"
    assert route["priceVersion"] == "opencode-go-list-cost-v1"
    assert "api_key" not in canonical(route)
    # Both the preliminary reader and PPT keep their original route.
    assert packets.stage_final_draft_route(store, plan, specs[0]) is None
    assert packets.stage_final_draft_route(store, plan, specs[1]) == route
    assert packets.stage_final_draft_route(store, plan, specs[2]) is None
    assert packets.stage_final_draft_route(store, plan, replace(specs[1], turn="revise")) is None
    store.final_draft_model = ""
    with pytest.raises(HTTPException) as error:
        packets.freeze(store, db, manifest, specs, preview)
    assert error.value.detail["code"] == "model_route_conflict"


@pytest.mark.parametrize("field", ["model", "window", "requestBytes", "priceVersion", "outputs"])
def test_frozen_final_route_tampering_rejected_before_packet_selection(monkeypatch, field):
    from fastapi import HTTPException

    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig

    spans, issues = paper_spans(1)
    store, db, manifest, row, specs, plan = packet_setup(monkeypatch, spans, issues)
    store.packet_config = AnswerLLMConfig()
    store.final_draft_model = "kimi-k2.5"
    plan["finalDraftRoute"] = packets.current_final_draft_route(store) | {field: "tampered"}
    plan.update(
        finalDraftRouteSchemaVersion=1,
        finalDraftRouteDigest=packets.digest([1, plan["finalDraftRoute"]]),
    )
    row["checkpoint_json"] = json.dumps(dict(paper=plan))
    with pytest.raises(HTTPException) as error:
        packets.build(store, db, manifest, row, specs[1])
    assert error.value.detail["code"] == "model_route_conflict"


def test_old_packet_plan_does_not_acquire_new_final_route(monkeypatch):
    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig

    spans, issues = paper_spans(1)
    store, db, manifest, row, specs, plan = packet_setup(monkeypatch, spans, issues)
    store.packet_config = AnswerLLMConfig()
    store.final_draft_model = "kimi-k2.5"
    assert "finalDraftRoute" not in plan
    assert packets.stage_final_draft_route(store, plan, specs[1]) is None
    frozen, _ = packets.freeze(store, db, manifest, specs, {"estimatedMaxCalls": 100})
    assert "finalDraftRoute" not in frozen
    assert packets.build(store, db, manifest, row, specs[1])[0]


@pytest.mark.parametrize("request_limit", [131072, 16384])
@pytest.mark.parametrize("repeats", [12, 30])
@pytest.mark.parametrize("table", [False, True])
def test_projected_drafts_are_costed_before_selection(monkeypatch, request_limit, repeats, table):
    spans, issues = paper_spans(1, 450)
    if table:
        rows, issue = scan(
            material(),
            [
                (
                    "table",
                    1,
                    "Table 1: Rate.\nmodel|rate\n" + "\n".join(f"M{i}|{i}" for i in range(450)),
                    {},
                )
            ],
            {1},
        )
        spans, issues = {s["sid"]: s for s in rows}, {EVIDENCE: issue}
    store, db, manifest, row, specs, _ = packet_setup(
        monkeypatch, spans, issues, request=request_limit
    )
    db.name = "实" * 70 + ".pdf"
    db.prior = f"固定负载下的结果 [材料:{EVIDENCE} p.1]。\n" * repeats
    original = db.prior
    items, cursor, _, _ = packets.build(store, db, manifest, row, specs[1])
    assert cursor and items
    assert db.prior == original
    stage = NS(
        stage=specs[1],
        skillKey="paper_reading",
        workflowVersion="research-v2",
        query=manifest.query,
        materials=items,
    )
    messages = build_prompt(stage).messages
    assert packets.size(messages) + packets.FRAME_BYTES <= request_limit
    assert packets.context_fits(messages, 12288, 128000)
    assert EVIDENCE not in json.dumps(items[0]["priorDrafts"], ensure_ascii=False)
    if table:
        assert any(s["kind"] == "table" for s in items)
        assert any(s["kind"] == "table_header" for s in items)
        assert all(s["text"] == spans[s["sid"]]["text"] for s in items)


@pytest.mark.parametrize("limit", [260, 300, 336, 512])
def test_directory_limit_includes_omission_notice(limit):
    name = "实" * 70 + ".pdf"
    base = dict(scannedPagesBySource={"a": [1], "b": list(range(100))})
    result = packets._packet_directory(
        base, {}, [dict(sourceKey="a", displayName=name, sid="a")], [], [], limit
    )
    assert result is not None
    raw = json.dumps(coverage_input(result, {"a": name}), ensure_ascii=False, separators=(",", ":"))
    assert packets.size(raw) <= limit
    assert result["directoryTruncated"]
    assert "目录说明" in coverage_input(result, {"a": name})


def test_long_name_preview_and_frozen_plan_reserve_identical_cost(monkeypatch):
    spans, issues = paper_spans(5)
    store, db, manifest, _, specs, _ = packet_setup(monkeypatch, spans, issues)
    db.name = "实" * 70 + ".pdf"
    cost = packets.planning_cost(db, manifest, spans)
    max_calls = len(specs) + packets.extra_reads(cost, manifest.query, 128000, 131072, 12288)
    plan, originals = packets.freeze(store, db, manifest, specs, {"estimatedMaxCalls": max_calls})
    assert len(specs) + plan["extra"] == max_calls
    assert cost[0] > packets.input_cost(spans.values())[0]
    assert all("displayName" not in s for s in originals.values())


@pytest.mark.parametrize(
    "pages,skill,output",
    [(19, "paper_reading", 12288), (5, "paper_reading", 12288), (19, "problem_definition", 8192)],
)
def test_ci_read_counts_and_resume_schedule(monkeypatch, pages, skill, output):
    spans, issues = paper_spans(pages)
    store, db, manifest, row, specs, plan = packet_setup(
        monkeypatch,
        spans,
        issues,
        skill,
        output=output,
        request=100000 if skill == "problem_definition" else 131072,
    )
    schedule = packets.schedule(specs, plan["extra"])
    read = []
    for spec in schedule:
        if spec.order > 1:
            break
        items, cursor, _, _ = packets.build(store, db, manifest, row, spec)
        assert items and cursor
        db.previous.append(cursor)
        read.append(spec.stageKey)
        if set().union(*(set(p["spanIds"]) for p in db.previous)) == set(spans):
            break  # The existing coverage skip predicate, without the control DB.
    print(
        dict(
            pages=pages,
            skill=skill,
            extra=plan["extra"],
            reads=len(read),
            blocks=[len(p["spanIds"]) for p in db.previous],
        )
    )
    if pages == 5:
        assert plan["extra"] > 0 and len(read) == 1
    elif skill == "paper_reading":
        assert len(schedule) == len(read) + 2 == 6
    else:
        assert len(read) + 1 == 6  # Before the route card fails, reads + wall analysis complete.
        assert schedule[-1].stageKey == "route_card_drafting"
        assert (
            packets.frozen_spec(replace(specs[-1], max_output_tokens=16384), plan).max_output_tokens
            == 8192
        )


@pytest.mark.parametrize("skill", ["problem_definition", "review_diagnosis"])
def test_v1_receipt_matches_original_packer_envelope(skill):
    m = material()
    m.locator = NS(locationId=None, parseVersion="v1", page=None)
    store = NS(
        _segments=lambda *args: [
            ("loc-1", 1, "Results\nObserved latency: 12 ms under fixed load."),
            ("loc-2", 2, "Evaluation\nObserved throughput: 24 tokens/s under fixed load."),
        ]
    )
    db = NS(execute=lambda *args: NS(fetchone=lambda: (2,)))
    originals = MaterialManifestStore._pack_source(store, db, "project", [m], 56000, 24)
    assert len(originals) == 2 and all("endLocationId" in part for part in originals)
    assert "sourceKey" not in originals[0]
    stage = NS(
        stage=WORKFLOWS[skill][0],
        skillKey=skill,
        workflowVersion="v1",
        materials=originals,
        completedArtifacts=(),
        query="q",
        runId="run",
    )
    projected = json.loads(build_prompt(stage).messages[1]["content"])["authorizedExcerpts"]
    reconstructed = [{k: v for k, v in e.items() if k != "displayName"} for e in projected]
    assert reconstructed == originals
    assert (
        hashlib.sha256(canonical(reconstructed).encode()).digest()
        == hashlib.sha256(canonical(originals).encode()).digest()
    )


def test_final_message_overhead_reselects_evidence_groups(monkeypatch):
    spans, issues = paper_spans(1, 100)
    store, db, manifest, row, specs, _ = packet_setup(monkeypatch, spans, issues, request=16384)
    original_prompt = packets.build_prompt

    def expanded(stage):
        context = original_prompt(stage)
        if stage.materials:
            context.messages[1]["content"] += " " * 2048
        return context

    monkeypatch.setattr(packets, "build_prompt", expanded)
    items, cursor, _, _ = packets.build(store, db, manifest, row, specs[1])
    assert cursor and items
    stage = NS(
        stage=specs[1],
        skillKey="paper_reading",
        workflowVersion="research-v2",
        query=manifest.query,
        materials=items,
    )
    assert packets.size(expanded(stage).messages) + packets.FRAME_BYTES <= 16384
    selected = {s["sid"] for s in items}
    units, _ = evidence_groups(spans)
    assert all(not selected.intersection(unit) or selected.issuperset(unit) for unit in units)


def test_exact_selector_preserves_table_rows_and_context(monkeypatch):
    m = material()
    rows, issue = scan(m, [("table", 1, "Table 1: Rate.\nmodel|rate\nA|1\nB|2", {})], {1})
    spans = {s["sid"]: s for s in rows}
    groups, directory = evidence_groups(spans)
    candidates = [([spans[sid] for sid in group], 1) for group in groups]

    def validate(items, info):
        # Force selection-time correction while preserving real table row boundaries.
        return len([s for s in items if s["kind"] == "table"]) <= 1

    selected = packets._select(
        candidates,
        dict(figuresAndTables=directory),
        10000,
        set(),
        groups=directory,
        validate=validate,
    )
    assert selected
    assert len([s for s in selected if s["kind"] == "table"]) == 1
    assert any(s["kind"] == "table_header" for s in selected)
    assert all(s["text"] == spans[s["sid"]]["text"] for s in selected)


@pytest.mark.parametrize("model", ["kimi-k2.5", ""])
def test_fix1_preview_library_real_response_has_one_complete_route_envelope(monkeypatch, model):
    from contextlib import contextmanager

    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig
    from research_workbench.agent_skills import library_preview as library

    body = library.PreviewRequest(
        projectId=EVIDENCE,
        query="Compare latency under fixed load",
        files=[],
        evidenceIds=[],
        requestKey="portable-real-preview-response",
    )
    manifest = NS(id="manifest", digest="unchanged-material-digest")
    view = NS(revision=3, manifest=manifest)
    store = NS(packet_config=AnswerLLMConfig(), final_draft_model=model)
    expected_route = packets.current_final_draft_route(store)
    metadata = packets.route_record(expected_route) | dict(
        request=library.digest(["session", body.model_dump(exclude={"judgmentRefs"})]),
        ranges={},
        expiresAt=1000,
        estimatedMaxCalls=3,
    )
    previous = dict(
        body_json=json.dumps(dict(_preview=metadata)),
        session_id="session",
        study_id=EVIDENCE,
        state="draft",
        digest=manifest.digest,
    )

    class Database:
        def execute(self, sql, args):
            assert "FROM agent_material_manifests" in sql and len(args) == 1
            return NS(fetchone=lambda: previous)

    @contextmanager
    def writer_transaction(**kwargs):
        assert kwargs == dict(owner="owner", authz_version=1, auth_session_hash="auth-session")
        yield NS(db=Database(), control=object())

    store.writer_transaction = writer_transaction
    store._authorize = lambda *args, **kwargs: None
    store._session_project = lambda *args: None
    store._gate = lambda *args, **kwargs: (None, manifest)
    store._view = lambda *args: view
    monkeypatch.setattr(library, "_projection", lambda *args: ([], []))
    # Call the actual public preview function and its common dict return. Only
    # its source/authorization perimeter is synthetic; no model client exists.
    response = library.preview_library(store, ("owner", 1, "auth-session"), "session", body)
    assert response["finalDraftRoute"] == expected_route
    assert response["finalDraftRouteSchemaVersion"] == 1
    assert response["finalDraftRouteDigest"] == packets.digest([1, expected_route])
    assert response["scopeDigest"] == manifest.digest
    assert response["workflowVersion"] == "research-v2"
    assert response["view"] is view
    if model:
        assert response["finalDraftRoute"]["model"] == "kimi-k2.5"
    else:
        assert response["finalDraftRoute"] is None
