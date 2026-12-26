"""Render trusted website components once when a public snapshot is installed."""

from __future__ import annotations

import os
import re
import subprocess
from contextlib import contextmanager
from tempfile import TemporaryFile

from .reader_index import encode
from .report_release import ReleaseValidationError, strict_json_loads, valid_day
from .scheduling import native_capacity

# Old versions and unusually large reports remain available on demand.
MAX_DAYS = 90
MAX_REPORT = 512 * 1024
MAX_INPUT = 8 * 1024 * 1024
MAX_OUTPUT = 48 * 1024 * 1024


@contextmanager
def _input():
    if hasattr(os, "memfd_create"):
        with os.fdopen(os.memfd_create("public-render"), "w+b") as data:
            yield data
    else:
        with TemporaryFile() as data:
            yield data


@native_capacity()
def render(node, program, seed, read, *, guides=(), variants=()):
    pages = [
        {"path": path}
        for path in (
            "/",
            "/reports",
            "/topics",
            "/group-mods",
            "/workloads",
            "/rsi-support",
            "/contributors",
        )
    ]
    # These finite, public entry points render the directory or initial
    # controls only. Inputs, imported reports and analyses stay in the browser.
    for section in (
        "instances",
        "library",
        "catalog",
        "factors",
        "growth",
        "recipe",
        "report",
        "runs",
    ):
        pages.append({"path": f"/workloads/{section}"})
    for path in guides:
        if not re.fullmatch(r"/topics/[a-z0-9][a-z0-9-]{0,100}", path):
            raise ReleaseValidationError("reader_topic")
        pages.append({"path": path})
    pages.extend({"path": path} for path in variants)
    total = 0
    for day, _, current, versions, _ in seed["days"][:MAX_DAYS]:
        if not valid_day(day):
            raise ReleaseValidationError("reader_day")
        version = versions[current][0]
        expected = f"{day}/{version}/report.json"
        if len(versions[current]) > 4 and versions[current][4] != expected:
            continue
        raw = read("word-reports/" + expected)
        if len(raw) > MAX_REPORT:
            continue
        total += len(raw)
        if total > MAX_INPUT:
            break
        report = strict_json_loads(raw)
        if report.get("day") != day or report.get("sha256") != version:
            raise ReleaseValidationError("reader_report")
        pages.append({"path": "/reports/" + day, "report": report})
        if day == seed["days"][0][0]:
            pages.append({"path": "/reports/latest", "report": report})

    # Only program bytes from the verified app receipt reach stdin as code.
    # JSON crosses a different descriptor. No ambient environment, mount
    # permissions, npm, module search paths or shell commands are needed.
    with _input() as data:
        data.write(encode(dict(seed=seed, pages=pages)))
        data.seek(0)
        fd = data.fileno()
        try:
            result = subprocess.run(
                [
                    node,
                    "--permission",
                    "--max-old-space-size=256",
                    "--input-type=commonjs",
                    "-",
                    str(fd),
                ],
                cwd="/",
                env={},
                input=program,
                pass_fds=(fd,),
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                check=True,
                timeout=25,
            )
        except (OSError, subprocess.SubprocessError) as error:
            raise ReleaseValidationError("reader_process") from error

    if len(result.stdout) > MAX_OUTPUT:
        raise ReleaseValidationError("reader_size")
    for page, line in zip(pages, result.stdout.splitlines(), strict=True):
        row = strict_json_loads(line)
        html = row["html"].encode()
        if row["path"] != page["path"] or b"<script" in html.lower():
            raise ReleaseValidationError("reader_render")
        yield page["path"], html, page.get("report")
