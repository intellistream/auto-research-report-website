"""Real verified producer, wallet and report artifacts; only HTTP replies are synthetic."""

import html
import io
import json
from uuid import uuid4

import httpx
import pytest
import test_research_quality_integration as quality_fixture
import test_site_budget as wallet_fixture
from pypdf import PdfReader
from quality_upgrade_http import QualityUpgradeHTTP
from research_execution import producer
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

    def edit(self, draft):
        draft, corrections = super().edit(draft)
        if self.bad_claim:
            for section in draft["sections"]:
                section["paragraphs"] = [
                    text for text in section["paragraphs"] if text != self.bad_claim
                ]
            corrections.append({"description": self.bad_claim, "sourceIds": [self.source_id]})
        return draft, corrections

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
                        "state": "closed",
                        "created_at": self.stamp,
                        "updated_at": self.stamp,
                        "closed_at": self.stamp,
                        "pull_request": {
                            "html_url": "https://github.com/vllm-project/vllm-ascend/pull/22533",
                            "merged_at": self.stamp,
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
            assert any(
                row["description"] == bad_claim for row in report["editorReview"]["corrections"]
            )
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


class PinnedProducerHTTP(WithdrawalPrecisionHTTP):
    """PR #180/#181/#182 replays through the installed execution service."""

    ascend_id = "pr-vllm-ascend-73555"
    bad_id = "pr-vllm-702"
    platform = (
        "Ascend 910B4-1、Qwen4-35B-A3B-w4a8、MTP K=2、c=1/4/8、56.8K coding "
        "workload；混合 spec/decode/prefill batches 中 warning 1→0。"
    )
    observation = (
        "验证范围必须保留：作者在 Ascend 910B4-1、Qwen4-35B-A3B-w4a8、MTP K=2、c=1/4/8 和 "
        "56.8K coding workload 的 mixed spec/decode/prefill batches 中报告 "
        "ArgSortKernelNpuOpApi warning count 从 1 到 0。"
    )

    def __init__(self, failure=None):
        super().__init__("Ascend 吞吐提升 3.8x。")
        self.failure = failure
        self.pr_batches, self.research_payloads = [], []
        self.github_calls = []
        self.github_repositories = set()
        self.search_repositories = set()
        self.rate_limits = 0

    def edit(self, draft):
        draft, corrections = super().edit(draft)
        draft["comparisonTables"][0]["rows"][0]["mechanism"] = self.observation
        corrections.append(
            {
                "description": "Removed unsupported 999% claim; retained author observation and platform.",
                "sourceIds": [self.ascend_id],
            }
        )
        return draft, corrections

    def source(self, request):
        if request.url.host != "api.github.com":
            return super().source(request)
        if "/pulls/" in request.url.path:
            repository, number = request.url.path.removeprefix("/repos/").rsplit("/pulls/", 1)
            response = self.source(
                httpx.Request(
                    "GET",
                    "https://api.github.com/search/issues",
                    params={"q": "repo:" + repository},
                    extensions={"fixture_identity": True},
                )
            )
            row = next(row for row in response.json()["items"] if row["number"] == int(number))
            return httpx.Response(
                200,
                json={
                    **row,
                    "base": {"repo": {"full_name": repository}},
                    "html_url": row["pull_request"]["html_url"],
                    **(
                        {"merged_at": row["pull_request"]["merged_at"]}
                        if "merged_at" in row["pull_request"]
                        else {}
                    ),
                },
            )
        self.github_calls.append(str(request.url))
        if (
            self.failure == "github_rate_limit"
            and not request.extensions.get("fixture_identity")
            and len(self.search_repositories) == 2
        ):
            self.rate_limits += 1
            self.events.append("github")
            return httpx.Response(
                429, headers={"retry-after": "60"}, json={"message": "fixture rate limit"}
            )
        response = super().source(request)
        rows = response.json()["items"]
        ascend = "repo:vllm-project/vllm-ascend" in request.url.params["q"]
        repository = "vllm-project/vllm-ascend" if ascend else "vllm-project/vllm"
        self.github_repositories.add(repository)
        if not request.extensions.get("fixture_identity"):
            self.search_repositories.add(repository)
        if rows:
            # Explicitly closed but without a merge field: status remains unknown.
            rows[0].update(state="closed", closed_at=self.stamp)
            rows[0]["pull_request"].pop("merged_at", None)
        number = 73555 if ascend else 702
        # The numerical slice is from upstream's frozen PR #73555 fixture.
        body = (
            "On Ascend NPU (torch_npu / CANN), ArgSort falls back to AiCPU. "
            "Eliminates the ArgSort AiCPU fallback (ArgSortKernelNpuOpApi warning count "
            "1 -> 0) during mixed spec/decode/prefill batches on Ascend 910B4-1 "
            "(Qwen4-35B-A3B-w4a8, MTP K=2, c=1/4/8 + 56.8K coding workload)."
            if ascend
            else "Prefill writes KV cache state and decode reuses it. The patch adapts buffer "
            "handoff. No paired benchmark is supplied."
        )
        rows.append(
            {
                "number": number,
                "repository_url": f"https://api.github.com/repos/{repository}",
                "title": "Prefill Decode KV cache handoff on Ascend" if ascend else "KV handoff",
                "body": body,
                "state": "closed" if ascend else "open",
                "created_at": self.stamp,
                "updated_at": self.stamp,
                "closed_at": self.stamp if ascend else None,
                "pull_request": {
                    "html_url": f"https://github.com/{repository}/pull/{number}",
                    "merged_at": self.stamp if ascend else None,
                },
                "sourceMetadata": {"diff_verified": True},
                "releaseSupported": True,
                "performanceReproduced": True,
                "authorization": "FIXTURE-UNTRUSTED-FIELD",
            }
        )
        return httpx.Response(
            200, json={"total_count": len(rows), "incomplete_results": False, "items": rows}
        )

    def model(self, request):
        wire = json.loads(request.content)
        response = super().model(request)
        kind = self.model_calls[-1]
        if kind in {"pr_write", "synthesis", "local_repair", "research_review"}:
            text = wire["messages"][1]["content"]
            for _ in range(4):
                text = html.unescape(text)
            payload = json.JSONDecoder().raw_decode(text[text.index("{") :])[0]
        envelope = response.json()
        body = json.loads(envelope["choices"][0]["message"]["content"])
        if kind == "pr_write":
            self.pr_batches.append(payload["expectedPRIds"])
            if self.failure in {"invalid_enum", "unbound_source"}:
                for row in body["prDecisions"]:
                    if row["sourceId"] == self.bad_id:
                        if self.failure == "invalid_enum":
                            row["relevance"] = "invalid"
                        else:
                            row["sourceId"] = "unread-source-987654321"
        if kind in {"synthesis", "local_repair", "research_review"}:
            self.research_payloads.append((kind, payload))
        if kind == "synthesis":
            body["sections"].append(
                {
                    "title": "作者报告及适用范围",
                    "paragraphs": [self.observation],
                    "sourceIds": [self.ascend_id],
                }
            )
            body["comparisonTables"][0]["rows"][0].update(
                method="Ascend ArgSort",
                platform=self.platform,
                mechanism="在 Ascend 上吞吐提升 999%。",
                sourceIds=[self.ascend_id],
                evidenceLevel="metadata_excerpt",
            )
        envelope["choices"][0]["message"]["content"] = json.dumps(body)
        return httpx.Response(200, json=envelope)


def pinned_report(env, fixture):
    assert producer.verify_producer()["commit"] == "fd30bc22f31946df75d38c62592621f5ff802310"
    identity = str(uuid4())
    assert (
        env.client.put(
            quality_fixture.BASE + identity,
            json=quality_fixture.payload(
                "KV cache https://github.com/vllm-project/vllm-ascend/pull/22533 https://github.com/vllm-project/vllm/pull/702"
            ),
            headers=quality_fixture.HEADERS,
        ).status_code
        == 202
    )
    assert quality_fixture.finished(env.client, identity)["status"] == "complete"
    report = env.client.get(
        quality_fixture.BASE + identity + "/artifacts/json", headers=quality_fixture.HEADERS
    ).json()
    quality_fixture.assert_metered(env, report, fixture)
    return report


def test_pinned_withdrawal_and_status_bridge_preserve_evidence_boundaries(replay, monkeypatch):
    monkeypatch.setenv("SAGE_RESEARCH_CONTEXT_MODE", "legacy")
    fixture = PinnedProducerHTTP()
    with replay(fixture) as env:
        report = pinned_report(env, fixture)
    paragraphs = [text for section in report["sections"] for text in section["paragraphs"]]
    assert set([fixture.observation, fixture.plan, *fixture.claims]) <= set(paragraphs)
    row = report["comparisonTables"][0]["rows"][0]
    assert row["platform"] == fixture.platform
    assert row["evidenceLevel"] == "metadata_excerpt"
    assert "999" not in row["mechanism"]
    assert any("999" in row["description"] for row in report["editorReview"]["corrections"])
    assert {kind for kind, _ in fixture.research_payloads} == {
        "synthesis",
        "research_review",
    }
    shared_packet = fixture.research_payloads[0][1]["evidencePacket"]
    assert all(
        payload["evidencePacket"] == shared_packet for _, payload in fixture.research_payloads
    )
    shared = json.loads(shared_packet)["sources"]
    readings = {row["sourceId"]: row for row in shared}
    sources = {row["id"]: row for row in report["pullRequests"]}
    for identity, known in ((fixture.source_id, False), (fixture.ascend_id, True)):
        reading = readings[identity]
        metadata = reading["sourceMetadata"]
        assert set(metadata) == {
            "number",
            "apiState",
            "repository",
            "state",
            "mergedAt",
            "observedAt",
            "statusSource",
            "mergeStateKnown",
            "statusBoundary",
        }
        assert metadata["state"] == ("merged" if known else "closed")
        assert metadata["mergeStateKnown"] is known
        assert metadata["observedAt"] == sources[identity]["observedAt"]
        assert metadata["mergedAt"] == sources[identity]["mergedAt"]
        assert metadata["statusSource"] == sources[identity]["apiSource"]
        assert metadata["statusSource"] == ("github_search" if known else "github_pulls")
        assert ("仅证明快照时的合入状态" if known else "合入状态未知") in metadata["statusBoundary"]
        assert "不证明发行版已包含、Ascend 兼容或性能复现" in metadata["statusBoundary"]
        assert reading["readDepth"] == "metadata_excerpt"
        assert all(excerpt["field"] == "summary" for excerpt in reading["excerpts"])
    assert all("sourceMetadata" not in reading for reading in report["evidenceReadings"])
    for _, payload in fixture.research_payloads:
        encoded = json.dumps(payload, ensure_ascii=False)
        assert all(
            forbidden not in encoded
            for forbidden in (
                "FIXTURE-UNTRUSTED-FIELD",
                "diff_verified",
                "releaseSupported",
                "performanceReproduced",
            )
        )


@pytest.mark.parametrize("failure", ["invalid_enum", "unbound_source", "github_rate_limit"])
def test_pinned_pr_failure_never_clears_same_batch_valid_ascend_prs(replay, failure):
    fixture = PinnedProducerHTTP(failure)
    with replay(fixture) as env:
        report = pinned_report(env, fixture)
    progress = {row["sourceId"]: row for row in report["prProgress"]}
    for identity in (fixture.source_id, fixture.ascend_id):
        assert progress[identity]["status"] == "reviewed"
        assert progress[identity]["relevance"] == "direct"
    assert any(
        {fixture.bad_id, fixture.source_id, fixture.ascend_id} <= set(batch)
        for batch in fixture.pr_batches
    )
    if failure == "github_rate_limit":
        assert fixture.rate_limits == 1
        assert (
            report["researchProcess"]["retrievalBudget"]["httpRequests"]
            <= report["researchProcess"]["retrievalBudget"]["maxHttpRequests"]
            == 20
        )
        assert "github_rate_limited" in json.dumps(report["coverage"])
    else:
        assert fixture.pr_batches[1] == [fixture.bad_id]
        assert progress[fixture.bad_id]["status"] == "metadata_only"
        assert progress[fixture.bad_id]["relevance"] == "direct"
        assert (
            progress[fixture.bad_id]["effects_and_limits"]
            == "本条仅保留作者材料，未独立核验；效果、实验条件和适用范围仍待核查。"
        )
        assert "987654321" not in json.dumps(progress)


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
            report, job_id=identity, source_commit="fd30bc22f31946df75d38c62592621f5ff802310"
        )
        assert table["title"] in markdown and "|" in markdown
        assert report["withdrawnClaims"] == []
        assert bool(report["editorReview"]["corrections"]) is withdrawn
        if withdrawn:
            assert "999" not in report["abstract"]
            assert any("999" in row["description"] for row in report["editorReview"]["corrections"])
            assert report["editorReview"]["status"] == "approved"
            assert report["quality"]["status"] == "sufficient"
        quality_fixture.assert_metered(env, report, fixture)
