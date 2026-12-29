"""Discovery projections of published daily papers, pinned to the report edition."""

from __future__ import annotations

import re
import unicodedata
from urllib.parse import urlencode

from .paper_identity import parse_arxiv_id, resolve_paper_identity

CONDITION_FIELDS = [
    "hardware",
    "model",
    "precision",
    "parallelism",
    "workload",
    "memoryBudget",
    "baselineTuning",
    "metric",
]


def _arxiv(value):
    try:
        return parse_arxiv_id(value)
    except ValueError:
        return None


def daily_paper_records(report):
    records = []
    for section in report.get("sections", []):
        for entry in section.get("blocks", []):
            if entry.get("kind") != "entry" or not entry.get("workId", "").startswith("paper:"):
                continue
            urls = [link["url"] for link in entry.get("source_links", [])] + [
                part["url"]
                for parts in entry.get("paragraphs", [])
                for part in parts
                if part.get("url")
            ]
            primary = next((url for url in urls if _arxiv(url)), None)
            identity = resolve_paper_identity([entry["workId"][6:], primary])
            if identity is None:
                continue
            day, version, number = report["day"], report["sha256"], entry["number"]
            supplements = entry.get("supplements", [])
            records.append(
                dict(
                    key=f"daily:{day}@{version}:{number}",
                    kind="daily",
                    sourceKey=f"daily:{day}@{version}",
                    pinnedRevision=version,
                    paperIdentity=identity,
                    title=entry["title"],
                    summary=next(
                        (item["text"] for item in supplements if item["kind"] == "paper_title"), ""
                    ),
                    to=f"/reports/{day}?" + urlencode(dict(section=number, version=version)),
                    sourceLabel=f"{day} 日报",
                    locator=dict(page=None, section=number, locationId=None, parseVersion=None),
                    readDepth="metadata",
                    evidenceLevel=None,
                    conditions=dict(unknownFields=list(CONDITION_FIELDS)),
                    experimentalConditions="\n".join(
                        item["text"] for item in supplements if item["kind"] == "experiment_setup"
                    ),
                    limitations=["日报摘录；论文阅读范围未提供。"]
                    + (
                        [entry["structured"]["effect_and_boundary"]]
                        if entry.get("structured")
                        else []
                    ),
                    references=[],
                )
            )
    return records


def lookup_papers(records, raw):
    query = unicodedata.normalize("NFKC", raw).strip()
    if not query:
        return []
    identity = _arxiv(query)
    if identity:
        arxiv_id, version = identity
        return [
            record
            for record in records
            if record["paperIdentity"]["arxivId"] == arxiv_id
            and (version is None or record["paperIdentity"]["version"] == version)
        ]
    if re.match(r"^(?:arxiv:|https?://|[0-9]{4}\.[0-9])", query, re.I):
        return []
    terms = query.lower().split()
    return [
        record
        for record in records
        if all(
            term
            in unicodedata.normalize(
                "NFKC",
                " ".join(
                    [
                        record["title"],
                        record["summary"],
                        record["paperIdentity"]["arxivId"],
                    ]
                ),
            ).lower()
            for term in terms
        )
    ]
