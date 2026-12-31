import asyncio
import json
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

import pytest
import test_nature_skill_executor as n
import test_research_schema_v2 as old

from research_workbench.agent_skills.output_verification import PENDING, verify
from research_workbench.agent_storage.read_fence import _FencedConnection
from research_workbench.agent_storage.recovery import _verify_private
from research_workbench.agent_storage.research_schema import ensure_research_schema

env, evidence, manifests, runs, no_network, go = (
    n.env,
    n.evidence,
    n.manifests,
    n.runs,
    n.no_network,
    n.go,
)


@pytest.fixture
def enable_verification(runs, go):
    runs.runner.executor.verification = True


def test_distserve_review_9():
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0], attempt=1, skillKey="review_diagnosis"
    )
    materials = [
        dict(evidenceId="id", text={2: "Figure 1", 13: "Table 2"}.get(p, "text"), page=p)
        for p in range(1, 20)
        if p not in {15, 16, 17}
    ]
    raw = (
        "前[材料:M1 p.1–p.19]后［材料：M1 p.3 vs p.11］"
        "甲[材料:M1 p.13, Tab.2]乙[材料:M1 p.2 Fig.1 caption]"
        "丙[材料:M1 p.2 Fig.2]丁[材料:M2 p.1](bad)戊[材料:M1 p.2后文\n"
        "\x60[材料:M2]\x60\n~~~\n[材料:M1 p.16]\n~~~"
    )
    text, diag = verify(stage, raw, materials)
    assert text == (
        "前[待核对页码]后[材料:id p.3][材料:id p.11]甲[材料:id p.13]（Tab.2）"
        "乙[材料:id p.2]（Fig.1）丙[待核对页码]丁[待核对页码] (bad)戊[待核对页码]后文\n"
        + raw.split("\n", 1)[1]
    )
    assert (diag["groups"], diag["atoms"], diag["located"]) == (7, 8, 4)
    assert {c["code"] for c in diag["codes"]} == {
        "unknown_alias",
        "ambiguous_locator",
        "citation_syntax",
        "page_outside_packet",
        "heading_missing",
    }
    assert verify(stage, "[材料:M1 pp.3—1]", materials)[0] == PENDING
    assert (
        verify(stage, "[材料:M1 p.1]", materials + [materials[0] | {"revision": 2}])[0] == PENDING
    )
    assert verify(stage, "无引用", materials)[1]["atoms"] == 0


def test_private_restart_and_compatible_rollback(tmp_path):
    path = tmp_path / "private.db"
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        old.seed(db)
        ensure_research_schema(db, stage_records=False)
        _verify_private(db, old.v1.OWNER)
        before = list(db.iterdump())
    for enabled in (True, True, False, True):
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            ensure_research_schema(db, stage_records=enabled)
            _verify_private(db, old.v1.OWNER)
            assert [line for line in db.iterdump() if "research_stage_record" not in line] == before


@pytest.mark.parametrize(
    "reason,raw,finish",
    [
        ("length", "残稿", "output_length"),
        ("stop", " ", "empty_output"),
        ("stop", "x" * 200020, "stop"),
        ("stop", "x" * 400020, "transport_limit"),
    ],
    ids=["length", "empty", "split", "limit"],
)
@pytest.mark.usefixtures("enable_verification")
def test_paid_body(runs, go, reason, raw, finish):
    runs.runner.executor.config = n.replace(runs.runner.executor.config, max_chunk_bytes=512 * 1024)
    go.failure = lambda key: n.response(raw, reason=reason, single=True)
    run, _ = n.wf.create(runs)
    final = n.wf.get(runs, run).json()
    root = f"/api/agent/skill-runs/{run['id']}/"
    complete = finish == "stop"
    assert (final["state"] == "completed") == complete
    query = "?artifactId=" + final["artifacts"][0]["id"] if complete else "?attempt=1"
    diag = n.pins.call(runs, "GET", root + "verification" + query).json()
    assert diag["finish"] == finish and diag["charsInBody"] == len(raw)
    tail = n.pins.call(runs, "GET", root + "stage-content" + query).json()["markdown"]
    if complete:
        artifact = n.pins.call(runs, "GET", root + "artifacts/" + final["artifacts"][0]["id"])
        assert len(artifact.json()["markdown"]) == 200000
        assert (
            int(artifact.headers["X-Artifact-Chars"]) == diag["charsStored"] == 200000 + len(tail)
        )
        assert tail == "x" * 20 + "\n" + PENDING
    else:
        assert len(go.calls) == 1 and tail == raw.strip()[:400000]


@pytest.mark.usefixtures("enable_verification")
def test_verified_save_and_revocation(runs, env, go, monkeypatch):
    view, item, _ = n.local_manifest(runs, env)
    counts = [0, 0, 0]

    def probe(i):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        counts[i] += 1

    class Traced(_FencedConnection):
        def execute(self, *args, **kwargs):
            probe(1)
            return super().execute(*args, **kwargs)

        def close(self):
            probe(2)
            return super().close()

    original = sqlite3.connect

    def connect(*args, **kwargs):
        probe(0)
        kwargs["factory"] = Traced
        return original(*args, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", connect)
    go.transform = lambda k, t: "前[材料:M99 p.1]后" + "文" * 21000
    run, _ = n.wf.create(runs, view=view)
    final = n.wf.get(runs, run).json()
    root = f"/api/agent/skill-runs/{run['id']}/"
    aid = final["artifacts"][0]["id"]
    url = root + "verification?artifactId=" + aid
    assert n.pins.call(runs, "GET", url, owner=n.wf.OTHER).status_code in {403, 404}
    diag = n.pins.call(runs, "GET", url).json()
    assert (diag["atoms"], diag["located"]) == (2, 1)
    assert (
        n.pins.call(runs, "GET", root + "artifacts/" + aid)
        .json()["markdown"]
        .startswith("前" + PENDING + "后" + "文" * 21000)
    )
    assert n.pins.call(
        runs, "DELETE", n.pins.endpoint(env) + "/" + item["id"], headers={"If-Match": "1"}
    ).is_success
    assert n.pins.call(runs, "GET", url).status_code == 409
    with env.kb.connection(n.OWNER) as db:
        assert not db.execute("SELECT * FROM research_stage_record").fetchall()
    assert counts == [0, 0, 0] and "isage" not in sys.modules


def test_literal_sid_in_real_sarathi_draft_is_explicitly_flagged():
    raw = (Path(__file__).parent / "fixtures/sarathi/draft2.md").read_text(encoding="utf-8")
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["problem_definition"][0],
        attempt=1,
        skillKey="problem_definition",
        workflowVersion="research-v2",
    )
    body, diag = verify(stage, raw, ())
    count = raw.count("[sid]")
    assert count == 24 and "[sid]" not in body
    assert next(c["count"] for c in diag["codes"] if c["code"] == "literal_sid") == count
    assert body.count(PENDING) == count + raw.count(PENDING)
    assert diag["located"] == 0 and diag["nextAction"] == "review"


@pytest.mark.parametrize("finish", ["stop", "output_length", "provider_error", "billing_unknown"])
def test_quarantined_json_has_recovery_offset_and_no_visible_payload(finish):
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["paper_reading"][0],
        attempt=1,
        skillKey="paper_reading",
        workflowVersion="research-v2",
    )
    raw = 'Readable body.\n```research\n{"claims":[{"statement":"secret draft'
    body, diag = verify(stage, raw, (), finish=finish)
    assert body == "Readable body." and "secret" not in body
    assert diag["finish"] == ("stage_output_invalid" if finish == "stop" else finish)
    assert diag["recovery"] == dict(
        appendixStart=len("Readable body.\n"),
        quarantinedChars=len(raw) - len("Readable body.\n"),
        retryRequired=True,
    )
    assert "research_json_incomplete" in {c["code"] for c in diag["codes"]}
    assert diag["nextAction"] == ("reconcile" if finish == "billing_unknown" else "retry")


@pytest.mark.parametrize(
    "statement",
    [
        "缺少两机制拆开测试的消融。",
        '缺"无 chunked"与"无 stall-free"消融。',
        "No ablation experiments were provided.",
        "The workload experiment is missing.",
    ],
)
def test_absence_accusations_require_explicit_recheck(statement):
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0], attempt=1, skillKey="review_diagnosis"
    )
    body, diag = verify(stage, statement, ())
    assert body == statement
    assert "unverified_absence" in {c["code"] for c in diag["codes"]}
    assert next(c["count"] for c in diag["codes"] if c["code"] == "unverified_absence") == 1
    assert next(i for i in diag["issues"] if i["code"] == "unverified_absence")["blockId"] == "b1"
    assert diag["nextAction"] == "review"


@pytest.mark.parametrize(
    "finish,action",
    [("stop", "review"), ("billing_unknown", "reconcile"), ("output_length", "retry")],
)
def test_diagnostic_cap_preserves_counts_terminal_failure_and_claim_details(finish, action):
    from research_workbench.agent_skills.output_verification import merge_claim_diagnostics

    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0], attempt=1, skillKey="review_diagnosis"
    )
    text = "缺少消融实验。\n" * 600
    body, diag = verify(stage, text, (), finish=finish)
    assert body == text and len(diag["issues"]) == 512
    assert next(c["count"] for c in diag["codes"] if c["code"] == "unverified_absence") == 600
    total = diag["flagged"]
    diag["warnings"] = ["legacy warning"]
    details = dict(
        experimentBudget=dict(
            status="unknown", executable=False, gpuHours=None, maxGpuHours=None, reduceRows=[]
        )
    )
    merge_claim_diagnostics(diag, ["review_requires_confirmation", "budget_unknown"], details)
    assert len(diag["issues"]) == 512 and diag["flagged"] == total + 2
    assert diag["flagged"] == sum(c["count"] for c in diag["codes"])
    assert {"review_requires_confirmation", "budget_unknown"} <= {i["code"] for i in diag["issues"]}
    if finish != "stop":
        assert any(i["code"] == finish for i in diag["issues"])
    assert diag["nextAction"] == action and diag["warnings"] == ["legacy warning"]
    assert diag["experimentBudget"] == details["experimentBudget"]


def test_legacy_diagnostic_merge_does_not_require_new_optional_fields():
    from research_workbench.agent_skills.output_verification import merge_claim_diagnostics

    old = dict(
        codes=[dict(code="condition_mismatch", count=2)],
        flagged=2,
        finish="stop",
        nextAction="review",
    )
    merge_claim_diagnostics(old, ["condition_mismatch"], {})
    assert old["codes"] == [dict(code="condition_mismatch", count=3)] and old["flagged"] == 3
    assert "experimentBudget" not in old and "recheckLocations" not in old["issues"][0]


@pytest.mark.parametrize("lines", [510, 511, 512, 600])
@pytest.mark.parametrize(
    "finish,action",
    [("stop", "review"), ("billing_unknown", "reconcile"), ("output_length", "retry")],
)
@pytest.mark.parametrize("reverse", [False, True])
def test_full_issues_keep_every_code_representative_and_exact_totals(
    lines, finish, action, reverse
):
    from research_workbench.agent_skills.output_verification import merge_claim_diagnostics

    stage = SimpleNamespace(
        stage=n.WORKFLOWS["paper_reading"][0], skillKey="paper_reading", attempt=1
    )
    material = dict(evidenceId="e", sourceKey="source", page=3, text="Evidence.")
    _, diag = verify(stage, "缺少消融实验。\n" * lines, (material,), finish=finish)
    expected = dict(unverified_absence=lines, heading_missing=1, visual_unverified=1)
    if finish == "stop":
        expected["missing_citation"] = 1
    else:
        expected[finish] = 1
    warnings = ["review_requires_confirmation", "interval_insufficient"]
    if reverse:
        warnings.reverse()
    merge_claim_diagnostics(diag, warnings, {})
    expected.update({code: 1 for code in warnings})
    assert {c["code"]: c["count"] for c in diag["codes"]} == expected
    assert len(diag["issues"]) == 512
    assert {i["code"] for i in diag["issues"]} == set(expected)
    assert diag["flagged"] == sum(expected.values()) and diag["nextAction"] == action


@pytest.mark.parametrize("reverse", [False, True])
def test_issue_retention_handles_arrival_order_and_prefers_located_representatives(reverse):
    from collections import Counter

    from research_workbench.agent_skills.output_verification import _retain_issue

    codes = [
        "unverified_absence",
        "missing_citation",
        "heading_missing",
        "visual_unverified",
        "review_requires_confirmation",
        "interval_insufficient",
        "billing_unknown",
        "output_length",
    ]
    entries = [dict(code="unverified_absence", blockId=f"b{i}") for i in range(600)]
    entries[0]["recheckLocations"] = [dict(sourceIndex=1, page=3, label="Table 3", complete=True)]
    entries += [dict(code=code, blockId="b0") for code in codes[1:]]
    if reverse:
        entries.reverse()
    issues = []
    for entry in entries:
        _retain_issue(issues, entry, "billing_unknown")
    assert len(issues) == 512 and set(Counter(i["code"] for i in issues)) == set(codes)
    assert any(i.get("recheckLocations") for i in issues if i["code"] == "unverified_absence")


def test_all_skills_absence_claims_are_diagnosed_without_inline_notice():
    for skill in ("paper_reading", "review_diagnosis"):
        stage = SimpleNamespace(stage=n.WORKFLOWS[skill][0], attempt=1, skillKey=skill)
        statement = "作者未开展消融实验。"
        body, diag = verify(stage, statement, ())
        assert body == statement
        assert "未核实/需回查原文" not in body
        assert "unverified_absence" in {c["code"] for c in diag["codes"]}
        assert diag["nextAction"] == "review"


def test_supplementary_prompt_is_incremental_and_budget_is_relevant():
    from research_workbench.agent_skills.evidence_packet import schedule
    from research_workbench.agent_skills.nature_skill_prompts import build_prompt

    for skill, stages in n.WORKFLOWS.items():
        read = schedule(stages, 1)[1]
        stage = SimpleNamespace(
            stage=read, skillKey=skill, workflowVersion="research-v2", query="check", materials=()
        )
        system = build_prompt(stage).messages[0]["content"]
        assert "增量补充" in system and "禁止重写整篇前稿" in system
        assert "[a1b2c3d4e5f60718]" in system and "[sid]" not in system
        assert "非空" in system and "禁止硬填空字段" in system
        assert ("附 budget" in system) == (skill == "method_design")
        markdown, diag = verify(
            SimpleNamespace(stage=read, attempt=1, skillKey=skill),
            "### 新增证据\n这次补读发现额外证据，仍须结合原文核验。",
            (),
        )
        assert "heading_missing" not in {c["code"] for c in diag["codes"]}


@pytest.mark.usefixtures("enable_verification")
def test_retry_storage_only(runs, go, monkeypatch):
    finish = runs.runs.finish_stage
    attempts = []

    def transient(*args):
        attempts.append(args[3])
        if len(attempts) == 1:
            raise sqlite3.OperationalError("local")
        return finish(*args)

    monkeypatch.setattr(runs.runs, "finish_stage", transient)
    run, _ = n.wf.create(runs)
    assert n.wf.get(runs, run).json()["state"] == "completed"
    assert len(go.calls) == 3 and len(attempts) == 4


@pytest.mark.usefixtures("enable_verification")
def test_populated_v2_upgrade_keeps_files_bindings_versions_and_body(runs, go, env, tmp_path):
    view, _, _ = n.local_manifest(runs, env)
    runs.runner.executor.verification = False
    run, _ = n.wf.create(runs, view=view)
    assert n.wf.get(runs, run).json()["state"] == "completed"
    path = tmp_path / "redacted-v2.db"

    def snapshot(db):
        return {
            table: n.hashlib.sha256(
                repr(db.execute("SELECT * FROM " + table + " ORDER BY rowid").fetchall()).encode()
            ).hexdigest()
            for table in (
                "local_files",
                "local_file_bindings",
                "local_file_versions",
                "local_file_pages",
                "kb_nodes",
                "agent_skill_artifacts",
                "agent_material_manifests",
            )
        }

    with (
        env.kb.connection(n.OWNER) as src,
        closing(sqlite3.connect(path, isolation_level=None)) as db,
    ):
        src.backup(db)
        db.execute("DROP TABLE research_stage_record")
        before = snapshot(db)
        _verify_private(db, n.OWNER)
    for enabled in (True, True, False, True):
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            ensure_research_schema(db, stage_records=enabled)
            _verify_private(db, n.OWNER)
            assert snapshot(db) == before and not db.execute("PRAGMA foreign_key_check").fetchall()


@pytest.mark.usefixtures("enable_verification")
def test_private_draft_erased_with_source(runs, env, go):
    view, item, _ = n.local_manifest(runs, env)
    go.failure = lambda key: n.response("sensitive-draft", reason="length")
    run, _ = n.wf.create(runs, view=view)
    root = f"/api/agent/skill-runs/{run['id']}/"
    assert (
        n.pins.call(runs, "GET", root + "stage-content?attempt=1").json()["markdown"]
        == "sensitive-draft"
    )
    assert "sensitive-draft" not in n.pins.call(runs, "GET", root + "verification?attempt=1").text
    assert n.pins.call(
        runs, "DELETE", n.pins.endpoint(env) + "/" + item["id"], headers={"If-Match": "1"}
    ).is_success
    for endpoint in ("stage-content", "verification"):
        assert n.pins.call(runs, "GET", root + endpoint + "?attempt=1").status_code == 409
    with env.kb.connection(n.OWNER) as db:
        assert not db.execute("SELECT * FROM research_stage_record").fetchall()


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("前[材料:M1 p.3正常后文）尾", "前[待核对页码]正常后文）尾"),
        ("前（材料:M1 p.3正常后文]尾", "前[待核对页码]正常后文]尾"),
        ("前[材料:M1 p.3](仅限单机 测量值)尾", "前[材料:id p.3](仅限单机 测量值)尾"),
        ("前[材料:M1 p.3](实测)（仅限单机）尾", "前[材料:id p.3] (实测)（仅限单机）尾"),
        ("前[材料:M1 p.3]" + "(single machine)尾", "前[材料:id p.3](single machine)尾"),
        ("前[材料:M1 p.3" + " " * 260 + "]尾", "前[待核对页码]尾"),
        ("前[材料:M1 p.3" + ", p.1" * 80 + "]尾", "前[待核对页码]尾"),
        ("前[材料:M1 p.1" + ", p.11–p.13" * 80 + "]尾", "前[待核对页码]尾"),
        (
            "前[材料:M1 p.1" + ", p.11–p.13 Fig.2" * 80 + "正常正文）尾",
            "前[待核对页码]正常正文）尾",
        ),
        ("[材料:M1 p.3, M2 p.1]尾", "[待核对页码]尾"),
        ("[材料:M1 p.3, M2 p.1 Fig.3, M3 p.2]正文", "[待核对页码]正文"),
        ("前[材料:M2 p.1](https://example.org/a(b))尾", "前[待核对页码]尾"),
        ("[材料:M1 p.1][ref]\n\n[ref]: https://example.org", "[材料:id p.1]\n\n"),
        ("[材料:M1 p.1][]\n\n[材料:M1 p.1]: https://example.org", "[材料:id p.1]\n\n"),
        (
            "[材料:M1 p.1](<https://a/b>)[材料:M1 p.3](../p)[材料:M1 p.3](#p)",
            "[材料:id p.1][材料:id p.3][材料:id p.3]",
        ),
    ],
)
def test_local_marker_boundaries(raw, expected):
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0], attempt=1, skillKey="review_diagnosis"
    )
    result, diag = verify(stage, raw, [dict(evidenceId="id", text="text", page=p) for p in (1, 3)])
    assert result == expected and diag["charsStored"] == len(expected)


@pytest.mark.parametrize(
    ("raw", "expected", "located"),
    [
        ("vLLM[材料:M1 p.3]", "vLLM[材料:id p.3]", 1),
        ("Table 3[材料:M1 p.3]", "Table 3[材料:id p.3]", 1),
        ("2.6[材料：M1 p.3]", "2.6[材料:id p.3]", 1),
        ("A100[材料:M1 p.3]、结果 [材料:M1 p.1]", "A100[材料:id p.3]、结果 [材料:id p.1]", 2),
    ],
)
def test_material_markers_after_ascii_prose_are_normalized(raw, expected, located):
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0],
        attempt=1,
        skillKey="review_diagnosis",
        workflowVersion="research-v2",
    )
    result, diag = verify(stage, raw, [dict(evidenceId="id", text="text", page=p) for p in (1, 3)])
    assert (
        result == expected
        and diag["located"] == located
        and "citation_syntax" not in {item["code"] for item in diag["codes"]}
    )


def test_escaped_code_and_identifier_brackets_stay_literal():
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0],
        attempt=1,
        skillKey="review_diagnosis",
        workflowVersion="research-v2",
    )
    raw = r"vLLM\[材料:M1 p.3] `vLLM[材料:M1 p.3]` foo[1234567890abcdef]"
    result, diag = verify(stage, raw, [dict(evidenceId="id", text="text", page=3)])
    assert result == raw and diag["located"] == 0


@pytest.mark.parametrize(
    "separator",
    [
        "\n\n",
        "\n \t\n",
        "\n~~~\n[材料:M2 p.8]\n~~~\n",
        "\n\x60\x60\x60\n[材料:M2 p.8]\n\x60\x60\x60\n",
    ],
)
def test_inline_code_paragraphs(separator):
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0], attempt=1, skillKey="review_diagnosis"
    )
    raw = (
        "\x60未配对"
        + separator
        + "正文[材料:M2 p.8]"
        + separator
        + "另一段\x60\n\n\x60同段\n[材料:M2 p.8]\x60"
    )
    result, diag = verify(stage, raw, [])
    assert result == raw.replace("正文[材料:M2 p.8]", "正文" + PENDING)
    assert diag["atoms"] == 1


@pytest.mark.parametrize("tail", ["TAIL", "a\x00b", "a🚀"])
@pytest.mark.usefixtures("enable_verification")
def test_primary_length_survives_stage_loss(runs, env, go, tail):
    view, _, _ = n.local_manifest(runs, env)
    runs.runner.executor.config = n.replace(runs.runner.executor.config, max_chunk_bytes=512 * 1024)
    first = "x" * 200000 if tail == "TAIL" else "🚀" + "x" * 199999
    go.failure = lambda key: n.response(first + tail, reason="stop", single=True)
    run, _ = n.wf.create(runs, view=view)
    final = n.wf.get(runs, run).json()
    aid = final["artifacts"][0]["id"]
    root = f"/api/agent/skill-runs/{run['id']}/"
    query = "?artifactId=" + aid
    expected = first + tail + "\n" + PENDING
    response = n.pins.call(runs, "GET", root + "artifacts/" + aid)
    diag = n.pins.call(runs, "GET", root + "verification" + query).json()
    content = n.pins.call(runs, "GET", root + "stage-content" + query).json()
    assert response.json()["markdown"] + content["markdown"] == expected
    assert int(response.headers["X-Artifact-Chars"]) == diag["charsStored"] == len(expected)
    with env.kb.transaction(n.OWNER) as db:
        verification_row = db.execute(
            "SELECT * FROM research_stage_record WHERE artifact_id=? AND record_kind='verification'",
            (aid,),
        ).fetchone()
        db.execute("DELETE FROM research_stage_record WHERE artifact_id=?", (aid,))
    response = n.pins.call(runs, "GET", root + "artifacts/" + aid)
    assert response.status_code == 200 and response.json()["markdown"] == first
    assert int(response.headers["X-Artifact-Chars"]) == len(expected) > 200000
    verification = n.pins.call(runs, "GET", root + "verification" + query)
    assert verification.status_code == 200 and verification.json() is None
    with env.kb.transaction(n.OWNER) as db:
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=json_remove(checkpoint_json,'$.artifactChars') WHERE run_id=?",
            (run["id"],),
        )
    assert n.pins.call(runs, "GET", root + "artifacts/" + aid).status_code == 409
    # Older full pages can still supply the original total from their diagnostic.
    with env.kb.transaction(n.OWNER) as db:
        db.execute(
            "INSERT INTO research_stage_record VALUES(?,?,?,?,?,?,?,?)", tuple(verification_row)
        )
    legacy = n.pins.call(runs, "GET", root + "artifacts/" + aid)
    assert int(legacy.headers["X-Artifact-Chars"]) == len(expected)


def verified_text(raw):
    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0], attempt=1, skillKey="review_diagnosis"
    )
    text, diag = verify(stage, raw, [dict(evidenceId="id", text="text", page=1)])
    assert len(text) == diag["charsStored"]
    return text


@pytest.mark.parametrize(
    "title,before",
    [
        ("", True),
        (' "注释"', False),
        (" '注释'", True),
        (" (注释)", False),
        (' "标题含右括号)"', True),
    ],
)
def test_shared_and_exclusive_reference_definitions(title, before):
    definition = "[ref]: https://example.org" + title
    for ordinary in (
        "[指南][ref]",
        "[REF][]",
        "[ref]",
        "[指南][REF]及[指南][ref]",
        "",
        "\x60[ref]\x60",
    ):
        prose = "正文" + ordinary + "。见[材料:M1 p.1][ref]"
        raw = (
            definition + "\n\n" + prose if before else prose + "\n\n" + definition + "\n正文下一行"
        )
        expected = raw.replace("[材料:M1 p.1][ref]", "[材料:id p.1]")
        if not ordinary or ordinary.startswith("\x60"):
            expected = expected.replace(definition, "")
        assert verified_text(raw) == expected


def test_folded_reference_labels():
    raw = "[指南][a   B]。见[材料:M1 p.1][A b]\n\n[a\tb]: <https://example.org> '注释'\n正文下一行"
    assert verified_text(raw) == raw.replace("[材料:M1 p.1][A b]", "[材料:id p.1]")


@pytest.mark.parametrize(
    "target",
    [
        'https://example.org/page "注释"',
        "https://example.org/a(b) '注释'",
        "<https://example.org/a(b)> (注释)",
        'page.html "注释)"',
        "foo/bar",
        "doc.pdf#page=2",
        "mailto:user@example.org",
        "ftp://example.org",
        "//example.org",
        "/path",
        "./path",
        "../path",
        "#anchor",
        "?query",
    ],
)
def test_material_link_with_title(target):
    assert verified_text("[材料:M1 p.1](" + target + ")(p99)尾") == "[材料:id p.1] (p99)尾"


@pytest.mark.parametrize(
    "note", ["p99", "TTFT", "batch=8", "A100", "单机（实测）", "single machine", "仅限单机 测量值"]
)
def test_plain_metric_parentheses(note):
    gap = "" if " " in note else " "
    assert (
        verified_text("[材料:M1 p.1](" + note + ")尾") == "[材料:id p.1]" + gap + "(" + note + ")尾"
    )


@pytest.mark.parametrize(
    ("locator", "suffix"),
    [
        ("p.1, p.123456789, p.3", "]尾"),
        ("p.1 Fig.12345", "]尾"),
        ("p.1–123456789", "]尾"),
        ("p.123456789–p.3", "]尾"),
        ("p.1 Tab.12345, p.2", "]尾"),
        ("p." + "9" * 10000, "]尾"),
        ("p.123456789", "正常后文）尾"),
        ("p.1 Fig.12345", "正常后文）尾"),
    ],
)
def test_oversized_locator_digits(locator, suffix):
    assert verified_text("前[材料:M1 " + locator + suffix) == "前" + PENDING + suffix.removeprefix(
        "]"
    )


def markdown_cases():
    for metric in ("tokens/s", "TTFT/TPOT", "p99", "batch=8", "A100"):
        for alias, marker in (("M1", "[材料:id p.1]"), ("M2", PENDING)):
            yield f"前[材料:{alias} p.1]({metric})尾", f"前{marker} ({metric})尾", False
    for raw, definition, marker in [
        ("id", "材料:id p.1", "材料:id p.1"),
        ("M1", "材料:ID   p.1", "材料:id p.1"),
        ("M1", "材料:M1 p.1", "材料:id p.1"),
        ("M2", "待核对页码", "待核对页码"),
    ]:
        source = f"前[材料:{raw} p.1]尾"
        url = f"[{definition}]: https://example.org"
        yield source + "\n\n" + url, f"前[{marker}]尾\n\n", False
        guide = f"[指南][{definition}]。"
        safe = f"[{marker}]" if definition == "材料:M1 p.1" else f"［{marker}］"
        yield guide + source + "\n\n" + url, guide + f"前{safe}尾\n\n" + url, True
    for newline in ("\n", "\r\n"):
        for target in (
            "https://example.org/page" + newline + '  "注释"',
            newline + "  <https://example.org/page>" + newline + "  '注释'",
            "https://example.org/a(b)" + newline + "  (注释)",
        ):
            yield "前[材料:M1 p.1](" + target + ")尾", "前[材料:id p.1]尾", False
        for title in ("", newline + '  "注释"'):
            definition = "[ref]:" + newline + "  https://example.org" + title
            yield "前[材料:M1 p.1][ref]尾\n\n" + definition, "前[材料:id p.1]尾\n\n", False
            yield (
                definition + "\n\n[指南][ref]。前[材料:M1 p.1][ref]尾",
                definition + "\n\n[指南][ref]。前[材料:id p.1]尾",
                True,
            )
    yield "前[材料:M1 p.1](p99 (ms))尾", "前[材料:id p.1] (p99 (ms))尾", False
    yield "前[材料:M1 p.1](仅限单机 测量值)尾", "前[材料:id p.1](仅限单机 测量值)尾", False


def definition_cases():
    for nl in ("\n", "\r\n"):
        for separator, visible in (
            ("", ""),
            (" \t", ""),
            ("~~~\n正文\n~~~", "正文\n\n"),
            ("正文", "正文\n"),
        ):
            boundary = nl + separator.replace("\n", nl) + nl
            suffix = "(https://example.org/page" + boundary + '  "注释")尾'
            yield (
                "前[材料:M1 p.1]" + suffix,
                "前[材料:id p.1]" + suffix,
                "前[材料:id p.1](https://example.org/page\n" + visible + '"注释")尾',
                None,
            )
            suffix = "尾" + nl * 2 + "[ref]:" + boundary + "  https://example.org"
            raw = "前[材料:M1 p.1][ref]" + suffix
            if separator == "正文":
                expected = "前[材料:id p.1]" + suffix.replace("[ref]:", r"\[ref]:")
                prefix = "前[材料:id p.1]尾"
            else:
                expected = "前[材料:id p.1][ref]" + suffix
                prefix = "前[材料:id p.1][ref]尾"
            yield raw, expected, prefix + "\n[ref]:\n" + visible + "https://example.org", None

        for word in ("README", "manual"):
            definition = nl * 2 + "[材料:id p.1]: " + word
            guide = "[指南][材料:ID   p.1]。"
            yield (
                guide + "前[材料:id p.1]尾" + definition,
                guide + "前［材料:id p.1］尾" + definition,
                "指南。前［材料:id p.1］尾",
                word,
            )
            for source, marker in (("[材料:id p.1]", "[材料:id p.1]"), ("[材料:M2 p.1]", PENDING)):
                yield (
                    source + nl * 2 + marker + ": " + word,
                    marker + nl * 2 + "\\" + marker + ": " + word,
                    marker + "\n" + marker + ": " + word,
                    None,
                )
            yield (
                "前[材料:M1 p.1][ref]尾" + nl * 2 + "[ref]:" + nl + word,
                "前[材料:id p.1]尾" + nl * 2 + r"\[ref]:" + nl + word,
                "前[材料:id p.1]尾\n[ref]:\n" + word,
                None,
            )


@pytest.fixture(scope="module")
def material_cases():
    cases = list(definition_cases())
    for raw, expected, shared in markdown_cases():
        visible = (
            ("指南。" if shared else "")
            + "前"
            + expected.split("前", 1)[1].split("尾", 1)[0]
            + "尾"
        )
        cases.append((raw, expected, visible, "https://example.org" if shared else None))
    return [
        (raw, expected, visible, href, verified_text(raw)) for raw, expected, visible, href in cases
    ]


def test_material_markdown_boundaries(material_cases):
    for raw, expected, _, _, output in material_cases:
        assert output == expected, raw


def test_material_micromark_rendering(material_cases):
    root = Path(__file__).resolve().parents[2]
    if not shutil.which("node") or not (root / "node_modules/micromark").exists():
        pytest.skip("requires repository frontend dependencies")
    outputs = [output for _, _, _, _, output in material_cases]
    script = """
        import { micromark } from 'micromark';
        import { JSDOM } from 'jsdom';
        import { readFileSync } from 'node:fs';
        const inputs=JSON.parse(readFileSync(0,'utf8'));
        const body=new JSDOM().window.document.body;
        process.stdout.write(JSON.stringify(inputs.map(text=>{
            body.innerHTML=micromark(text);
            const links=Array.from(body.querySelectorAll('a'), a=>[a.textContent,a.getAttribute('href')]);
            return [body.textContent.trim(),links];
        })));
    """
    rendered = json.loads(
        subprocess.run(
            ["node", "--input-type=module", "-e", script],
            input=json.dumps(outputs),
            encoding="utf-8",
            cwd=root,
            capture_output=True,
            check=True,
            timeout=90,
        ).stdout
    )
    for (raw, _, visible, href, _), (text, links) in zip(material_cases, rendered, strict=True):
        assert links == ([["指南", href]] if href else []), raw
        assert text == visible, raw


def test_v2_fold_pages_after_verification():
    from research_workbench.agent_skills.output_verification import compact_pages

    stage = SimpleNamespace(
        stage=n.WORKFLOWS["review_diagnosis"][0],
        attempt=1,
        skillKey="review_diagnosis",
        workflowVersion="research-v2",
    )
    materials = [
        dict(evidenceId=k, text="text", page=p) for k, p in [("id", 1), ("id", 2), ("other", 1)]
    ]
    a, b, c = "[材料:id p.1]", "[材料:id p.2]", "[材料:other p.1]"
    code = "`" + a * 2 + "`\n```python\n" + a * 2 + "\n```"
    body = a * 3 + b + c + "分开" + a + PENDING + "\n" + code
    result, diag = verify(stage, body, materials)
    assert result == a + b + c + "分开" + a + PENDING + "\n" + code
    assert diag["located"] == 6 and diag["charsStored"] == len(result)
    assert diag["foldedPageLabels"] == 2
    assert compact_pages(a + " " + a) == a
    assert compact_pages(a + "\t" + a + a) == a
    assert compact_pages(a + "\n" + a) == a + "\n" + a
    assert compact_pages(result) == result
    appendix = '\n```research\n{"claims":[],"example":"' + a * 2 + '"}\n```'
    assert compact_pages(body + appendix) == result + appendix
