"""One row per attempt. Use a separate collector for each observation point."""
import json
import os
import re
import time
from contextlib import contextmanager
from getpass import getpass
from http.client import HTTPSConnection
from threading import Lock

SELECTED = {"arrival_ms": "time", "input_tokens": "count", "output_tokens": "count", "status": "status"}
SCOPE = "unknown"
ENUMS = {
    "status": ("completed", "failed", "timeout", "rejected", "cancelled", "pending"),
    "finish": ("eos", "limit", "stop", "error", "cancelled"),
    "admission": ("accepted", "rejected", "limited"),
}
_lock, _rows, _groups = Lock(), [], {}
_start = time.monotonic_ns()
_dropped = 0


def elapsed(start):
    return (time.monotonic_ns() - start) // 1000000


def _encode(name, kind, val, pending):
    if val is None:
        return None
    if kind == "group":
        if type(val) not in (str, int) or not str(val) or len(str(val)) > 256:
            raise ValueError
        domain = "call" if name == "parent" else name
        ids = _groups.setdefault(domain, {})
        if val in ids:
            return ids[val]
        # Rejected rows must not consume IDs. A parent and a call share a
        # namespace and can introduce two distinct IDs in one accepted row.
        new = pending.setdefault(domain, {})
        return new.setdefault(val, len(ids) + len(new) + 1)
    if kind in ENUMS:
        return ENUMS[kind].index(val)
    if kind == "flag" and type(val) is bool:
        return int(val)
    maximum = {"flag": 1, "time": 604800000, "score": 100}.get(kind, 10**9)
    low = -(10**9) if kind == "signed" else 0
    if type(val) is not int or not low <= val <= maximum:
        raise ValueError
    return val


def record(values):
    """Read only the selected fields. Never serialize the original dictionary."""
    global _dropped
    with _lock:
        if len(_rows) >= 10000:
            _dropped += 1
            return False
        try:
            pending = {}
            row = {k: _encode(k, t, values.get(k), pending) for k, t in SELECTED.items()}
            times = [row.get(k) for k in ("admitted_ms", "forward_ms", "first_ms", "end_ms")]
            known = [v for v in times if v is not None]
            if known != sorted(known) or (row.get("stream") == 0 and row.get("first_ms") is not None):
                raise ValueError
            if all(v is None for v in row.values()):
                raise ValueError
            for domain, ids in pending.items():
                _groups[domain].update(ids)
            _rows.append(list(row.values()))
            return True
        except (AttributeError, TypeError, ValueError):
            _dropped += 1
            return False


@contextmanager
def request(**values):
    """Wrap one real call; for streaming, consume the stream inside this block."""
    start = time.monotonic_ns()
    if "arrival_ms" in SELECTED:
        values["arrival_ms"] = (start - _start) // 1000000
    values["start"] = start
    try:
        yield values
        values.setdefault("status", "completed")
    except BaseException as error:
        values.setdefault("status", "timeout" if isinstance(error, TimeoutError) else (
            "failed" if isinstance(error, Exception) else "cancelled"))
        raise
    finally:
        if "end_ms" in SELECTED:
            values["end_ms"] = elapsed(start)
        record(values)


def finish():
    """Call after the batch ends. No network request without explicit opt-in."""
    global _dropped
    with _lock:
        if not _rows:
            raise ValueError(f"没有可用记录，跳过 {_dropped} 条。请检查勾选的列和单位。")
        data = dict(version=2, fields=list(SELECTED), scope=SCOPE, rows=list(_rows), skipped=_dropped)
        _groups.clear()
        _rows.clear()
        _dropped = 0
    raw = json.dumps(data, separators=(",", ":")).encode()
    path = f"traffic-{time.time_ns()}.json"
    with os.fdopen(
        os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
    ) as f:
        f.write(raw)
    print(path, len(data["rows"]), "条，跳过", data["skipped"], "条。仅含所选指标及配套计数。")
    if len(raw) > 16384 or len(data["rows"]) > 128 or not os.isatty(0):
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
