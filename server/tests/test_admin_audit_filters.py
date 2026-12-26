"""Controlled metadata-only filtering and precise membership facts."""

import json
import sqlite3
from contextlib import closing
from datetime import datetime, timezone

import pytest
from test_archive_audit_projection import fixture
from test_workbench_auth import csrf

from research_workbench.admin import audit_page

pytest_plugins = ["test_auth_read_scope"]


def test_old_member_creation_is_found_before_paging_even_below_new_read_events(tmp_path):
    database = tmp_path / "audit.sqlite3"
    fixture(database)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute(
            "INSERT INTO wb_auth_audit VALUES(?,?,?,?,?,?)",
            ("created", "admin", "member.admit", "A", 0.5, "success"),
        )
        conn.executemany(
            "INSERT INTO wb_research_audit VALUES(?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    100 + n,
                    "admin",
                    "report.admin_read",
                    "S",
                    "J",
                    10 + n,
                    "ok",
                    "member",
                    "A",
                    "html",
                )
                for n in range(120)
            ],
        )
    result = audit_page(database, limit=1, offset=0, action="member.admit")
    assert result["total"] == 1 and result["next_offset"] is None
    assert result["events"][0]["id"] == "created"
    result = audit_page(
        database,
        limit=1,
        offset=0,
        action="member",
        actor="@CONTROLLED-ADMIN",
        target="controlled-alice",
    )
    assert result["total"] == 2 and result["next_offset"] == 1
    next_page = audit_page(database, limit=1, offset=1, action="member", actor="admin", target="A")
    assert next_page["events"][0]["id"] != result["events"][0]["id"]
    assert next_page["next_offset"] is None
    assert not audit_page(database, limit=50, offset=0, actor="' OR 1=1 --")["events"]


def test_actor_target_results_and_half_open_dates_keep_recorded_meaning(tmp_path):
    database = tmp_path / "audit.sqlite3"
    fixture(database)
    failed = audit_page(database, limit=50, offset=0, result="failed")
    assert [e["action"] for e in failed["events"]] == ["job.fail"]
    assert failed["events"][0]["result"] == "ok"
    system = audit_page(database, limit=50, offset=0, actor="系统", target="@controlled-alice")
    assert {e["action"] for e in system["events"]} == {"job.fail", "report.purge"}
    assert all(e["actorType"] == "system" for e in system["events"])
    actor = audit_page(database, limit=50, offset=0, actor="controlled-alice")
    assert actor["total"] == 0
    boundary = audit_page(database, limit=50, offset=0, from_at=2, until_at=3)
    assert [e["action"] for e in boundary["events"]] == ["job.fail"]
    assert audit_page(database, limit=50, offset=0, result="denied")["total"] == 1
    successful = audit_page(database, limit=50, offset=0, result="success")
    assert "report.purge" in {e["action"] for e in successful["events"]}
    assert "job.fail" not in {e["action"] for e in successful["events"]}
    with pytest.raises(ValueError):
        audit_page(database, limit=50, offset=0, from_at=3, until_at=2)
    assert "query" not in json.dumps(successful)


def test_new_member_changes_are_specific_atomic_and_noop_is_not_a_change(contract):
    admin = contract["admin"]
    target = contract["alice_identity"]["user_id"]
    created = admin.get("/api/admin/audit", params={"action": "member.admit"}).json()
    assert created["total"] == 3
    patch = {"status": "disabled", "daily_generation_limit": 7, "active_job_limit": 2}
    assert (
        admin.patch("/api/admin/members/" + target, json=patch, headers=csrf(admin)).status_code
        == 200
    )
    events = admin.get("/api/admin/audit", params={"action": "member", "target": "alice"}).json()[
        "events"
    ]
    assert {e["action"] for e in events} == {
        "member.admit",
        "member.disable",
        "member.limits.update",
    }
    assert all(e["actorUserId"] == contract["admin_identity"]["user_id"] for e in events)
    assert (
        admin.patch("/api/admin/members/" + target, json=patch, headers=csrf(admin)).status_code
        == 200
    )
    unchanged = admin.get("/api/admin/audit", params={"result": "unchanged"}).json()
    assert unchanged["total"] == 1
    assert unchanged["events"][0]["action"] == "member.update"
    assert (
        admin.patch(
            "/api/admin/members/" + target, json={"status": "active"}, headers=csrf(admin)
        ).status_code
        == 200
    )
    enabled = admin.get(
        "/api/admin/audit", params={"action": "member.enable", "target": target}
    ).json()
    assert enabled["total"] == 1
    assert contract["alice"].get("/api/session").status_code == 401
    assert "CONTROLLED-PRIVATE" not in json.dumps(events)


def test_audit_filter_route_preserves_authorization_date_validation_and_totals(contract):
    admin = contract["admin"]
    start = datetime.fromtimestamp(contract["clock"][0], timezone.utc).isoformat()
    until = datetime.fromtimestamp(contract["clock"][0] + 1, timezone.utc).isoformat()
    params = {
        "action": "member.admit",
        "actor": "@ADMIN",
        "target": "alice",
        "result": "success",
        "from": start,
        "until": until,
        "limit": 1,
    }
    response = admin.get("/api/admin/audit", params=params)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["total"] == 1 and response.json()["next_offset"] is None
    for name in ("alice", "bob"):
        assert contract[name].get("/api/admin/audit", params=params).status_code == 403
    assert contract["device"]().get("/api/admin/audit", params=params).status_code == 401
    for extra in (
        {"from": "2026-11-29"},
        {"until": start},
        {"action": "member'; DROP TABLE x"},
        {"result": "raw-private-error"},
    ):
        assert admin.get("/api/admin/audit", params={**params, **extra}).status_code == 422
    assert (
        admin.get("/api/admin/audit", params={**params, "from": until, "until": start}).status_code
        == 422
    )


def test_github_login_system_is_distinct_from_the_system_actor(tmp_path):
    database = tmp_path / "audit.sqlite3"
    fixture(database)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("INSERT INTO wb_auth_members VALUES('sysuser','system')")
        conn.execute(
            "INSERT INTO wb_auth_audit VALUES(?,?,?,?,?,?)",
            ("system-login", "sysuser", "login", "sysuser", 5, "success"),
        )
    member = audit_page(database, limit=50, offset=0, actor="@system")
    assert [e["id"] for e in member["events"]] == ["system-login"]
    system = audit_page(database, limit=50, offset=0, actor="系统")
    assert all(e["actorType"] == "system" for e in system["events"])
