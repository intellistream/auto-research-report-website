import json
from pathlib import Path
from types import SimpleNamespace

import pytest
import test_library_preview as lib
import test_nature_skill_executor as nature

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.evidence_packet import coverage, order, packet, schedule
from research_workbench.agent_skills.paper_index import digest, evidence_groups, scan

env, evidence, manifests, runs, no_network, paper, go = (
    lib.env,
    lib.evidence,
    lib.manifests,
    lib.runs,
    lib.no_network,
    lib.paper,
    nature.go,
)
m = SimpleNamespace(sourceKey="source", pinnedRevision="v1", evidenceId="e")


@pytest.mark.parametrize("n", [15, 19, 30])
def test_physical_order_and_empty_pages(n):
    pages = set(range(1, n + 1))
    rows = [
        (str(p), p, "Appendix\nlast" if p == n else f"paragraph {p}", {}) for p in pages - {1, 2, 3}
    ]
    rows.extend(
        [
            ("right", 2, "R", {"column": 1}),
            ("left", 2, "L", {"column": 0}),
            ("eq", 3, "Y = � (1)", {"kind": "formula"}),
        ]
    )
    spans, issues = scan(m, rows, pages, [1, 3])
    assert [s["text"] for s in spans[:2]] == ["L", "R"]
    assert issues["unparsed"] == [1] and issues["visualPendingPages"] == [1, 3]
    assert spans[2]["needsCheck"] and spans[2]["after"] == spans[3]["sid"]
    assert spans[-1]["sectionPath"] == ["Appendix"] and "bbox" not in spans[-1]
    by_id = {s["sid"]: s for s in spans}
    stats = coverage(by_id, list(by_id)[:3], list(by_id)[:1])
    assert (
        stats["sent"] == [2, 3]
        and stats["cited"] == [2]
        and stats["verified"] == []
        and not stats["full"]
    )
    assert coverage(by_id, by_id)["full"]
    other = spans[0] | dict(sid="other", sourceKey="B")
    assert "other" in order(by_id | {"other": other}, "last")[:2]
    first = packet("r", "stage", 1, "h", spans)
    spans[0]["locationId"] = "mutated"
    assert packet("r", "stage", 1, "h", spans)["digest"] != first["digest"]


def test_tables():
    spans, _ = scan(
        m,
        [
            ("a", 1, "model|latency\nname|seconds\nA|1", {}),
            ("b", 2, "B|2", {}),
            ("c", 4, "C|3", {}),
        ],
        {1, 2, 4},
    )
    assert spans[3]["headers"] == [["model", "latency"], ["name", "seconds"]]
    assert spans[3]["cells"] == ["2"]
    assert spans[-1]["kind"] == "locator_only" and not spans[-1]["text"]
    assert len(schedule(nature.WORKFLOWS["method_design"], 2)) == 4


@pytest.mark.parametrize(
    "pages", [[[0, 1]], [[1, 3]], [[2, 1]], [[1, 2], [2, 2]], [[True, 1]], [[1]], [[2, 2], [1, 1]]]
)
def test_ranges(paper, runs, monkeypatch, pages):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    assert lib.post(runs, [paper | dict(pages=pages)]).status_code == 422


def test_frozen_subset(paper, runs, monkeypatch, go):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    go.failure = lambda key: nature.response("待核对")
    preview = lib.post(runs, [paper | dict(pages=[[1, 1]])]).json()
    assert preview["files"][0]["selectedRanges"] == [[1, 1]]
    assert lib.confirm(runs, preview).status_code == 422
    assert lib.confirm(runs, preview, workflowVersion="research-v2").status_code == 202
    for payload in go.payloads:
        assert {
            s["page"] for s in json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        } == {1}
    assert go.calls and go.model_calls == 0


def test_packet_rechecked_before_send(paper, runs, monkeypatch, go):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    original = runs.runs.admit_model_request

    def corrupt(identity, lease, spec, attempt, call, materials):
        changed = [s | dict(page=99) for s in materials]
        return original(identity, lease, spec, attempt, call, changed)

    monkeypatch.setattr(runs.runs, "admit_model_request", corrupt)
    preview = lib.post(runs, [paper]).json()
    result = lib.confirm(runs, preview, workflowVersion="research-v2").json()
    assert lib.wf.get(runs, result).json()["state"] != "completed"
    assert not go.calls


@pytest.mark.parametrize("initial,current", [("kimi-k2.5", ""), ("", "kimi-k2.5")])
def test_final_route_preview_drift_rolls_back_confirmation_without_charge(
    paper, runs, monkeypatch, go, initial, current
):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    runs.manifests.packet_config = runs.runner.executor.config
    runs.runs.final_draft_model = runs.manifests.final_draft_model = initial
    preview = lib.post(runs, [paper]).json()
    assert (preview["finalDraftRoute"] is not None) == bool(initial)
    runs.runs.final_draft_model = runs.manifests.final_draft_model = current
    result = lib.confirm(runs, preview, workflowVersion="research-v2")
    assert result.status_code == 409, result.text
    assert result.json()["detail"]["code"] == "model_route_conflict"
    assert not go.calls and not nature.calls(runs)
    with runs.env.kb.connection(lib.OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_skill_runs").fetchone()
        assert (
            db.execute(
                "SELECT state FROM agent_material_manifests WHERE manifest_id=?",
                (preview["manifestId"],),
            ).fetchone()[0]
            == "draft"
        )


def test_final_route_resume_drift_rejected_without_new_call(paper, runs, monkeypatch, go):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    runs.manifests.packet_config = runs.runner.executor.config
    runs.runs.final_draft_model = runs.manifests.final_draft_model = "kimi-k2.5"
    go.failure = lambda key: nature.response("", usage=True)
    initial = lib.confirm(
        runs, lib.post(runs, [paper]).json(), workflowVersion="research-v2"
    ).json()
    failed = lib.wf.get(runs, initial).json()
    assert failed["state"] == "failed", failed
    before = nature.calls(runs)
    assert len(before) == 1 and before[0]["state"] == "completed"
    runs.runs.final_draft_model = runs.manifests.final_draft_model = ""
    result = lib.pins.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{failed['id']}/resume",
        json=dict(expectedRevision=failed["revision"], requestKey="resume-route-drift"),
    )
    assert result.status_code == 409 and result.json()["detail"]["code"] == "model_route_conflict"
    assert nature.calls(runs) == before and len(go.calls) == 1


def test_bounded_cursors(paper, runs, env, monkeypatch, go):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    runs.runs.paper_window = 23000
    runs.manifests.packet_config = SimpleNamespace(context_window_tokens=23000)
    expected = 2 + packets.MAX_EXTRA
    with env.kb.transaction(lib.OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            ("\n".join(f"paragraph {i} " + ("x" * 1200) for i in range(160)),),
        )
    go.failure = lambda key: nature.response("结果待核对")
    result = lib.confirm(
        runs,
        lib.post(runs, [paper]).json(),
        workflowVersion="research-v2",
        skillKey="method_design",
    ).json()
    final = lib.wf.get(runs, result).json()
    assert final["errorCode"] == "packet_budget_exhausted", str(final)
    assert len(go.calls) == expected and len(set(go.calls)) == expected
    assert all(a["state"] == "partial" for a in final["artifacts"])
    with env.kb.connection(lib.OWNER) as db:
        cursors = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT body_json FROM research_stage_record WHERE part=-2 ORDER BY rowid"
            )
        ]
        assert [p["chunk"] for p in cursors] == list(range(expected))
        assert len({p["digest"] for p in cursors}) == expected
        assert len({p["request"] for p in cursors}) == expected
        assert not db.execute("SELECT 1 FROM research_stage_record WHERE part=-3").fetchone()
        assert len({p["planHash"] for p in cursors}) == 1
    assert len(nature.calls(runs)) == expected


def test_native_geometry_and_offsets():
    rows = [
        (str(x) + str(y), 1, text, dict(bbox=[x, y, x + 40, y + 10], pageWidth=100, charStart=3000))
        for x, y, text in [
            (55, 10, "right"),
            (0, 10, "impro-\nvement"),
            (55, 30, "end"),
            (0, 30, "left"),
        ]
    ]
    spans, _ = scan(m, rows, {1})
    assert [s["text"] for s in spans] == ["improvement", "left", "right", "end"]
    assert spans[0]["removedOffsets"] == [5] and spans[0]["blockOffset"] == 3000


def test_unsent_packet_has_no_completed_cursor(paper, runs, env, monkeypatch, go):
    import errno

    import httpx

    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")

    def offline(key):
        raise httpx.ConnectError("offline") from ConnectionRefusedError(
            errno.ECONNREFUSED, "refused"
        )

    go.failure = offline
    preview = lib.post(runs, [paper]).json()
    result = lib.confirm(runs, preview, workflowVersion="research-v2").json()
    assert lib.wf.get(runs, result).json()["state"] != "completed"
    assert len(go.calls) == 2
    assert env.control.get_daily_usage_summary(lib.OWNER)["turns"] == 0
    with env.kb.connection(lib.OWNER) as db:
        assert not db.execute("SELECT 1 FROM research_stage_record WHERE part<0").fetchone()
        assert not db.execute("SELECT 1 FROM research_dossier").fetchone()


def test_sentence_links_require_every_physical_line():
    from research_workbench.agent_skills.claim_checks import check

    raw = "Closed. We did\nnot\nmeasure speedup. Done.\n\nIndependent\n- List item\n# Heading\nNew."
    lines, _ = scan(m, [("loc", 1, raw, {})], {1})
    spans = {s["sid"]: s for s in lines}
    for s in lines:
        assert raw[s["start"] : s["end"]] == s["text"]

    def supports(text, *indices):
        proposal = dict(role="fact", statement=text, spanIds=[lines[i]["sid"] for i in indices])
        return check(proposal, spans, 1)["status"] == "supported"

    assert supports("Closed.", 0) and supports("Done.", 2)
    assert supports("We did not measure speedup.", 0, 1, 2)
    assert not supports("We did measure speedup.", 0, 2)
    assert not supports("measure speedup.", 2)
    assert not supports("We did", 0)
    assert not supports("not measure speedup.", 1, 2)
    assert not supports("We did not measure speedup.", 2, 1, 0)
    assert supports("Independent", 3) and supports("- List item", 4) and supports("New.", 6)


@pytest.mark.parametrize(
    "title",
    [
        "4. Results",
        "1. Introduction",
        "4.2 Results",
        "A.1 Appendix",
        "三、实验设置",
        "实验设置",
        "实验结果：",
        "Abstract:",
        "Evaluation",
        "# New section",
    ],
)
def test_only_independent_titles_end_a_sentence(title):
    lines, _ = scan(m, [("loc", 1, title + "\nEvidence follows.", {})], {1})
    assert [s["kind"] for s in lines] == ["heading", "body"]
    assert lines[1]["sectionPath"] == [title] and "continuesFrom" not in lines[1]


@pytest.mark.parametrize(
    "prefix",
    [
        "Results do not establish that",
        "Evaluation shows that",
        "实验并未证明",
        "4. Results do not establish that",
        "方法并不能说明",
    ],
)
def test_prose_is_not_a_section_boundary(prefix):
    lines, _ = scan(m, [("loc", 1, prefix + "\nthroughput improved.", {"kind": "heading"})], {1})
    assert [s["kind"] for s in lines] == ["body", "body"]
    assert lines[1]["continuesFrom"] == lines[0]["sid"]


def sarathi_index(mode):
    # Exact PyMuPDF physical-page text from the Item 130 blind run, all 19
    # pages to reproduce real first-packet pressure rather than three easy pages.
    fixture = Path(__file__).parent / "fixtures" / "sarathi"
    rows = []
    for page in range(1, 20):
        raw = (fixture / f"{page}.txt").read_text(encoding="utf-8")
        parts = raw.splitlines() if mode == "line" else [raw]
        rows.extend((f"{page}-{n}", page, text, {}) for n, text in enumerate(parts))
    lines, issue = scan(m, rows, set(range(1, 20)))
    return {s["sid"]: s for s in lines}, {"e": issue}


def first_packet(
    monkeypatch, spans, issues, *, window=128000, query="Compare throughput", tokens=12288
):
    monkeypatch.setattr(packets, "index", lambda *args: (spans, issues))
    spec = nature.WORKFLOWS["paper_reading"][0]
    plan = dict(
        index=digest([spans, issues]), ranges={}, window=window, output={spec.stageKey: tokens}
    )
    row = dict(checkpoint_json=json.dumps(dict(paper=plan)), run_id="r", skill_key="paper_reading")
    db = SimpleNamespace(execute=lambda *args: [])
    items, cursor, _, _ = packets.build(
        None, db, SimpleNamespace(query=query, materials=()), row, spec
    )
    return items, cursor


@pytest.mark.parametrize("mode", ["page", "line"])
@pytest.mark.parametrize("query", ["Compare throughput", "核查消融与两类负载，定位性能条件"])
def test_sarathi_first_packet_contains_complete_measurement_groups(monkeypatch, mode, query):
    spans, issues = sarathi_index(mode)
    items, cursor = first_packet(monkeypatch, spans, issues, query=query)
    assert cursor and len(items) < len(spans)
    page12 = "\n".join(s["text"] for s in items if s["page"] == 12)
    for expected in ("Yi-34B", "openchat_sharegpt4", "strict SLO", "4.0×", "Orca", "3.7×", "vLLM"):
        assert expected in page12, (mode, expected, page12)
    assert any(
        all(
            t in "\n".join(spans[i]["text"] for i in group)
            for t in ("strict SLO", "4.0×", "Orca", "3.7×", "vLLM", "Yi-34B", "openchat_sharegpt4")
        )
        for group in evidence_groups(spans)[0]
    )
    page14 = "\n".join(s["text"] for s in items if s["page"] == 14)
    for expected in (
        "Figure 14",
        "512",
        "1024",
        "2048",
        "25%",
        "Table 4",
        "two A100s",
        "128 requests",
        "openchat_sharegpt4",
        "arxiv_summarization",
        "0.14",
        "0.17",
        "0.76",
        "3.90",
    ):
        assert expected in page14, (mode, expected, page14)
    selected = set(cursor["spanIds"])
    for group in evidence_groups(spans)[0]:
        assert not (selected & set(group)) or set(group) <= selected
    directory = items[0]["evidenceCoverage"]
    assert directory["scannedPagesBySource"] == {"source": list(range(1, 20))}
    assert all(t["complete"] for t in directory["figuresAndTables"] if t["page"] == 14)
    assert "未核实/需回查原文" in directory["rule"]


def test_packet_skips_oversize_table_whole_and_preserves_frozen_budget(monkeypatch):
    lines, issue = scan(
        m,
        [
            (
                "loc",
                1,
                "Independent sentence.\n\nmodel|latency\n"
                + "\n".join(f"M{i}|{i}" for i in range(80))
                + "\nTable 1: Measurements.\n",
                {},
            )
        ],
        {1},
    )
    spans = {s["sid"]: s for s in lines}
    items, cursor = first_packet(monkeypatch, spans, {"e": issue}, window=17000, tokens=8192)
    assert cursor and items and not any("Table 1" in s["text"] for s in items)
    assert not items[0]["evidenceCoverage"]["figuresAndTables"][0]["complete"]
    assert (
        packets.frozen_spec(
            nature.WORKFLOWS["paper_reading"][0], dict(output={"ingest_evidence": 8192})
        ).max_output_tokens
        == 8192
    )
    assert not any(s["kind"] in {"table", "table_header"} for s in items)


def test_old_8192_plan_survives_new_defaults_and_paid_retry(paper, runs, env, monkeypatch, go):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    with monkeypatch.context() as old:
        old.setenv("NATURE_SKILL_MAX_OUTPUT_TOKENS", "8192")
        go.failure = lambda key: nature.response(
            '可读残稿\n```research\n{"claims":[', reason="length"
        )
        preview = lib.post(runs, [paper]).json()
        initial = lib.confirm(runs, preview, workflowVersion="research-v2").json()
    failed = lib.wf.get(runs, initial).json()
    assert failed["errorCode"] == "output_length" and not failed["artifacts"]
    root = f"/api/agent/skill-runs/{initial['id']}/"
    assert (
        lib.pins.call(runs, "GET", root + "stage-content?attempt=1").json()["markdown"]
        == "可读残稿"
    )
    diag = lib.pins.call(runs, "GET", root + "verification?attempt=1").json()
    assert diag["recovery"]["retryRequired"] and diag["nextAction"] == "retry"
    with env.kb.connection(lib.OWNER) as db:
        assert not db.execute("SELECT 1 FROM research_dossier").fetchone()
    from test_dossier_inheritance import reading_body

    go.failure = lambda key: nature.response(
        reading_body(go, key, "有条件的分析仍需结合注入的原文核验。")
    )
    response = lib.pins.call(
        runs,
        "POST",
        root + "resume",
        json=dict(expectedRevision=failed["revision"], requestKey="old-plan-retry"),
    )
    assert response.status_code == 202, response.text
    final = lib.wf.get(runs, initial).json()
    assert final["state"] == "completed", final
    assert [p["max_tokens"] for p in go.payloads] == [8192] * 4
    with env.kb.connection(lib.OWNER) as db:
        saved = json.loads(db.execute("SELECT checkpoint_json FROM agent_skill_runs").fetchone()[0])
        assert set(saved["paper"]["output"].values()) == {8192}
    assert go.model_calls == 0


@pytest.mark.parametrize("title_first", [False, True])
def test_table_title_headers_and_rows_are_an_atomic_group(title_first):
    table = "model|latency\nA|1.04\nB|0.14"
    caption = "Table 1: Latencies on two A100s, using 128 requests."
    raw = caption + "\n" + table if title_first else table + "\n" + caption
    lines, _ = scan(m, [("loc", 1, raw, {})], {1})
    spans = {s["sid"]: s for s in lines}
    units, _ = evidence_groups(spans)
    assert units == [list(spans)]


@pytest.mark.parametrize("reason", ["stop", "length"])
def test_invalid_appendix_never_creates_an_artifact_or_verified_claim(
    paper, runs, env, monkeypatch, go, reason
):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    go.failure = lambda key: nature.response(
        '可读残稿\n```research\n{"claims":[{"statement":"broken\n```', reason=reason
    )
    preview = lib.post(runs, [paper]).json()
    result = lib.confirm(runs, preview, workflowVersion="research-v2").json()
    failed = lib.wf.get(runs, result).json()
    assert failed["errorCode"] == ("stage_output_invalid" if reason == "stop" else "output_length")
    root = f"/api/agent/skill-runs/{failed['id']}/"
    assert (
        lib.pins.call(runs, "GET", root + "stage-content?attempt=1").json()["markdown"]
        == "可读残稿"
    )
    diagnostic = lib.pins.call(runs, "GET", root + "verification?attempt=1").json()
    assert "research_json_invalid" in {c["code"] for c in diagnostic["codes"]}
    assert diagnostic["recovery"]["retryRequired"]
    with env.kb.connection(lib.OWNER) as db:
        for table in ("research_dossier", "agent_skill_artifacts", "research_parent"):
            assert not db.execute("SELECT 1 FROM " + table).fetchone()
    assert len(go.calls) == 1 and go.model_calls == 0
