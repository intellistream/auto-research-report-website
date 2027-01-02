"""Compose the private workspace on a verified v4 store."""

import asyncio
import inspect
import logging
import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from functools import partial
from typing import Callable

from .agent_runtime.workers import (
    ColdRetentionScheduler,
    NotesPullSupervisor,
    NotesPullSyncProtocol,
    UnstartedTurnReconciler,
    build_notes_pull_runner,
    build_notes_secret_resolver,
)
from .agent_storage.control_schema import ControlSchemaError
from .archive_backup import RECOVERY_GENERATION_BLOCK
from .blocking import drain_thread
from .config import WorkbenchConfig
from .lifespan import WorkbenchLifetime

LOG = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True, kw_only=True)
class AgentOptions:
    heartbeat_seconds: float
    disconnect_grace_seconds: float
    outbox_interval: float
    systemone_client: object | None = None
    answer_generator: Callable | None = None
    skill_registry: object | None = None
    stage_executor: Callable | bool | None = None
    paperguard_workspace: Callable | None = None
    paperguard_reports: object | None = field(default=None, repr=False)
    secret_resolver: Callable | None = None
    notes_pull: NotesPullSyncProtocol | None = None
    cold_interval: float | None = None
    tree_cache: object | None = None


@dataclass(frozen=True, slots=True)
class AgentClients:
    decision: object | None
    answer: Callable | None
    memory: object | None
    feedback: object | None


def _provider_options(config):
    return {"gennova_9470": config.gennova_9470} if config.gennova_9470.mode == "primary" else {}


def open_clients(life: WorkbenchLifetime, config: WorkbenchConfig, options: AgentOptions):
    """Only the clients constructed here belong to this lifespan."""
    from .agent_runtime.answer_llm import build_answer_generator, build_configured_answer_client
    from .agent_runtime.memory_extraction import create_client

    provider = _provider_options(config)
    decision = options.systemone_client
    if decision is None and config.systemone.configured:
        from .retrieval.systemone_client import AsyncSystemOneDecisionClient

        decision = life.own(
            AsyncSystemOneDecisionClient(
                config.systemone.api_key.value, config=config.systemone.client_config()
            )
        )
    answer = options.answer_generator
    if answer is None and config.answer_llm.configured:
        client = life.own(build_configured_answer_client(config.answer_llm, **provider))
        answer = build_answer_generator(client)
    memory = create_client(config.answer_llm, config.memory_extraction, **provider)
    if memory is not None:
        life.own(memory)
    feedback = None
    if config.answer_llm.configured:
        feedback = life.own(
            build_configured_answer_client(replace(config.answer_llm, max_tokens=4096), **provider)
        )
    return AgentClients(decision, answer, memory, feedback)


def skill_executor(service, config):
    from .agent_skills.nature_skill_executor import NatureSkillExecutor

    model = getattr(config, "nature_skill_final_draft_model", "")
    return NatureSkillExecutor(
        service,
        config.answer_llm,
        **({"final_draft_model": model} if model else {}),
        **(
            {"output_tokens": config.nature_skill_output_tokens}
            if getattr(config, "nature_skill_output_tokens", None) is not None
            else {}
        ),
        **_provider_options(config),
    )


async def _outbox_loop(config, worker, interval):
    def tick():
        if not (config.data_dir / RECOVERY_GENERATION_BLOCK).exists():
            worker.enqueue_expired_reports()
            worker.run_once()

    worker.set_running(True)
    try:
        while True:
            try:
                await drain_thread(tick)
            except Exception as exc:
                worker.record_failure()
                LOG.error(
                    "Agent outbox failed (%s)",
                    type(exc).__name__,
                    extra={"error_code": exc.code} if isinstance(exc, ControlSchemaError) else {},
                )
            await asyncio.sleep(interval)
    finally:
        worker.set_running(False)


def _open_stores(life, config, budget, clock):
    from .agent_storage import ControlPlaneStore, UserKBStore
    from .agent_storage.control_schema import seed_default_agent_quotas

    control = ControlPlaneStore(config.database, clock=clock, revocation_dir=config.revocation_dir)
    control.site_budget = budget
    kb = UserKBStore(config.data_dir, clock=clock, revocation_dir=config.revocation_dir)
    life.close_in_thread(kb.pool.close_all)
    if (
        config.agent.seed_default_quotas
        and not (config.data_dir / RECOVERY_GENERATION_BLOCK).exists()
    ):
        seed_default_agent_quotas(config.database, config.agent.quota_defaults(), clock=clock)
    life.expose(control_store=control, user_kb_store=kb)
    return control, kb


def _supports_report_history(build_router, reports):
    """Require an explicit router keyword and a compatible read method."""
    if not callable(inspect.getattr_static(reports, "history", None)):
        return False
    try:
        parameter = inspect.signature(build_router).parameters.get("history_summary")
        if parameter is None or parameter.kind not in (
            inspect.Parameter.KEYWORD_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        ):
            return False
        inspect.signature(reports.history).bind(None, projects=None, files=None, key=None)
    except (TypeError, ValueError):
        return False
    return True


def _mount_paperguard(app, provider, *, projects, files, member_dependency, reports=None):
    """Opt in only with a trusted, per-request workspace provider."""
    if provider is None:
        if reports is not None:
            raise TypeError("PaperGuard reports require a workspace")
        return
    if not callable(provider):
        raise TypeError("paperguard_workspace must be a context manager factory")

    from pg_workbench.host import Workspace, build_router

    @contextmanager
    def open_workspace(scope):
        # PaperGuard opens the scope through the host's authenticated project store.
        with provider(scope, projects=projects, files=files) as workspace:
            if not isinstance(workspace, Workspace) or workspace.simulation is not False:
                raise PermissionError
            yield workspace

    options = {}
    if reports is not None:

        def signing(scope, *, key, issue):
            return reports.summary(scope, projects=projects, files=files, key=key, issue=issue)

        options["signing"] = signing
        if _supports_report_history(build_router, reports):

            def history_summary(scope, *, key):
                return reports.history(scope, projects=projects, files=files, key=key)

            options["history_summary"] = history_summary
    app.include_router(
        build_router(
            projects=projects,
            member_dependency=member_dependency,
            open_workspace=open_workspace,
            **options,
        )
    )


def _mount_projects(app, runtime, options, config, member_dependency, *, files):
    from .agent_skills.material_manifest_api import build_material_manifest_router
    from .agent_skills.skill_run_api import build_skill_run_router
    from .project_evidence import build_project_evidence_router
    from .project_evidence.resolver import EvidenceResolver
    from .project_judgments import build_project_judgments_router

    resolver = EvidenceResolver(
        runtime.kb_store,
        runtime.research_store,
        public_resolver=runtime.public_source_resolver,
        clock=runtime.clock,
    )
    shared = dict(access=runtime.access, resolver=resolver, member_dependency=member_dependency)
    evidence = build_project_evidence_router(**shared)
    app.include_router(evidence)
    if options.paperguard_workspace is not None:
        app.state.paperguard_projects = evidence.service
    _mount_paperguard(
        app,
        options.paperguard_workspace,
        reports=options.paperguard_reports,
        projects=evidence.service,
        files=files,
        member_dependency=member_dependency,
    )
    app.include_router(build_project_judgments_router(**shared))
    executor = options.stage_executor
    manifests = build_material_manifest_router(
        **shared,
        packet_config=getattr(executor, "config", config.answer_llm),
    )
    manifests.service.final_draft_model = getattr(
        getattr(executor, "store", None),
        "final_draft_model",
        getattr(config, "nature_skill_final_draft_model", ""),
    )
    manifests.service.nature_skill_output_tokens = getattr(
        getattr(executor, "store", None),
        "nature_skill_output_tokens",
        getattr(config, "nature_skill_output_tokens", None),
    )
    app.include_router(manifests)
    routes = build_skill_run_router(**shared, executor=None if executor is False else executor)
    if executor is None and config.answer_llm.configured:
        routes.runner.executor = skill_executor(routes.service, config)
    app.include_router(routes)
    return routes, manifests.service


async def _start_workers(life, config, options, runtime, local_files, feedback, pull):
    from .agent_skills import AgentOutboxWorker
    from .local_files.worker import LocalFileWorker

    files = LocalFileWorker(
        local_files,
        concurrency=config.local_files.concurrency,
        timeout=config.local_files.timeout_seconds,
        options=config.local_files.parser_options(),
    )
    files.maintenance = config.maintenance
    life.expose(local_files_service=local_files, local_files_worker=files)
    await drain_thread(partial(files.recover, startup=True))
    life.task(files.loop())
    life.callback(files.stop)

    outbox = AgentOutboxWorker(
        runtime.control_store,
        runtime.kb_store,
        runtime.research_store,
        clock=runtime.clock,
        max_retries=config.agent.outbox_max_retries,
    )
    unstarted = UnstartedTurnReconciler(runtime.ledger)
    cold = ColdRetentionScheduler(
        config,
        runtime.kb_store,
        clock=runtime.clock,
        interval_seconds=options.cold_interval,
    )
    life.expose(
        agent_outbox_worker=outbox,
        agent_outbox_task=life.task(_outbox_loop(config, outbox, options.outbox_interval)),
        agent_unstarted_reconciler=unstarted,
        agent_cold_retention=cold,
        feedback_scheduler=feedback,
    )
    life.worker(unstarted)
    life.worker(cold)
    if pull is not None:
        supervisor = NotesPullSupervisor(pull, config, clock=runtime.clock)
        life.expose(notes_pull_sync_runner=supervisor)
        await life.async_worker(supervisor)
    life.worker(feedback)


async def start_workspace(
    app,
    life: WorkbenchLifetime,
    config: WorkbenchConfig,
    options: AgentOptions,
    *,
    auth,
    store,
    clock,
    executor,
    static,
    worker_initializer=None,
):
    from .agent_notes import build_agent_notes_router
    from .agent_runtime import build_agent_runtime_router
    from .agent_runtime.public_daily import PublishedDailySearch
    from .agent_runtime.sse import configure_lifecycle_logging
    from .agent_skills import build_agent_skills_router
    from .auth.service import require_agent_member
    from .feedback_ai import FeedbackAI
    from .feedback_api import build_feedback_router
    from .feedback_scheduler import FeedbackScheduler
    from .feedback_store import FeedbackStore
    from .local_files.api import build_local_files_router
    from .public_content_source import PublicSourceResolver
    from .retrieval.tree_cache import KBTreeCache

    configure_lifecycle_logging()
    from .agent_storage.control_pool import ControlConnections

    control, kb = _open_stores(life, config, store.site_budget, clock)
    if sqlite3.threadsafety == 3:
        connections = ControlConnections(config.database)
        life.close_in_thread(connections.close)
        control.connections = auth.store.connections = store.connections = connections
    shared = dict(
        member_dependency=require_agent_member,
        control_store=control,
        kb_store=kb,
        research_store=store,
        auth_config=auth.config,
        clock=clock,
    )
    clients = open_clients(life, config, options)
    cache = options.tree_cache
    if cache is None:
        cache = KBTreeCache(
            max_bytes=config.agent.tree_cache_max_bytes,
            max_entries=config.agent.tree_cache_max_entries,
        )
    routes = build_agent_runtime_router(
        **shared,
        systemone_client=clients.decision,
        classifier_config=config.optional_classifier,
        answer_generator=clients.answer,
        worker_initializer=worker_initializer,
        memory_config=config.memory_extraction,
        memory_client=clients.memory,
        tree_cache=cache,
        public_daily_provider=PublishedDailySearch(static) if static is not None else None,
        skill_registry=options.skill_registry,
        heartbeat_seconds=options.heartbeat_seconds,
        disconnect_grace_seconds=options.disconnect_grace_seconds,
    )
    runtime = life.own(routes.service)
    runtime.revocation_dir = config.revocation_dir
    life.expose(agent_tree_cache=cache, agent_runtime=runtime)
    if executor.executor == "sage":
        from .agent_runtime.interactive import InteractiveRuntime

        interactive = life.own(InteractiveRuntime(runtime, executor))
        life.expose(interactive=interactive)
        store.interactive = auth.store.interactive = interactive
        life.callback(setattr, store, "interactive", None)
        life.callback(setattr, auth.store, "interactive", None)

    secrets = options.secret_resolver
    if secrets is None and config.notes.configured:
        secrets = build_notes_secret_resolver(config.notes)
    notes = build_agent_notes_router(**shared, integration_secret_resolver=secrets)
    resolver = PublicSourceResolver(static, live_manager=lambda: app.state.live_reports)
    notes.service.public_source_resolver = runtime.public_source_resolver = resolver
    pull = options.notes_pull
    if pull is None and config.notes.pull_enabled:
        pull = build_notes_pull_runner(
            config.notes, control, kb, secrets, notes_service=notes.service, clock=clock
        )

    runtime.feedback_store = FeedbackStore(config.data_dir, config.revocation_dir)
    ai = FeedbackAI(runtime.feedback_store, resolver, clients.feedback, store.site_budget)
    feedback = FeedbackScheduler(
        config,
        ai,
        runtime,
        auth.config,
        clock=clock,
        blocked=lambda: app.state.maintenance_failed,
    )
    files = build_local_files_router(
        access=runtime.access,
        member_dependency=require_agent_member,
        tree_cache=cache,
    )
    app.include_router(files)
    runs, manifests = _mount_projects(
        app, runtime, options, config, require_agent_member, files=files.service
    )
    from .agent_skills.private_research_api import build_private_research_router

    private = build_private_research_router(
        store=runs.service,
        settings=config.private_research,
        member_dependency=require_agent_member,
    )
    app.include_router(private)
    life.expose(private_research=private.service)
    life.close_in_thread(private.service.dispatch.close)
    skills = build_agent_skills_router(**shared, manifests=manifests)
    life.expose(skill_runs=runs, agent_skills=skills.service)
    for router in (
        skills,
        routes,
        notes,
        build_feedback_router(
            runtime.feedback_store, resolver, config.feedback_reviewer_ids, ai=ai
        ),
    ):
        app.include_router(router)
    await _start_workers(life, config, options, runtime, files.service, feedback, pull)
