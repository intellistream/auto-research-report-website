#!/usr/bin/env python3
"""Read public PR bodies; retain explicitly selected, hash-pinned short excerpts."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import urllib.request


def capture(spec: dict) -> dict:
    url = spec["api_url"]
    if not re.fullmatch(r"https://api\.github\.com/repos/vllm-project/(vllm|vllm-ascend)/pulls/[1-9][0-9]*", url):
        raise ValueError("Only specified public GitHub PR GET endpoints are supported")
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json", "User-Agent": "citation174-readonly-audit",
    })
    with urllib.request.urlopen(request, timeout=20) as response:
        data = json.load(response)
    body = data.get("body") or ""
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    if digest != spec["body_sha256"]:
        raise ValueError(f'{spec["id"]}: body changed; inspect before updating the pinned hash')
    lines = body.splitlines()
    segments = []
    for segment in spec["segments"]:
        selected = []
        for start, end in segment["line_ranges"]:
            if not 1 <= start <= end <= len(lines):
                raise ValueError(f'{spec["id"]}: excerpt line range is out of bounds')
            selected.extend({"line": i, "text": lines[i - 1]} for i in range(start, end + 1))
        segments.append({**segment, "lines": selected,
                         "excerpt": "\n".join(row["text"] for row in selected)})
    return {
        "id": spec["id"], "source": data["html_url"], "api_url": url,
        "title": data["title"], "retrieved_at_utc": datetime.now(timezone.utc).isoformat(),
        "pr_updated_at": data["updated_at"], "created_at": data["created_at"],
        "merged_at": data["merged_at"], "head_sha": data["head"]["sha"],
        "merge_commit_sha": data["merge_commit_sha"], "body_sha256": digest,
        "body_bytes_utf8": len(body.encode("utf-8")), "body_line_count": len(lines),
        "locator_method": "由 Codex 在本对话事后阅读公开 PR 正文，逐条指定段落/表行；行号按 body.splitlines()，全文 UTF-8 哈希约束版本。不是生产系统自动定位，也尚未经人独立复核。",
        "version_boundary": "head/merge SHA 标识代码，不能固定可编辑正文；pr_updated_at 不是正文专属编辑时间。未恢复历史正文修订。",
        "segments": segments,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("specs", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    specs = json.loads(args.specs.read_text(encoding="utf-8"))["sources"]
    if [item["id"] for item in specs] != [f"S{i:02d}" for i in range(1, 13)]:
        parser.error("Expected exactly S01-S12 in order")
    for spec in specs:
        if (args.out / (spec["id"] + "_公开证据.json")).exists():
            parser.error("Output exists; choose a new capture directory to preserve evidence")
    with ThreadPoolExecutor(max_workers=4) as pool:
        captured = list(pool.map(capture, specs))
    args.out.mkdir(parents=True, exist_ok=True)
    for record in captured:
        path = args.out / (record["id"] + "_公开证据.json")
        path.write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"id": record["id"], "status": "captured_hash_matched",
                          "body_sha256": record["body_sha256"],
                          "excerpt_words": sum(len(s["excerpt"].split()) for s in record["segments"]),
                          "retrieved_at_utc": record["retrieved_at_utc"], "path": str(path)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
