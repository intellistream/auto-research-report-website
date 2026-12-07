"""Write the topic card catalog and per-topic files alongside topics.json."""

import argparse
import hashlib
import json
import re
from pathlib import Path

from report_archive import write_json


def topic_projections(index):
    directory = []
    details = {}
    schema_version = index["schemaVersion"]
    for topic in index["topics"]:
        topic_id = topic["id"]
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", topic_id) or topic_id in details:
            raise ValueError("Invalid or duplicate topic ID")
        data = json.dumps(topic, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        revision = hashlib.sha256(data).hexdigest()
        card = {name: topic[name] for name in (
            "id", "title", "description", "labels", "coverage", "counts", "academicPaper",
        ) if name in topic}
        card.update(revision=revision, entryCount=len(topic.get("entries", [])))
        if report := topic.get("report"):
            card["reportSummary"] = {name: report.get(name) for name in ("title", "abstract", "asOf", "revision")}
            card["reportSummary"].update(
                papers=sum(ref.get("kind") == "paper" for ref in report.get("references", [])),
                directions=len(report.get("gaps", [])),
            )
            if report.get("researchQuestions"):
                card["reportSummary"]["question"] = report["researchQuestions"][0]
        directory.append(card)
        details[topic_id] = {"schemaVersion": schema_version, "topics": [topic], "revision": revision}
    return {"schemaVersion": schema_version, "topics": directory}, details


def write_topic_index(path, index):
    directory, details = topic_projections(index)
    if details:
        detail_root = path.parent / "topic-data"
        detail_root.mkdir(exist_ok=True)
        for topic_id, detail in details.items():
            write_json(detail_root / f"{topic_id}.json", detail, compact=True)
    write_json(path, index)
    write_json(path.parent / "topics-directory.json", directory, compact=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("index", type=Path, nargs="?", default=Path("public/word-reports/topics.json"))
    path = parser.parse_args().index
    write_topic_index(path, json.loads(path.read_bytes()))


if __name__ == "__main__":
    main()
