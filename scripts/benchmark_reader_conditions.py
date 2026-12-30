"""Offline retrieval benchmark using a deliberately adversarial, labelled mini-edition."""

import hashlib
import json
import statistics
import sys
import time
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server" / "src"))
from research_workbench.public_content_search import PublicationIndex, Source  # noqa: E402
from research_workbench.public_daily_index import DailyEntry  # noqa: E402
from research_workbench.reader_lookup import LookupIndex, LookupRequest  # noqa: E402

# Synthetic PR numbers. Labels assigned before ranking. They have no public provenance.
ROWS = [
    ("仅支持 CUDA。", "H100 实测 Qwen3.5、输入长度 8192，TTFT 下降。", "conflict"),
    ("复用线程等待的思路。", "H100 实测 Llama3、输入长度 512，TTFT 下降。", "transfer"),
    ("优化访问顺序。", "原文未披露硬件。", "unknown"),
    ("减少复制。", "昇腾 910B2 实测 Qwen3.5、输入长度 8192，TTFT 下降。", "review"),
    ("复用已有缓冲。", "昇腾 910B2 实测 Qwen3.5、输入长度 8192，TTFT 下降。", "review"),
    ("缩短等待。", "昇腾 910B2 实测 Qwen3.5、输入长度 8192，TTFT 下降。", "review"),
    (
        "优化访问顺序。",
        "H100 实测 Qwen3.5、输入长度 8192。第二组实测 910B2、Llama3、输入长度 512。",
        "transfer",
    ),
]
TARGET = dict(
    backend="ascend",
    device="910b2",
    model="qwen3.5",
    input_tokens=8192,
    objective="ttft",
)


def frozen(rows=ROWS):
    key = hashlib.sha256(json.dumps(rows, ensure_ascii=False).encode()).hexdigest()
    day = "2026-12-29"
    src = Source(f"daily:{day}@{key}", "fixture", "daily/fixture")
    entries = []
    raw = {}
    for n, (method, result, _) in enumerate(rows, 1):
        ptr = f"/sections/0/blocks/{n - 1}"
        title = "Attention kernel" if n <= 3 else "案例"
        entries.append(
            DailyEntry(
                str(n),
                title,
                "",
                "github:vllm-project/vllm#" + str(n),
                None,
                "",
                ptr,
                ("problem", "method", "effect_and_boundary"),
            )
        )
        for j, p in enumerate(("Attention kernel", method, result)):
            raw[f"{ptr}/paragraphs/{j}"] = p
    search = PublicationIndex(
        {}, (), {src.identity: raw}, {day: src}, {src.path: tuple(entries)}, 1, 1
    )
    return LookupIndex.build(
        SimpleNamespace(entries=[], key=key, seed={"days": [day]}), search
    )


def run(count=250):
    idx = frozen()
    out = {"fixture_sha256": idx.snapshot, "queries_per_arm": count}
    for mode, conditions in (("legacy", None), ("conditional", TARGET)):
        q = LookupRequest(keywords="attention kernel", conditions=conditions)
        times = []
        for _ in range(count):
            start = time.perf_counter_ns()
            ans = idx.query(q)
            data = json.dumps(ans, ensure_ascii=False, separators=(",", ":")).encode()
            times.append((time.perf_counter_ns() - start) / 1e6)
        ids = [int(entry["id"].split("#")[-1]) for entry in ans["sources"]]
        labels = [ROWS[n - 1][-1] for n in ids]
        out[mode] = {
            "top3": ids,
            "labels": labels,
            "applicable": labels.count("review"),
            "conflicts": labels.count("conflict"),
            "bytes": len(data),
            "p95_ms": round(
                statistics.quantiles(times, n=100, method="inclusive")[94], 4
            ),
        }
    # A transferable result outside Top 3 is not a hard exclusion.
    out["transfer_as_hard_conflict"] = sum(
        frozen([row]).query(
            LookupRequest(keywords="attention kernel", conditions=TARGET)
        )["sources"][0]["match"]["grade"]
        == "conflict"
        for row in ROWS
        if row[2] == "transfer"
    )
    return out


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
