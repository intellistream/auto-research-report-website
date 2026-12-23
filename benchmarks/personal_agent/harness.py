"""Isolated loopback instance of the real workbench application.

L1 replaces only the model answer generator and skill-stage executor with
deterministic adapters.  Auth, SQLite, local-file parsing, material manifests,
SSE, billing ledger and skill runs are production code.  L2 uses the normal
configuration from environment variables and never injects a fake generator.
"""

from __future__ import annotations

import secrets
import socket
import sqlite3
import sys
import threading
import time
from contextlib import closing, contextmanager, redirect_stderr, redirect_stdout
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx

from .client import PaClient
from .version import REPO_ROOT, SERVER_SRC

BENCH_USER_ID = "11111111-1111-4111-8111-111111111111"
BENCH_LOGIN = "benchmark-user"


def _ensure_server_path() -> None:
    server_src = str(SERVER_SRC)
    if server_src not in sys.path:
        sys.path.insert(0, server_src)


def initialize_benchmark_database(database_path: Path, origin: str, user_id: str = BENCH_USER_ID) -> None:
    """Create an isolated v4 database with one active researcher member.

    This mirrors the repository's frozen schema setup without importing test
    helpers, so the benchmark package stays usable outside pytest.
    """
    _ensure_server_path()
    from research_workbench.agent_storage import migrate_control_plane_to_v4
    from research_workbench.auth import AuthStore
    from research_workbench.research.schema import CATALOG_SCHEMA, DELIVERY_SCHEMA, SCHEMA

    database_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(database_path)) as db:
        db.executescript(SCHEMA + DELIVERY_SCHEMA + CATALOG_SCHEMA)
        db.execute("INSERT INTO wb_research_meta VALUES(3)")
        db.execute("CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT)")
        db.execute("INSERT INTO wb_runtime_meta VALUES('origin',?)", (origin,))
        db.commit()
        db.execute("PRAGMA journal_mode=WAL")
        db.commit()
    AuthStore(database_path).initialize()
    now = time.time()
    with closing(sqlite3.connect(database_path)) as db:
        db.execute(
            "INSERT INTO wb_auth_members(user_id,auth_provider,github_id,github_login,username,display_name,"
            "is_admin,status,daily_generation_limit,active_job_limit,created_at,last_login_at) "
            "VALUES(?, 'local', NULL, '', ?, ?, 0, 'active', 500, 20, ?, ?)",
            (user_id, BENCH_LOGIN, BENCH_LOGIN, now, now),
        )
        db.commit()
    migrate_control_plane_to_v4(database_path)
    try:
        database_path.chmod(0o600)
    except OSError:
        pass


def make_l1_adapters(config: Any) -> tuple[Any, Any]:
    """Build deterministic answer/stage adapters for protocol validation only."""
    _ensure_server_path()
    from research_workbench.agent_skills.workflow_runner import StageResult

    async def answer(*, context=None, query="", evidence=None, **kwargs):
        # The adapter receives the real evidence packet assembled by the product.
        refs: list[str] = []
        data = getattr(evidence, "data", None) or {}
        if isinstance(data, dict):
            for file in data.get("selectedFiles", []) or []:
                for segment in file.get("segments", []) or []:
                    rid = segment.get("resourceId") or segment.get("evidenceId") or segment.get("fileId")
                    if rid and rid not in refs:
                        refs.append(str(rid))
            for hit in data.get("hits", []) or []:
                rid = hit.get("resourceId") or hit.get("evidenceId") or hit.get("sourceKey")
                if rid and rid not in refs:
                    refs.append(str(rid))
        suffix = f" [材料:{refs[0]}]" if refs else ""
        yield {
            "text": (
                f"[L1 fixture answer — no model call] 已收到 {len(str(query))} 字符请求；"
                f"本回复仅用于验证真实 Turn API/SSE、状态与证据传递，不代表模型能力。{suffix}"
            )
        }

    class ScriptedStageExecutor:
        model_calls = 0
        billable = False

        def __init__(self) -> None:
            self.config = config
            self.calls: list[dict[str, Any]] = []

        async def __call__(self, stage_input):
            evidence_ids = [
                str(m.get("evidenceId"))
                for m in stage_input.materials
                if isinstance(m, dict) and m.get("evidenceId")
            ]
            self.calls.append(
                {
                    "runId": stage_input.runId,
                    "stage": stage_input.stage.stageKey,
                    "skillKey": getattr(stage_input, "skillKey", ""),
                    "materialCount": len(stage_input.materials),
                    "evidenceIds": evidence_ids,
                }
            )
            cite = f" [材料:{evidence_ids[0]}]" if evidence_ids else ""
            markdown = "\n".join(
                [
                    f"# L1 replay artifact — {stage_input.stage.stageKey}",
                    "",
                    "> Deterministic fixture stage output; no model call, not a capability score.",
                    "",
                    f"- query: {str(stage_input.query)[:160]}",
                    f"- materials: {len(stage_input.materials)}",
                    f"- evidenceIds: {', '.join(evidence_ids) or 'none'}",
                    f"- completedStages: {', '.join(a.kind for a in stage_input.completedArtifacts) or 'none'}",
                    "",
                    f"Fixture synthesis for protocol/evidence verification only.{cite}",
                ]
            )
            return StageResult(stage_input.stage.requiredOutputKind, markdown)

    executor = ScriptedStageExecutor()
    return answer, executor


@contextmanager
def _server_context(*, app, origin: str, port: int, startup_timeout: float = 30.0):
    import uvicorn

    uvicorn_config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
        access_log=False,
        lifespan="on",
    )
    server = uvicorn.Server(uvicorn_config)
    # Uvicorn installs signal handlers only on the main thread; this runs in a
    # dedicated thread and is stopped explicitly through should_exit.
    server.install_signal_handlers = lambda: None
    log_stream = open("/dev/null", "w", encoding="utf-8") if Path("/dev/null").exists() else None
    thread = threading.Thread(target=server.run, name="pa-bench-uvicorn", daemon=True)
    try:
        if log_stream is not None:
            with redirect_stdout(log_stream), redirect_stderr(log_stream):
                thread.start()
        else:
            thread.start()
        deadline = time.monotonic() + startup_timeout
        last_error = None
        while time.monotonic() < deadline:
            if not thread.is_alive():
                raise RuntimeError("isolated workbench server exited during startup")
            try:
                response = httpx.get(origin + "/healthz", timeout=1.0)
                if response.status_code == 200:
                    break
            except httpx.HTTPError as exc:
                last_error = exc
            time.sleep(0.05)
        else:
            raise RuntimeError(f"isolated workbench server did not become healthy: {last_error}")
        yield server
    finally:
        server.should_exit = True
        thread.join(timeout=20.0)
        if log_stream is not None:
            log_stream.close()


@dataclass
class IsolatedWorkbench:
    layer: str
    data_dir: Path
    client: PaClient
    origin: str
    app: Any
    answer_adapter: Any = None
    stage_executor: Any = None
    user_id: str = BENCH_USER_ID
    quotas: dict[str, Any] | None = None

    def close(self) -> None:
        self.client.close()

    def __enter__(self) -> "IsolatedWorkbench":
        return self

    def __exit__(self, *_):
        self.close()

    def configure_study(self, name: str) -> dict[str, Any]:
        return self.client.create_study(name)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def start_isolated_workbench(
    *,
    layer: str,
    data_dir: Path,
    quotas: dict[str, Any] | None = None,
    env: dict[str, str] | None = None,
):
    """Start an isolated loopback workbench for L1 or L2.

    ``data_dir`` must be a new dedicated directory.  Production origins are
    rejected in L2; L1 always binds a random loopback port.
    """
    _ensure_server_path()
    from research_workbench.agent_runtime.answer_llm import AnswerLLMConfig
    from research_workbench.app import create_app
    from research_workbench.auth import AuthConfig
    from research_workbench.auth.security import csrf_token
    from research_workbench.config import WorkbenchConfig

    layer = layer.upper()
    if layer not in {"L1", "L2"}:
        raise ValueError("layer must be L1 or L2")
    data_dir = data_dir.resolve()
    if data_dir.exists() and any(data_dir.iterdir()):
        raise RuntimeError(f"benchmark data_dir must be empty: {data_dir}")
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    port = _free_port()
    origin = f"http://127.0.0.1:{port}"
    database = data_dir / "workbench.sqlite3"
    initialize_benchmark_database(database, origin)

    auth_config = AuthConfig(
        origin,
        "pa-benchmark-local",
        secrets.token_urlsafe(32),
        development_http=True,
        local_only=True,
        session_idle_seconds=24 * 3600,
        session_absolute_seconds=7 * 24 * 3600,
        local_login_ip_rate_limit=1000,
        local_login_account_rate_limit=1000,
        local_login_username_rate_limit=1000,
        local_register_rate_limit=1000,
    )

    answer_adapter = None
    stage_executor = None
    if layer == "L1":
        config = WorkbenchConfig(
            origin,
            data_dir,
            web_dir=None,
            allow_loopback_http=True,
            minimum_free_bytes=0,
            maintenance=False,
            reports_dir=None,
            answer_llm=AnswerLLMConfig(),
        )
        answer_adapter, stage_executor = make_l1_adapters(config)
        app = create_app(
            config=config,
            auth_config=auth_config,
            github=None,
            engine_client=object(),
            dispatcher_factory=_QuietDispatcher,
            agent_answer_generator=answer_adapter,
            agent_skill_stage_executor=stage_executor,
            agent_heartbeat_seconds=0.05,
            agent_disconnect_grace_seconds=2.0,
            agent_outbox_poll_interval=3600,
            live_reports_poll_interval=3600,
        )
    else:
        env_for_config = dict(env if env is not None else __import__("os").environ)
        env_for_config["WORKBENCH_ORIGIN"] = origin
        env_for_config["WORKBENCH_DATA_DIR"] = str(data_dir)
        env_for_config["WORKBENCH_ALLOW_LOOPBACK_HTTP"] = "1"
        env_for_config["WORKBENCH_MINIMUM_FREE_BYTES"] = "0"
        env_for_config.pop("WORKBENCH_WEB_DIR", None)
        env_for_config.pop("WORKBENCH_REPORTS_DIR", None)
        env_for_config["WORKBENCH_AGENT_ENABLED"] = "1"
        config = WorkbenchConfig.from_env(env_for_config)
        if (config.origin or "").find("sage.org.ai") >= 0:
            raise RuntimeError("refusing to launch benchmark against a sage.org.ai origin")
        app = create_app(
            config=config,
            auth_config=auth_config,
            github=None,
            agent_heartbeat_seconds=0.1,
            agent_outbox_poll_interval=3600,
            live_reports_poll_interval=3600,
        )

    server_context = _server_context(app=app, origin=origin, port=port)
    server = server_context.__enter__()
    try:
        auth = app.state.workbench_auth
        token = auth.store.create_session_for_user(BENCH_USER_ID, 7 * 86400)
        client = PaClient(base_url=origin, cookie=token, csrf=csrf_token(token), origin=origin)
        limits = dict(
            daily_turn_limit=2000,
            daily_token_limit=1_000_000_000,
            daily_cost_nusd_limit=1_000_000_000_000,
            execution_limit=20,
            stream_limit=20,
            burst_60s_limit=2000,
        )
        if quotas:
            limits.update(quotas)
        app.state.control_store.configure_agent_meta(BENCH_USER_ID, **limits)
        if layer == "L1":
            # QuietDispatcher is a readiness-only fixture; the real research
            # Engine is not simulated in L1.
            app.state.research_store.configure_execution("l1-fixture", 86400)
        workbench = IsolatedWorkbench(
            layer=layer,
            data_dir=data_dir,
            client=client,
            origin=origin,
            app=app,
            answer_adapter=answer_adapter,
            stage_executor=stage_executor,
            quotas=limits,
        )
        try:
            yield workbench
        finally:
            workbench.close()
    finally:
        server_context.__exit__(None, None, None)


class _QuietDispatcher:
    """Readiness/polling stub used only to admit L1 deep-research drafts."""

    def __init__(self, *args, **kwargs):
        pass

    def start(self):
        pass

    def stop(self):
        pass

    def notify(self):
        pass

    def ready(self):
        return True
