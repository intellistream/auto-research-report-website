"""Optional synthetic model output for the reviewed producer's new report fields."""

import json
from pathlib import Path

import httpx
from frozen_research_http import PAPER_ID, FrozenResearchHTTP


def cjk_font():
    for name in (
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        "/usr/share/fonts/truetype/arphic/uming.ttc",
        "/mnt/c/Windows/Fonts/simhei.ttf",
        "/System/Library/Fonts/STHeiti Light.ttc",
    ):
        if Path(name).is_file():
            return name
    raise AssertionError("Install a CJK TrueType font for the producer upgrade replay")


class QualityUpgradeHTTP(FrozenResearchHTTP):
    def __init__(self, *, withdrawn=True):
        super().__init__()
        self.withdrawn = withdrawn

    def edit(self, draft):
        corrections = []
        if self.withdrawn:
            draft["abstract"] = draft["abstract"].replace(" Measured throughput improves 999%.", "")
            corrections.append(
                {
                    "description": "Removed unsupported 999% throughput claim.",
                    "sourceIds": draft["abstractSourceIds"],
                }
            )
        return draft, corrections

    def model(self, request):
        system = json.loads(request.content)["messages"][0]["content"]
        if "本次只修复 bindingWarnings" in system:
            self.events.append("model")
            self.model_calls.append("local_repair")
            return httpx.Response(
                200,
                json={
                    "usage": {
                        "prompt_tokens": 10,
                        "completion_tokens": 20,
                        "opencode": {"billing_source": "go", "list_cost": "0.00001"},
                    },
                    "choices": [
                        {"message": {"content": '{"repairs":[]}'}, "finish_reason": "stop"}
                    ],
                },
            )
        response = super().model(request)
        if self.model_calls[-1] != "synthesis":
            return response
        envelope = response.json()
        body = json.loads(envelope["choices"][0]["message"]["content"])
        body["comparisonTables"] = [
            {
                "title": "机制与工程边界对比",
                "rows": [
                    {
                        "method": "KV cache",
                        "mechanism": "Decode reuses KV cache for generation.",
                        "implementation": "未证实；暂无已核验的工程实现状态。",
                        "platform": "暂无公开证据；硬件与后端适用条件仍需核查。",
                        "evidenceLevel": "full_text_sections",
                        "sourceIds": [PAPER_ID],
                    }
                ],
            }
        ]
        if self.withdrawn:
            body["abstract"] += " Measured throughput improves 999%."
        envelope["choices"][0]["message"]["content"] = json.dumps(body)
        return httpx.Response(200, json=envelope)
