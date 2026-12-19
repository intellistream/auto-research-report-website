"""Real verified producer, wallet and report artifacts; only HTTP replies are synthetic."""

import io
import json
from uuid import uuid4

import httpx
import pytest
import test_research_quality_integration as quality_fixture
import test_site_budget as wallet_fixture
from pypdf import PdfReader
from quality_upgrade_http import QualityUpgradeHTTP
from sage_vllm_daily.agents.harness import Budget, HarnessError, LLMClient
from sage_vllm_daily.config import ModelConfig
from sage_vllm_daily.topics.agent_markdown import render_agent_markdown
from sage_vllm_daily.topics.evidence_reading import _unknown_reading_usage
from sage_vllm_daily.topics.model_budget import CountedModel
from sage_vllm_daily.topics.verification import Deadline

budget_context = wallet_fixture.budget_context
replay = quality_fixture.replay


class WithdrawalPrecisionHTTP(QualityUpgradeHTTP):
    """Selected PR #22533 / arXiv:2608.23658 excerpts, never reproduced results."""

    source_id = "pr-vllm-ascend-22533"
    table_title = "vLLM / vLLM-Ascend 实现矩阵及证据等级"
    claims = [
        "作者仅在一张 Ascend 910B4、合成数据、PyTorch 2.10.0 与 torch-npu 2.10.0 下报告 12 种 eager/PIECEWISE 组合和两项物理 NZ writeback 检查通过逐位比较。",
        "12 种 eager/PIECEWISE 组合不仅通过了逐位比较。",
        "12 种 eager/PIECEWISE 组合不但通过了逐位比较。",
    ]
    plan = (
        "本计划尚未执行，以下均为待执行验证计划，不是实测结果。"
        "主对照设为 A=关闭 chunked prefill、B=开启且 max_num_batched_tokens=8192、C=开启且为 32768，"
        "其余完全相同。干扰负载可复用已读论文的形状：40 个持续长输出 decode 序列，"
        "加六个约 25K token 提示按 1.5 秒间隔注入。"
        "拟定 chunk 预算 49152，记录 TTFT。这是计划在 Ascend 上重跑的负载，不是已有 Ascend 结果。"
    )

    def __init__(self, bad_claim):
        super().__init__(withdrawn=False)
        self.bad_claim = bad_claim

    def source(self, request):
        if request.url.host == "api.github.com":
            self.events.append("github")
            rows = []
            if "repo:vllm-project/vllm-ascend" in request.url.params["q"]:
                rows = [
                    {
                        "number": 22533,
                        "repository_url": "https://api.github.com/repos/vllm-project/vllm-ascend",
                        "title": "Prefill Decode KV cache: fused NZ page conversion",
                        "body": (
                            "This PR adds a Triton path that reads each request's live NZ pages and fuses paged addressing, NZ-to-ND conversion and the existing scale-only dequantization into direct writes to the dense K/V buffers consumed by FIA.\n"
                            "One Ascend 910B4 with synthetic data, PyTorch 2.10.0 and torch-npu 2.10.0.\n"
                            "All 12 eager/PIECEWISE validation combinations and both physical NZ writeback checks passed bitwise comparisons."
                        ),
                        "state": "open",
                        "created_at": self.stamp,
                        "updated_at": self.stamp,
                        "pull_request": {
                            "html_url": "https://github.com/vllm-project/vllm-ascend/pull/22533"
                        },
                    }
                ]
            return httpx.Response(
                200, json={"total_count": len(rows), "incomplete_results": False, "items": rows}
            )
        # Keep the frozen acquisition protocol; replace only the evidence HTTP bytes.
        original = httpx.Request("GET", str(request.url).replace("2608.23658", "2611.00001"))
        response = super().source(original)
        text = response.text.replace("2611.00001", "2608.23658")
        if request.url.host == "arxiv.org" and "2608.23658" in str(request.url):
            text = text.replace(
                "</section>",
                "<p>We run 40 background decode sequences generating long outputs to hold a steady decode load, then inject six long prompts of about 25K tokens each, spaced 1.5 s apart, and record the TTFT of each.</p>"
                "<p>We compare three modes: A with max_num_batched_tokens=8192, B with 32768, and the elastic controller (auto) at 32768 with the 3 GiB reserve lent to KV during decode.</p></section>",
                1,
            )
        return httpx.Response(200, text=text)

    def model(self, request):
        response = super().model(request)
        envelope = response.json()
        content = envelope["choices"][0]["message"]["content"]
        body = json.loads(
            content.replace("pr-vllm-701", self.source_id).replace("2611.00001", "2608.23658")
        )
        if self.model_calls[-1] == "synthesis":
            body["comparisonTables"][0]["title"] = self.table_title
            body["sections"][0]["paragraphs"] = self.claims + (
                [self.bad_claim] if self.bad_claim else []
            )
            body["sections"][0]["sourceIds"] = [self.source_id]
            body["sections"][2].update(
                title="待执行验证计划",
                paragraphs=[self.plan],
                sourceIds=["arxiv-2608.23658"],
            )
        envelope["choices"][0]["message"]["content"] = json.dumps(body)
        return httpx.Response(200, json=envelope)


@pytest.mark.parametrize(
    "bad_claim",
    [None, "Ascend 吞吐提升 3.8x。", "12 种 eager/PIECEWISE 组合不仅未通过逐位比较。"],
)
def test_precise_withdrawal_preserves_real_excerpts_and_unexecuted_plans(replay, bad_claim):
    fixture = WithdrawalPrecisionHTTP(bad_claim)
    with replay(fixture) as env:
        identity = str(uuid4())
        assert (
            env.client.put(
                quality_fixture.BASE + identity,
                json=quality_fixture.payload(
                    "Compare Prefill Decode KV cache engineering mechanisms"
                ),
                headers=quality_fixture.HEADERS,
            ).status_code
            == 202
        )
        assert quality_fixture.finished(env.client, identity)["status"] == "complete"
        base = quality_fixture.BASE + identity + "/artifacts/"
        report = env.client.get(base + "json", headers=quality_fixture.HEADERS).json()
        paragraphs = [text for section in report["sections"] for text in section["paragraphs"]]
        assert set(fixture.claims + [fixture.plan]) <= set(paragraphs)
        assert report["comparisonTables"][0]["title"] == fixture.table_title
        if bad_claim:
            assert bad_claim not in paragraphs
            assert any(row["claim"] == bad_claim.rstrip("。") for row in report["withdrawnClaims"])
        else:
            assert report["withdrawnClaims"] == []
        html = env.client.get(base + "html", headers=quality_fixture.HEADERS).text
        pdf = "".join(
            page.extract_text()
            for page in PdfReader(
                io.BytesIO(env.client.get(base + "pdf", headers=quality_fixture.HEADERS).content)
            ).pages
        )
        for text in [fixture.table_title, *fixture.claims, fixture.plan]:
            assert text in html
            assert "".join(text.split()) in "".join(pdf.split())
        quality_fixture.assert_metered(env, report, fixture)


@pytest.mark.parametrize("failure", ["protocol", "value", "http503"])
def test_unknown_sent_usage_remains_held_after_real_producer_failure(budget_context, failure):
    sent = []

    def provider(request):
        sent.append(request)
        if failure == "protocol":
            raise httpx.RemoteProtocolError("synthetic interrupted response", request=request)
        if failure == "value":
            raise ValueError("synthetic transport failure")
        return httpx.Response(503, json={"error": "synthetic server failure"})

    adapter, callbacks = wallet_fixture.transport(provider, budget_context)
    with LLMClient(
        ModelConfig.for_report("opencode-go"), api_key="offline-fixture", transport=adapter
    ) as client:
        model = CountedModel(client, Deadline(30))
        with pytest.raises(HarnessError) as caught:
            model.complete(
                "research",
                [{"role": "user", "content": "fixture"}],
                Budget("topic-evidence-reading"),
            )
        assert len(model.attempts) == len(sent) == 1
        assert _unknown_reading_usage(caught.value, client.trace.records) is True
        if failure == "http503":
            assert caught.value.delivery_state["usage"] == "unknown"
            assert caught.value.delivery_state["stage"] == "server_rejected"
        else:
            assert client.trace.records[-1]["usage_unknown"] is True
    assert [action for action, _ in callbacks] == ["reserve", "sent"]
    journal, _ = budget_context
    identity = callbacks[0][1]["identity"]
    journal.recover_interrupted()
    with journal.store.connection() as db:
        intent = journal._read(db, identity)
    assert intent["phase"] == "sent_unknown" and "receipt" not in intent
    assert intent["tokens"] == callbacks[0][1]["tokens"] > 0
    assert intent["cost_nusd"] == callbacks[0][1]["cost_nusd"] > 0


@pytest.mark.parametrize("withdrawn", [False, True])
def test_new_optional_fields_survive_real_worker_and_all_report_formats(replay, withdrawn):
    fixture = QualityUpgradeHTTP(withdrawn=withdrawn)
    with replay(fixture) as env:
        identity = str(uuid4())
        assert (
            env.client.put(
                quality_fixture.BASE + identity,
                json=quality_fixture.payload(
                    "Compare Prefill Decode KV cache engineering mechanisms"
                ),
                headers=quality_fixture.HEADERS,
            ).status_code
            == 202
        )
        row = quality_fixture.finished(env.client, identity)
        assert row["status"] == "complete" and set(row["artifacts"]) == {"json", "html", "pdf"}
        artifacts = {
            fmt: env.client.get(
                quality_fixture.BASE + identity + "/artifacts/" + fmt,
                headers=quality_fixture.HEADERS,
            )
            for fmt in row["artifacts"]
        }
        assert all(response.status_code == 200 for response in artifacts.values())
        report = artifacts["json"].json()
        table = report["comparisonTables"][0]
        assert table["title"] == "机制与工程边界对比"
        assert table["rows"][0]["evidenceLevel"] == "full_text_sections"
        assert "<table" in artifacts["html"].text and table["title"] in artifacts["html"].text
        pdf = "".join(
            "".join(
                page.extract_text()
                for page in PdfReader(io.BytesIO(artifacts["pdf"].content)).pages
            ).split()
        )
        assert table["title"] in pdf
        markdown = render_agent_markdown(
            report, job_id=identity, source_commit="82d304cb914ef8f07c01c8b090d10cf256556dd4"
        )
        assert table["title"] in markdown and "|" in markdown
        assert bool(report["withdrawnClaims"]) is withdrawn
        if withdrawn:
            assert "999" not in report["abstract"]
            assert all(w["relocationStatus"] == "withdrawn" for w in report["withdrawnClaims"])
            assert "Withdrawn Claims" in markdown
            assert report["quality"]["status"] == "limited"
        quality_fixture.assert_metered(env, report, fixture)
