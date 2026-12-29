"""Synthetic paid-Go SSE frames, including the definitive usage tail."""

import json

import httpx


def sse_response(body, *, complete=True):
    value = body.json() if isinstance(body, httpx.Response) else body
    choice = value["choices"][0]
    events = [
        {"choices": [{"index": 0, "delta": choice["message"], "finish_reason": None}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": choice["finish_reason"]}]},
        {"choices": [], "usage": value["usage"]},
    ]
    data = "".join("data: " + json.dumps(event) + "\n\n" for event in events)
    if complete:
        data += "data: [DONE]\n\n"
    return httpx.Response(200, content=data.encode(), headers={"Content-Type": "text/event-stream"})
