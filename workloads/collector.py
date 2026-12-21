"""Single-process, bounded capture. Generated for one layer by the website."""

import json
import os
import re
import time
from contextlib import contextmanager
from getpass import getpass
from http.client import HTTPSConnection
from threading import Lock

LAYER = 0  # selected on the website
FIELDS = (
    ("image_count", "prefix"),
    ("admitted_ms", "first_ms", "end_ms", "attempt"),
    ("session", "turn", "tool_ms"),
    ("cached_tokens", "batch_size", "queue_ms"),
)
LIMITS = (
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
SLOTS = ((4, 5), (6, 7, 8, 9), (10, 11, 12), (13, 14, 15))
STATES = ("completed", "failed", "timeout", "rejected", "cancelled")
_lock, _rows, _groups = Lock(), [], {}
_start = time.monotonic_ns()
_dropped = 0


def elapsed(start):
    return (time.monotonic_ns() - start) // 1000000


@contextmanager
def request(**metrics):
    """Only named measurements are kept. Missing measurements remain null."""
    global _dropped
    start = time.monotonic_ns()
    metrics["start"] = start
    try:
        yield metrics
    except BaseException as exc:
        metrics["status"] = (
            "timeout"
            if isinstance(exc, TimeoutError)
            else ("failed" if isinstance(exc, Exception) else "cancelled")
        )
        raise
    finally:
        with _lock:
            try:
                row = [None] * len(LIMITS)
                row[:4] = [
                    (start - _start) // 1000000,
                    metrics.get("input_tokens"),
                    metrics.get("output_tokens"),
                    STATES.index(metrics.get("status", "completed")),
                ]
                if LAYER == 1:
                    metrics["end_ms"] = elapsed(start)
                if len(_rows) >= 128:
                    raise ValueError
                for name, i in zip(FIELDS[LAYER], SLOTS[LAYER]):
                    val = metrics.get(name)
                    if i in (5, 10) and val is not None:
                        if (
                            type(val) not in (str, int)
                            or not str(val)
                            or len(str(val)) > 256
                        ):
                            raise ValueError
                        val = _groups.setdefault(val, len(_groups) + 1)
                    row[i] = val
                if row[3] == 0 and row[1] is None:
                    raise ValueError
                if LAYER == 2 and None in row[10:12]:
                    raise ValueError
                for v, limit in zip(row, LIMITS):
                    if v is not None and (type(v) is not int or not 0 <= v <= limit):
                        raise ValueError
                times = [n for n in row[6:9] if n is not None]
                if (
                    times != sorted(times)
                    or row[14] == 0
                    or (row[13] is not None and (row[1] is None or row[13] > row[1]))
                ):
                    raise ValueError
                _rows.append(row)
            except (TypeError, ValueError):
                _dropped += 1


def finish():
    """Call once after all requests have ended. Never sends automatically without a code."""
    with _lock:
        if not _rows or _dropped:
            raise ValueError(
                f"有效 {len(_rows)} 条，未能记录 {_dropped} 条。请检查用量字段并将每批控制在 128 条内。未发送。"
            )
        rows = sorted(_rows, key=lambda r: r[0])
        _groups.clear()
        _rows.clear()
    raw = json.dumps(dict(layer=LAYER, rows=rows), separators=(",", ":")).encode()
    path = f"traffic-{time.time_ns()}.json"
    with os.fdopen(
        os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
    ) as f:
        f.write(raw)
    print(path, len(rows), "条。仅含相对时间、数量、状态和分组序号。")
    if len(raw) > 16384 or not os.isatty(0):
        print("请在网站选择生成的文件。")
        return
    token = getpass(
        "允许将脱敏指标发送到研报站时粘贴一次性导入码，直接回车只保存文件："
    ).strip()
    if not token:
        return
    if not re.fullmatch("[a-f0-9]{64}", token):
        raise ValueError("导入码格式不正确，未发送。")
    client = HTTPSConnection("workbench.sage.org.ai", timeout=12)
    try:
        client.request(
            "POST",
            "/api/workloads/v1/traffic/send",
            raw,
            {
                "Origin": "https://workbench.sage.org.ai",
                "Content-Type": "application/json",
                "Authorization": "Trace " + token,
            },
        )
        if client.getresponse().status != 200:
            raise RuntimeError("导入未确认，请直接选择已保存的文件，不必重跑。")
        print("发送完成，请回到原来的网页查看分析。")
    finally:
        client.close()
