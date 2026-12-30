"""Check the additive session-materials contract on the current storage layout."""

from pathlib import Path

from test_agent_v4_storage_and_kb import OWNER

from research_workbench.agent_storage import EXPECTED_WEBSITE_V4_TABLES

CONTROL_TABLES = set(
    """
wb_runtime_meta wb_auth_schema wb_auth_members wb_auth_sessions wb_auth_oauth
wb_auth_invitations wb_auth_notices wb_auth_audit wb_auth_local_credentials
wb_research_meta wb_research_studies wb_research_jobs wb_research_keys
wb_research_usage wb_research_tombstones wb_research_audit wb_research_deliveries
wb_research_reports wb_research_artifacts wb_artifact_operations
wb_workspace_meta wb_research_independent_roots wb_research_conversations wb_research_conversation_jobs
wb_agent_meta wb_project_settings wb_agent_usage_ledger wb_agent_calls
wb_agent_stream_leases wb_agent_stream_attempts wb_agent_outbox
wb_external_integrations wb_integration_bindings wb_notes_tokens
wb_integration_nonces wb_integration_receipts wb_agent_turn_void_tombstones
""".split()
)
PRIVATE_BUSINESS_TABLES = set(
    """
agent_kb_meta agent_sessions agent_session_materials agent_turns agent_messages agent_turn_events
agent_tool_calls agent_memories agent_memory_schema agent_memory_meta
agent_memory_runs agent_memory_suppressions kb_sources kb_nodes highlight_notes
agent_source_refs kb_ingest_outbox kb_tombstones note_sync_cursors note_write_receipts
local_files local_file_bindings local_file_uploads local_file_jobs local_file_locations local_file_versions
local_file_pages local_file_storage_schema
""".split()
)
PRIVATE_FTS_TABLES = {
    "kb_nodes_fts",
    "kb_nodes_fts_data",
    "kb_nodes_fts_idx",
    "kb_nodes_fts_docsize",
    "kb_nodes_fts_config",
}
RESEARCH_TABLES = {
    "research_stage_record",
    "research_dossier",
    "research_parent",
    "agent_research_schema",
    "agent_skill_stage_attempts",
    "agent_skill_run_events",
    "agent_project_evidence",
    "agent_material_manifests",
    "agent_skill_runs",
    "agent_skill_artifacts",
    "agent_research_judgments",
    "agent_mechanism_entries",
    "agent_research_dependencies",
}


def test_exact_control_private_and_fts_tables_match_documented_contract(control, private):
    private.create_session(OWNER)
    assert len(CONTROL_TABLES) == 37 and len(PRIVATE_BUSINESS_TABLES) == 28
    assert set(EXPECTED_WEBSITE_V4_TABLES) == CONTROL_TABLES
    with control.connection() as db:
        assert {
            row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
        } == CONTROL_TABLES
        assert db.execute("SELECT version FROM wb_auth_schema").fetchone()[0] == 3
        assert db.execute("SELECT version FROM wb_research_meta").fetchone()[0] == 3
        assert db.execute("SELECT version FROM wb_workspace_meta").fetchone()[0] == 1
        assert (
            db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key='workbench_schema_version'"
            ).fetchone()[0]
            == "4"
        )
        assert db.execute("PRAGMA user_version").fetchone()[0] == 73
    with private.connection(OWNER) as db:
        assert {
            row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
        } == PRIVATE_BUSINESS_TABLES | PRIVATE_FTS_TABLES | RESEARCH_TABLES
        assert len(RESEARCH_TABLES) == 13
        assert tuple(db.execute("SELECT * FROM agent_research_schema").fetchone()) == (1, 2)
        assert tuple(
            db.execute("SELECT owner_user_id,schema_version FROM agent_kb_meta").fetchone()
        ) == (OWNER, 1)
        assert db.execute("PRAGMA user_version").fetchone()[0] == 0
        assert {
            row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='trigger'")
        } >= {"kb_nodes_ai", "kb_nodes_ad", "kb_nodes_au"}
    contract = Path(__file__).resolve().parents[3] / "docs/contracts/personal-agent-v5-addendum.md"
    text = contract.read_text()
    assert all(
        f"`{table}`" in text or table in text.split()
        for table in CONTROL_TABLES | PRIVATE_BUSINESS_TABLES | PRIVATE_FTS_TABLES
    )
    assert (
        "37" in text and "19" in text and "28 个业务表" in text and "kb_nodes_fts_content" in text
    )
