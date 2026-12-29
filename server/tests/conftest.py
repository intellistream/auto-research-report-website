"""Explicit stable-path portability for private-material and recovery business tests.

Linux executes every production path and kernel guard unchanged. macOS results
do not certify inotify, ancestor DAC, /proc identity or writer record-lock guards;
those remain pending_linux_native_ci. No production import loads this fixture.
"""

import subprocess
import sys
import tempfile
from pathlib import Path

import pytest


@pytest.fixture(scope="module", autouse=True)
def private_material_platform(request):
    name = request.node.path.name
    recovery_tests = (
        request.node.path.parent.name == "phase2d_recovery"
        or name.startswith(("test_archive_", "test_migration_"))
        or name
        in {
            "test_agent_memory_defaults.py",
            "test_agent_runtime_and_sse.py",
            "test_agent_session_titles.py",
            "test_agent_turn_recovery.py",
            "test_agent_ux_recovery.py",
            "test_auth_v3_dual_migration.py",
            "test_conversation_materials.py",
            "test_dossier_inheritance.py",
            "test_execute_only_ancestor_traversal.py",
            "test_execution_recovery_matrix.py",
            "test_feedback_scheduler.py",
            "test_local_admin_archive.py",
            "test_local_auth_and_migration.py",
            "test_local_file_storage_migration.py",
            "test_local_file_worker_scheduler.py",
            "test_local_files.py",
            "test_local_files_partial_retry.py",
            "test_phase2b_fault_matrix_e2e.py",
            "test_pr88_p0_p1_storage_regressions.py",
            "test_remote_restore_guard.py",
            "test_research_archive_performance.py",
            "test_research_archives.py",
            "test_research_catalog_migration.py",
            "test_stage_verification.py",
        }
    )
    selected = name.startswith(
        (
            "test_private_",
            "test_deep_material_",
            "test_nature_",
            "test_judgment",
            "test_research_storage",
        )
    ) or name in {
        "test_project_judgments.py",
        "test_skill_judgments.py",
        "test_project_evidence.py",
        "test_skill_workflow.py",
        "test_research_skill_and_outbox.py",
        "test_public_report_scope.py",
        "test_agent_charge_receipt.py",
        "test_research_schema.py",
        "test_research_schema_v2.py",
        "test_site_engine_integration.py",
        "test_route_gate.py",
        "test_site_budget_recovery.py",
        "test_research_engine_budget_wiring.py",
    }
    if sys.platform == "linux" or not (selected or recovery_tests):
        yield
        return
    # Reuse the baseline's existing test-only stable-file adapter. Keep actual
    # SQLite schemas, pool, wallet, _FencedConnection, ACLs and revocations.
    from test_turn_loop_unified import portable_file_opening

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(tempfile, "tempdir", str(Path(tempfile.gettempdir()).resolve()))
        original_popen = subprocess.Popen

        def popen(command, *args, **kwargs):
            if list(command[1:3]) == ["-m", "research_workbench.local_files.parse_process"]:
                command = [
                    command[0],
                    str(Path(__file__).with_name("portable_parse_process.py")),
                    *command[3:],
                ]
            elif recovery_tests and "-m" in command:
                module = command.index("-m")
                if command[module + 1] == "research_workbench.operations":
                    command = [
                        *command[:module],
                        str(Path(__file__).with_name("portable_recovery_process.py")),
                        *command[module + 2 :],
                    ]
            return original_popen(command, *args, **kwargs)

        patch.setattr(subprocess, "Popen", popen)
        if name.startswith("test_private_") or recovery_tests:
            from research_workbench.agent_storage import recovery

            patch.setattr(recovery, "_assert_no_writers", lambda *args, **kwargs: None)
        yield from portable_file_opening.__wrapped__()
