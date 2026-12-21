"""Bounded, in-memory handoff and opt-in workload suggestions. No request bodies in logs."""

import asyncio
from dataclasses import replace
import json
import re
from secrets import token_hex
from time import monotonic
from hashlib import sha256

from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse

# arrival, input, output, outcome, images, prefix, admission, first output, end,
# attempt, session, turn, tool duration, cached input, batch size, queue duration
BOUNDS = (
    604800000,
    10**9,
    10**9,
    4,
    100000,
    128,
    86400000,
    86400000,
    86400000,
    1000,
    128,
    100000,
    86400000,
    10**9,
    10**6,
    86400000,
)
EXTRA = ((4, 5), (6, 7, 8, 9), (10, 11, 12), (13, 14, 15))


def validate_capture(data):
    if not isinstance(data, dict) or set(data) != {"layer", "rows"}:
        raise ValueError
    layer = data["layer"]
    rows = data["rows"]
    if (
        type(layer) is not int
        or layer not in range(4)
        or not isinstance(rows, list)
        or not 1 <= len(rows) <= 128
    ):
        raise ValueError
    for r in rows:
        if not isinstance(r, list) or len(r) != len(BOUNDS):
            raise ValueError
        for i, (value, bound) in enumerate(zip(r, BOUNDS)):
            if value is None and i not in (0, 3):
                continue
            if (
                type(value) is not int
                or not 0 <= value <= bound
                or (i >= 4 and i not in EXTRA[layer])
            ):
                raise ValueError
        if r[3] == 0 and r[1] is None:
            raise ValueError
        if any(r[i] == 0 for i in (5, 10, 14)):
            raise ValueError
        if layer == 2 and (r[10] is None or r[11] is None):
            raise ValueError
        if r[13] is not None and (r[1] is None or r[13] > r[1]):
            raise ValueError
        times = [v for v in r[6:9] if v is not None]
        if times != sorted(times):
            raise ValueError
    return data


async def body(request):
    if request.headers.get("content-type", "").split(";")[0] != "application/json":
        raise HTTPException(415)
    raw = await request.body()
    if len(raw) > 16384:
        raise HTTPException(413)
    try:
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError
        return data
    except (ValueError, RecursionError):
        raise HTTPException(400) from None


INSTRUCTIONS = """根据用户给出的公开实验需求，建议一条可编辑的推理负载方案。只返回 JSON，键为 recipe、reason。
recipe 用此语法，例如 GSM8K 60%，LongBench 40%，共20条，每秒4条，突发，输出上限256。
可选输入约束写成 输入 32 到 512 token。到达方式可选匀速、突发或泊松。
可用数据集 GSM8K、LOCOMO、LONGALPACA、LONGBENCH、NATURALQUESTIONS、XLSUM、HUMANEVAL、MBPP、BIGCODEBENCH、DS1000、REPOBENCH、XSUM、MULTINEWS、LONGWRITER、QASPER、CHARTQA、DOCVQA。
图文任务只选图文来源。最多三种，比例总和100%。严格保留指定来源、数量、比例、速率和长度。无法满足时 recipe 留空。reason 用一句中文说明选择依据和假设。不得生成命令、链接、承诺效果或执行任务。"""


async def suggest(config, budget, text):
    from .agent_runtime.answer_llm import OpenAICompatibleAnswerLLMClient
    from .site_budget import SiteBudgetError

    cfg = replace(config.answer_llm, max_tokens=min(512, config.answer_llm.max_tokens))
    messages = [
        {"role": "system", "content": INSTRUCTIONS},
        {"role": "user", "content": text},
    ]
    key = "workload:" + token_hex(16)
    limit = (
        len(json.dumps(messages, ensure_ascii=False).encode()) + cfg.max_tokens + 1024
    )
    sent = False

    async def before_send():
        nonlocal sent
        if sent:
            raise HTTPException(409)
        budget.sent(key, track="research")
        sent = True

    try:
        budget.reserve(key, tokens=limit, cost_nusd=cfg.max_cost_nusd, track="research")
    except SiteBudgetError:
        raise HTTPException(429) from None
    try:
        async with asyncio.timeout(25), OpenAICompatibleAnswerLLMClient(cfg) as client:
            result = await client.complete(
                messages, json_mode=True, before_send=before_send
            )
        if not sent:
            raise ValueError
        if (
            result.input_tokens is not None
            and result.output_tokens is not None
            and result.cost_nusd is not None
        ):
            budget.settle(
                key,
                tokens=result.input_tokens + result.output_tokens,
                cost_nusd=result.cost_nusd,
                track="research",
            )
        value = json.loads(result.text)
        if (
            not isinstance(value, dict)
            or set(value) != {"recipe", "reason"}
            or not all(isinstance(v, str) and len(v) <= 360 for v in value.values())
        ):
            raise ValueError
        return value
    except Exception:
        raise HTTPException(502) from None
    finally:
        if not sent:
            budget.settle(key, tokens=0, cost_nusd=0, not_sent=True, track="research")


def attach(router, config, writer):
    slots = {}
    recent = {}

    def prune():
        for k, (_, deadline, _) in list(slots.items()):
            if deadline <= monotonic():
                del slots[k]

    def response(data):
        return JSONResponse(data, headers={"Cache-Control": "no-store"})

    @router.post("/traffic/start")
    async def start(member=Depends(writer)):
        prune()
        if (
            len(slots) >= 64
            or sum(owner == member.user_id for owner, _, _ in slots.values()) >= 3
        ):
            raise HTTPException(429)
        proof = token_hex(32)
        slot = sha256(proof.encode()).hexdigest()
        slots[slot] = (member.user_id, monotonic() + 600, None)
        asyncio.get_running_loop().call_later(600, slots.pop, slot, None)
        return response({"proof": proof, "slot": slot})

    @router.post("/traffic/send")
    async def send(request: Request):
        auth = request.headers.getlist("authorization")
        if (
            config.maintenance
            or "cookie" in request.headers
            or request.headers.getlist("origin") != [config.origin]
            or len(auth) != 1
            or not re.fullmatch(r"Trace [a-f0-9]{64}", auth[0])
        ):
            raise HTTPException(403)
        key = sha256(auth[0][6:].encode()).hexdigest()
        try:
            data = validate_capture(await body(request))
        except ValueError:
            raise HTTPException(422) from None
        prune()
        if key not in slots or slots[key][2] is not None:
            raise HTTPException(409)
        slots[key] = (slots[key][0], slots[key][1], data)
        return response({"received": True})

    @router.post("/traffic/read")
    async def read(request: Request, member=Depends(writer)):
        data = await body(request)
        key = data.get("slot")
        prune()
        if (
            not isinstance(key, str)
            or key not in slots
            or slots[key][0] != member.user_id
        ):
            raise HTTPException(404)
        result = slots[key][2]
        if result or data.get("cancel") is True:
            del slots[key]
        return response({"capture": result})

    @router.post("/suggest")
    async def recommend(request: Request, member=Depends(writer)):
        data = await body(request)
        text = data.get("request")
        if (
            set(data) != {"request"}
            or not isinstance(text, str)
            or not 1 <= len(text.strip()) <= 1000
            or re.search(
                r"(?i)sk-[a-z0-9_-]{10,}|bearer\s+|https?://|@|api[_ -]?key", text
            )
        ):
            raise HTTPException(400)
        llm = getattr(config, "answer_llm", None)
        budget = getattr(request.app.state, "site_budget", None)
        if (
            not llm
            or not llm.configured
            or not budget
            or not llm.model.startswith("deepseek-")
        ):
            raise HTTPException(503)
        now = monotonic()
        for uid, when in list(recent.items()):
            if now >= when:
                del recent[uid]
        if len(recent) >= 32 or member.user_id in recent:
            raise HTTPException(429)
        recent[member.user_id] = now + 30
        return response(await suggest(config, budget, text))
