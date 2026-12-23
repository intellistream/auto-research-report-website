from pathlib import Path

import pytest

from benchmarks.personal_agent.dataset import (
    DatasetError,
    dataset_fingerprint,
    load_sha256sums,
    load_smoke_ids,
    select_tasks,
    validate_bank,
)

DATASET_ROOT = Path(__file__).resolve().parents[1] / "dataset"


def test_checked_in_dataset_is_valid_and_frozen():
    bank = validate_bank(DATASET_ROOT)
    assert bank["ok"], bank["errors"]
    assert bank["task_count"] == 96
    assert bank["development"] == 80
    assert bank["holdout_candidate"] == 16
    assert bank["extensions"] == 8
    assert bank["smoke_count"] == 18
    assert bank["sources"] == 58
    assert bank["fixtures"] == 14
    assert set(bank["domains"].values()) == {12}
    assert bank["task_types"]["concept"] == 32
    assert len(dataset_fingerprint(DATASET_ROOT)) == 64


def test_smoke_selection_is_stable_and_holdout_locked():
    smoke = select_tasks(DATASET_ROOT, suite="smoke")
    assert [task["task_id"] for task in smoke] == load_smoke_ids(DATASET_ROOT)
    with pytest.raises(DatasetError, match="holdout_candidate is locked"):
        select_tasks(DATASET_ROOT, suite="all", split="holdout_candidate")
    unlocked = select_tasks(DATASET_ROOT, suite="all", split="holdout_candidate", allow_holdout=True)
    assert len(unlocked) == 16


def test_unknown_task_id_is_rejected():
    with pytest.raises(DatasetError, match="not in selection"):
        select_tasks(DATASET_ROOT, suite="smoke", ids=["does-not-exist"])


def test_extensions_allow_custom_modes_without_polluting_core_schema():
    extensions = select_tasks(DATASET_ROOT, suite="extensions")
    assert len(extensions) == 8
    modes = {turn["mode"] for task in extensions for turn in task["turns"]}
    assert "check_original_receipt" in modes


def test_sha256sums_cover_every_referenced_file():
    sums = load_sha256sums(DATASET_ROOT)
    assert "tasks/development.jsonl" in sums
    assert "judges/rubrics.jsonl" in sums
    assert "source_manifest.json" in sums
    assert all(not relative.startswith("/") for relative in sums)
