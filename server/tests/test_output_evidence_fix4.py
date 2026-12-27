"""Review3 regressions: concatenated tails and cumulative replay reservations."""

import json
from types import SimpleNamespace

import pytest
import test_dossier_inheritance as fx
import test_nature_skill_executor as nature
import test_output_evidence_fix3 as old

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.nature_skill_prompts import build_prompt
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


@pytest.mark.parametrize(
    "tail",
    [
        '{}{"claims":[',
        '{"meta":1} {"claims":[]}',
        '{} {} {"meta":1}\t{"version":1,"claims"',
        '{"meta":{"claims":[]}} {"summary":"claims"} {"claims":[]}',
        '{\n "meta": {"claims": []}\n}\t{"claims":[',
        '{}\t{}\t{"\\u0063laims":[]}',
        "{}" * 25 + '{"claims":[',
    ],
)
def test_fix4_same_line_research_objects_quarantine_and_cannot_persist(
    runs, paper, go, enabled, env, tail
):
    run = old.run_tail(runs, paper, go, tail)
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
        '{}{} {"meta":1} {}',
        '{"meta":{"claims":[]}} {"summary":"claims"}',
        '{"meta":[{"claims":[]}]} {}',
        '{"summary":"} {\\"claims\\":[]}"} {}',
        '{\n "meta": {"claims": []}\n} {"ordinary": true}',
        '```python\n{}{"claims":[\n```\nOrdinary explanation {}.',
        "{}" * 25,
    ],
)
def test_fix4_multiple_ordinary_objects_keep_body_and_verified_fact(runs, paper, go, enabled, tail):
    run = old.run_tail(runs, paper, go, tail)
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


def replay_sources(sources, lengths=None):
    material = SimpleNamespace(sourceKey="A", pinnedRevision="v1", evidenceId="eA")
    lines, issue = scan(
        material,
        [
            (
                "A1",
                1,
                "Table 63: Prefill.\nmodel|rate\n" + "\n".join(f"M{i}|{i}" for i in range(500)),
                {},
            ),
            ("A2", 2, "Extra|123", {}),
        ],
        {1, 2},
    )
    spans, issues = {s["sid"]: s for s in lines}, {"eA": issue}
    lengths = lengths or (6,) * len(sources)
    for n, (source, length) in enumerate(zip(sources, lengths, strict=True)):
        material = SimpleNamespace(sourceKey=source, pinnedRevision="v1", evidenceId="e" + source)
        explanation = "Requests improve.\n" if length >= 6 else ""
        extra = "\nRequests remain stable." if length == 7 else ""
        lines, issue = scan(
            material,
            [
                (
                    source,
                    7,
                    f"Results\nFigure {31 + 10 * n}: Workload latency.\n{explanation}"
                    f"Table {32 + 10 * n}: Ablation.\nload|time\nChat|25{extra}",
                    {},
                )
            ],
            {7},
        )
        assert len(lines) == length
        spans.update({s["sid"]: s for s in lines})
        issues[material.evidenceId] = issue
    return spans, issues


@pytest.mark.parametrize(
    "query,lengths,already_read",
    [
        ("Compare throughput", (6, 6), False),
        ("Review workloads and ablations", (6, 6, 6), False),
        ("Compare throughput", (5, 6), True),
        ("Review workloads and ablations", (6, 5), False),
        ("Compare throughput", (5, 6, 7), True),
        ("Review workloads and ablations", (6, 6), True),
    ],
)
def test_fix4_cumulative_replay_leaves_new_rows_and_rotates_sources(
    monkeypatch, query, lengths, already_read
):
    small = tuple("BCD"[: len(lengths)])
    spans, issues = replay_sources(small, lengths)
    monkeypatch.setattr(packets, "index", lambda *args: (spans, issues))
    spec = nature.WORKFLOWS["paper_reading"][0]
    plan = dict(
        index=digest([spans, issues]), ranges={}, window=22000, output={spec.stageKey: 12288}
    )
    checkpoint = json.dumps(dict(paper=plan))
    row = dict(checkpoint_json=checkpoint, run_id="r", skill_key="paper_reading")
    small_ids = {s: {i for i, span in spans.items() if span["sourceKey"] == s} for s in small}
    previous = [dict(spanIds=list(set.union(*small_ids.values())))] if already_read else []
    db = SimpleNamespace(
        execute=lambda sql, *args: [(json.dumps(p),) for p in previous] if "part=-2" in sql else []
    )
    table_rows = {i for i, s in spans.items() if s["sourceKey"] == "A" and s["kind"] == "table"}
    served = {s: 0 for s in small}
    for _ in range(5):
        sent = {i for p in previous for i in p["spanIds"]}
        items, cursor, _, _ = packets.build(
            None, db, SimpleNamespace(query=query, materials=()), row, spec
        )
        assert cursor and items and (set(cursor["spanIds"]) - sent) & table_rows
        selected = set(cursor["spanIds"])
        for source, ids in small_ids.items():
            served[source] += ids <= selected
        coverage = items[0]["evidenceCoverage"]
        fragment = next(f for f in coverage["tableFragments"] if f["sourceKey"] == "A")
        assert fragment["partial"] and not fragment["replay"]
        assert not any(e["complete"] for e in coverage["figuresAndTables"] if e["sourceKey"] == "A")
        assert all(s["text"] == spans[s["sid"]]["text"] for s in items)
        stage = SimpleNamespace(
            stage=spec,
            query=query,
            skillKey="paper_reading",
            workflowVersion="research-v2",
            materials=items,
            completedArtifacts=(),
        )
        assert packets.size(build_prompt(stage).messages) + 12288 + 1024 <= 22000
        previous.append(cursor)
    assert min(served.values()) >= 1 and max(served.values()) - min(served.values()) <= 1, served
    assert row["checkpoint_json"] == checkpoint
