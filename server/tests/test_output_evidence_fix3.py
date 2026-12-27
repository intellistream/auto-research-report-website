"""Review2 regressions: malformed tails, reading progress and locator truth."""

import json
import re
from types import SimpleNamespace

import pytest
import test_dossier_inheritance as fx
import test_nature_skill_executor as nature
import test_output_evidence_fix2 as old

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.nature_skill_prompts import build_prompt
from research_workbench.agent_skills.output_verification import verify
from research_workbench.agent_skills.paper_index import scan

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


def run_tail(runs, paper, go, tail):
    def respond(key):
        span = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        data = dict(
            claims=[dict(role="fact", statement="We evaluate throughput", spanIds=[span["sid"]])]
        )
        return nature.response(
            fx.reading_body(go, key, "Readable body.")
            + "\n```research\n"
            + json.dumps(data)
            + "\n```\n"
            + tail
        )

    go.failure = respond
    return fx.start(runs, paper)


@pytest.mark.parametrize(
    "tail",
    [
        '{"version":1,"claims":[',
        '{"summary":"x","claims":[]}',
        '{"claims"',
        '    {"claims":[',
        '\t\t{"version":1,"claims"',
        '{"meta":{"claims":"ordinary nested value"},"claims":[',
        '{"version":1,"\\u0063laims":[]}',
    ],
)
def test_fix3_top_level_research_keys_quarantine_entire_response(
    runs, paper, go, enabled, env, tail
):
    run = run_tail(runs, paper, go, tail)
    assert run["errorCode"] == "stage_output_invalid" and not run["artifacts"]
    root = f"/api/agent/skill-runs/{run['id']}/"
    assert (
        fx.lib.pins.call(runs, "GET", root + "stage-content?attempt=1").json()["markdown"]
        == "Readable body."
    )
    diag = fx.lib.pins.call(runs, "GET", root + "verification?attempt=1").json()
    assert diag["recovery"]["retryRequired"] and diag["nextAction"] == "retry"
    with env.kb.connection(fx.OWNER) as db:
        for table in ("agent_skill_artifacts", "research_dossier", "research_parent"):
            assert not db.execute("SELECT 1 FROM " + table).fetchone()
    assert len(go.calls) == 1 and go.model_calls == 0


@pytest.mark.parametrize(
    "tail",
    [
        "普通说明 {}。",
        "Ordinary English explanation with {}.",
        "{}",
        '```python\nvalue = {"version": 1, "claims": []}\n```',
        '{"metadata": {"claims": []}}',
        '{\n  "metadata":\n    {"claims": []}\n}',
        '{"summary":"claims"}',
    ],
)
def test_fix3_nonresearch_tail_controls_preserve_verified_fact(runs, paper, go, enabled, tail):
    run = run_tail(runs, paper, go, tail)
    assert run["state"] == "completed", run
    assert (
        fx.lib.pins.call(runs, "GET", fx.url(run)).json()["facts"][0]["statement"]
        == "We evaluate throughput"
    )
    artifact = run["artifacts"][-1]
    body = fx.lib.pins.call(
        runs, "GET", f"/api/agent/skill-runs/{run['id']}/artifacts/{artifact['id']}"
    ).json()["markdown"]
    assert tail in body and "```research" not in body
    assert go.model_calls == 0


def large_source(source, count=500, front=False):
    m = SimpleNamespace(sourceKey=source, pinnedRevision="v1", evidenceId="e" + source)
    rows = [
        (
            "table-" + source,
            2 if front else 1,
            "Table 68: Measurements.\nmodel|rate\n" + "\n".join(f"M{i}|{i}" for i in range(count)),
            {},
        )
    ]
    if front:
        rows.insert(0, ("front-" + source, 1, "We discuss prefill.", {}))
    else:
        rows.append(("continued-" + source, 2, "Extra|123", {}))
    lines, issue = scan(m, rows, {1, 2})
    return {s["sid"]: s for s in lines}, {m.evidenceId: issue}


def small_source():
    m = SimpleNamespace(sourceKey="B", pinnedRevision="v1", evidenceId="eB")
    lines, issue = scan(
        m,
        [
            (
                "B",
                7,
                "Results\nFigure 31: Workload latency.\nExplanation.\nTable 32: Ablation.\nmodel|rate\nChat|25",
                {},
            )
        ],
        {7},
    )
    assert len(lines) == 6
    return {s["sid"]: s for s in lines}, {m.evidenceId: issue}


@pytest.mark.parametrize("count,window", [(500, 22000), (1500, 128000)])
def test_fix3_read_overlap_cannot_block_new_rows(monkeypatch, count, window):
    spans, issues = large_source("A", count, front=True)
    sent, progress = set(), []
    for _ in range(5):
        items, cursor = old.simulated_packet(monkeypatch, spans, issues, window=window, sent=sent)
        assert cursor and items
        selected = set(cursor["spanIds"])
        progress.append(len(selected - sent))
        assert selected - sent
        sent |= selected
    assert all(n > 0 for n in progress)
    assert any(spans[sid]["kind"] == "table" for sid in sent)


@pytest.mark.parametrize("count", [4, 6, 8])
@pytest.mark.parametrize("with_small", [False, True])
def test_fix3_many_oversized_sources_rotate_without_empty_packets(monkeypatch, count, with_small):
    names = list("ACDEFGHI")[:count]
    spans, issues = {}, {}
    for name in names:
        source, issue = large_source(name)
        assert len(source) == 503
        spans.update(source)
        issues.update(issue)
    small = {}
    if with_small:
        small, issue = small_source()
        spans.update(small)
        issues.update(issue)
    sent, visited = set(), set()
    spec = nature.WORKFLOWS["paper_reading"][0]
    for _ in range(max(5, count)):
        items, cursor = old.simulated_packet(monkeypatch, spans, issues, window=22000, sent=sent)
        assert cursor and items
        selected = set(cursor["spanIds"])
        fresh_rows = {
            sid
            for sid in selected - sent
            if spans[sid]["kind"] == "table" and spans[sid]["sourceKey"] in names
        }
        assert fresh_rows, "A readable giant table must make progress in every packet"
        visited.update(spans[sid]["sourceKey"] for sid in fresh_rows)
        if with_small:
            assert selected & set(small) == set(small), "Protect all six B locations"
        sent |= selected
        info = items[0]["evidenceCoverage"]
        fragment_sources = {f["sourceKey"] for f in info["tableFragments"]}
        assert fragment_sources <= {s["sourceKey"] for s in items}
        assert all(f["partial"] and f["selectedRows"] > 0 for f in info["tableFragments"])
        empty = SimpleNamespace(
            stage=spec,
            skillKey="paper_reading",
            workflowVersion="research-v2",
            materials=(),
            query="Review workloads and ablations",
        )
        available = (
            22000 - spec.max_output_tokens - packets.size(build_prompt(empty).messages) - 2048
        )
        assert packets.size(json.dumps(info, ensure_ascii=False, separators=(",", ":"))) <= min(
            8192, available // 2
        )
        full = SimpleNamespace(
            stage=spec,
            skillKey="paper_reading",
            workflowVersion="research-v2",
            materials=items,
            query=empty.query,
        )
        assert packets.size(build_prompt(full).messages) + spec.max_output_tokens + 1024 <= 22000
    assert visited == set(names)


@pytest.mark.parametrize(
    "statement", ["作者未开展消融实验。", "消融实验缺失。", "| 消融实验缺失。 | 待回查 |"]
)
@pytest.mark.parametrize("reverse", [False, True])
def test_fix3_locator_is_unique_and_uses_complete_packet_state(monkeypatch, statement, reverse):
    spans, issues = small_source()
    items, cursor = old.simulated_packet(monkeypatch, spans, issues, window=22000)
    assert len(cursor["spanIds"]) == 6
    materials = list(reversed(items)) if reverse else items
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    body, diag = verify(stage, statement, materials)
    locations = next(
        i["recheckLocations"] for i in diag["issues"] if i["code"] == "unverified_absence"
    )
    table = [
        loc for loc in locations if re.search(r"(?:table|tab\.?|表)\s*0*32", loc["label"], re.I)
    ]
    assert len(table) == 1 and table[0]["complete"] is True
    assert table[0] == dict(sourceIndex=1, page=7, label="Table 32", complete=True)
    assert body == statement + "\n[待核对页码]" and "未完整注入" not in body
    assert any(c["code"] == "missing_citation" for c in diag["codes"])


@pytest.mark.parametrize(
    "text",
    [
        "实验没有失败。",
        "No errors occurred during the experiment.",
        "实验未出现报错。",
        "No runtime crashes occurred during the experiment.",
        "The experiment completed without failures.",
    ],
)
def test_fix3_process_negation_is_not_absence_of_experiments(text):
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    body, diag = verify(stage, text, ())
    assert body == text and not any(i["code"] == "unverified_absence" for i in diag["issues"])


@pytest.mark.parametrize(
    "text", ["实验没有失败，但消融实验缺失。", "No errors occurred, but no ablation was conducted."]
)
def test_fix3_masking_process_negation_keeps_actual_absence_claims(text):
    stage = SimpleNamespace(
        stage=nature.WORKFLOWS["review_diagnosis"][0], skillKey="review_diagnosis", attempt=1
    )
    body, diag = verify(stage, text, ())
    assert body == text and any(i["code"] == "unverified_absence" for i in diag["issues"])


@pytest.mark.parametrize("page", [None, 0, -1, 7])
@pytest.mark.parametrize("label", ["Results", "", "Table 3", "Tab. 3"])
def test_public_location_complete_requires_preserved_reader_coordinates(page, label):
    from research_workbench.agent_skills.output_verification import absence_locations

    entry = dict(sourceKey="source", page=page, label=label, complete=True)
    material = dict(
        evidenceId="e",
        text="Original.",
        evidenceCoverage=dict(scannedPagesBySource={"source": [7]}, sections=[entry]),
    )
    locations = absence_locations("缺少消融实验。", (material,))
    valid_page = type(page) is int and page > 0
    safe_label = label in {"Table 3", "Tab. 3"}
    expected_complete = (
        (valid_page or page is None) and (safe_label or not label) and (valid_page or safe_label)
    )
    assert locations == [
        dict(
            sourceIndex=1,
            page=page if valid_page else None,
            label=label if safe_label else None,
            complete=expected_complete,
        )
    ]
