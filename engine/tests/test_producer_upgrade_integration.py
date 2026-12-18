"""Real verified producer, wallet and report artifacts; only HTTP replies are synthetic."""

import io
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
            report, job_id=identity, source_commit="fb58b5e89d4479257e3994b2ed9f7634fb9598c7"
        )
        assert table["title"] in markdown and "|" in markdown
        assert bool(report["withdrawnClaims"]) is withdrawn
        if withdrawn:
            assert "999" not in report["abstract"]
            assert all(w["relocationStatus"] == "withdrawn" for w in report["withdrawnClaims"])
            assert "Withdrawn Claims" in markdown
            assert report["quality"]["status"] == "limited"
        quality_fixture.assert_metered(env, report, fixture)
