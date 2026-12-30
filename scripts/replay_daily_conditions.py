"""Exercise reader lookup against the checked-out public catalogue, without a live server."""

import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server" / "src"))
from research_workbench.public_content_search import (  # noqa: E402
    PublicationIndex,
    Source,
    project_document,
)
from research_workbench.public_daily_index import daily_entries  # noqa: E402
from research_workbench.reader_lookup import LookupIndex, LookupRequest  # noqa: E402


def published(root=ROOT / "public" / "word-reports"):
    cat = (root / "catalog.json").read_bytes()
    flow = (root / "flow-index.json").read_bytes()
    days = json.loads(cat)["days"]
    reports = {}
    projected = {}
    daily = {}
    for day, info in days.items():
        version = info["current"]
        source = Source(f"daily:{day}@{version}", day, f"{day}/{version}/report.json")
        raw = (root / source.path).read_bytes()
        doc = json.loads(raw)
        if doc["sha256"] != version or doc["day"] != day:
            raise ValueError("Daily version mismatch")
        reports[day] = source
        projected[source.identity] = project_document(source.identity, doc)
        daily[source.path] = tuple(daily_entries(doc))
    search = PublicationIndex({}, (), projected, reports, daily, len(days), len(days))
    seed = SimpleNamespace(
        key=hashlib.sha256(cat + flow).hexdigest(),
        entries=json.loads(flow)["entries"],
        seed={"days": days},
    )
    return LookupIndex.build(seed, search)


def replay(index):
    print("Local catalogue + flow digest", index.snapshot, len(index.items), "entries")
    for tags in (
        None,
        dict(backend="ascend", device="a5", model="step3.7"),
        dict(device="mi355x", model="kimik3"),
        dict(device="gb200"),
    ):
        result = index.query(
            LookupRequest(
                keywords="attention kernel", max_age_hours=168, conditions=tags
            ),
            now=datetime(2026, 12, 30, tzinfo=timezone.utc),
        )
        print(tags or "legacy", result["status"])
        for item in result["sources"]:
            m = item.get("match", {})
            print(
                item["id"],
                m.get("grade", ""),
                m.get("matched", []),
                m.get("unknown", []),
            )


if __name__ == "__main__":
    replay(published())
