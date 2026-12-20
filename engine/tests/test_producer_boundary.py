"""Real producer revision and runner refusal/installation boundaries."""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from research_execution import producer


def test_fixed_program_has_no_old_internal_service_or_website_package():
    proof = producer.verify_producer()
    assert proof == {
        "commit": "466c760c652e0d7a1fdf9c3cc5ad780263a7e4e8",
        "sourceTree": "a4210101412600305c6f312b46d14690d444c9ef",
        "files": 312,
    }
    assert importlib.util.find_spec("sage_vllm_daily.internal_engine") is None
    assert importlib.util.find_spec("research_workbench") is None


@pytest.mark.parametrize(
    "old_commit",
    [
        "82d304cb914ef8f07c01c8b090d10cf256556dd4",
        "fb58b5e89d4479257e3994b2ed9f7634fb9598c7",
    ],
)
def test_pre_upgrade_lock_is_rejected_before_loading_producer(tmp_path, monkeypatch, old_commit):
    lock = json.loads(
        Path(producer.__file__).with_name("producer-lock.json").read_text(encoding="utf-8")
    )
    lock["commit"] = old_commit
    (tmp_path / "producer-lock.json").write_text(json.dumps(lock), encoding="utf-8")
    monkeypatch.setattr(producer, "files", lambda _: tmp_path)
    monkeypatch.setattr(
        producer.importlib.util,
        "find_spec",
        lambda _: pytest.fail("an old lock must fail before producer resolution"),
    )
    with pytest.raises(ValueError, match="lock does not match the reviewed revision"):
        producer.verify_producer()


@pytest.mark.parametrize("change", ["modify_query", "old_internal_engine"])
def test_startup_refuses_modified_or_pr87_producer(tmp_path, monkeypatch, change):
    original = Path(importlib.util.find_spec("sage_vllm_daily").origin).parent
    copy = tmp_path / "sage_vllm_daily"
    shutil.copytree(original, copy, ignore=shutil.ignore_patterns("__pycache__"))
    if change == "modify_query":
        with (copy / "topics/query.py").open("a", encoding="utf-8") as stream:
            stream.write("\n# unexpected producer modification\n")
    else:
        (copy / "internal_engine").mkdir()
        (copy / "internal_engine/__init__.py").write_text("", encoding="utf-8")
    real_find = importlib.util.find_spec
    monkeypatch.setattr(
        producer.importlib.util,
        "find_spec",
        lambda name: SimpleNamespace(origin=str(copy / "__init__.py"))
        if name == "sage_vllm_daily"
        else real_find(name),
    )
    with pytest.raises(ValueError, match="producer"):
        producer.verify_producer()


def test_installed_runner_checks_without_database_listener_or_secret_output(tmp_path):
    config = tmp_path / "engine.private.json"
    settings = {
        "ENGINE_DATA_DIR": str(tmp_path / "never-opened"),
        "ENGINE_SERVER_TOKEN": "controlled-startup-token-private-at-least32",
        "RESEARCH_MODEL_BACKEND": "opencode-go",
        "OPENCODE_GO_API_KEY": "controlled-private-model-key",
    }
    config.write_text(json.dumps(settings), encoding="utf-8")
    config.chmod(0o600)
    clean = {k: v for k, v in os.environ.items() if k in {"PATH", "HOME", "LANG", "LC_ALL"}}
    result = subprocess.run(
        [
            sys.executable,
            "-B",
            "-I",
            "-m",
            "research_execution.runner",
            "--config",
            str(config),
            "--check",
        ],
        env=clean,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    assert "validated" in result.stdout
    assert not Path(settings["ENGINE_DATA_DIR"]).exists()
    settings["WORKBENCH_GITHUB_CLIENT_SECRET"] = "controlled-private-oauth"
    config.write_text(json.dumps(settings), encoding="utf-8")
    rejected = subprocess.run(
        [
            sys.executable,
            "-B",
            "-I",
            "-m",
            "research_execution.runner",
            "--config",
            str(config),
            "--check",
        ],
        env=clean,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=10,
    )
    assert rejected.returncode == 2
    assert "controlled-" not in rejected.stdout + rejected.stderr
    assert not Path(settings["ENGINE_DATA_DIR"]).exists()
