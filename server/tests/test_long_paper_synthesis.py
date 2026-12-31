"""Offline HTTP, ledger, physical cursor and OOXML regression for dense papers."""

import asyncio
import io
import json
import re
import zipfile
from dataclasses import replace
from xml.etree import ElementTree

import pytest
import test_dossier_inheritance as fx
from fastapi import HTTPException

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.output_verification import complete_reading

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
call = fx.lib.pins.call


def populate(env, paper, pages, lines):
    fid, version = paper["fileId"], paper["parseVersion"]
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "UPDATE local_file_versions SET coverage_json=?",
            (json.dumps(dict(totalPages=pages, usablePages=list(range(1, pages + 1)))),),
        )
        for page in range(1, pages + 1):
            text = "\n".join(
                f"We evaluate throughput. Batch {page}-{line} uses A100 under fixed load and latency SLO."
                for line in range(lines)
            )
            if page == 1:
                db.execute("UPDATE kb_nodes SET body=? WHERE node_id='node'", (text,))
                continue
            node = f"node-{page}"
            db.execute("INSERT INTO local_file_pages VALUES(?,?,?,'{}')", (fid, version, page))
            db.execute(
                "INSERT INTO kb_nodes(node_id,source_id,level,kind,title,body,retention_class,created_at,updated_at) VALUES(?,?,3,'paragraph','paragraph',?,'source_excerpt',1,1)",
                (node, "local_file:" + fid, text),
            )
            db.execute(
                "INSERT INTO local_file_locations VALUES(?,?,?,?,?,'{}','native',0,1,?)",
                (f"loc-{page}", fid, version, node, page, page - 1),
            )


def inline_reading(text):
    text = text.replace("### 核心想法\n", "**要点**：核心想法一句话——", 1)
    before, boundary = text.split("### 适用边界与反证\n")
    boundary, summary = boundary.split("## 总结与边界\n")
    return (
        before
        + "## 总结与边界\n"
        + summary.replace("### 启发与局限", "### 适用边界与反证\n" + boundary + "### 启发与局限", 1)
    )


def answer(go, key, *, full_chain=False, annotated=False, inline=False):
    excerpts = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
    sid = excerpts[0]["sid"]
    if full_chain and key == "minimal_experiment_plan":
        from test_method_decision import existing_response

        return existing_response(sid)
    claim = dict(role="fact", statement="We evaluate throughput", spanIds=[sid])
    if "_read_" in key:
        text = f"### 新增证据\n{key} 这一包补充固定负载下的测试证据。"
    elif full_chain and key == "route_card_drafting":
        from test_route_gate import card

        text = card()
    elif key == "causal_chain_reading":
        marker = "### 主要结果（3–5 条带条件数字）\n" if annotated else "### 主要结果\n"
        text = fx.nature.body(key)
        if annotated:
            for heading, annotation in (
                ("问题是什么", "（场景、输入输出与约束）"),
                ("为什么重要", "（量化依据）"),
                ("核心想法", "（一句话机制与条件）"),
                ("详细设计", "（3–5 条编号设计）"),
                ("实验设置", "（模型/硬件/负载/基线）"),
                ("主要结果", "（3–5 条带条件数字）"),
                ("消融与敏感性", "（各 3–4 条）"),
                ("适用边界与反证", "（各 3–4 条）"),
                ("核心结论", "："),
                ("启发与局限", "（核心结论与启发）"),
            ):
                text = text.replace("### " + heading + "\n", "### " + heading + annotation + "\n")
        if inline:
            text = inline_reading(text)
        text = text.replace(marker, f"{marker}[{sid}] ", 1)
    elif key == "ppt_outline_synthesis":
        pages = {
            "问题与动机": ("标题与定位", "问题是什么", "为什么重要"),
            "现有工作的不足": ("请求级系统局限", "容器级编排器局限"),
            "核心想法与设计": ("核心想法", "详细设计", "水位线策略"),
            "实验与结果": ("实验设置", "主要结果", "消融与反例"),
            "总结与边界": ("核心结论", "启发与局限"),
        }
        lines, page = [], 0
        for part in fx.nature.STAGE_PROMPTS[key].headings:
            lines.append(f"## {part}")
            for title in pages[part]:
                page += 1
                lines.extend(
                    (
                        f"### 第{page}页｜{title}",
                        f"- {title}：固定负载下说明机制与适用条件。",
                        f"- 结果与同一基线、硬件和负载绑定。 [{sid}]",
                        "",
                    )
                )
                if inline and page == 8:
                    lines[-1:] = [f"- 补充要点 {i} [{sid}]" for i in range(3)] + [""]
        text = "\n".join(lines) + "\n视觉未核查。"
    else:
        text = fx.nature.body(key)
    tag = "json" if inline and key == "causal_chain_reading" else "research"
    return fx.nature.response(
        text + f"\n[{sid}]\n```{tag}\n" + json.dumps(dict(claims=[claim])) + "\n```"
    )


def run_skill(runs, paper, skill):
    preview = fx.lib.post(runs, [paper], requestKey="p" + skill)
    assert preview.status_code == 201, preview.text
    initial = fx.lib.confirm(
        runs, preview.json(), requestKey="r" + skill, workflowVersion="research-v2", skillKey=skill
    )
    assert initial.status_code == 202, initial.text
    return preview.json()["estimatedMaxCalls"], fx.lib.wf.get(runs, initial.json()).json()


def export(runs, run, a, fmt):
    return call(
        runs,
        "GET",
        f"/api/agent/skill-runs/{run['id']}/artifacts/{a['id']}/export?revision={a['revision']}&format={fmt}",
    )


def checkpoint_for(env, run):
    with env.kb.connection(fx.OWNER) as db:
        return json.loads(
            db.execute(
                "SELECT checkpoint_json FROM agent_skill_runs WHERE run_id=?", (run["id"],)
            ).fetchone()[0]
        )


def check_slide_file(ppt):
    assert ppt.status_code == 200, ppt.content[:200]
    with zipfile.ZipFile(io.BytesIO(ppt.content)) as z:
        slides = [p for p in z.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", p)]
        assert 12 <= len(slides) <= 16
        assert all(
            ElementTree.fromstring(z.read(path)).find(
                ".//{http://schemas.openxmlformats.org/drawingml/2006/main}t"
            )
            is not None
            for path in slides
        )


def test_fourteen_page_text_only_reading_exports_slides(runs, env, paper, go, enabled):
    """Generated text blocks and stage fixtures. No original PDF or real model."""
    populate(env, paper, 14, 70)
    go.failure = lambda key: answer(go, key, full_chain=True)
    maximum, run = run_skill(runs, paper, "paper_reading")
    assert run["state"] == "completed", (run, go.calls)
    assert go.calls[-2:] == ["causal_chain_reading", "ppt_outline_synthesis"]
    ready = {a["kind"]: a for a in run["artifacts"] if a["state"] == "ready"}
    assert set(ready) == {"reading_note", "ppt_outline"}
    check_slide_file(export(runs, run, ready["reading_note"], "pptx"))
    assert len(go.calls) <= maximum
    assert go.model_calls == 0


@pytest.mark.parametrize("inline", [False, True], ids=["annotated", "inline-and-summary"])
def test_five_part_variants_still_complete_and_export(runs, env, paper, go, enabled, inline):
    populate(env, paper, 5, 88)
    set_limit(runs, 100000)
    go.failure = lambda key: answer(go, key, full_chain=True, annotated=not inline, inline=inline)
    maximum, run = run_skill(runs, paper, "paper_reading")
    assert run["state"] == "completed", (run, go.calls)
    assert len(go.calls) <= maximum
    ready = {a["kind"]: a for a in run["artifacts"] if a["state"] == "ready"}
    assert set(ready) == {"reading_note", "ppt_outline"}
    report = export(runs, run, ready["reading_note"], "md")
    assert report.status_code == 200 and "[材料:" in report.text
    assert '"spanIds"' not in report.text and '"claims"' not in report.text
    assert ("核心想法一句话——" if inline else "主要结果（3–5 条带条件数字）") in report.text
    assert "适用边界与反证" in report.text and "启发与局限" in report.text
    if inline:
        outline = export(runs, run, ready["ppt_outline"], "md").text
        assert outline.count("### 第") == 14
        assert outline.count("补充要点") == 3
        assert "### 第9页｜水位线策略（续 1）" in outline
    check_slide_file(export(runs, run, ready["reading_note"], "pptx"))
    assert go.model_calls == 0


def test_failed_full_reading_keeps_entire_draft_for_export(runs, env, paper, go, enabled):
    populate(env, paper, 5, 88)
    set_limit(runs, 100000)

    def respond(key):
        if key != "causal_chain_reading":
            return answer(go, key, full_chain=True)
        packet = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        sid = packet[0]["sid"]
        body = (
            fx.nature.body(key).replace("### 主要结果\n", f"### 主要结果\n[{sid}] ", 1)
            + "\n"
            + ("详细实验记录与适用条件分析。" * 800)
        )
        return fx.nature.response(body + '\n```research\n{"claims":[')

    go.failure = respond
    _, run = run_skill(runs, paper, "paper_reading")
    assert (run["state"], run["errorCode"]) == ("failed", "stage_output_invalid"), run
    root = f"/api/agent/skill-runs/{run['id']}/"
    check = call(runs, "GET", root + "verification?stage=causal_chain_reading&attempt=1").json()
    saved = call(runs, "GET", root + "stage-content?stage=causal_chain_reading&attempt=1").json()
    assert check["finish"] == "stage_output_invalid" and check["charsStored"] == len(
        saved["markdown"]
    )
    assert len(saved["markdown"]) > 5000
    assert "详细实验记录与适用条件分析。" * 800 in saved["markdown"]
    assert check["recovery"]["retryRequired"]
    assert {c["code"] for c in check["codes"]} & {
        "research_json_incomplete",
        "research_json_invalid",
    }
    assert go.model_calls == 0


def test_dense_reading(runs, env, paper, go, enabled):
    populate(env, paper, 19, 88)
    go.failure = lambda key: answer(go, key, full_chain=True)
    maximum, run = run_skill(runs, paper, "paper_reading")
    assert run["state"] == "completed", (run, go.calls)
    assert maximum == len(go.calls) > 5
    frozen = checkpoint_for(env, run)["paper"]
    assert maximum == 3 + frozen["extra"]
    assert frozen["requestBytes"] == packets.REQUEST_BYTES
    assert go.calls == run["completedStages"]
    assert go.calls[-2:] == ["causal_chain_reading", "ppt_outline_synthesis"]
    assert "1672/1672" in run["receipts"][0]["reason"]
    assert all(
        packets.size(payload) <= 128 * 1024
        and packets.context_fits(payload["messages"], payload["max_tokens"], 128000)
        for payload in go.payloads
    )
    packets_sent = [
        json.loads(p["messages"][1]["content"])["authorizedExcerpts"] for p in go.payloads
    ]
    assert len({s["sid"] for packet in packets_sent[:-2] for s in packet}) == 1672
    replay = {s["sid"] for s in packets_sent[-2]}
    assert all(packet[0]["sid"] in replay for packet in packets_sent[:-2])
    assert "历史已读文字块 1672/1672" in packets_sent[-2][0]["材料阅读提示"]["阅读提示"]
    drafts = packets_sent[-2][0]["priorDrafts"]
    assert len(drafts) == maximum - 2
    assert all(key in d["markdown"] for key, d in zip(go.calls[1:-2], drafts[1:], strict=True))
    assert "现有工作的不足" in packets_sent[-1][0]["priorDrafts"][0]["markdown"]
    ready = {a["kind"]: a for a in run["artifacts"] if a["state"] == "ready"}
    assert set(ready) == {"reading_note", "ppt_outline"}
    from research_workbench.agent_skills.nature_skill_prompts import (
        _H2,
        PAPER_PARTS,
        normalize_heading,
    )

    outline_markdown = export(runs, run, ready["ppt_outline"], "md").text
    assert [
        normalize_heading(match[1] or match[2] or "") for match in _H2.finditer(outline_markdown)
    ] == list(PAPER_PARTS)
    assert outline_markdown.count("### 第") == 13
    note = ready["reading_note"]
    assert note["revision"] == maximum - 1
    markdown = export(runs, run, note, "md").text
    for word in [
        "问题与动机",
        "现有工作的不足",
        "核心想法与设计",
        "实验与结果",
        "总结与边界",
        "A100",
        "SLO",
        "负载",
        "[材料:",
        " p.",
    ]:
        assert word in markdown, markdown
    assert "### 新增证据" not in markdown
    for artifact in ready.values():
        ppt = export(runs, run, artifact, "pptx")
        check_slide_file(ppt)
    ref = dict(runId=run["id"], artifactId=note["id"], revision=note["revision"], blockId="b1")
    early = next(a for a in run["artifacts"] if a["kind"] == "reading_note" and a["revision"] == 1)
    rejected = call(
        runs,
        "POST",
        f"/api/agent/sessions/{run['sessionId']}/research-turns",
        json=dict(
            ref=ref | dict(artifactId=early["id"], revision=1),
            query="调整实验条件",
            requestKey="early",
            expectedRevision=1,
            intent="revise",
        ),
    )
    assert rejected.status_code == 409 and "draft_not_accepted" in rejected.text
    assert len(go.calls) == maximum
    reply = call(
        runs,
        "POST",
        f"/api/agent/sessions/{run['sessionId']}/research-turns",
        json=dict(
            ref=ref,
            query="调整实验条件",
            requestKey="revision",
            expectedRevision=note["revision"],
            intent="revise",
        ),
    )
    assert reply.status_code == 202, reply.text
    assert "draft_not_accepted" not in reply.text
    revision = fx.lib.wf.get(runs, reply.json()).json()
    assert revision["state"] == "completed", revision
    reason = revision["receipts"][0]["reason"]
    assert "定点重读" in reason and "12/12" in reason and "全文已读" not in reason
    for skill in ["problem_definition", "method_design", "review_diagnosis"]:
        maximum, child = run_skill(runs, paper, skill)
        assert child["state"] == "completed", child
        assert len(child["completedStages"]) <= maximum
        assert child["artifacts"][-1]["state"] == "ready"
        with env.kb.connection(fx.OWNER) as db:
            assert db.execute(
                "SELECT 1 FROM research_parent WHERE child_run=? AND parent_run=?",
                (child["id"], run["id"]),
            ).fetchone()
    accepted = call(
        runs,
        "POST",
        f"/api/agent/research-turns/{revision['id']}/accept",
        json=dict(requestKey="accept-revision", expectedRevision=note["revision"]),
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["revision"] == note["revision"] + 1
    revised = accepted.json()
    assert (
        export(
            runs, revision, {"id": revised["artifactId"], "revision": revised["revision"]}, "pptx"
        ).status_code
        == 200
    )
    assert go.model_calls == 0


@pytest.mark.parametrize("pages,extra", [(1, 0), (5, 1)])
def test_short_and_one_extra(runs, env, paper, go, enabled, pages, extra):
    populate(env, paper, pages, 88)
    if extra:
        set_limit(runs, 100000)
    go.failure = lambda key: answer(go, key)
    maximum, run = run_skill(runs, paper, "paper_reading")
    assert maximum == len(go.calls) == 3 + extra
    assert run["state"] == "completed", run
    receipt = call(runs, "GET", f"/api/agent/skill-runs/{run['id']}/charges").json()
    assert (receipt["runId"], receipt["revision"]) == (run["id"], run["revision"])
    attempts = receipt["attempts"]
    assert [a["stage"] for a in attempts] == go.calls
    assert all(
        a["status"] == "settled" and a["amountNusd"] == str(fx.nature.COST) for a in attempts
    )
    assert [a["kind"] for a in run["artifacts"] if a["state"] == "ready"] == [
        "ppt_outline",
        "reading_note",
    ]
    assert go.calls[-2:] == ["causal_chain_reading", "ppt_outline_synthesis"]


def test_delta_rejected(runs, env, paper, go, enabled):
    populate(env, paper, 5, 88)
    go.failure = (
        lambda key: fx.nature.response("### 新增证据\n只剩补读内容")
        if key == "causal_chain_reading"
        else answer(go, key)
    )
    _, run = run_skill(runs, paper, "paper_reading")
    assert run["errorCode"] == "stage_output_invalid"
    assert all(a["state"] == "partial" for a in run["artifacts"])
    assert "ppt_outline_synthesis" not in go.calls


def test_exhausted_document(runs, env, paper, go, enabled):
    populate(env, paper, 19, 88)
    limit = 32768
    set_limit(runs, limit)
    go.failure = lambda key: answer(go, key)
    maximum, run = run_skill(runs, paper, "paper_reading")
    assert maximum == 3 + packets.MAX_EXTRA
    assert len(go.calls) == maximum - 2
    assert "causal_chain_reading" not in go.calls
    assert all(packets.size(p) <= limit for p in go.payloads)
    assert (run["state"], run["errorCode"]) == ("partial", "packet_budget_exhausted"), run
    assert all(a["state"] == "partial" for a in run["artifacts"])
    assert "1672/1672" not in run["receipts"][0]["reason"]
    response = export(runs, run, run["artifacts"][-1], "pptx")
    assert response.status_code == 409 and "pptx_requires_completed" in response.text


def set_limit(runs, limit):
    executor = runs.runner.executor
    executor.config = replace(executor.config, max_request_bytes=limit)
    runs.runs.paper_request_bytes = limit
    runs.manifests.packet_config = executor.config


def test_limits():
    raw = "Batch throughput and latency. " * 100
    assert packets.token_bound(raw) < len(raw.encode())
    assert packets.token_bound("延迟") >= 2
    for stages in fx.nature.WORKFLOWS.values():
        for extra in [0, 1, packets.MAX_EXTRA]:
            planned = packets.schedule(stages, extra)
            assert len(planned) == len(stages) + extra
            assert planned[extra + 1 :] == list(stages[1:])
        with pytest.raises(HTTPException, match="invalid_packet_plan"):
            packets.schedule(stages, packets.MAX_EXTRA + 1)


@pytest.mark.parametrize("pages", [1, 5])
@pytest.mark.parametrize("queued", [False, True], ids=["accept", "resume-and-execute"])
def test_completed_draft_is_read_only(runs, env, paper, go, enabled, pages, queued, monkeypatch):
    populate(env, paper, pages, 88)
    if pages == 5:
        set_limit(runs, 100000)
    go.failure = lambda key: answer(go, key)
    _, run = run_skill(runs, paper, "paper_reading")
    assert run["state"] == "completed"
    draft = next(
        a
        for a in run["artifacts"]
        if a["kind"] == "reading_note" and a["revision"] == (1 if pages == 1 else 2)
    )
    assert draft["state"] == "partial"
    assert export(runs, run, draft, "md").status_code == 200
    assert export(runs, run, draft, "pptx").status_code == 409
    assert all(
        export(runs, run, a, "pptx").status_code == 200
        for a in run["artifacts"]
        if a["state"] == "ready"
    )
    with env.kb.connection(fx.OWNER) as db:
        body = json.loads(
            db.execute(
                "SELECT body_json FROM research_dossier WHERE id=?", (draft["id"],)
            ).fetchone()[0]
        )
        assert len(body["sent"]) == pages * 88

    def revise(a):
        return call(
            runs,
            "POST",
            f"/api/agent/sessions/{run['sessionId']}/research-turns",
            json=dict(
                ref=dict(runId=run["id"], artifactId=a["id"], revision=a["revision"], blockId="b1"),
                query="调整实验条件",
                requestKey="rev-" + a["id"],
                expectedRevision=a["revision"],
                intent="revise",
            ),
        )

    count = len(go.calls)
    refused = revise(draft)
    assert refused.status_code == 409 and "draft_not_accepted" in refused.text
    assert len(go.calls) == count
    note = next(
        a for a in run["artifacts"] if a["kind"] == "reading_note" and a["state"] == "ready"
    )
    with monkeypatch.context() as patch:
        if queued:
            patch.setattr(runs.runner, "executor", None)
        proposal = revise(note).json()
    rid = proposal["id"]
    assert fx.lib.wf.get(runs, proposal).json()["state"] == ("queued" if queued else "completed")
    # Simulate a persisted proposal issued against a history fragment before upgrade.
    with env.kb.transaction(fx.OWNER) as db:
        cp = json.loads(
            db.execute(
                "SELECT checkpoint_json FROM agent_skill_runs WHERE run_id=?", (rid,)
            ).fetchone()[0]
        )
        cp["turn"]["ref"].update(artifactId=draft["id"], revision=draft["revision"])
        cp["parents"] = [[run["id"], draft["id"], draft["revision"]]]
        db.execute(
            "UPDATE research_parent SET parent_artifact=?,parent_revision=? WHERE child_run=?",
            (draft["id"], draft["revision"], rid),
        )
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?", (json.dumps(cp), rid)
        )
    if queued:
        calls, attempts = fx.nature.calls(runs), fx.nature.attempts(runs)
        budget = env.control.site_budget.summary()
        resume = call(
            runs,
            "POST",
            f"/api/agent/skill-runs/{rid}/resume",
            json=dict(requestKey="resume-old", expectedRevision=proposal["revision"]),
        )
        assert resume.status_code == 409 and "draft_not_accepted" in resume.text
        current = fx.lib.wf.get(runs, proposal).json()
        assert current["state"] == "queued" and current["revision"] == proposal["revision"]
        assert len(go.calls) == count and not current["artifacts"]
        asyncio.run(runs.runner.execute(runs.actor, rid))
        final = fx.lib.wf.get(runs, proposal).json()
        assert (final["state"], final["errorCode"], final["nextStage"]) == (
            "failed",
            "draft_not_accepted",
            None,
        )
        assert not final["artifacts"] and len(go.calls) == count
        assert fx.nature.calls(runs) == calls and fx.nature.attempts(runs) == attempts
        assert env.control.site_budget.summary() == budget
        with env.kb.connection(fx.OWNER) as db:
            assert tuple(
                db.execute(
                    "SELECT lease_token,lease_until FROM agent_skill_runs WHERE run_id=?", (rid,)
                ).fetchone()
            ) == (None, None)
        return
    result = call(
        runs,
        "POST",
        f"/api/agent/research-turns/{rid}/accept",
        json=dict(requestKey="accept-old", expectedRevision=draft["revision"]),
    )
    assert result.status_code == 409 and "draft_not_accepted" in result.text


@pytest.mark.parametrize("pages", [1, 5])
@pytest.mark.parametrize("shell", [False, True], ids=["delta", "title-and-placeholder"])
def test_delta_with_real_locator_and_appendix_is_not_final(
    runs, env, paper, go, enabled, pages, shell
):
    populate(env, paper, pages, 88)
    if pages == 5:
        set_limit(runs, 100000)

    def respond(key):
        if key != "causal_chain_reading":
            return answer(go, key)
        sid = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]["sid"]
        text = "### 本轮补充\n仅补一条" if pages == 1 else "### 新增证据\n只补一条"
        if pages == 5:
            text += "".join(f"\n## {title}\n无" for title in fx.nature.STAGE_PROMPTS[key].headings)
        if shell:
            text = "\n".join(
                f"## {title}\n{title}：暂无相关内容，请等待补充。"
                + (f" [{sid}]" if title == "问题与动机" else "")
                for title in fx.nature.STAGE_PROMPTS[key].headings
            )
        else:
            text += f" [{sid}]"
        return fx.nature.response(
            text
            + "\n```research\n"
            + json.dumps(
                dict(claims=[dict(role="fact", statement="We evaluate throughput", spanIds=[sid])])
            )
            + "\n```"
        )

    go.failure = respond
    _, run = run_skill(runs, paper, "paper_reading")
    assert run["errorCode"] == "stage_output_invalid" and run["state"] != "completed"
    assert go.calls[-1] == "causal_chain_reading" and len(go.calls) == (2 if pages == 1 else 3)
    assert all(a["state"] == "partial" for a in run["artifacts"])


@pytest.mark.parametrize("char", ["汉", '"', "\\"])
@pytest.mark.parametrize("other_source", [False, True])
def test_unsplittable_never_replays_paid_input(runs, env, paper, go, enabled, char, other_source):
    set_limit(runs, 12000)
    files = [paper]
    short = "Small readable evidence on throughput."
    if other_source:
        with env.kb.transaction(fx.OWNER) as db:
            db.execute("UPDATE local_file_locations SET node_id='held-node' WHERE node_id='node'")
            db.execute("UPDATE local_files SET sha256=?", ("b" * 64,))
        fid, info = fx.lib.pins.local_source(env)
        files.append(dict(fileId=fid, parseVersion=info["pinnedRevision"]))
        with env.kb.transaction(fx.OWNER) as db:
            db.execute(
                "UPDATE local_file_bindings SET scope='study',target_id=? WHERE file_id=?",
                (env.studies[fx.OWNER], fid),
            )
            db.execute(
                "UPDATE local_file_versions SET coverage_json=? WHERE file_id=?",
                (json.dumps(dict(totalPages=1, usablePages=[1])), fid),
            )
            db.execute(
                "UPDATE local_file_locations SET node_id='other-node' WHERE file_id=?", (fid,)
            )
            db.execute("UPDATE local_file_locations SET node_id='node' WHERE node_id='held-node'")
            db.execute(
                "INSERT INTO kb_nodes(node_id,source_id,level,kind,title,body,retention_class,created_at,updated_at) VALUES('other-node',?,3,'paragraph','paragraph',?,'source_excerpt',1,1)",
                (info["sourceKey"], short),
            )
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            (char * 4000 + ("" if other_source else "\n" + short),),
        )
    go.failure = lambda key: fx.nature.response("材料有待核验。")
    preview = fx.lib.post(runs, files)
    assert preview.status_code == 201, preview.text
    initial = fx.lib.confirm(runs, preview.json(), workflowVersion="research-v2").json()
    run = fx.lib.wf.get(runs, initial).json()
    assert (run["state"], run["errorCode"], run["nextStage"]) == (
        "partial",
        "packet_budget_exhausted",
        None,
    ), run
    checkpoint = checkpoint_for(env, run)
    assert checkpoint["packetGap"] == "oversize_group"
    incomplete = {
        key
        for key, stats in checkpoint["coverage"].items()
        if stats["sentBlocks"] < stats["readableBlocks"]
    }
    assert incomplete
    assert incomplete <= {r["evidenceId"] for r in run["receipts"] if r["reason"]}
    assert go.calls == ["ingest_evidence"]
    assert len(fx.nature.calls(runs)) == len(fx.nature.attempts(runs)) == 1


def test_extra_skipped_after_coverage(runs, env, paper, go, enabled):
    populate(env, paper, 5, 88)
    go.failure = lambda key: answer(go, key)
    maximum, run = run_skill(runs, paper, "paper_reading")
    assert maximum > len(go.calls) == 3
    assert run["state"] == "completed"
    assert (
        go.calls
        == run["completedStages"]
        == ["ingest_evidence", "causal_chain_reading", "ppt_outline_synthesis"]
    )


def test_splittable_large_table_keeps_advancing(runs, env, paper, go, enabled):
    set_limit(runs, 24000)
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            ("Table 1: fixed load\nmodel|rate\n" + "\n".join(f"M{i}|{i}" for i in range(100)),),
        )
    go.failure = lambda key: answer(go, key)
    _, run = run_skill(runs, paper, "paper_reading")
    assert run["state"] == "completed", run
    seen = set()
    assert len(go.calls) > 3
    for payload in go.payloads[:-2]:
        rows = {
            s["sid"]
            for s in json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
            if s["kind"] == "table"
        }
        assert rows - seen
        seen.update(rows)
    assert len(seen) == 100


def test_reading_sections_need_distinct_prose_and_evidence():
    sid = "0123456789abcdef"
    spans = {sid: {"text": "Fixed load."}}
    text = (
        "## 问题与动机\n分块调度缩短排队时间并降低尾延迟，需要在固定负载下验证。\n\n"
        "### 问题是什么\n长短请求混合时怎样降低排队延迟与尾延迟？\n\n"
        "### 为什么重要\n尾延迟影响在线服务体验，并决定相同硬件下的推理成本。\n\n"
        "## 现有工作的不足\n现有连续批处理看不到未来请求长度，导致长短请求互相干扰并拉高尾延迟。\n\n"
        "## 核心想法与设计\n### 核心想法\n按请求长度分块调度并预留高优先级通道，减少长请求阻塞。\n\n"
        "### 详细设计\n给出块大小、优先级、通道配额与资源约束，并说明默认参数依据。\n\n"
        "## 实验与结果\n### 实验设置\n固定负载下比较吞吐与尾延迟，记录硬件、模型和基线配置。\n\n"
        f"### 主要结果\n在峰值流量下给出关键测量与对照结果。 [{sid}]\n\n"
        "### 消融与敏感性\n消融块大小和优先级策略，比较不同负载下的性能变化。\n\n"
        "### 适用边界与反证\n峰值流量与突发请求可能抵消收益，需要保留反例说明。\n\n"
        "## 总结与边界\n### 核心结论\n结论表明分块调度在固定负载下降低尾延迟。\n\n"
        "### 启发与局限\n未披露显存容量，无法复算全部上限，结论仅适用于已测工况。"
    )
    assert complete_reading(text, spans)
    assert not complete_reading(text, {})
    # Grounding in the opening or closing section alone is insufficient.
    assert not complete_reading(
        text.replace(f" [{sid}]", "").replace("### 为什么重要\n", f"### 为什么重要\n[{sid}] "),
        spans,
    )
    # Extra H2 sections and empty H3/H2 shells fail closed.
    assert not complete_reading(text + "\n\n## 审稿意见\n额外章节不应通过结构检查。", spans)
    assert not complete_reading(text.replace("长短请求混合时怎样降低排队延迟与尾延迟？", ""), spans)
    assert not complete_reading(
        text.replace("现有连续批处理看不到未来请求长度，导致长短请求互相干扰并拉高尾延迟。", ""),
        spans,
    )
    # Numbered H2 labels are normalized, but placeholder sections remain empty.
    numbered = text.replace("## 问题与动机", "## 1. 问题与动机").replace(
        "## 实验与结果", "## 四、实验与结果"
    )
    assert complete_reading(numbered, spans)
    for empty in ("无", "暂无数据，待补充", "无相关内容、暂无、无内容、略、待完善、待补充", "N/A"):
        assert not complete_reading(
            text.replace("分块调度缩短排队时间并降低尾延迟，需要在固定负载下验证。", empty).replace(
                "固定负载下比较吞吐与尾延迟，记录硬件、模型和基线配置。", empty
            ),
            spans,
        )


def test_legacy_only_publishes_ready_terminal(runs, env, paper, go, enabled, monkeypatch):
    freeze = packets.freeze

    def legacy(*args, **kwargs):
        plan, spans = freeze(*args, **kwargs)
        del plan["requestBytes"]
        return plan, spans

    monkeypatch.setattr(packets, "freeze", legacy)
    populate(env, paper, 1, 10)
    go.failure = (
        lambda key: fx.nature.response("旧计划的阶段记录。")
        if key == "causal_chain_reading"
        else answer(go, key)
    )
    _, run = run_skill(runs, paper, "paper_reading")
    assert run["state"] == "completed"
    for item in run["artifacts"]:
        expected = 200 if item["kind"] == "ppt_outline" else 409
        assert export(runs, run, item, "pptx").status_code == expected


@pytest.mark.parametrize(
    "body",
    [
        "暂无相关内容，请等待补充。",
        "无相关内容、暂无、无内容、略、待完善、待补充",
        "N/A, TBD, None, n/a, tbd, none",
        "这里写的是各节完全相同的一段话。",
    ],
)
def test_numbered_repeated_section_labels_are_not_analysis(body):
    sid = "0123456789abcdef"
    titles = (
        "背景与核心问题",
        "核心结论",
        "机制因果链",
        "实验与证据对照",
        "反证与未知",
        "适用范围与待核实",
    )
    text = "\n".join(
        f"## {title}\n（{i}）【{title}】：{title}（{body}） [{sid}]"
        for i, title in enumerate(titles, 1)
    )
    assert not complete_reading(text, {sid: {"text": "Fixed load."}})


@pytest.mark.parametrize(
    "experiment",
    [
        "未提供峰值，无法估算排队上限。",
        "0.5 ms 延迟，吞吐 80 req/s。",
        "Peak load missing, so queue bounds are unknown.",
        "TBD for p99 because no tail samples were logged.",
    ],
)
def test_concise_measurement_or_specific_gap_survives(experiment):
    sid = "0123456789abcdef"
    text = (
        "## 背景与核心问题\nCan batching reduce queue latency?\n"
        "## 机制因果链\nSplitting batches shortens waits.\n"
        f"## 实验与证据对照\n{experiment} [{sid}]\n"
        "## 反证与未知\nBursts may negate gains.\n"
        "## 阅读限制\nGPU memory size was omitted."
    )
    assert complete_reading(text, {sid: {"text": "Fixed load."}})


@pytest.mark.parametrize(
    ("limit", "supplement", "body", "appendix"),
    [(1024, False, 532, 122), (12288, False, 6389, 1474), (12288, True, 1200, 600)],
)
def test_prompt_exposes_stage_budget_and_supplement_caps(limit, supplement, body, appendix):
    from types import SimpleNamespace

    from research_workbench.agent_skills.evidence_packet import schedule
    from research_workbench.agent_skills.nature_skill_prompts import build_prompt
    from research_workbench.agent_skills.workflow_specs import WORKFLOWS

    stages = schedule(WORKFLOWS["paper_reading"], 1)
    stage = SimpleNamespace(
        stage=replace(stages[1 if supplement else 0], max_output_tokens=limit),
        skillKey="paper_reading",
        workflowVersion="research-v2",
        materials=[],
        query="q",
    )
    prompt = build_prompt(stage).messages[0]["content"]
    assert re.search(rf"正文[^\d\n]*{body} tokens", prompt)
    assert re.search(rf"附录[^\d\n]*{appendix} tokens", prompt)
    assert re.search(rf"预留[^\d\n]*{limit - body - appendix} tokens", prompt)


def test_selective_draft_replay():
    tag = "[材料:abc p.1]"
    drafts = [
        tag * 80,
        "本包未注入\n" + "旧文本\n" * 800 + "\n### 补读\n新增证据 A100 45% 视觉待核",
        "### 最新综合\n" + "补充条件\n" * 48 + "反证 SLO 12ms",
    ]
    result = packets._prior_drafts(
        [(json.dumps(dict(markdown=s, revision=i)),) for i, s in enumerate(drafts)], 1024
    )
    assert result[0]["markdown"] == tag
    assert result[1]["truncated"] and "新增证据 A100 45% 视觉待核" in result[1]["markdown"]
    assert result[2]["markdown"] == drafts[2]
    assert sum(len(d["markdown"].encode()) for d in result) <= 1024


def test_resume_only_route_card_after_six_stages(runs, env, paper, go, enabled, monkeypatch):
    monkeypatch.setenv("NATURE_SKILL_MAX_OUTPUT_TOKENS", "8192")
    populate(env, paper, 19, 88)
    set_limit(runs, 100000)
    last = "route_card_drafting"
    go.failure = (
        lambda key: fx.nature.response("draft", reason="length") if key == last else answer(go, key)
    )
    _, failed = run_skill(runs, paper, "problem_definition")
    assert failed["errorCode"] == "output_length"
    assert len(failed["completedStages"]) == 6, go.calls
    before = list(go.calls)
    monkeypatch.setenv("NATURE_SKILL_MAX_OUTPUT_TOKENS", "16384")
    go.failure = lambda key: answer(go, key)
    response = call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{failed['id']}/resume",
        json=dict(expectedRevision=failed["revision"], requestKey="resume-route"),
    )
    assert response.status_code == 202
    final = fx.lib.wf.get(runs, failed).json()
    assert final["state"] == "completed"
    assert go.calls == before + [last] and go.payloads[-1]["max_tokens"] == 8192
    assert "输出上限 8192 tokens" in go.payloads[-1]["messages"][0]["content"]
    assert go.model_calls == 0


def test_one_page_label_keeps_both_sids_in_cursor(runs, env, paper, go, enabled):
    populate(env, paper, 1, 3)

    def respond(key):
        excerpts = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        first, second = [s["sid"] for s in excerpts[:2]]
        return fx.nature.response(fx.nature.body(key) + f"\n定位 [{first}][{second}]\n`[{first}]`")

    go.failure = respond
    _, run = run_skill(runs, paper, "review_diagnosis")
    assert run["state"] == "completed"
    with env.kb.connection(fx.OWNER) as db:
        records = db.execute(
            "SELECT body_json FROM research_stage_record WHERE run_id=? AND part=-2", (run["id"],)
        ).fetchall()
        assert len(records) == 2
        for record in records:
            cursor = json.loads(record[0])
            assert set(cursor["cited"]) == set(cursor["spanIds"][:2])
    final = next(a for a in run["artifacts"] if a["state"] == "ready")
    markdown = export(runs, run, final, "md").text
    assert re.search(r"定位 \[材料 [^\]]+ p\.1\]\n`\[[0-9a-f]{16}\]`", markdown)


def test_six_drafts_keep_specific_visual_and_missing_page_limits():
    visual = "图4视觉待核，图中文字未核实。"
    missing = "第3页原文缺失，无法核对。"
    drafts = [
        "第一段。" * 500 + visual + "末段。" * 500,
        missing + "\n" + "## 基线与负载\n" * 500,
        *(["普通内容" * 900] * 4),
    ]
    records = [(json.dumps(dict(revision=i, markdown=s)),) for i, s in enumerate(drafts)]
    result = packets._prior_drafts(records, 32000)
    assert visual in result[0]["markdown"]
    assert missing in result[1]["markdown"]
    assert sum(len(d["markdown"].encode()) for d in result) <= 32000
    assert all("缺口说明存在省略" not in d["markdown"] for d in result)
    tight = packets._prior_drafts(records, 128)
    assert visual in tight[0]["markdown"] and missing in tight[1]["markdown"]
    assert sum(len(d["markdown"].encode()) for d in tight) <= 128
    assert packets._prior_drafts(records, 0)[0]["notice"] == "缺口说明存在省略"


@pytest.mark.parametrize("gap", ["图8视觉另核", "第9页缺页", "表3未提取", "图5无法核对"])
def test_unbroken_limitation_is_centered_and_explicit_about_omissions(gap):
    text = "甲" * 300 + gap + "仅见图注" + "乙" * 300
    result = packets._excerpt(text, 160)
    assert gap + "仅见图注" in result and result.endswith("缺口说明存在省略")
    assert len(result.encode()) <= 160
    result = packets._excerpt("第1页缺页。\n第2页缺页。\n第3页缺页。\n第4页缺页。", 64)
    assert result.endswith("缺口说明存在省略") and len(result.encode()) <= 64


def test_minimum_frozen_budget_prioritizes_closing_appendix(monkeypatch):
    from types import SimpleNamespace

    from research_workbench.agent_skills.nature_skill_prompts import build_prompt
    from research_workbench.agent_skills.workflow_specs import workflow

    monkeypatch.setenv("NATURE_SKILL_MAX_OUTPUT_TOKENS", "64")
    for skill in fx.nature.WORKFLOWS:
        for spec in workflow(skill, "research-v2"):
            plan = {"output": {spec.stageKey: 64}}
            assert packets.frozen_spec(spec, plan).max_output_tokens == spec.max_output_tokens == 64
            prompt = build_prompt(
                SimpleNamespace(
                    stage=spec,
                    skillKey=skill,
                    workflowVersion="research-v2",
                    materials=[],
                    query="q",
                )
            ).messages[0]["content"]
            assert "输出上限 64 tokens" in prompt and "附录最多 32 tokens" in prompt
            assert "正文含引文控制在 16 tokens" in prompt and "极小预算" in prompt
            assert "空 claims 数组" in prompt


@pytest.mark.parametrize("allowance", [32000, 1024])
def test_latest_correction_survives_oversubscribed_gaps(allowance):
    old = "第3页原文缺失，无法核对。"
    correction = "补读更正：第3页已取得，数据已核对。"
    docs = [
        "甲" * 1100 + f"图{i}视觉待核" + "乙" * 1100 + "。" + old
        if allowance == 32000
        else old + "\n" + "第4页吞吐未核实。\n" * 10
        for i in range(5)
    ] + [correction]
    records = [(json.dumps(dict(revision=i, markdown=text)),) for i, text in enumerate(docs)]
    out = packets._prior_drafts(records, allowance)
    assert [d["revision"] for d in out] == list(range(6))
    assert out[-1]["markdown"] == correction and not out[-1]["truncated"]
    assert sum(len(d["markdown"].encode()) for d in out) <= allowance
    for i, draft in enumerate(out[:-1]):
        expected = f"图{i}视觉待核" if allowance == 32000 else "第4页吞吐未核实。"
        assert expected in draft["markdown"]
        assert old in draft["markdown"]
        assert draft["truncated"] and "缺口说明存在省略" in draft["markdown"]


def test_short_intermediate_update_and_long_synthesis_share_space_with_gaps():
    docs = ["第3页原文缺失。\n" * 200] * 4 + [
        "第3页已取得。",
        "最新综合\n" + "材料已齐全。\n" * 100,
    ]
    records = [(json.dumps(dict(revision=i, markdown=text)),) for i, text in enumerate(docs)]
    out = packets._prior_drafts(records, 1024)
    assert out[4]["markdown"] == docs[4]
    assert out[5]["markdown"]
    assert all("第3页原文缺失。" in d["markdown"] for d in out[:4])
    assert sum(len(d["markdown"].encode()) for d in out) <= 1024


@pytest.mark.parametrize("ordinary", ["文" * 81, "普通内容" * 21])
def test_long_latest_correction_precedes_ordinary_old_drafts(ordinary):
    old = "第3页原文缺失，无法核对。"
    update = "补读更正：第3页已取得，数据已核对。"
    docs = [old] + [ordinary] * 4 + [update + "\n" + "补充条件" * 30]
    records = [(json.dumps(dict(revision=i, markdown=text)),) for i, text in enumerate(docs)]
    out = packets._prior_drafts(records, 1024)
    assert [d["revision"] for d in out] == list(range(6))
    assert old in out[0]["markdown"] and update in out[-1]["markdown"]
    assert sum(len(d["markdown"].encode()) for d in out) <= 1024
    assert all(not d["truncated"] or d.get("notice") or "…" in d["markdown"] for d in out)


def test_draft_core_and_weighted_residual_are_separate():
    update = "补读更正：第3页已取得，数据已核对。"
    for size in (1, 243, 252, 256, 257, 5000):
        docs = (
            ["第3页原文缺失。"]
            + ["x" * size] * 4
            + ["背景。\n" + update + "\n" + "条件已核对。" * 300]
        )
        sizes = [len(text.encode()) for text in docs]
        parsed = [packets._draft_lines(text) for text in docs]
        records = [(json.dumps(dict(revision=i, markdown=text)),) for i, text in enumerate(docs)]
        for budget in (0, 1, 52, 96, 128, 1024, 32000):
            floors, _ = packets._draft_floors(parsed, sizes, budget)
            assert floors[1:5] == [0] * 4
            assert sum(floors) <= budget
            assert all(0 <= floor <= size for floor, size in zip(floors, sizes, strict=True))
            out = packets._prior_drafts(records, budget)
            assert sum(len(d["markdown"].encode()) for d in out) <= budget
            if budget >= len(update.encode()):
                assert update in out[-1]["markdown"]
    assert packets._waterfill([500, 500, 500], [1, 1, 2], 400) == [100, 100, 200]
    assert packets._waterfill([10, 500, 500], [1, 1, 2], 400) == [10, 130, 260]


@pytest.mark.parametrize(
    "case,expected",
    [
        ("valid", "stop"),
        ("markup", "stop"),
        ("prose", "stop"),
        ("history", "empty_output"),
        ("unknown", "empty_output"),
        ("unverified", "empty_output"),
        ("hypothesis", "empty_output"),
        ("none", "empty_output"),
        ("repaired", "empty_output"),
        ("incomplete", "empty_output"),
        ("multiple", "empty_output"),
        ("invalid", "empty_output"),
        ("blank", "empty_output"),
        ("empty", "empty_output"),
        ("missing_reason", "empty_output"),
        ("length", "empty_output"),
        ("other", "empty_output"),
    ],
)
def test_read_appendix_through_verification(
    runs, env, paper, go, enabled, monkeypatch, case, expected
):
    from research_workbench.agent_skills import nature_skill_executor as executor

    populate(env, paper, 5, 88)
    set_limit(runs, 100000)
    quote = "We evaluate throughput"
    if case == "markup":
        quote = "Quoted [dddddddddddddddd] [材料:fake] ［材料:fake］ ```research **bold** <img> &"
        with env.kb.transaction(fx.OWNER) as db:
            db.execute(
                "UPDATE kb_nodes SET body=replace(body, 'We evaluate throughput', ?)", (quote,)
            )
    seen = {}
    verify = executor.verify

    def observe(stage, *args, **kwargs):
        result = verify(stage, *args, **kwargs)
        if "_read_" in stage.stage.stageKey:
            seen["result"] = result
        return result

    def respond(key):
        packet = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        sid = packet[0]["sid"]
        if "_read_" not in key:
            seen.setdefault("previous", sid)
            return answer(go, key)
        fact = dict(role="fact", statement=quote, spanIds=[sid])
        if case == "history":
            assert seen["previous"] not in {s["sid"] for s in packet}
            fact["spanIds"] = [seen["previous"]]
        if case == "unknown":
            fact["spanIds"] = ["bad"]
        if case == "unverified":
            fact["statement"] = "Unsupported"
        if case == "hypothesis":
            fact["role"] = "hypothesis"
        data = json.dumps(dict(claims=[] if case == "none" else [fact]))
        raw = "```research\n" + data + "\n```"
        raw = {
            "prose": f"原有正文 [{sid}]\n" + raw,
            "repaired": raw.replace("\n```", "}\n```"),
            "invalid": raw.replace('"claims"', '"claims":[], "claims"'),
            "incomplete": raw[:-3],
            "multiple": raw + "\n" + raw,
            "blank": " ",
            "empty": "",
        }.get(case, raw)
        seen["raw"] = raw
        reason = {"missing_reason": None, "other": "other", "length": "length"}.get(case, "stop")
        return fx.nature.response(raw, reason=reason)

    monkeypatch.setattr(executor, "verify", observe)
    go.failure = respond
    _, run = run_skill(runs, paper, "review_diagnosis")
    body, diag = seen["result"]
    with env.kb.connection(fx.OWNER) as db:
        saved = db.execute(
            "SELECT body_json FROM research_stage_record WHERE run_id=? AND stage=? AND part=0",
            (run["id"], go.calls[1]),
        ).fetchone()
    assert json.loads(saved[0]) == diag
    assert diag["finish"] == expected and diag["charsInBody"] == len(seen["raw"])
    if expected != "stop":
        assert not body and run["errorCode"] == expected
        codes = {entry["code"] for entry in diag["codes"]}
        assert "empty_output" in codes
        if case in {"missing_reason", "other", "length"}:
            assert ("output_length" if case == "length" else "provider_error") in codes
        assert diag["nextAction"] == "retry" and "bodySource" not in diag.get("recovery", {})
        assert len(go.calls) == 2
        return
    assert run["state"] == "completed"
    assert diag["located"] == 1 and "[材料:" in body and "```research" not in body
    if case == "markup":
        assert diag["groups"] == diag["atoms"] == 1
        assert diag["recovery"]["bodySource"] == "verified_research_appendix"
        assert "〔dddddddddddddddd〕 〔材料:fake〕 〔材料:fake〕" in body
        assert body.count("[") == 1 and "&#" not in body and "<img>" not in body
    elif case == "valid":
        assert "本轮新增证据（由已核附录提取）" in body and "We evaluate throughput" in body
        assert diag["recovery"]["bodySource"] == "verified_research_appendix"
    else:
        assert "原有正文" in body and "本轮新增证据" not in body
        assert "bodySource" not in diag["recovery"]


@pytest.mark.parametrize(
    "skill,target",
    [
        ("review_diagnosis", "claim_evidence_audit"),
        ("review_diagnosis", "weakness_and_rebuttal_diagnosis"),
        ("paper_reading", "ingest_evidence"),
        ("paper_reading", "causal_chain_reading"),
        ("problem_definition", "route_card_drafting"),
    ],
)
def test_no_appendix_recovery_outside_reads(runs, env, paper, go, enabled, skill, target):
    populate(env, paper, 1, 3)

    def respond(key):
        if key != target:
            return answer(go, key)
        packet = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        fact = dict(role="fact", statement="We evaluate throughput", spanIds=[packet[0]["sid"]])
        return fx.nature.response("```research\n" + json.dumps(dict(claims=[fact])) + "\n```")

    go.failure = respond
    _, run = run_skill(runs, paper, skill)
    assert go.calls[-1] == target and run["errorCode"] == "empty_output"


def test_supplement_requires_exact_scheduled_read():
    from types import SimpleNamespace

    from research_workbench.agent_skills.nature_skill_executor import _planned_read

    skill = "review_diagnosis"
    first = fx.nature.WORKFLOWS[skill][0]
    stage = SimpleNamespace(skillKey=skill, stage=first)
    plan = dict(extra=2, requestBytes=100000)
    for suffix in ("0", "01", "1a", "1\n", "3", "-1", "１"):
        stage.stage = replace(first, stageKey=f"{first.stageKey}_read_{suffix}")
        assert not _planned_read(stage, plan)
    stage.stage = replace(first, stageKey="ingest_evidence_read_1")
    assert not _planned_read(stage, plan)
    stage.stage = replace(first, stageKey=f"{first.stageKey}_read_2")
    assert _planned_read(stage, plan)
    stage.stage = replace(stage.stage, turn="ask")
    assert not _planned_read(stage, plan)


@pytest.mark.parametrize(
    "skill,quote,opinion",
    [
        (
            "review_diagnosis",
            "A majority of requests finish early",
            "A 待澄清ity of requests finish early",
        ),
        ("review_diagnosis", "未发现重大缺陷", "未发现待澄清"),
        ("method_design", "本方案不可执行", "本方案不待复核"),
        ("method_design", "The executable is cached", "The 待复核 is cached"),
        (
            "method_design",
            "a plan is executable only after its full resource cost is checked.",
            "a plan is 待复核 only after its full resource cost is checked.",
        ),
        (
            "review_diagnosis",
            "An untested FP4 setting is not by itself a major defect;",
            "An untested FP4 setting is not by itself a 待澄清 defect;",
        ),
    ],
)
@pytest.mark.parametrize("prose", [False, True], ids=["verified-excerpt", "model-opinion"])
def test_read_quote_is_not_an_opinion(runs, env, paper, go, enabled, skill, quote, opinion, prose):
    populate(env, paper, 5, 88)
    set_limit(runs, 100000)
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=replace(body, 'We evaluate throughput.', ?)",
            (quote if quote.endswith((".", ";", "。", "；")) else quote + ".",),
        )

    def respond(key):
        if "_read_" not in key:
            return answer(go, key)
        packet = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        sid = packet[0]["sid"]
        fact = dict(role="fact", statement=quote, spanIds=[sid])
        data = dict(claims=[fact])
        if quote in {
            "本方案不可执行",
            "a plan is executable only after its full resource cost is checked.",
        }:
            data["budget"] = dict(
                total=1,
                once=0,
                rows=[dict(cards=2, warmup=10, measurement=60, repeats=1, configs=1, cap=1)],
            )
        text = f"{quote} [{sid}]\n" if prose else ""
        return fx.nature.response(text + "```research\n" + json.dumps(data) + "\n```")

    go.failure = respond
    _, run = run_skill(runs, paper, skill)
    if not prose and "FP4" in quote:
        # A digit-bearing quote without measured conditions is not a verified
        # fact. The supplement must refuse it, even though literal prose is safe.
        assert run["state"] == "failed" and run["errorCode"] == "empty_output"
        assert len(go.calls) == 2 and go.calls[-1].endswith("_read_1")
        with env.kb.connection(fx.OWNER) as db:
            saved = db.execute(
                "SELECT body_json FROM research_stage_record WHERE run_id=? AND stage=? AND part=0",
                (run["id"], go.calls[-1]),
            ).fetchone()
        diag = json.loads(saved[0])
        assert diag["finish"] == "empty_output" and diag["nextAction"] == "retry"
        assert diag["located"] == 0 and "bodySource" not in diag.get("recovery", {})
        return
    assert run["state"] == "completed" and go.calls[1].endswith("_read_1")
    with env.kb.connection(fx.OWNER) as db:
        record, artifact = db.execute(
            "SELECT r.body_json, a.body_json FROM research_stage_record r "
            "JOIN agent_skill_artifacts a ON a.artifact_id=r.artifact_id "
            "WHERE r.run_id=? AND r.stage=? AND r.part=0",
            (run["id"], go.calls[1]),
        ).fetchone()
    diag, body = json.loads(record), json.loads(artifact)["markdown"]
    assert diag["finish"] == "stop" and diag["located"] == 1 and body.count("[材料:") == 1
    if prose:
        assert quote in body and opinion not in body and "bodySource" not in diag["recovery"]
    else:
        assert quote in body and opinion not in body
        assert diag["recovery"]["bodySource"] == "verified_research_appendix"
    if skill == "review_diagnosis":
        assert not body.startswith("争议与待澄清（指控须人工确认）")
        assert "review_requires_confirmation" in {c["code"] for c in diag["codes"]}
    else:
        exceeded = quote in {
            "本方案不可执行",
            "a plan is executable only after its full resource cost is checked.",
        }
        assert "预算核对：" not in body
        if not exceeded:
            # A preliminary source quotation is not an experiment proposal.
            assert "experimentBudget" not in diag
            assert not {"budget_exceeded", "budget_unknown"} & {c["code"] for c in diag["codes"]}
            return
        assert diag["experimentBudget"]["status"] == ("exceeded" if exceeded else "unknown")
        assert diag["experimentBudget"]["executable"] is False
        assert ("budget_exceeded" if exceeded else "budget_unknown") in {
            c["code"] for c in diag["codes"]
        }
