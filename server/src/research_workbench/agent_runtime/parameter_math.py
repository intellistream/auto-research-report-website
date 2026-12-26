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
    "h_kv": "heads",
    "kv头数": "heads",
    "kvheads": "heads",
    "d": "dim",
    "头维度": "dim",
    "headdim": "dim",
    "d_head": "dim",
    "head_dim": "dim",
    "t": "length",
    "s": "length",
    "序列长度": "length",
    "长度": "length",
    "seqlen": "length",
    "seq_len": "length",
}
# This is a calculator input format, not a natural-language classifier.
# Only accept a KV Cache header followed by five delimited, typed fields.
_HEADER = re.compile(r"(?:kv[ _-]?cache|键值缓存)(?:\s*:\s*|\s+)", re.ASCII)
_FIELD = re.compile(r"([a-z_一-龥]+)\s*[=:]\s*([1-9][0-9]{0,8})(?:\s*(tokens?))?")
_DTYPE = re.compile(r"(?:dtype\s*[=:]\s*)?(" + "|".join(_WIDTH) + r")")
_SEPARATOR = re.compile(r"(?:\s*[,、;]\s*|\s+)")


def kv_size(query: str) -> str | None:
    if len(query) > 512:
        return None
    text = (
        unicodedata.normalize("NFC", query.strip())
        .translate(str.maketrans("：，；＝", ":,;="))
        .lower()
    )
    header = _HEADER.match(text)
    if not header:
        return None
    pos = header.end()
    values = {}
    for index in range(5):
        if index:
            sep = _SEPARATOR.match(text, pos)
            if not sep:
                return None
            pos = sep.end()
        dtype = _DTYPE.match(text, pos)
        if dtype:
            name, value = "width", _WIDTH[dtype[1]]
            pos = dtype.end()
        else:
            field = _FIELD.match(text, pos)
            if not field:
                return None
            name = _FIELDS.get(field[1])
            if not name or (field[3] and name != "length"):
                return None
            value = int(field[2])
            pos = field.end()
        if name in values:
            return None
        values[name] = value
    if pos != len(text):
        return None
    factors = [
        2,
        values["layers"],
        values["heads"],
        values["dim"],
        values["length"],
        values["width"],
    ]
    size = prod(factors)
    with localcontext() as ctx:
        ctx.prec = 64
        mib = format(Decimal(size) / 1048576, "f")
    return (
        "单条序列仅计 K/V 数据本体，不含 FP8 等量化的 scale、分配与对齐开销。\n\n"
        "K 和 V 各一份，按 2 × 层数 × KV 头数 × 头维度 × 序列长度 × 每个元素的字节数计算。\n\n"
        + " × ".join(map(str, factors))
        + f" = {size:,} bytes = {mib} MiB。"
    )
