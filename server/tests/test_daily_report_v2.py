"""The actual publication/index boundary must reject malformed sealed v2 data."""

import copy
import hashlib
import json
import runpy
import sys
from pathlib import Path

import pytest

from research_workbench.daily_report_contract import derived_paragraphs
from research_workbench.public_content_source import project_daily
from research_workbench.public_daily_index import daily_entries
from research_workbench.report_release import (
    DAILY_REPORT_SCHEMA,
    ReleaseValidationError,
    SafeDirectory,
    validate_daily_report,
    validate_report_indexes,
    validate_schema,
)

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
IMPORTER = runpy.run_path(str(ROOT / "scripts/import-pipeline-report.py"))
FIXTURES = ROOT / "scripts/tests/fixtures/daily-report-v05"


def files_in(root):
    return {
        path.relative_to(root).as_posix(): {
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "size": path.stat().st_size,
        }
        for path in root.rglob("*")
        if path.is_file()
    }


def check(root):
    with SafeDirectory(root) as safe:
        return validate_report_indexes(safe, files_in(root))


def indexed(tmp_path, kind="sample"):
    report, figure, _ = IMPORTER["load_run"](FIXTURES / kind)
    archive = tmp_path / "word-reports"
    IMPORTER["save_report"](archive, report, figure)
    (archive / "topics.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "topics": [
                    {
                        "id": "fixture",
                        "title": "合成主题",
                        "description": "离线测试",
                        "labels": {},
                        "coverage": {
                            "firstDay": report["day"],
                            "lastDay": report["day"],
                            "days": 1,
                            "prs": 0,
                        },
                        "counts": {"total": 0, "byRepository": {}},
                        "entries": [],
                    }
                ],
            }
        )
    )
    path = archive / report["day"] / report["sha256"] / "report.json"
    return json.loads(path.read_bytes()), path


def first(report):
    return next(b for s in report["sections"] for b in s["blocks"] if b["kind"] == "entry")


@pytest.mark.parametrize("kind", ["sample", "empty"])
def test_real_indexes_schema_and_evidence_projection_accept_v2(tmp_path, kind):
    report, _ = indexed(tmp_path, kind)
    validate_schema(report, DAILY_REPORT_SCHEMA)
    validate_daily_report(report)
    indexes = check(tmp_path)
    assert indexes["catalog.json"]["schemaVersion"] == 1
    blocks = project_daily(report)
    assert all(isinstance(key, str) and isinstance(value, str) for key, value in blocks.items())
    entries = list(daily_entries(report))
    assert len(entries) == (4 if kind == "sample" else 0)
    for entry in entries:
        source = next(
            b
            for s in report["sections"]
            for b in s["blocks"]
            if b["kind"] == "entry" and b["number"] == entry.number
        )
        assert entry.text.count(source["structured"]["problem"]) == 1
        assert entry.searchable.count(source["structured"]["method"].casefold()) == 1
        assert entry.work == source["workId"]
        assert entry.url == source["source_links"][0]["url"]


MUTATIONS = [
    ("no_structured", lambda e: e.pop("structured")),
    *[
        ("no_" + key, lambda e, k=key: e["structured"].pop(k))
        for key in ("problem", "method", "effect_and_boundary")
    ],
    ("body", lambda e: e.update(body="自由正文")),
    ("old_field", lambda e: e.update(optimization="旧正文")),
    ("empty", lambda e: e["structured"].update(problem=" ")),
    ("wrong_type", lambda e: e["structured"].update(method=False)),
    ("newline", lambda e: e["structured"].update(method="甲\r\n乙")),
    ("unicode_separator", lambda e: e["structured"].update(method="甲\u2029乙")),
    ("prefix", lambda e: e["structured"].update(problem="问题：重复")),
    ("nested_roles", lambda e: e["structured"].update(problem="问题：甲；方法：乙；效果：丙")),
    ("collapsed", lambda e: e.update(paragraphs=[sum(e["paragraphs"], [])])),
    ("drift", lambda e: e["paragraphs"][1][0].update(text="漂移")),
    ("no_supplements", lambda e: e.pop("supplements")),
    (
        "bad_kind",
        lambda e: e.update(supplements=[{"kind": "unknown", "text": "资料", "position": "before"}]),
    ),
    (
        "bad_position",
        lambda e: e.update(supplements=[{"kind": "authors", "text": "资料", "position": "middle"}]),
    ),
    (
        "extra_supplement_key",
        lambda e: e.update(
            supplements=[{"kind": "authors", "text": "资料", "position": "before", "body": "双写"}]
        ),
    ),
    ("no_sources", lambda e: e.update(source_links=[])),
    ("source_drift", lambda e: e["source_links"][0].update(url="https://example.invalid/changed")),
    ("unsafe_source", lambda e: e["source_links"][0].update(url="javascript:alert(1)")),
    ("extra_role", lambda e: e["structured"].update(body="双写")),
]


@pytest.mark.parametrize("name,mutate", MUTATIONS, ids=[r[0] for r in MUTATIONS])
def test_indexes_reject_tampering_even_when_file_digest_is_recomputed(tmp_path, name, mutate):
    report, path = indexed(tmp_path)
    mutate(first(report))
    path.write_text(json.dumps(report))
    with pytest.raises(ReleaseValidationError):
        check(tmp_path)
    with pytest.raises((ValueError, KeyError, TypeError)):
        project_daily(report)
    with pytest.raises((ValueError, KeyError, TypeError)):
        list(daily_entries(report))


def test_all_historical_v1_files_and_61_catalog_days_validate_without_writes():
    indexes = check(ROOT / "public")
    assert len(indexes["catalog.json"]["days"]) == 61


def test_downgrade_and_unindexed_historical_v2_are_also_rejected(tmp_path):
    report, path = indexed(tmp_path)
    downgraded = {**report, "schemaVersion": 1}
    path.write_text(json.dumps(downgraded))
    with pytest.raises(ReleaseValidationError, match="daily_structure"):
        check(tmp_path)
    path.write_text(json.dumps(report))
    old = copy.deepcopy(report)
    old["sha256"] = "b" * 64
    old["sections"] = [s for s in old["sections"] if "figure" not in s]
    first(old).pop("structured")
    older = path.parent.parent / old["sha256"] / "report.json"
    older.parent.mkdir()
    older.write_text(json.dumps(old))
    with pytest.raises(ReleaseValidationError):
        check(tmp_path)


def test_supplement_order_and_source_text_are_literal():
    report, _, _ = IMPORTER["load_run"](FIXTURES / "sample")
    paper = report["sections"][-1]["blocks"][0]
    assert paper["paragraphs"] == derived_paragraphs(paper)
    assert len(paper["paragraphs"]) == 10
    projected = project_daily(report)
    base = "/sections/10/blocks/0/paragraphs/"
    assert projected[base + "5"] == paper["structured"]["problem"]
    assert projected[base + "8"] == paper["supplements"][-1]["text"]
    assert projected[base + "9"] == "（论文原文；公开代码）"


@pytest.mark.parametrize("tampered", [False, True])
def test_hot_sync_uses_the_same_strict_validator_on_a_real_sealed_snapshot(tmp_path, tampered):
    from test_static_cache_and_live_reports import DAILY, DAY, VERSION, snapshot_build

    from research_workbench.report_release import validate_snapshot

    report, _, _ = IMPORTER["load_run"](FIXTURES / "sample")
    report.update(day=DAY, sha256=VERSION)
    report["sections"] = [s for s in report["sections"] if "figure" not in s]
    if tampered:
        first(report).pop("structured")

    def mutate(data, manifest):
        data[DAILY] = json.dumps(report).encode()
        catalog = json.loads(data["word-reports/catalog.json"])
        catalog["days"][DAY]["versions"][0]["counts"] = report["counts"]
        data["word-reports/catalog.json"] = json.dumps(catalog).encode()

    snapshot_id, directory = snapshot_build(tmp_path, mutate=mutate)
    sync = runpy.run_path(str(ROOT / "scripts/sync_live_reports.py"))
    assert sync["validate_snapshot"] is validate_snapshot
    if tampered:
        with pytest.raises(ReleaseValidationError):
            sync["validate_snapshot"](directory, snapshot_id)
    else:
        snapshot = sync["validate_snapshot"](directory, snapshot_id)
        snapshot.release()
