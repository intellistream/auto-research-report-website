"""Additive owner schema; old databases keep their existing data and version."""

DDL = (
    """CREATE TABLE IF NOT EXISTS local_files (
      file_id TEXT PRIMARY KEY,filename TEXT NOT NULL,format TEXT NOT NULL,
      byte_length INTEGER NOT NULL,sha256 TEXT NOT NULL,state TEXT NOT NULL,
      phase TEXT NOT NULL,parse_version TEXT,error_json TEXT,coverage_json TEXT NOT NULL DEFAULT '{}',
      created_at REAL NOT NULL,updated_at REAL NOT NULL,deleted_at REAL)""",
    """CREATE UNIQUE INDEX IF NOT EXISTS local_file_content_hash ON local_files(format,sha256) WHERE deleted_at IS NULL""",
    """CREATE TABLE IF NOT EXISTS local_file_versions (
      file_id TEXT NOT NULL REFERENCES local_files(file_id),parse_version TEXT NOT NULL,
      coverage_json TEXT NOT NULL,PRIMARY KEY(file_id,parse_version))""",
    """CREATE TABLE IF NOT EXISTS local_file_bindings (
      binding_id TEXT PRIMARY KEY,file_id TEXT NOT NULL REFERENCES local_files(file_id),
      scope TEXT NOT NULL CHECK(scope IN ('session','study','global')),target_id TEXT NOT NULL,
      created_at REAL NOT NULL,UNIQUE(file_id,scope,target_id))""",
    """CREATE TABLE IF NOT EXISTS local_file_uploads (
      upload_id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,descriptor TEXT NOT NULL,
      state TEXT NOT NULL,reserved_bytes INTEGER NOT NULL,reserved_files INTEGER NOT NULL,
      limits_json TEXT NOT NULL,file_id TEXT,sha256 TEXT,created_at REAL NOT NULL,updated_at REAL NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS local_file_jobs (
      job_id TEXT PRIMARY KEY,file_id TEXT NOT NULL REFERENCES local_files(file_id),
      parse_version TEXT NOT NULL,state TEXT NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,
      lease_until REAL NOT NULL DEFAULT 0,claim_token TEXT,created_at REAL NOT NULL,updated_at REAL NOT NULL)""",
    """CREATE INDEX IF NOT EXISTS local_file_job_queue ON local_file_jobs(state,lease_until,created_at)""",
    """CREATE TABLE IF NOT EXISTS local_file_locations (
      location_id TEXT PRIMARY KEY,file_id TEXT NOT NULL REFERENCES local_files(file_id),
      parse_version TEXT NOT NULL,node_id TEXT NOT NULL UNIQUE,ordinal INTEGER NOT NULL,
      location_json TEXT NOT NULL,representation TEXT NOT NULL,ai_reviewed INTEGER NOT NULL,
      text TEXT NOT NULL,title TEXT NOT NULL,UNIQUE(file_id,parse_version,ordinal))""",
    """CREATE INDEX IF NOT EXISTS local_file_locations_version ON local_file_locations(file_id,parse_version,ordinal)""",
    """CREATE INDEX IF NOT EXISTS local_file_scope ON local_file_bindings(scope,target_id,file_id)""",
)


def install_schema(db):
    for statement in DDL:
        db.execute(statement)

    if "retry_plan_json" not in {r[1] for r in db.execute("PRAGMA table_info(local_file_jobs)")}:
        db.execute(
            "ALTER TABLE local_file_jobs ADD COLUMN retry_plan_json TEXT NOT NULL DEFAULT '{}'"
        )

    db.execute(
        "INSERT OR IGNORE INTO local_file_versions SELECT file_id,parse_version,coverage_json FROM local_files WHERE parse_version IS NOT NULL AND deleted_at IS NULL"
    )
