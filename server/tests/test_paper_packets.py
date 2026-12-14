import json
from types import SimpleNamespace

import pytest
import test_library_preview as lib
import test_nature_skill_executor as nature

from research_workbench.agent_skills.evidence_packet import coverage, order, packet, schedule
from research_workbench.agent_skills.paper_index import scan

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


def test_bounded_cursors(paper, runs, env, monkeypatch, go):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    runs.runs.paper_window = 23000
    with env.kb.transaction(lib.OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            ("\n".join(f"paragraph {i} " + ("x" * 1200) for i in range(40)),),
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
    assert len(go.calls) == 4 and len(set(go.calls)) == 4
    with env.kb.connection(lib.OWNER) as db:
        packets = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT body_json FROM research_stage_record WHERE part=-2 ORDER BY rowid"
            )
        ]
        assert [p["chunk"] for p in packets] == list(range(4))
        assert len({p["digest"] for p in packets}) == 4
        assert len({p["request"] for p in packets}) == 4
        assert not db.execute("SELECT 1 FROM research_stage_record WHERE part=-3").fetchone()
        assert len({p["planHash"] for p in packets}) == 1
    assert len(nature.calls(runs)) == 4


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
