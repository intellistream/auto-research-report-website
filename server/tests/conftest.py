"""Explicit stable-path portability for private-material business tests only.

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
    if sys.platform == "linux" or not selected:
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
            return original_popen(command, *args, **kwargs)

        patch.setattr(subprocess, "Popen", popen)
        if name.startswith("test_private_"):
            from research_workbench.agent_storage import recovery

            patch.setattr(recovery, "_assert_no_writers", lambda *args, **kwargs: None)
        yield from portable_file_opening.__wrapped__()
