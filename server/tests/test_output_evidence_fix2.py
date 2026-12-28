"""Review1 adversarial cases through offline packets and paid MockTransport."""

import json
from types import SimpleNamespace

import pytest
import test_dossier_inheritance as fx
import test_nature_skill_executor as nature

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.claim_checks import research_block
from research_workbench.agent_skills.output_verification import PENDING, verify
from research_workbench.agent_skills.paper_index import digest, scan

env, evidence, manifests, runs, no_network, paper, go, enabled = (
    fx.env,
    fx.evidence,
    fx.manifests,
    fx.runs,
    fx.no_network,
    fx.paper,
    fx.go,
    fx.enabled,
)


@pytest.mark.parametrize("tail", ['{"claims":[', '{"claims":[]}', '```research json\n{"claims":['])
def test_fix2_polluted_tail_cannot_persist_even_a_valid_first_fact(
    runs, paper, go, enabled, env, tail
):
    def respond(key):
        excerpt = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        data = dict(
            claims=[dict(role="fact", statement="We evaluate throughput", spanIds=[excerpt["sid"]])]
        )
        return nature.response(
            fx.reading_body(go, key, "Readable body.")
            + "\n```research\n"
            + json.dumps(data)
            + "\n```\n"
            + tail
        )

    go.failure = respond
    run = fx.start(runs, paper)
    assert run["errorCode"] == "stage_output_invalid" and not run["artifacts"]
    root = f"/api/agent/skill-runs/{run['id']}/"
    assert (
        fx.lib.pins.call(runs, "GET", root + "stage-content?attempt=1").json()["markdown"]
        == "Readable body."
    )
    diag = fx.lib.pins.call(runs, "GET", root + "verification?attempt=1").json()
    assert diag["recovery"]["retryRequired"] and diag["nextAction"] == "retry"
    with env.kb.connection(fx.OWNER) as db:
        for table in ("research_dossier", "agent_skill_artifacts", "research_parent"):
            assert not db.execute("SELECT 1 FROM " + table).fetchone()
    assert len(go.calls) == 1 and go.model_calls == 0


@pytest.mark.parametrize(
    "raw",
    [
        '```research\n{"claims":[',
        "```research",
        '```research json\n{"claims":[',
        'Readable body.\n```research json\n{"claims":[]}\n```',
    ],
)
def test_fix2_abnormal_or_bodyless_appendix_keeps_invalid_reason(
    runs, paper, go, enabled, env, raw
):
    go.failure = lambda key: nature.response(raw)
    run = fx.start(runs, paper)
    assert run["errorCode"] == "stage_output_invalid" and not run["artifacts"]
    root = f"/api/agent/skill-runs/{run['id']}/"
    body = fx.lib.pins.call(runs, "GET", root + "stage-content?attempt=1").json()["markdown"]
    assert "research" not in body and '"claims"' not in body
    assert body == ("Readable body." if raw.startswith("Readable") else "")
    with env.kb.connection(fx.OWNER) as db:
        assert not db.execute("SELECT 1 FROM research_dossier").fetchone()
    assert go.model_calls == 0


@pytest.mark.parametrize(
    "tail",
    [
        "普通中文说明，保留 {}。",
        "Ordinary English explanation with {}.",
        '```python\nconfig = {"claims": []}\n```',
    ],
)
def test_fix2_plain_trailing_prose_and_python_keep_verified_fact(runs, paper, go, enabled, tail):
    def respond(key):
        excerpt = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        data = dict(
            claims=[dict(role="fact", statement="We evaluate throughput", spanIds=[excerpt["sid"]])]
        )
        return nature.response(
            fx.reading_body(go, key, "Readable body.")
            + "\n```research\n"
            + json.dumps(data)
            + "\n```\n"
            + tail
        )

    go.failure = respond
    run = fx.start(runs, paper)
    assert run["state"] == "completed", run
    data = fx.lib.pins.call(runs, "GET", fx.url(run)).json()
    assert data["facts"][0]["statement"] == "We evaluate throughput"
    artifact = run["artifacts"][-1]
    root = f"/api/agent/skill-runs/{run['id']}/"
    body = fx.lib.pins.call(runs, "GET", root + "artifacts/" + artifact["id"]).json()["markdown"]
    assert tail in body and "```research" not in body
    assert go.model_calls == 0


def giant_tables(count, *, conditions=False):
    a = SimpleNamespace(sourceKey="A", pinnedRevision="v1", evidenceId="ea")
    b = SimpleNamespace(sourceKey="B", pinnedRevision="v1", evidenceId="eb")
    caption = "Table 63: Rate under fixed hardware."
    if conditions:
        caption += "\nCondition: same workload on two GPUs."
    lines, issue = scan(
        a,
        [
            (
                "a1",
                1,
                caption + "\nmodel|rate\n" + "\n".join(f"M{i}|{i}" for i in range(count)),
                {},
            ),
            ("a2", 2, "Extra|123", {}),
        ],
        {1, 2},
    )
    other, other_issue = scan(
        b,
        [
            (
                "b",
                7,
                "Results\nFigure 31: Workload results.\nExplanation.\nTable 32: Rate.\nmodel|rate\nChat|25",
                {},
            )
        ],
        {7},
    )
    return (
        {s["sid"]: s for s in lines},
        {"ea": issue},
        {s["sid"]: s for s in other},
        {"eb": other_issue},
    )


def simulated_packet(monkeypatch, spans, issues, *, window, sent=(), tokens=12288):
    monkeypatch.setattr(packets, "index", lambda *args: (spans, issues))
    spec = nature.WORKFLOWS["paper_reading"][0]
    plan = dict(
        index=digest([spans, issues]), ranges={}, window=window, output={spec.stageKey: tokens}
    )
    checkpoint = json.dumps(dict(paper=plan))
    row = dict(checkpoint_json=checkpoint, run_id="r", skill_key="paper_reading")
    db = SimpleNamespace(
        execute=lambda sql, *args: [(json.dumps(dict(spanIds=list(sent))),)]
        if "part=-2" in sql and sent
        else []
    )
    items, cursor, _, _ = packets.build(
        None, db, SimpleNamespace(query="Review workloads and ablations", materials=()), row, spec
    )
    assert row["checkpoint_json"] == checkpoint
    return items, cursor


@pytest.mark.parametrize("count,window", [(1500, 128000), (500, 22000)])
def test_fix2_large_source_never_discards_small_source(monkeypatch, count, window):
    a, ai, b, bi = giant_tables(count)
    alone, _ = simulated_packet(monkeypatch, b, bi, window=window)
    assert len(alone) == 6
    items, cursor = simulated_packet(monkeypatch, a | b, ai | bi, window=window)
    assert cursor and {s["sid"] for s in items if s["sourceKey"] == "B"} == set(b)
    coverage = items[0]["evidenceCoverage"]
    assert any(
        g["sourceKey"] == "A" and g["reason"] == "oversize_table" for g in coverage["sourceGaps"]
    )
    assert all(not e["complete"] for e in coverage["figuresAndTables"] if e["sourceKey"] == "A")
    assert all(s["text"] == (a | b)[s["sid"]]["text"] for s in items)


def test_fix2_single_503_span_table_makes_finite_complete_row_progress(monkeypatch):
    spans, issues, _, _ = giant_tables(500)
    assert len(spans) == 503
    data = {sid for sid, s in spans.items() if s["kind"] == "table"}
    context = set(spans) - data
    sent = set()
    for _ in range(len(data)):
        items, cursor = simulated_packet(monkeypatch, spans, issues, window=22000, sent=sent)
        assert cursor and items
        selected = {s["sid"] for s in items}
        assert context <= selected and (selected - sent) & data
        for s in items:
            assert s["text"] == spans[s["sid"]]["text"]
        coverage = items[0]["evidenceCoverage"]
        (fragment,) = coverage["tableFragments"]
        assert fragment["partial"] and fragment["selectedRows"] == len(selected & data)
        assert not any(e["complete"] for e in coverage["figuresAndTables"])
        sent.update(selected)
        assert fragment["remainingRows"] == len(data - sent)
        if data <= sent:
            break
    else:
        pytest.fail("Fragmentation did not finish despite one complete row per call")
    items, _ = simulated_packet(monkeypatch, spans, issues, window=22000, sent=sent)
    (fragment,) = items[0]["evidenceCoverage"]["tableFragments"]
    assert fragment["replay"] and fragment["remainingRows"] == 0


def test_fix2_table_fragments_repeat_conditions_and_headers(monkeypatch):
    spans, issues, _, _ = giant_tables(500, conditions=True)
    sent = set()
    for _ in range(2):
        items, cursor = simulated_packet(monkeypatch, spans, issues, window=22000, sent=sent)
        assert cursor and items
        assert any(s["text"] == "Condition: same workload on two GPUs." for s in items)
        assert any(s["kind"] == "table_header" for s in items)
        assert all(s["headers"] == [["model", "rate"]] for s in items if s["kind"] == "table")
        selected = {s["sid"] for s in items}
        assert selected - sent
        sent.update(selected)


@pytest.mark.parametrize("cap,expected", [(4096, 4096), (16384, 8192)])
def test_fix2_resume_applies_current_cap_without_mutating_plan(
    runs, paper, env, enabled, go, monkeypatch, cap, expected
):
    monkeypatch.setenv("NATURE_SKILL_MAX_OUTPUT_TOKENS", "8192")
    go.failure = lambda key: nature.response("Readable draft.", reason="length")
    initial = fx.lib.confirm(
        runs, fx.lib.post(runs, [paper]).json(), workflowVersion="research-v2"
    ).json()
    failed = fx.lib.wf.get(runs, initial).json()
    assert failed["errorCode"] == "output_length"
    with env.kb.connection(fx.OWNER) as db:
        before = json.loads(
            db.execute("SELECT checkpoint_json FROM agent_skill_runs").fetchone()[0]
        )["paper"]
    monkeypatch.setenv("NATURE_SKILL_MAX_OUTPUT_TOKENS", str(cap))
    go.failure = lambda key: nature.response(
        fx.reading_body(go, key, "Readable result using current authorized evidence.")
    )
    response = fx.lib.pins.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{failed['id']}/resume",
        json=dict(expectedRevision=failed["revision"], requestKey="resume-capped"),
    )
    assert response.status_code == 202
    final = fx.lib.wf.get(runs, initial).json()
    assert final["state"] == "completed", final
    assert [p["max_tokens"] for p in go.payloads] == [8192, expected, expected, expected]
    assert all(
        f"输出上限 {expected} tokens" in p["messages"][0]["content"] for p in go.payloads[1:]
    )
    with env.kb.connection(fx.OWNER) as db:
        after = json.loads(
            db.execute("SELECT checkpoint_json FROM agent_skill_runs").fetchone()[0]
        )["paper"]
    assert after == before and set(after["output"].values()) == {8192}
    assert go.model_calls == 0


@pytest.mark.parametrize(
    "skill,statement",
    [
        ("review_diagnosis", "作者未开展消融实验。"),
        ("problem_definition", "消融实验缺失。"),
        ("method_design", "缺乏消融/负载评估。"),
        ("review_diagnosis", "No ablation experiments were provided."),
        ("method_design", "Table 27: No workload is evaluated."),
    ],
)
def test_fix2_absence_guard_uses_authorized_directory_locations(skill, statement):
    stage = SimpleNamespace(stage=nature.WORKFLOWS[skill][0], skillKey=skill, attempt=1)
    directory = dict(
        scannedPagesBySource={"A": [7, 12]},
        figuresAndTables=[
            dict(
                sourceKey="A",
                page=7,
                label="table 27",
                title="Table 27: Ablation over workloads.",
                topics=["ablation", "workload"],
                complete=False,
            )
        ],
        sections=[dict(sourceKey="A", page=12, title="Workload evaluation", topics=["workload"])],
    )
    materials = [
        dict(
            evidenceId="ea",
            sourceKey="A",
            page=1,
            text="Current excerpt.",
            evidenceCoverage=directory,
        )
    ]
    body, diag = verify(stage, statement, materials)
    assert body == statement + "\n" + PENDING
    issue = next(i for i in diag["issues"] if i["code"] == "unverified_absence")
    assert issue["recheckLocations"][0] == dict(
        sourceIndex=1, page=7, label="Table 27", complete=False
    )
    assert all(loc["label"] != "Table 4" for loc in issue["recheckLocations"])
    assert "sourceKey" not in json.dumps(diag)
    assert any(c["code"] == "missing_citation" for c in diag["codes"])
    assert "Table 4" not in body


def test_recheck_locations_are_bounded_public_ordinals_with_nullable_coordinates():
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    private = "local_file:00000000-1111-4222-8333-444444444444"
    entries = [
        dict(
            sourceKey=private, page=i, label=f"Table {i}", topics=["ablation"], complete=bool(i % 2)
        )
        for i in range(1, 20)
    ]
    entries.insert(
        0, dict(sourceKey=private, page=-1, label="/tmp/private/location", topics=["ablation"])
    )
    entries.insert(2, entries[1].copy())
    materials = [
        dict(
            evidenceId="e",
            sourceKey=private,
            text="Original.",
            evidenceCoverage=dict(scannedPagesBySource={private: [1]}, figuresAndTables=entries),
        )
    ]
    body, diag = verify(stage, "没有消融实验。", materials)
    locations = next(
        i["recheckLocations"] for i in diag["issues"] if i["code"] == "unverified_absence"
    )
    assert body == "没有消融实验。\n" + PENDING and len(locations) == 12
    assert locations[0] == dict(sourceIndex=1, page=None, label=None, complete=False)
    assert len({(i["sourceIndex"], i["page"], i["label"]) for i in locations}) == 12
    assert {i["complete"] for i in locations} == {True, False}
    for loc in locations:
        assert set(loc) == {"sourceIndex", "page", "label", "complete"}
        assert type(loc["sourceIndex"]) is int and loc["sourceIndex"] > 0
        assert loc["page"] is None or type(loc["page"]) is int and loc["page"] > 0
        assert loc["label"] is None or len(loc["label"]) <= 80
    assert all(
        secret not in json.dumps(diag)
        for secret in ("sourceKey", private, "/tmp/private", "00000000-1111")
    )


@pytest.mark.parametrize(
    "statement",
    [
        "We know the workload was tested.",
        "A known ablation was performed.",
        "Normal workloads were evaluated.",
    ],
)
def test_fix2_english_negative_words_do_not_match_inside_words(statement):
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    body, diag = verify(stage, statement, ())
    assert body == statement and not any(c["code"] == "unverified_absence" for c in diag["codes"])


@pytest.mark.parametrize("gap", [" ", "\t", "\u3000", "\u00a0"])
def test_fix2_spaced_placeholder_and_real_sid_control(gap):
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    good = "[a1b2c3d4e5f60718]"
    body, diag = verify(stage, f"[{gap}SiD{gap}] {good} [\nSID\n]", ())
    assert body == f"{PENDING} {good} [\nSID\n]"
    assert next(c["count"] for c in diag["codes"] if c["code"] == "literal_sid") == 1


@pytest.mark.parametrize("reverse", [False, True])
def test_projected_location_dedup_cannot_promote_filtered_labels(reverse):
    from research_workbench.agent_skills.output_verification import absence_locations

    entries = [
        dict(sourceKey="source", page=7, label=label, complete=True) for label in ("Results", "")
    ]
    if reverse:
        entries.reverse()
    material = dict(evidenceId="e", text="Original.", evidenceCoverage=dict(sections=entries))
    assert absence_locations("缺少消融实验。", (material,)) == [
        dict(sourceIndex=1, page=7, label=None, complete=False)
    ]


def test_fix2_ellipsis_sid_placeholder_context_and_no_false_positives():
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    body, diag = verify(stage, "时延 [8140...] 与 [12ab…] 引文。", ())
    assert body == f"时延 {PENDING} 与 {PENDING} 引文。"
    assert next(c["count"] for c in diag["codes"] if c["code"] == "literal_sid") == 2
    untouched = "arr[8140...] $x[8140...]$ [dead...] [1234...](https://example.org)"
    body, diag = verify(stage, untouched, ())
    assert body == untouched
    assert not any(c["code"] == "literal_sid" for c in diag["codes"])


def test_fix2_nonresearch_code_is_preserved_and_markdown_table_stays_a_table():
    raw = 'Readable.\n```research\n{"claims":[]}\n```\n```python\nx = {"claims": []}\n```\nNormal {} prose.'
    body, data, codes, _ = research_block(raw)
    assert data == {"claims": []} and codes == [] and 'x = {"claims": []}' in body
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    body, diag = verify(stage, "| 作者未开展消融实验 | 待查 |\n", ())
    assert body == "| 作者未开展消融实验 | 待查 |\n" and body.rstrip().endswith("|")
    assert any(i["code"] == "unverified_absence" for i in diag["issues"])


def test_fix2_competing_affordable_reservations_do_not_deadlock_or_starve():
    candidates = []
    for source in ("A", "B"):
        items = [dict(sourceKey=source, sid=source, kind="body", text="Evidence. " * 60)]
        candidates.append((items, packets._cost(items)))
    reservations = dict(
        sourceGaps=[dict(sourceKey=s, reason="packet_budget", deferred=True) for s in ("A", "B")],
        tableFragments=[],
    )
    overhead = (
        packets.size(json.dumps(reservations, ensure_ascii=False, separators=(",", ":"))) + 128
    )
    available = overhead + candidates[0][1] * 3 // 2
    first = packets._select(candidates, {}, available, set())
    assert first and len(first) == 1
    sent = {s["sid"] for s in first}
    second = packets._select(candidates, {}, available, sent)
    assert second and {s["sid"] for s in second} - sent


@pytest.mark.parametrize("states", [(True, False), (False, True)])
def test_authoritative_directory_conflicting_completeness_is_conservative(states):
    from research_workbench.agent_skills.output_verification import absence_locations

    private = "local_file:00000000-1111-4222-8333-444444444444"
    entries = [dict(sourceKey=private, page=7, label="Table 3", complete=value) for value in states]
    material = dict(
        evidenceId="e",
        sourceKey=private,
        page=7,
        text="Original.",
        evidenceCoverage=dict(figuresAndTables=entries),
    )
    expected = [dict(sourceIndex=1, page=7, label="Table 3", complete=False)]
    assert absence_locations("缺少消融实验。", (material,)) == expected
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    body, diag = verify(stage, "缺少消融实验。", (material,))
    assert body == "缺少消融实验。\n" + PENDING
    assert (
        next(i["recheckLocations"] for i in diag["issues"] if i["code"] == "unverified_absence")
        == expected
    )
    assert all(value not in json.dumps(diag) for value in ("sourceKey", private, "00000000-1111"))


@pytest.mark.parametrize("reverse", [False, True])
def test_real_packet_directory_cannot_borrow_complete_timings_for_missing_ablation(reverse):
    from research_workbench.agent_skills.output_verification import absence_locations
    from research_workbench.agent_skills.paper_index import evidence_groups

    source = "local_file:00000000-1111-4222-8333-444444444444"
    material = SimpleNamespace(sourceKey=source, pinnedRevision="v1", evidenceId="e")
    spans, _ = scan(
        material,
        [
            ("timings", 7, "Table 3. Timings", {}),
            ("ablation", 7, "Table 03. Ablation", {}),
        ],
        {7},
    )
    by_sid = {s["sid"]: s for s in spans}
    _, directory = evidence_groups(by_sid)
    assert len(directory) == 2 and {e["label"] for e in directory} == {"table 3", "table 03"}
    selected = [s for s in spans if s["text"] == "Table 3. Timings"]
    assert len(selected) == 1
    memberships = {(e["sourceKey"], e["page"], e["label"]): set(e["spanIds"]) for e in directory}
    base = dict(
        scannedPagesBySource={source: [7]},
        figuresAndTables=[{k: v for k, v in e.items() if k != "spanIds"} for e in directory],
    )
    coverage = packets._packet_directory(base, memberships, selected, [], [], 100000)
    assert coverage and not coverage["directoryTruncated"]
    timings, ablation = coverage["figuresAndTables"]
    assert timings["title"] == "Table 3. Timings" and timings["complete"] is True
    assert timings["topics"] == []
    assert ablation["title"] == "Table 03. Ablation" and ablation["complete"] is False
    assert ablation["topics"] == ["ablation"]
    if reverse:
        coverage = coverage | dict(figuresAndTables=list(reversed(coverage["figuresAndTables"])))
    items = [selected[0] | dict(evidenceCoverage=coverage)]
    locations = absence_locations("缺少消融实验。", items)
    assert len(locations) == 1 and locations[0]["complete"] is False
    assert locations[0]["sourceIndex"] == 1 and locations[0]["page"] == 7
    assert locations[0]["label"] in {"Table 3", "Table 03"}
    assert set(locations[0]) == {"sourceIndex", "page", "label", "complete"}
    assert source not in json.dumps(locations) and "sourceKey" not in json.dumps(locations)


@pytest.mark.parametrize("invalid_page", [True, False])
@pytest.mark.parametrize("invalid_complete", [True, False])
@pytest.mark.parametrize("reverse", [False, True])
def test_boolean_directory_pages_never_collide_with_integer_page_one(
    invalid_page, invalid_complete, reverse
):
    from research_workbench.agent_skills.output_verification import absence_locations

    entries = [
        dict(sourceKey="S", page=invalid_page, label="Table 3", complete=invalid_complete),
        dict(sourceKey="S", page=1, label="Table 3", complete=True),
    ]
    if reverse:
        entries.reverse()
    material = dict(
        evidenceId="e", text="Original.", evidenceCoverage=dict(figuresAndTables=entries)
    )
    locations = absence_locations("缺少消融实验。", (material,))
    assert len(locations) == 2
    assert {loc["page"]: loc["complete"] for loc in locations} == {None: False, 1: True}
    assert all(loc["page"] is None or type(loc["page"]) is int for loc in locations)
    assert all(set(loc) == {"sourceIndex", "page", "label", "complete"} for loc in locations)


@pytest.mark.parametrize("complete", [True, False])
def test_caption_without_declaration_preserves_authoritative_table_completeness(complete):
    from research_workbench.agent_skills.output_verification import absence_locations

    entry = dict(sourceKey="S", page=7, label="Table 32", complete=complete, topics=["ablation"])
    material = dict(
        evidenceId="e",
        sourceKey="S",
        page=7,
        kind="caption",
        text="Table 32. Ablation",
        evidenceCoverage=dict(figuresAndTables=[entry]),
    )
    assert absence_locations("缺少消融实验。", (material,)) == [
        dict(sourceIndex=1, page=7, label="Table 32", complete=complete)
    ]
