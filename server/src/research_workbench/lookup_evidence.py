"""Portable daily lookup evidence v1. Only use public, role-labelled paragraphs.

An experiment is one statement, never the union of all settings in an entry.
Offsets are Unicode code points in the named field, half-open. No network I/O.
"""

from __future__ import annotations

import hashlib
import re

SCHEMA = "daily-conditions/1"
# All names and normalizations are public. No product-specific machine identifiers.
_NAMES = {
    "backend": r"CUDA|ROCm|Ascend|昇腾",
    "device": r"910B[1-4]?|950DT|A[235]|GB200|B200|H100|H200|A100|MI3(?:00|25|50|55)X|Pro6000D",
    "model": r"Qwen[ _-]?\d(?:\.\d)?|DeepSeek[ _-]?[VR]\d(?:\.\d)?|GLM[ _-]?\d(?:\.\d)?|Step\d(?:\.\d)?|Kimi[ _-]?K\d(?:\.\d)?|Llama[ _-]?\d(?:\.\d)?|Zaya",
    "architecture": r"MoE|dense|MLA|MQA|GQA|GDN|混合专家|稠密",
    "precision": r"W8A8-MXFP8|W8A8|BF16|FP16|FP32|NVFP4|FP8|INT8|INT4",
    "objective": r"TTFT|TPOT|ITL|goodput|throughput|吞吐量?|首词延迟|首字延迟|算子耗时|内核耗时",
    "statistic": r"P(?:50|90|95|99)|mean|平均(?:值)?",
    "pattern": r"多轮对话|长上下文|长输入|长输出|共享前缀|混合批次|突发|多轮|agentic|SWE-agent",
    "mechanism": r"attention kernel|注意力(?:内核|算子)|执行图|分块预填充|chunked prefill|KV cache|KV 缓存|推测解码|投机解码|通信重叠",
    "baseline": r"主线|默认配置|SGLang|vLLM",
}
_ALIASES = {
    "昇腾": "ascend",
    "混合专家": "moe",
    "稠密": "dense",
    "吞吐": "throughput",
    "吞吐量": "throughput",
    "首字延迟": "ttft",
    "首词延迟": "ttft",
    "平均": "mean",
    "平均值": "mean",
    "内核耗时": "kernel_latency",
    "算子耗时": "kernel_latency",
    "多轮对话": "multi_turn",
    "多轮": "multi_turn",
    "长上下文": "long_context",
    "长输入": "long_input",
    "长输出": "long_output",
    "共享前缀": "shared_prefix",
    "混合批次": "mixed",
    "突发": "burst",
    "swe-agent": "agentic",
    "注意力算子": "attention_kernel",
    "注意力内核": "attention_kernel",
    "执行图": "graph",
    "分块预填充": "chunked_prefill",
    "kv 缓存": "kv_cache",
    "投机解码": "speculation",
    "推测解码": "speculation",
    "通信重叠": "communication_overlap",
    "主线": "main",
    "默认配置": "default",
}
_NAMED = {
    k: re.compile(rf"(?<![a-z0-9])(?:{v})(?![a-z0-9]|\.\d)", re.I | re.ASCII)
    for k, v in _NAMES.items()
}
_NUM = r"(?:[0-9]{1,3}(?:,[0-9]{3}){1,2}|[0-9]{1,9})[kK]?"
_BOUNDS = rf"(?P<op>至少|超过|至多|不超过|低于|大于|小于|>=|<=|>|<|≥|≤)?\s*(?P<n>{_NUM})(?![\d.])(?:\s*[-–~至到]\s*(?P<m>{_NUM})(?![\d.]))?"
_NUMERIC = {
    **{
        key: re.compile(rf"(?<![a-zA-Z]){key}\s*[=:：]?\s*{_BOUNDS}", re.I)
        for key in ("tp", "pp", "ep")
    },
    "cards": re.compile(
        rf"(?<![\d,.]){_BOUNDS}\s*(?:张(?=\s*(?:卡|GPU|NPU|Pro6000D|芯片|昇腾|Ascend|H100|A100|A5|910|GB200|B200))|卡)",
        re.I,
    ),
    "concurrency": re.compile(
        rf"(?:并发(?:度|数)?|concurrency)\s*(?:为|[=:：])?\s*{_BOUNDS}", re.I
    ),
}
for _field, _noun in (("input_tokens", "输入"), ("output_tokens", "输出")):
    _NUMERIC[_field] = re.compile(
        rf"(?:{_noun}(?:长度|词元数|词元| tokens?)?\s*(?:为|[=:：])?\s*{_BOUNDS}(?!\s*(?:ms|毫秒|秒|GB|%)))",
        re.I,
    )
_SUFFIX = re.compile(rf"(?<![\d,.]){_BOUNDS}\s*(?P<kind>输入|输出)(?=\s*(?:词元|tokens?|/))", re.I)
_REQUIRED = re.compile(
    r"仅支持|仅适用(?:于)?|必须(?:使用|启用|运行于|满足|为)|要求(?:使用|启用|为|满足|(?=输入|输出|并发|TP|PP|EP))|(?:requires?|only supports?)\s+",
    re.I,
)
_NEG = re.compile(
    r"并非仅|并不|不仅|不只|尚未|未(?:披露|测试|验证|评测|说明|测量|提供|覆盖)|未在|不支持|不适用|不要求|不需要|无需|除外|not (?:tested|supported|required)|背景|例如|假设|未给出|无须|不必|无需|does not require",
    re.I,
)
_MEASURED = re.compile(
    r"实测|测得|测试|评测|基准|回放|对照|实验|运行|吞吐|耗时|延迟|TTFT|TPOT|benchmark|measured|tested",
    re.I,
)
NUM_FIELDS = frozenset(_NUMERIC)
PUBLIC_FIELDS = frozenset([*_NAMES, *NUM_FIELDS, "engine"])
MAX_VALUE = 2**31 - 1


def _num(value):
    return int(value.rstrip("Kk").replace(",", "")) * (1024 if value[-1:] in ("k", "K") else 1)


def _interval(match):
    first = _num(match["n"])
    if match["m"]:
        last = _num(match["m"])
        return [first, last] if not match["op"] and first <= last else None
    if match["op"] in ("至少", ">=", "≥"):
        return [first, None]
    if match["op"] in ("超过", "大于", ">"):
        return [first + 1, None]
    if match["op"] in ("至多", "不超过", "<=", "≤"):
        return [None, first]
    if match["op"] in ("低于", "小于", "<"):
        return [None, first - 1] if first else None
    return first


def _extract(text):
    for field, pattern in _NAMED.items():
        if field == "baseline" and not re.search(
            r"对照|对比|基线|相较|相比|baseline|compared", text, re.I
        ):
            continue
        for match in pattern.finditer(text):
            literal = match[0].casefold()
            value = _ALIASES.get(literal, literal.replace(" ", "_"))
            if field == "model":
                value = re.sub(r"[_-]", "", value)
            if (
                field == "device"
                and value in {"a2", "a3", "a5"}
                and not re.search("ascend|昇腾|卡|芯片|npu", text, re.I)
            ):
                continue
            yield field, value, match
    for match in re.finditer(r"(?i)vllm(?:-ascend)?\s+v?(\d+\.\d+(?:\.\d+)?)", text):
        yield "engine", match[1], match
    for field, rx in _NUMERIC.items():
        for match in rx.finditer(text):
            yield field, _interval(match), match
    for match in _SUFFIX.finditer(text):
        yield (
            "input_tokens" if match["kind"] == "输入" else "output_tokens",
            _interval(match),
            match,
        )


def statement_groups(role, text):
    """Keep explicit prerequisites separate from measured, conflicting and missing facts."""
    if role not in ("method", "effect_and_boundary", "experiment_setup"):
        return []
    groups = []
    for sentence in re.finditer(r"(?:[^。；;\n!?！？.]|\.(?!\s|$))+", text[:4096]):
        line = sentence[0]
        # A contrast or a second run can never supply a missing field to the first.
        for part in re.finditer(
            r"[^，,]+(?:[,，](?!另|而在|但|未|相比|第[一二三四五六七八九十0-9]+组|对照组|背景|也未|仅支持|不支持|在\s*[A-Za-z0-9]|\s*(?:while |whereas ))[^，,]*)*",
            line,
        ):
            fragment = part[0]
            if _NEG.search(fragment):
                continue
            explicit = _REQUIRED.search(fragment)
            if explicit:
                role_type = "required"
                start = explicit.end()
                # Bind the predicate only to its immediate clause.
                stop = re.search(r"[,，](?!\d{3})|而|但|时|或|以及|并在", fragment[start:])
                end = start + stop.start() if stop else len(fragment)
                if re.search(r"或|/|(?:\bor\b)|(?:之一|以下任一)", fragment[start:], re.I):
                    continue
            else:
                start, end = 0, len(fragment)
                if role == "method":
                    role_type = "mechanism"
                elif role == "experiment_setup" or _MEASURED.search(fragment):
                    role_type = "measured"
                else:
                    continue
            facts = {}
            offset = sentence.start() + part.start() + start
            for field, value, m in _extract(fragment[start:end]):
                # Never coerce "1.5K" or "10 MB" into an integer token length.
                if field in {"input_tokens", "output_tokens", "concurrency"} and re.match(
                    r"\s*(?:[kKmMgG]?[bB](?![a-zA-Z])|[mM]s|秒|毫秒|字节|%|\.\d|,\d)",
                    fragment[start + m.end() : end],
                ):
                    continue
                if role_type == "mechanism" and field != "mechanism":
                    continue
                if role_type == "required" and field in {
                    "objective",
                    "statistic",
                    "baseline",
                    "mechanism",
                }:
                    continue
                if value is None:
                    continue
                if field in NUM_FIELDS and any(
                    n is not None and n > MAX_VALUE
                    for n in (value if isinstance(value, list) else [value])
                ):
                    continue
                values = facts.setdefault(field, [])
                if any(x["value"] == value for x in values):
                    continue
                values.append(
                    dict(value=value, raw=m[0], start=offset + m.start(), end=offset + m.end())
                )
            if facts:
                groups.append(
                    dict(
                        kind=role_type,
                        role=role,
                        start=offset,
                        end=sentence.start() + part.start() + end,
                        facts=facts,
                        conflicts=sorted(k for k, v in facts.items() if len(v) > 1),
                    )
                )
    return groups


def project_entry(work, version, paragraphs):
    groups = []
    for idx, (role, text) in enumerate(paragraphs):
        for row in statement_groups(role, text):
            groups.append(dict(id=len(groups) + 1, paragraph=idx, **row))
    return dict(
        work=work, version=version, groups=groups, status="extracted" if groups else "unknown"
    )


def project_bundle(raw, report):
    version = hashlib.sha256(raw).hexdigest()
    entries = []
    for chapter in report["chapters"]:
        for group in chapter["groups"]:
            for item in group["entries"]:
                card = item["card"]
                body = card["content"]
                if "structured" in body:
                    rows = []
                    for position in ("before", "after"):
                        if position == "after":
                            rows.extend(
                                (k, body["structured"][k])
                                for k in ("problem", "method", "effect_and_boundary")
                            )
                        rows.extend(
                            (s["kind"], s["text"])
                            for s in body.get("supplements", [])
                            if s["position"] == position
                        )
                else:
                    rows = [
                        ("problem", body.get("problem")),
                        ("method", body.get("optimization")),
                        ("effect_and_boundary", body.get("effects_and_limits")),
                    ]
                entries.append(
                    project_entry(card["work_id"], version, [(r, t or "") for r, t in rows])
                )
    return dict(schema=SCHEMA, report_sha256=version, entries=entries)
