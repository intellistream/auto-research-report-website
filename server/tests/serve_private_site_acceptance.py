"""Test-only process entry point: real stores, authentication, routes and dispatcher."""

import argparse
import os
import sys
from pathlib import Path

import uvicorn
from fastapi import FastAPI, Request

from research_workbench.agent_runtime.access import AgentAccess
from research_workbench.agent_runtime.ledger import AgentLedgerManager
from research_workbench.agent_skills.material_manifest_api import build_material_manifest_router
from research_workbench.agent_skills.private_dispatch import PrivateResearchConfig
from research_workbench.agent_skills.private_research_api import build_private_research_router
from research_workbench.agent_storage import ControlPlaneStore, UserKBStore
from research_workbench.auth import AuthConfig
from research_workbench.auth.security import cookie
from research_workbench.project_evidence.resolver import EvidenceResolver
from research_workbench.research import ResearchConfig, ResearchStore


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--socket", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--clock", type=float, required=True)
    parser.add_argument("--defer", action="store_true")
    args = parser.parse_args()
    portability = None
    if sys.platform != "linux":
        from test_turn_loop_unified import portable_file_opening

        portability = portable_file_opening.__wrapped__()
        next(portability)

    def clock():
        return args.clock

    control = ControlPlaneStore(args.root / "workbench.sqlite3", clock=clock)
    kb = UserKBStore(args.root, clock=clock)

    def member_row(owner, *, connection):
        return dict(
            connection.execute("SELECT * FROM wb_auth_members WHERE user_id=?", (owner,)).fetchone()
        )

    research = ResearchStore(
        args.root / "workbench.sqlite3",
        member_resolver=member_row,
        clock=clock,
        config=ResearchConfig(
            artifact_root=args.root / "report-artifacts",
            deletion_journal=args.root / "research-deletions.jsonl",
        ),
    )
    from research_workbench.site_budget import SiteBudget

    research.site_budget = SiteBudget(control, clock=clock)
    config = AuthConfig("https://workbench.example.test")
    app = FastAPI()

    def member(request: Request):
        return control.verify_session_authz(cookie(request, config.cookie_prefix + "session"))

    manifests = build_material_manifest_router(
        access=AgentAccess(AgentLedgerManager(control, kb, clock=clock), config),
        resolver=EvidenceResolver(kb, research, clock=clock),
        member_dependency=member,
    )
    cfg = PrivateResearchConfig(True, args.socket, os.geteuid(), os.getegid(), os.getegid())
    private = build_private_research_router(
        store=manifests.service, member_dependency=member, settings=cfg
    )
    app.include_router(manifests)
    app.include_router(private)
    if args.defer:
        private.service.dispatch.start = lambda *args: None

    @app.get("/healthz")
    def health():
        return {"ok": True}

    try:
        uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False, log_level="error")
    finally:
        private.service.dispatch.close()
        kb.pool.close_all()
        if portability is not None:
            try:
                next(portability)
            except StopIteration:
                pass


if __name__ == "__main__":
    main()
