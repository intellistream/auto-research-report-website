"""Small, closed grammar for logical KV storage. No expression evaluation."""

import re
import unicodedata
from decimal import Decimal, localcontext
from math import prod

_WIDTH = {"fp16": 2, "bf16": 2, "float16": 2, "fp32": 4, "float32": 4, "fp8": 1, "int8": 1}
_FIELDS = {
    "l": "layers",
    "层数": "layers",
    "layers": "layers",
    "hkv": "heads",
    "kv头数": "heads",
    "kvheads": "heads",
    "d": "dim",
    "头维度": "dim",
    "headdim": "dim",
    "t": "length",
    "s": "length",
    "序列长度": "length",
    "长度": "length",
    "seqlen": "length",
}
_SEP = re.compile(r"[\s,、。;:?!]+")
_DTYPE = re.compile(r"(?:dtype\s*[:=]\s*)?(float16|float32|bf16|fp16|fp32|fp8|int8)")
_NUMBER = r"[1-9][0-9]{0,8}"
_FIELD = re.compile(r"([a-z一-龥]+)\s*[=:为]\s*(" + _NUMBER + r")(?:\s*tokens?)?")
# Unrecognised prose (sources, measurements, other requests) belongs to the
# ordinary model and evidence policy. Only consume a complete specification.
_PROSE = re.compile(
    r"请|仅|只|用|根据|给定|以下|这些|参数|按|估算|计算|求|单条|单个|序列|的|容量|大小|显存|占用|需要|多少|展示|给出|列出|算式|公式|和|单位|换算|结果|calculate|compute|size|in|bytes|mib|for|the|a|single|sequence"
)
_REPEAT = re.compile(
    r"(?:请)?(?:继续(?:回答|计算)?|重试|重新回答|再算一次)(?:上一条|上一个问题|上次的问题)?(?:[,。 ]*(?:只|仅)?(?:根据|按|用)?(?:给定|上述|原有)参数计算(?:并(?:展示|给出|列出)(?:公式|算式)(?:和单位)?)?)?[。!?]*"
)
_CHANGE = re.compile(
    r"(?:请)?(?:只)?(?:把|将)?(?:序列)?长度\s*(?:改成|换成|改为|=)\s*("
    + _NUMBER
    + r")(?:[，, ]*其[他它]不变呢?)?[。？?]*"
)


def continuation(text: str) -> int | None:
    """Zero repeats the last size. A positive value overrides sequence length."""
    if len(text) > 256:
        return None
    text = unicodedata.normalize("NFKC", text.strip())
    if _REPEAT.fullmatch(text):
        return 0
    change = _CHANGE.fullmatch(text)
    return int(change[1]) if change else None


def kv_size(query: str, length: int | None = None) -> str | None:
    if len(query) > 512:
        return None
    text = unicodedata.normalize("NFKC", query).lower()
    text, count = re.subn(r"kv[ _-]?cache|键值缓存", " ", text)
    if count != 1:
        return None
    text = re.sub(r"\b(kv|head|seq)[ _-](heads|dim|len)\b", r"\1\2", text)
    text = text.replace("h_kv", "hkv").replace("d_head", "headdim")
    values = {}
    # Strip the presentation words only outside assignments.
    pos = 0
    while pos < len(text):
        sep = _SEP.match(text, pos)
        if sep:
            pos = sep.end()
            continue
        field = _FIELD.match(text, pos)
        if field and field[1] in _FIELDS:
            name = _FIELDS[field[1]]
            if name in values:
                return None
            values[name] = int(field[2])
            pos = field.end()
            continue
        dtype = _DTYPE.match(text, pos)
        if dtype:
            if "width" in values:
                return None
            values["width"] = _WIDTH[dtype[1]]
            pos = dtype.end()
            continue
        word = _PROSE.match(text, pos)
        if not word:
            return None
        pos = word.end()
    if len(values) != 5:
        return None
    factors = [
        2,
        values["layers"],
        values["heads"],
        values["dim"],
        length or values["length"],
        values["width"],
    ]
    size = prod(factors)
    with localcontext() as ctx:
        ctx.prec = 64
        mib = format(Decimal(size) / 1048576, "f")
    return (
        "单条序列的 KV Cache（不含分配与对齐开销）\n\n"
        "K 和 V 各一份，按 2 × 层数 × KV 头数 × 头维度 × 序列长度 × 每个元素的字节数计算。\n\n"
        + " × ".join(map(str, factors))
        + f" = {size:,} bytes = {mib} MiB。"
    )
