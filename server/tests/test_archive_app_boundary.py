import asyncio
import json
import sqlite3
from contextlib import closing
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from research_workbench.app import create_app
from research_workbench.archive_backup import RECOVERY_GENERATION_BLOCK
from research_workbench.archive_contract import ARCHIVE_MIGRATION_PENDING, ArchiveMigrationRequired
from research_workbench.auth import AuthConfig
from research_workbench.config import WorkbenchConfig
from research_workbench.generation import storage_ready


def configuration(path, **extra):
    return WorkbenchConfig("https://controlled-archive.example", path, **extra)


def auth(config):
    return AuthConfig(
        config.origin, "controlled-client", "controlled-secret", bootstrap_github_id=101
    )


def test_default_policy_and_artifact_root_are_explicit_and_fixed(tmp_path):
    config = configuration(tmp_path / "state")
    assert config.report_days == 30 and config.artifact_root == config.data_dir / "report-artifacts"
    assert not config.data_dir.exists()
    with pytest.raises(ValueError):
        configuration(tmp_path / "state", report_days=90)
    assert (
        WorkbenchConfig.from_env(
            {
                "WORKBENCH_ORIGIN": "https://controlled-archive.example",
                "WORKBENCH_DATA_DIR": str(tmp_path / "state"),
                "WORKBENCH_ARTIFACT_ROOT": str(tmp_path / "private-formats"),
            }
        ).artifact_root
        == tmp_path / "private-formats"
    )


def test_artifact_root_cannot_overlap_web_revocations_or_database(tmp_path):
    for root in [
        tmp_path / "state",
        tmp_path / "state/revocations/content",
        tmp_path / "web/private-formats",
    ]:
        with pytest.raises(ValueError):
            configuration(tmp_path / "state", artifact_root=root, web_dir=tmp_path / "web")
    (tmp_path / "private").mkdir(mode=0o700)
    (tmp_path / "linked").symlink_to(tmp_path / "private", target_is_directory=True)
    with pytest.raises(ValueError):
        configuration(tmp_path / "state", artifact_root=tmp_path / "linked")


def test_old_schema_app_refuses_before_auth_bootstrap_or_sqlite_changes(tmp_path):
    data = tmp_path / "old"
    data.mkdir(mode=0o700)
    database = data / "workbench.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.executescript(
            "CREATE TABLE wb_research_meta(version INT);INSERT INTO wb_research_meta VALUES(2);CREATE TABLE wb_auth_members(user_id TEXT);INSERT INTO wb_auth_members VALUES('unchanged');"
        )
    before = database.read_bytes()
    config = configuration(data)
    with pytest.raises(ArchiveMigrationRequired):
        with TestClient(create_app(config=config, auth_config=auth(config))):
            pytest.fail("old schema started")
    assert database.read_bytes() == before
    assert not config.artifact_root.exists()
    assert not (data / "revocations").exists()


def test_pending_candidate_cannot_create_database_or_auth_state(tmp_path):
    data = tmp_path / "candidate"
    data.mkdir(mode=0o700)
    (data / ARCHIVE_MIGRATION_PENDING).write_text("{}")
    config = configuration(data)
    with pytest.raises(ValueError):
        with TestClient(create_app(config=config, auth_config=auth(config))):
            pytest.fail("pending candidate started")
    assert not config.database.exists()
    assert not config.artifact_root.exists()


def test_recovery_blocks_business_writes_but_does_not_block_logout_path(tmp_path):
    data = tmp_path / "recovery"
    data.mkdir(mode=0o700)
    (data / RECOVERY_GENERATION_BLOCK).write_text(
        json.dumps({"requiresEngineReconciliation": True})
    )
    config = configuration(data)
    application = create_app(config=config, auth_config=auth(config))

    async def check():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=application), base_url=config.origin
        ) as client:
            for method, path in [
                ("DELETE", "/api/research/studies/controlled"),
                ("PATCH", "/api/admin/members/controlled"),
                ("POST", "/api/research/studies/controlled/jobs"),
            ]:
                response = await client.request(
                    method, path, json={}, headers={"Origin": config.origin}
                )
                assert response.status_code == 503
                assert response.json()["detail"]["code"] == "not_ready"
            assert (
                await client.post("/api/session/logout", headers={"Origin": config.origin})
            ).status_code != 503

    asyncio.run(check())


def test_generation_capacity_checks_both_database_and_external_artifact_volume(
    tmp_path, monkeypatch
):
    config = configuration(
        tmp_path / "state", artifact_root=tmp_path / "objects", minimum_free_bytes=10
    )
    seen = []

    def usage(path):
        seen.append(path)
        return SimpleNamespace(free=5 if path == config.artifact_root else 100)

    monkeypatch.setattr("research_workbench.generation.shutil.disk_usage", usage)
    assert not storage_ready(config)
    assert set(seen) == {config.data_dir, config.artifact_root}
