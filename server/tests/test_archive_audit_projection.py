import json
import sqlite3
from contextlib import closing

from research_workbench.admin import audit_page


def fixture(database, *, expanded=True):
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.executescript("""
        CREATE TABLE wb_auth_members(user_id TEXT,github_login TEXT);
        INSERT INTO wb_auth_members VALUES('admin','controlled-admin'),('A','controlled-alice');
        CREATE TABLE wb_auth_audit(event_id TEXT,actor_user_id TEXT,action TEXT,target_user_id TEXT,created_at REAL,result TEXT);
        INSERT INTO wb_auth_audit VALUES('member-update','admin','member.update','A',1,'success');
        INSERT INTO wb_auth_audit VALUES('unknown',NULL,'login',NULL,0,'member_not_allowed');
        CREATE TABLE wb_research_audit(sequence INTEGER,actor_user_id TEXT,action TEXT,study_id TEXT,job_id TEXT,at REAL,result TEXT);
        INSERT INTO wb_research_audit VALUES(1,'A','job.fail','S','J',2,'ok');
        """)
        if expanded:
            conn.executescript("""
            ALTER TABLE wb_research_audit ADD COLUMN actor_kind TEXT;
            ALTER TABLE wb_research_audit ADD COLUMN target_user_id TEXT;
            ALTER TABLE wb_research_audit ADD COLUMN artifact_format TEXT;
            INSERT INTO wb_research_audit VALUES(2,'admin','report.admin_read','S','J',3,'ok','member','A','pdf');
            INSERT INTO wb_research_audit VALUES(3,'system','report.purge','S','J',4,'complete','system','A',NULL);
            """)


def test_real_admin_actor_target_format_and_system_purge_are_distinct(tmp_path):
    database = tmp_path / "audit.sqlite3"
    fixture(database)
    result = audit_page(database, limit=50, offset=0)
    events = {event["action"]: event for event in result["events"]}
    reading = events["report.admin_read"]
    assert reading["actorType"] == "member" and reading["actorUserId"] == "admin"
    assert reading["targetUserId"] == "A" and reading["format"] == "pdf"
    assert (
        reading["actorGithubLogin"] == "controlled-admin"
        and reading["targetGithubLogin"] == "controlled-alice"
    )
    purge = events["report.purge"]
    assert (
        purge["actorType"] == "system"
        and purge["actorUserId"] is None
        and purge["targetUserId"] == "A"
    )
    assert events["job.fail"]["actorType"] == "system" and events["job.fail"]["result"] == "ok"
    assert events["member.update"]["action"] == "member.update"
    assert events["login"]["actorType"] == "unknown"
    assert "query" not in json.dumps(result) and "report_json" not in json.dumps(result)
    first = audit_page(database, limit=2, offset=0)
    second = audit_page(database, limit=2, offset=first["next_offset"])
    assert not {e["id"] for e in first["events"]} & {e["id"] for e in second["events"]}


def test_old_audit_rows_do_not_invent_target_or_specific_operation(tmp_path):
    database = tmp_path / "old.sqlite3"
    fixture(database, expanded=False)
    events = {e["action"]: e for e in audit_page(database, limit=50, offset=0)["events"]}
    assert events["member.update"]["targetUserId"] == "A"
    assert events["job.fail"]["targetUserId"] == "A" and events["job.fail"]["actorUserId"] is None
    assert events["login"]["targetUserId"] is None and events["login"]["format"] is None
