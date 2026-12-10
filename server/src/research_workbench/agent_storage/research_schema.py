"""Additive v1 research tables in an already authenticated owner's private KB.

The caller owns the connection, not an enclosing transaction. Never use
executescript here: SQLite would commit before executing its statements.
"""

import sqlite3

RESEARCH_SCHEMA_VERSION = 1

DDL = (
    """CREATE TABLE agent_research_schema (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      version INTEGER NOT NULL CHECK(version=1))""",
    """CREATE TABLE agent_project_evidence (
      evidence_id TEXT PRIMARY KEY, study_id TEXT NOT NULL,
      source_key TEXT NOT NULL REFERENCES kb_sources(source_key),
      pinned_revision TEXT NOT NULL, locator_key TEXT NOT NULL,
      projection_json TEXT NOT NULL CHECK(json_valid(projection_json)),
      revision INTEGER NOT NULL CHECK(revision>0), created_at REAL NOT NULL,
      UNIQUE(study_id,source_key,pinned_revision,locator_key))""",
    """CREATE INDEX agent_evidence_source ON agent_project_evidence(source_key)""",
    """CREATE TABLE agent_material_manifests (
      manifest_id TEXT PRIMARY KEY, study_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES agent_sessions(session_id),
      revision INTEGER NOT NULL CHECK(revision>0), digest TEXT NOT NULL,
      authz_version INTEGER NOT NULL, body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      state TEXT NOT NULL CHECK(state IN ('draft','confirmed','revoked')),
      created_at REAL NOT NULL)""",
    """CREATE INDEX agent_manifests_session ON agent_material_manifests(session_id,study_id)""",
    """CREATE TABLE agent_skill_runs (
      run_id TEXT PRIMARY KEY, study_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES agent_sessions(session_id),
      manifest_id TEXT NOT NULL REFERENCES agent_material_manifests(manifest_id),
      skill_key TEXT NOT NULL, workflow_version TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','running','partial','completed','failed','cancelled','revoked')),
      phase TEXT, heartbeat_at REAL, revision INTEGER NOT NULL CHECK(revision>0),
      request_key TEXT NOT NULL UNIQUE,
      checkpoint_json TEXT NOT NULL CHECK(json_valid(checkpoint_json)),
      created_at REAL NOT NULL, updated_at REAL NOT NULL)""",
    """CREATE INDEX agent_runs_session ON agent_skill_runs(session_id,study_id)""",
    """CREATE INDEX agent_runs_manifest ON agent_skill_runs(manifest_id)""",
    """CREATE TABLE agent_skill_artifacts (
      artifact_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_skill_runs(run_id),
      revision INTEGER NOT NULL CHECK(revision>0), kind TEXT NOT NULL,
      body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      retention_class TEXT NOT NULL CHECK(retention_class IN ('metadata','source_excerpt','user_summary','user_note')),
      readable_until REAL,
      state TEXT NOT NULL CHECK(state IN ('partial','ready','revoked')),
      UNIQUE(run_id,kind,revision))""",
    """CREATE TABLE agent_research_judgments (
      judgment_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), study_id TEXT NOT NULL,
      memory_id TEXT REFERENCES agent_memories(memory_id),
      body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','superseded','retracted')),
      PRIMARY KEY(judgment_id,revision))""",
    """CREATE UNIQUE INDEX agent_judgment_current ON agent_research_judgments(judgment_id)
      WHERE lifecycle='active'""",
    """CREATE INDEX agent_judgments_study ON agent_research_judgments(study_id)""",
    """CREATE INDEX agent_judgments_memory ON agent_research_judgments(memory_id)""",
    """CREATE TABLE agent_mechanism_entries (
      judgment_id TEXT NOT NULL, judgment_revision INTEGER NOT NULL CHECK(judgment_revision>0),
      evidence_id TEXT NOT NULL REFERENCES agent_project_evidence(evidence_id),
      relation TEXT NOT NULL CHECK(relation IN ('supports','refutes','unknown')),
      body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      PRIMARY KEY(judgment_id,judgment_revision,evidence_id),
      FOREIGN KEY(judgment_id,judgment_revision)
        REFERENCES agent_research_judgments(judgment_id,revision))""",
    """CREATE INDEX agent_mechanisms_evidence ON agent_mechanism_entries(evidence_id)""",
    """CREATE TABLE agent_research_dependencies (
      source_key TEXT NOT NULL REFERENCES kb_sources(source_key),
      target_kind TEXT NOT NULL CHECK(target_kind IN ('manifest','artifact','judgment','run')),
      target_id TEXT NOT NULL, target_revision INTEGER NOT NULL CHECK(target_revision>0),
      PRIMARY KEY(source_key,target_kind,target_id,target_revision))""",
    """CREATE INDEX agent_research_targets ON agent_research_dependencies(target_kind,target_id,target_revision)""",
)


def _current(conn: sqlite3.Connection) -> bool:
    if not conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_research_schema'"
    ).fetchone():
        return False
    rows = conn.execute("SELECT singleton,version FROM agent_research_schema").fetchall()
    if len(rows) != 1 or tuple(rows[0]) != (1, RESEARCH_SCHEMA_VERSION):
        raise ValueError("unsupported or incomplete research schema")
    return True


def ensure_research_schema(conn: sqlite3.Connection) -> None:
    """Install all eight tables and the marker atomically; reopening stays read-only.

    foreign_keys is connection-local and cannot be enabled inside a transaction.
    Refuse nesting rather than committing or rolling back the caller's work.
    The second version check handles concurrent first opens after the writer lock.
    """
    if conn.in_transaction:
        raise ValueError("research migration requires a connection without a transaction")
    conn.execute("PRAGMA foreign_keys = ON")
    if conn.execute("PRAGMA foreign_keys").fetchone()[0] != 1:
        raise ValueError("research migration requires foreign key enforcement")
    if _current(conn):
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        if not _current(conn):
            for statement in DDL:
                conn.execute(statement)
            conn.execute(
                "INSERT INTO agent_research_schema(singleton,version) VALUES(1,?)",
                (RESEARCH_SCHEMA_VERSION,),
            )
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
