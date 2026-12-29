"""Frozen public evidence and model HTTP responses; no external network fallback."""

import html
import json
from datetime import datetime, timedelta, timezone

import httpx

PAPER_ID = "arxiv-2611.00001"
PR_ID = "pr-vllm-701"
SUMMARY = "Prefill processes prompt tokens. Decode reuses KV cache for generation. No paired performance measurements are provided."


class FrozenResearchHTTP:
    def __init__(self, *, no_papers=False, related_only=False, many_prs=False, revise=False):
        self.no_papers, self.related_only = no_papers, related_only
        self.many_prs, self.revise = many_prs, revise
        self.events, self.model_calls = [], []
        self.reviews = 0
        self.stamp = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()

    def source(self, request):
        if request.url.host == "export.arxiv.org":
            self.events.append("arxiv")
            background = "199101010000" in request.url.params["search_query"]
            identity = "1706.00001" if background else "2611.00001"
            date = "2017-06-01T00:00:00Z" if background else self.stamp
            entry = (
                ""
                if self.no_papers
                else f"""<entry>
              <id>https://arxiv.org/abs/{identity}v1</id>
              <title>Prefill Decode KV cache mechanisms</title><summary>{SUMMARY}</summary>
              <published>{date}</published><updated>{date}</updated>
              <author><name>Public fixture</name></author><category term="cs.DC"/></entry>"""
            )
            return httpx.Response(
                200,
                text=f"""<feed xmlns="http://www.w3.org/2005/Atom"
              xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
              <opensearch:totalResults>{0 if self.no_papers else 1}</opensearch:totalResults>
              <opensearch:startIndex>0</opensearch:startIndex>
              <opensearch:itemsPerPage>24</opensearch:itemsPerPage>{entry}</feed>""",
            )
        if request.url.host == "arxiv.org":
            assert request.method == "GET"
            assert request.url.path in {"/html/2611.00001v1", "/html/1706.00001v1"}
            self.events.append("arxiv")
            identity = request.url.path.rsplit("/", 1)[-1]
            return httpx.Response(
                200,
                text=f"""<article><h1>Prefill Decode KV cache mechanisms</h1>
                <p>arXiv: {identity}</p><section id="S1"><h2>Design and Methods</h2>
                <p>{SUMMARY}</p></section><section id="S2"><h2>Limitations</h2>
                <p>No paired performance measurements are provided.</p></section></article>""",
            )
        if request.url.host != "api.github.com":
            raise AssertionError("Unexpected external destination in controlled producer")
        self.events.append("github")
        rows = []
        if "repo:vllm-project/vllm-ascend" not in request.url.params["q"]:
            rows = [
                {
                    "number": number,
                    "repository_url": "https://api.github.com/repos/vllm-project/vllm",
                    "title": "Prefill Decode KV cache test environment cleanup"
                    if self.related_only
                    else "Prefill Decode KV cache handoff",
                    "state": "closed",
                    "body": "Prefill and Decode KV cache are mentioned only as test fixtures. This patch cleans the test environment and does not change the cache mechanism. No benchmark is supplied."
                    if self.related_only
                    else "Prefill writes KV cache state and decode reuses it. The patch adapts buffer handoff. No paired benchmark is supplied.",
                    "created_at": self.stamp,
                    "updated_at": self.stamp,
                    "closed_at": self.stamp,
                    "pull_request": {
                        "html_url": f"https://github.com/vllm-project/vllm/pull/{number}",
                        "merged_at": self.stamp,
                    },
                }
                for number in range(701, 713 if self.many_prs else 702)
            ]
        return httpx.Response(
            200, json={"total_count": len(rows), "incomplete_results": False, "items": rows}
        )

    @staticmethod
    def decode(request):
        wire = json.loads(request.content)
        text = wire["messages"][1]["content"]
        for _ in range(4):
            text = html.unescape(text)
        return wire, json.JSONDecoder().raw_decode(text[text.index("{") :])[0]

    @staticmethod
    def reply(output):
        return httpx.Response(
            200,
            json={
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 20,
                    "total_tokens": 30,
                    "opencode": {"billing_source": "go", "list_cost": "0.00001"},
                },
                "choices": [
                    {
                        "message": {"role": "assistant", "content": json.dumps(output)},
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    def edit(self, draft):
        return draft, []

    def model(self, request):
        from copy import deepcopy

        from sage_vllm_daily.topics import (
            evidence_reading,
            query,
            query_plan,
            report_title,
            research_synthesis,
            verification,
        )

        wire = json.loads(request.content)
        assert request.method == "POST"
        assert str(request.url) == "https://opencode.ai/inference/go/openai/v1/chat/completions"
        assert wire["model"] in {"deepseek-v4.1-flash", "kimi-k3.1-pro"}
        if wire["stream"]:
            assert wire["model"] == "kimi-k3.1-pro" and wire["stream_options"] == {
                "include_usage": True
            }
        system = wire["messages"][0]["content"]
        if query_plan.PLAN_PROMPT in system:
            kind, output = (
                "plan",
                query_plan.build_query_plan("Prefill Decode KV cache").model_dump(),
            )
        else:
            _, payload = self.decode(request)
            if query.TRIAGE_PROMPT in system:
                kind = "triage"
                output = {
                    "decisions": [
                        {
                            "sourceId": row["sourceId"],
                            "relevance": "related" if self.related_only else "direct",
                            "reason": "Test environment context only."
                            if self.related_only
                            else "Cache state handoff mechanism.",
                            "mechanismSpanIds": [
                                span["spanId"]
                                for span in row["spans"]
                                if span["field"] == "summary"
                            ][:4],
                            "changeKind": "non_runtime"
                            if self.related_only
                            else "performance_mechanism",
                        }
                        for row in payload["sources"]
                    ]
                }
            elif evidence_reading.READING_PROMPT in system:
                kind = "read"
                output = {
                    "readings": [
                        {
                            "sourceId": row["sourceId"],
                            "contentHash": row["contentHash"],
                            "readDepth": row["readDepth"],
                            "relevance": "related" if self.related_only else "direct",
                            "readStatus": "read",
                            "spanIds": [
                                span["spanId"] for span in row["spans"] if span.get("citable", True)
                            ][:8],
                            "limitations": [
                                "Only supplied excerpts were read; no experiments were reproduced."
                            ],
                        }
                        for row in payload["sources"]
                    ]
                }
            elif research_synthesis.SYNTHESIS_PROMPT in system:
                kind = "synthesis"
                packet = json.loads(payload["evidencePacket"])
                ids = packet["allowedSourceIds"]
                output = {
                    "title": "Decode reuses KV cache",
                    "abstract": "Prefill processes prompts; Decode reuses KV cache. Paired performance evidence is missing.",
                    "abstractSourceIds": ids[:1],
                    "researchQuestions": [row["text"] for row in packet["plan"]["questions"]],
                    "sections": [
                        {"title": title, "paragraphs": [body], "sourceIds": ids}
                        for title, body in [
                            (
                                "Mechanism comparison",
                                "Prefill processes prompt tokens; Decode reuses cached state. The PR adapts buffer handoff.",
                            ),
                            (
                                "Evidence limits",
                                "Only supplied excerpts were read. Missing paired benchmarks prevent claims about hardware gains.",
                            ),
                            (
                                "Minimal validation",
                                "待执行验证计划：fix the model, request length and concurrency, compare buffer handoff settings and record latency and cache use. Output disagreement would reject compatibility.",
                            ),
                        ]
                    ],
                    "taxonomy": [],
                    "limitations": ["No paired benchmark or independent reproduction."],
                    "comparisonTables": [
                        {
                            "title": "机制与工程边界对比",
                            "rows": [
                                {
                                    "method": "KV cache",
                                    "mechanism": "Decode reuses KV cache for generation.",
                                    "implementation": "Author description only.",
                                    "platform": "Unknown; no hardware benchmark.",
                                    "evidenceLevel": "mixed",
                                    "sourceIds": ids[:1],
                                }
                            ],
                        }
                    ],
                    "gaps": [
                        {
                            "title": "待复现实验",
                            "observation": "No paired benchmark.",
                            "question": "Does the handoff change latency?",
                            "validation": "待执行验证计划：固定模型和负载，对照开关，测量延迟；无差异则否定收益。",
                            "sourceIds": ids[:1],
                        }
                    ],
                }
            elif research_synthesis.REVIEW_PROMPT in system:
                kind = "research_review"
                self.reviews += 1
                packet = json.loads(payload["evidencePacket"])
                draft, corrections = self.edit(deepcopy(payload["draft"]))
                assessment = {
                    "verdict": "supported",
                    "reason": "Scoped to the source excerpts.",
                    "sourceIds": draft["sections"][0]["sourceIds"],
                    "sectionIndexes": [0],
                }
                if self.revise and self.reviews == 1:
                    draft["abstractSourceIds"] = ["unread-source"]
                output = {
                    "report": draft,
                    "editorReview": {
                        "approved": not self.related_only,
                        "questionAssessments": [
                            {**assessment, "questionId": row["id"]}
                            for row in packet["plan"]["questions"]
                        ],
                        "requirementAssessments": [
                            {**assessment, "requirementId": row["id"]}
                            for row in packet["plan"]["requestedOutputs"]
                        ],
                        "gapAssessments": [
                            {
                                "gapId": row["gapId"],
                                "verdict": "supported",
                                "sourceIds": row["sourceIds"],
                                "note": "待验证，未实测。",
                            }
                            for row in payload["requiredGapBindings"]
                        ],
                        "issues": [],
                        "corrections": corrections,
                        "openQuestions": [],
                    },
                }
            elif report_title.TITLE_PROMPT in system:
                kind, output = "title", {"title": "Decode reuses KV cache"}
            elif verification.REVIEW_PROMPT in system:
                kind = "pr_review"
                output = {
                    "approved": True,
                    "issues": [],
                    "supplementQueries": [],
                    "gapAssessments": [],
                    "prAssessments": [
                        {
                            "sourceId": sid,
                            "verdict": "supported",
                            "relevanceSupported": True,
                            "reason": "Author description only.",
                            "sourceIds": [sid],
                        }
                        for sid in payload["requiredPRIds"]
                    ],
                }
            elif verification.SUPPLEMENT_PROMPT in system:
                kind, output = "supplement", {"queries": []}
            else:
                assert query.SYNTHESIS_PROMPT in system
                kind = "pr_write"
                output = {
                    "prDecisions": [
                        {
                            "sourceId": sid,
                            "relevance": "related" if self.related_only else "direct",
                            "reason": "Test environment context only."
                            if self.related_only
                            else "Cache handoff in the author description.",
                            **(
                                {}
                                if self.related_only
                                else {
                                    "problem": "Buffer handoff requires adaptation.",
                                    "optimization": "Adapt cache state handoff.",
                                    "effects_and_limits": "No paired performance measurement is provided.",
                                }
                            ),
                        }
                        for sid in payload["expectedPRIds"]
                    ],
                    "gaps": [],
                }
        self.events.append("model")
        self.model_calls.append(kind)
        return self.reply(output)

    def external(self, request):
        if request.url.host == "opencode.ai":
            return self.model(request)
        return self.source(request)
