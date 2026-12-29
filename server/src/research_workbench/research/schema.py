"""Module-owned tables. Never modifies the database-wide user_version."""

from .report_scope import SCOPE_COLUMNS, SCOPE_JOINS

SCHEMA = """
CREATE TABLE IF NOT EXISTS wb_research_meta (version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wb_research_studies (
 id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL,
 description TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL,
 next_number INTEGER NOT NULL DEFAULT 1, UNIQUE(id,owner_user_id)
);
CREATE INDEX IF NOT EXISTS wb_research_owner ON wb_research_studies(owner_user_id,updated_at);
CREATE TABLE IF NOT EXISTS wb_research_jobs (
 id TEXT PRIMARY KEY,
 study_id TEXT NOT NULL REFERENCES wb_research_studies(id) ON DELETE CASCADE,
 owner_user_id TEXT NOT NULL, number INTEGER NOT NULL, query TEXT NOT NULL, days INTEGER NOT NULL,
 fingerprint TEXT NOT NULL, model_json TEXT NOT NULL, retry_of TEXT,
 study_name_snapshot TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL CHECK(status IN ('queued','running','complete','failed')),
 stage TEXT, stages_json TEXT NOT NULL DEFAULT '[]',
 created_at REAL NOT NULL, updated_at REAL NOT NULL, finished_at REAL, started_at REAL,
 error_code TEXT, retryable INTEGER NOT NULL DEFAULT 0,
 report_expires_at REAL, report_json TEXT, html TEXT, pdf BLOB, report_id TEXT,
 report_version TEXT, synthesis_status TEXT, review_status TEXT,
 UNIQUE(study_id,number), FOREIGN KEY(study_id,owner_user_id) REFERENCES wb_research_studies(id,owner_user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS wb_research_queue ON wb_research_jobs(status,created_at);
CREATE INDEX IF NOT EXISTS wb_research_job_owner ON wb_research_jobs(owner_user_id,study_id);
CREATE INDEX IF NOT EXISTS wb_research_job_study_status ON wb_research_jobs(study_id,status);
CREATE INDEX IF NOT EXISTS wb_research_study_expiry ON wb_research_studies(updated_at,id);
CREATE TABLE IF NOT EXISTS wb_research_keys (
 owner_user_id TEXT NOT NULL, operation TEXT NOT NULL, key_hash TEXT NOT NULL,
 body_hash TEXT NOT NULL, target_id TEXT NOT NULL, study_id TEXT NOT NULL,
 PRIMARY KEY(owner_user_id,operation,key_hash)
);
CREATE TABLE IF NOT EXISTS wb_research_usage (
 job_id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, study_id TEXT NOT NULL,
 day TEXT NOT NULL, accepted_at REAL NOT NULL, charged INTEGER NOT NULL DEFAULT 1,
 refunded INTEGER NOT NULL DEFAULT 0, outcome TEXT NOT NULL DEFAULT 'queued'
);
CREATE INDEX IF NOT EXISTS wb_research_usage_day ON wb_research_usage(owner_user_id,day);
CREATE INDEX IF NOT EXISTS wb_research_usage_day_owner ON wb_research_usage(day,owner_user_id);
CREATE TABLE IF NOT EXISTS wb_research_tombstones (
 kind TEXT NOT NULL, object_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
 study_id TEXT NOT NULL, deleted_at REAL NOT NULL, reason TEXT NOT NULL,
 PRIMARY KEY(kind,object_id)
);
CREATE TABLE IF NOT EXISTS wb_research_audit (
 sequence INTEGER PRIMARY KEY, actor_user_id TEXT NOT NULL, action TEXT NOT NULL,
 study_id TEXT, job_id TEXT, at REAL NOT NULL, result TEXT NOT NULL,
 actor_kind TEXT, target_user_id TEXT, artifact_format TEXT
);
CREATE INDEX IF NOT EXISTS wb_research_audit_time ON wb_research_audit(at DESC,sequence DESC);
CREATE INDEX IF NOT EXISTS wb_research_audit_action_time ON wb_research_audit(action,at DESC,sequence DESC);
"""

# No foreign-key cascade: mapping/revocation must survive content deletion.
DELIVERY_SCHEMA = """
CREATE TABLE IF NOT EXISTS wb_research_deliveries (
 job_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL UNIQUE,
 owner_user_id TEXT NOT NULL, study_id TEXT NOT NULL,
 request_digest TEXT NOT NULL, generation_config TEXT NOT NULL, expires_at INTEGER NOT NULL,
 created_at REAL NOT NULL, attempted INTEGER NOT NULL DEFAULT 0,
 remote_revision INTEGER NOT NULL DEFAULT 0, remote_state TEXT,
 remote_started INTEGER, snapshot_hash TEXT, snapshot_json TEXT,
 cancel_requested INTEGER NOT NULL DEFAULT 0,
 finalized INTEGER NOT NULL DEFAULT 0, cleaned INTEGER NOT NULL DEFAULT 0,
 lease_token TEXT, lease_until REAL, next_at REAL NOT NULL DEFAULT 0, sync_error TEXT
);
CREATE INDEX IF NOT EXISTS wb_research_delivery_due
ON wb_research_deliveries(cleaned,next_at,lease_until);
CREATE INDEX IF NOT EXISTS wb_research_delivery_finalized ON wb_research_deliveries(finalized,job_id);
"""


CATALOG_SCHEMA = """
CREATE TABLE IF NOT EXISTS wb_research_reports (
 report_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE CHECK(job_id=report_id),
 owner_user_id TEXT NOT NULL, study_id TEXT NOT NULL, job_number INTEGER NOT NULL,
 study_name_snapshot TEXT NOT NULL, query_snapshot TEXT NOT NULL, days INTEGER NOT NULL,
 generation_config_identity TEXT NOT NULL, report_version TEXT NOT NULL,
 finished_at REAL NOT NULL, user_readable_until REAL NOT NULL,
 visibility_days INTEGER NOT NULL CHECK(visibility_days=30), policy_version TEXT NOT NULL,
 archive_state TEXT NOT NULL CHECK(archive_state IN ('online','archived')), archived_at REAL,
 content_state TEXT NOT NULL CHECK(content_state IN ('ready','unavailable','deleting')),
 delete_requested_at REAL, synthesis_status TEXT, review_status TEXT,
 quality_summary_json TEXT NOT NULL CHECK(length(CAST(quality_summary_json AS BLOB))<=16384),
 coverage_json TEXT NOT NULL DEFAULT '{}' CHECK(length(CAST(coverage_json AS BLOB))<=512),
 created_at REAL NOT NULL, updated_at REAL NOT NULL,
 UNIQUE(owner_user_id,study_id,job_number)
);
CREATE TABLE IF NOT EXISTS wb_research_artifacts (
 report_id TEXT NOT NULL REFERENCES wb_research_reports(report_id) ON DELETE RESTRICT,
 format TEXT NOT NULL CHECK(format IN ('html','json','pdf')),
 artifact_version INTEGER NOT NULL, storage_id TEXT NOT NULL CHECK(storage_id='local-private-v1'),
 storage_key TEXT NOT NULL UNIQUE, byte_length INTEGER NOT NULL CHECK(byte_length>=0),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
 content_type TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('ready','unavailable','deleting')),
 created_at REAL NOT NULL, PRIMARY KEY(report_id,format)
);
CREATE TABLE IF NOT EXISTS wb_artifact_operations (
 operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('publish','purge')),
 report_id TEXT NOT NULL, execution_id TEXT, owner_user_id TEXT NOT NULL, study_id TEXT NOT NULL,
 report_version TEXT, manifest_json TEXT NOT NULL CHECK(length(CAST(manifest_json AS BLOB))<=16384),
 manifest_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','running','complete')),
 attempts INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until REAL,
 next_at REAL NOT NULL DEFAULT 0, error_code TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL,
 UNIQUE(kind,report_id)
);
CREATE INDEX IF NOT EXISTS wb_research_jobs_page ON wb_research_jobs(owner_user_id,study_id,number DESC);
CREATE INDEX IF NOT EXISTS wb_research_jobs_admin ON wb_research_jobs(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS wb_research_jobs_status ON wb_research_jobs(status,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS wb_reports_owner_study ON wb_research_reports(owner_user_id,study_id,finished_at DESC,report_id DESC);
CREATE INDEX IF NOT EXISTS wb_reports_time ON wb_research_reports(finished_at DESC,report_id DESC);
CREATE INDEX IF NOT EXISTS wb_reports_study_delete ON wb_research_reports(study_id,delete_requested_at,user_readable_until);
CREATE INDEX IF NOT EXISTS wb_reports_owner_time ON wb_research_reports(owner_user_id,finished_at DESC,report_id DESC);
CREATE INDEX IF NOT EXISTS wb_reports_owner_expiry ON wb_research_reports(owner_user_id,user_readable_until,report_id);
CREATE INDEX IF NOT EXISTS wb_reports_archive_due ON wb_research_reports(user_readable_until,report_id)
 WHERE archived_at IS NULL AND delete_requested_at IS NULL;
CREATE INDEX IF NOT EXISTS wb_artifact_ops_due ON wb_artifact_operations(state,next_at,lease_until);
CREATE INDEX IF NOT EXISTS wb_artifact_ops_unfinished ON wb_artifact_operations(next_at,created_at,operation_id,lease_until)
 WHERE state!='complete';
"""

# Explicit small columns even while an offline candidate retains legacy payload columns.
JOB_FIELDS = (
    "id",
    "study_id",
    "owner_user_id",
    "number",
    "query",
    "days",
    "fingerprint",
    "model_json",
    "retry_of",
    "study_name_snapshot",
    "status",
    "stage",
    "stages_json",
    "created_at",
    "updated_at",
    "finished_at",
    "started_at",
    "error_code",
    "retryable",
    "report_expires_at",
    "report_id",
    "report_version",
    "synthesis_status",
    "review_status",
)
JOB_COLUMNS = ",".join("j." + name for name in JOB_FIELDS)
JOB_SELECT = (
    "SELECT "
    # The owner projection reads model_json only as bounded scope evidence.
    + ",".join("j." + name for name in JOB_FIELDS if name != "model_json")
    + ","
    + SCOPE_COLUMNS
    + """,r.content_state AS report_content_state,
 r.user_readable_until,r.archive_state,r.delete_requested_at,r.quality_summary_json,r.coverage_json,
 (SELECT group_concat(format) FROM wb_research_artifacts a WHERE a.report_id=r.report_id AND a.state='ready') AS report_formats
 FROM wb_research_jobs j LEFT JOIN wb_research_reports r ON r.report_id=j.report_id """
    + SCOPE_JOINS
)


# Additive workspace schema; archive identity/policy remain v3.
WORKSPACE_SCHEMA = """
CREATE TABLE IF NOT EXISTS wb_workspace_meta (version INTEGER NOT NULL);
INSERT INTO wb_workspace_meta SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM wb_workspace_meta);
CREATE TABLE IF NOT EXISTS wb_research_independent_roots (
 owner_user_id TEXT PRIMARY KEY, study_id TEXT NOT NULL UNIQUE
 REFERENCES wb_research_studies(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS wb_research_conversations (
 id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL,
 storage_study_id TEXT NOT NULL REFERENCES wb_research_studies(id) ON DELETE CASCADE,
 project_id TEXT REFERENCES wb_research_studies(id) ON DELETE CASCADE,
 name TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL,
 UNIQUE(id,owner_user_id),
 CHECK(project_id IS NULL OR project_id=storage_study_id)
);
CREATE INDEX IF NOT EXISTS wb_conversations_owner ON wb_research_conversations(owner_user_id,updated_at DESC,id DESC);
-- Links survive natural job-history cleanup so archived reports keep their origin.
CREATE TABLE IF NOT EXISTS wb_research_conversation_jobs (
 job_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL
 REFERENCES wb_research_conversations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS wb_conversation_jobs ON wb_research_conversation_jobs(conversation_id,job_id);
"""
