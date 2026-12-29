"""Local discovery only: no provider, production site or external paper fetches."""

import copy
import json

import pytest
from fastapi import HTTPException

from research_workbench.paper_identity import resolve_paper_identity
from research_workbench.paper_lookup import daily_paper_records, lookup_papers
from research_workbench.project_evidence.resolver import EvidenceResolver
from research_workbench.reader_index import PAGES, REPORTS, ReaderIndex, encode
from research_workbench.research_contracts import EvidenceLocator

DAY, VERSION = "2026-12-29", "a" * 64


def report(version=1):
    return dict(
        day=DAY,
        sha256=VERSION,
        sections=[
            dict(
                key="papers",
                blocks=[
                    dict(
                        kind="entry",
                        number="P1",
                        title="FreeToken 夹具",
                        workId=f"paper:2608.16157v{version}",
                        paragraphs=[
                            [
                                dict(
                                    text="fixture",
                                    url=f"https://arxiv.org/abs/2608.16157v{version}",
                                )
                            ]
                        ],
                        supplements=[
                            dict(kind="paper_title", text="FreeToken", position="before"),
                            dict(
                                kind="experiment_setup", text="CUDA fixture only", position="after"
                            ),
                        ],
                        structured=dict(
                            problem="fixture", method="fixture", effect_and_boundary="未验证 CANN"
                        ),
                    )
                ],
            )
        ],
    )


def aliases(identity):
    return [
        identity,
        "arXiv:" + identity,
        identity + "v1",
        "arXiv:" + identity + "v1",
        f"https://arxiv.org/abs/{identity}v1",
        f"https://arxiv.org/pdf/{identity}v1.pdf?download=1",
        f"https://arxiv.org/html/{identity}v1#S3.SS3",
    ]


@pytest.mark.parametrize("identity", ["2608.16157", "2609.12978", "2608.15383"])
def test_aliases_and_versions_use_identity_not_title(identity):
    doc = report()
    entry = doc["sections"][0]["blocks"][0]
    entry["workId"] = f"paper:{identity}v1"
    entry["paragraphs"][0][0]["url"] = f"https://arxiv.org/abs/{identity}v1"
    record = daily_paper_records(doc)[0]
    for query in aliases(identity):
        assert lookup_papers([record], query) == [record]
    other = copy.deepcopy(record)
    other["paperIdentity"]["version"] = 2
    assert lookup_papers([record, other], identity) == [record, other]
    assert lookup_papers([record, other], identity + "v2") == [other]
    assert lookup_papers([record, other], identity + "v3") == []
    assert lookup_papers([record], "2608.99999") == []


def test_discovery_preserves_report_version_locator_and_reading_limits():
    doc = report()
    before = copy.deepcopy(doc)
    record = daily_paper_records(doc)[0]
    assert doc == before
    assert record["paperIdentity"]["version"] == 1
    assert record["pinnedRevision"] == VERSION
    assert record["sourceKey"] == f"daily:{DAY}@{VERSION}"
    assert record["locator"] == dict(section="P1", page=None, locationId=None, parseVersion=None)
    assert record["to"] == f"/reports/{DAY}?section=P1&version={VERSION}"
    assert record["readDepth"] == "metadata"
    assert record["evidenceLevel"] is None
    assert record["experimentalConditions"] == "CUDA fixture only"
    assert "未验证 CANN" in record["limitations"]
    assert len(record["conditions"]["unknownFields"]) == 8


def test_missing_versions_and_conflicts_never_turn_into_v1():
    doc = report()
    entry = doc["sections"][0]["blocks"][0]
    entry["workId"] = "paper:2608.16157v2"
    assert daily_paper_records(doc) == []
    assert resolve_paper_identity(["2608.16157v1", "2608.15383v1"]) is None
    entry["workId"] = "paper:2608.16157"
    entry["paragraphs"][0][0]["url"] = "https://arxiv.org/abs/2608.16157"
    records = daily_paper_records(doc)
    assert records[0]["paperIdentity"]["version"] is None
    assert lookup_papers(records, "2608.16157v1") == []
    assert lookup_papers(records, "arXiv:2608.16157v0") == []


def files():
    return {
        REPORTS[0]: encode(
            dict(
                schemaVersion=1,
                days={
                    DAY: dict(
                        current=VERSION,
                        versions=[
                            dict(
                                sha256=VERSION,
                                path=f"{DAY}/{VERSION}/report.json",
                                counts=dict(papers=1, upstream=0, ascend=0),
                            ),
                            dict(
                                sha256="b" * 64,
                                path=f"{DAY}/{'b' * 64}/report.json",
                                counts=dict(papers=1, upstream=0, ascend=0),
                            ),
                        ],
                    )
                },
            )
        ),
        REPORTS[1]: encode(dict(schemaVersion=1, entries=[])),
        REPORTS[2]: encode(dict(schemaVersion=2, topics=[])),
        PAGES: encode({}),
        f"word-reports/{DAY}/{VERSION}/report.json": encode(report()),
    }


def test_reader_pins_current_editions_once_and_never_reads_or_fetches_at_query_time():
    documents, reads = files(), []

    def read(path):
        reads.append(path)
        return documents[path]

    reader = ReaderIndex(read, labels={}, related=[], paper_lookup=True)
    assert len(reads) == 5  # Archived report is not a discovery entry.
    reads.clear()
    for query in aliases("2608.16157"):
        for category in ("all", "topic"):
            assert reader.command(query, 18, category)["papers"] == reader.papers
    assert reader.command("2608.16157v2", 18)["papers"] == []
    assert reader.command("FreeToken", 18)["papers"] == reader.papers
    assert "papers" not in reader.command("FreeToken", 18, "pr")
    assert reads == []


def test_reader_rejects_catalog_report_version_drift():
    documents = files()
    path = f"word-reports/{DAY}/{VERSION}/report.json"
    doc = json.loads(documents[path])
    doc["sha256"] = "b" * 64
    documents[path] = encode(doc)
    with pytest.raises(ValueError, match="paper_report_version_conflict"):
        ReaderIndex(documents.__getitem__, labels={}, related=[], paper_lookup=True)


def test_existing_evidence_resolver_accepts_html_and_rejects_version_conflicts():
    locator = EvidenceLocator(page=None, section="§3.3 / §4.1", locationId=None, parseVersion=None)
    result = EvidenceResolver._arxiv(
        "arxiv:https://arxiv.org/html/2608.16157v1#S3.SS3", "v1", locator
    )
    assert result.identity.arxivId == "2608.16157"
    assert result.identity.version == 1
    assert result.locator == locator
    with pytest.raises(HTTPException) as conflict:
        EvidenceResolver._arxiv("arxiv:2608.16157v1", "v2", locator)
    assert conflict.value.status_code == 409
    with pytest.raises(HTTPException) as unpinned:
        EvidenceResolver._arxiv("arxiv:2608.16157", "", locator)
    assert unpinned.value.status_code == 422
