"""Dedicated private cards and reauthorized history; public DTOs stay unchanged."""

import hmac
import json
import sqlite3
from dataclasses import asdict

from fastapi import Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from ..agent_runtime.api import strict_body
from ..agent_storage import private_query_fence as fence
from ..agent_storage.private_query_schema import install_private_cards
from ..project_evidence.api import EvidenceRoute, parameters
from ..research_contracts import Digest
from ..service_router import ServiceRouter
from .private_approval import (
    PURPOSE,
    Card,
    Consent,
    NoStart,
    Policy,
    PrivateApproval,
    _key,
    _read,
    digest,
)
from .private_control import PrivateControl
from .private_dispatch import PrivateDispatch, PrivateResearchConfig
from .private_query_host import Attempt, PrivateUnavailable
from .private_witness import PrivateWitness
from .research_skill import canonical_json


def unavailable():
    return HTTPException(
        404, {"code": "private_research_unavailable"}, headers={"Cache-Control": "no-store"}
    )


def need(value):
    if not value:
        raise unavailable()


def conflict(value):
    if not value:
        raise HTTPException(409, {"code": "private_confirmation_conflict"})


class PrivateRoute(EvidenceRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def bounded(request):
            try:
                return await handler(request)
            except (
                UnicodeError,
                sqlite3.Error,
                ValueError,
                TypeError,
                KeyError,
                PrivateUnavailable,
            ):
                return JSONResponse(
                    {"detail": {"code": "private_research_unavailable"}},
                    status_code=404 if request.method == "GET" else 409,
                    headers={
                        "Cache-Control": "no-store",
                        "Vary": "Cookie",
                        "X-Content-Type-Options": "nosniff",
                    },
                )

        return bounded


class ParentAnchor(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    artifactId: str = Field(min_length=1, max_length=128)
    revision: StrictInt = Field(ge=1)


class IssueCard(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    manifestId: str = Field(min_length=1, max_length=128)
    revision: StrictInt = Field(ge=1)
    digest: Digest
    actionId: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._:-]+$")
    parent: ParentAnchor | None = None


class ConfirmCard(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    challenge: str = Field(min_length=32, max_length=128)
    confirmationHash: Digest


def has_cards(db):
    return (
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_query_cards'"
        ).fetchone()
        is not None
    )


class PrivateResearchService:
    def __init__(self, store, settings):
        self.store, self.settings = store, settings
        self.approval = PrivateApproval(
            store, policy=settings.policy(), verify_consent=self.consent
        )
        self.dispatch = PrivateDispatch(self, settings)
        self._no_start = None
        self.approval.verify_no_start = self.verify_no_start

    def verify_no_start(self, actor, confirmation, proof):
        need(
            self._no_start is not None
            and proof is self._no_start[1]
            and actor == self._no_start[0]
            and confirmation == proof.confirmation_hash
        )
        return proof

    @staticmethod
    def consent(actor, confirmation, proof):
        need(type(proof) is Consent and proof == Consent(digest(actor), confirmation, PURPOSE))
        return proof

    def parent(self, actor, db, control, project, session, anchor):
        if anchor is None:
            return
        row = db.execute(
            "SELECT a.run_id,r.study_id,r.session_id,r.state FROM agent_skill_artifacts a JOIN agent_skill_runs r USING(run_id) WHERE a.artifact_id=?",
            (anchor["artifactId"],),
        ).fetchone()
        need(row is not None and tuple(row[1:]) == (project, session, "completed"))
        from ..research_contracts import SkillArtifact
        from .artifact_store import _require_output_route
        from .judgment_context import require_current
        from .route_gate import project as project_route

        run = self.store.run_row(db, row[0])
        parent_manifest = self.store._valid(
            self.store._row(db, run["manifest_id"]), db, control, actor[0], actor[1]
        )
        require_current(parent_manifest)
        self.store._verify_dependencies(db, run, parent_manifest)
        _require_output_route(self.store, db, run, parent_manifest)
        stored = db.execute(
            "SELECT * FROM agent_skill_artifacts WHERE artifact_id=?", (anchor["artifactId"],)
        ).fetchone()
        need(
            stored["state"] == "ready"
            and (stored["readable_until"] is None or stored["readable_until"] > self.store.clock())
        )
        artifact = SkillArtifact.model_validate_json(stored["body_json"])
        self.store.artifact_scope(db, run, parent_manifest, artifact)
        project_route(artifact, json.loads(run["checkpoint_json"]))
        need(
            (artifact.runId, artifact.id, artifact.revision)
            == (row[0], anchor["artifactId"], stored["revision"])
        )
        need(
            run["skill_key"] == "problem_definition"
            and artifact.kind == "route_card"
            and artifact.state == "ready"
            and artifact.revision == anchor["revision"]
        )
        latest = db.execute(
            "SELECT max(revision) FROM agent_skill_artifacts WHERE run_id=? AND kind='route_card' AND state!='revoked'",
            (row[0],),
        ).fetchone()[0]
        need(latest == artifact.revision)

    def load(self, actor, db, control, row):
        need(row is not None and row["epoch"] == actor[1])
        self.store._authorize(control, *actor, row["project_id"])
        self.store._session_project(db, row["session_id"], row["project_id"])
        source = self.store._row(db, row["manifest_id"])
        manifest = self.store._valid(source, db, control, actor[0], actor[1])
        saved = json.loads(row["card_meta_json"])
        self.parent(actor, db, control, row["project_id"], row["session_id"], saved["parent"])
        value = saved["card"]
        scope = canonical_json([m.model_dump(mode="json") for m in manifest.materials])
        need(saved["scope"] == digest(scope))
        value = dict(value, query=manifest.query, days=manifest.days, scope_json=scope)
        value["policy"] = Policy(**value["policy"])
        card = Card(**value)
        need(
            (card.manifest_id, card.revision, card.manifest_digest, card.session, card.project)
            == (
                manifest.id,
                manifest.revision,
                manifest.digest,
                manifest.sessionId,
                manifest.projectId,
            )
        )
        return card, manifest

    def current(self, actor, card):
        with self.store.kb.connection(actor[0]) as db, self.store.control.connection() as control:
            row = db.execute(
                "SELECT * FROM private_query_cards WHERE call_id=?", (card.call_id,)
            ).fetchone()
            current, _ = self.load(actor, db, control, row)
            need(current == card)

    @staticmethod
    def view(row, card, manifest):
        return dict(
            type="private_research",
            callId=card.call_id,
            actionId=row["action_id"],
            sessionId=card.session,
            projectId=card.project,
            manifestId=card.manifest_id,
            revision=card.revision,
            digest=card.manifest_digest,
            query=card.query,
            days=card.days,
            purpose=card.purpose,
            provider=card.policy.provider,
            model=card.policy.model,
            maxCostNusd=card.policy.max_cost_nusd,
            expiresAt=card.expires_at,
            challenge=card.nonce,
            confirmationHash=card.confirmation_hash,
            runId=row["run_id"],
            attemptId=row["attempt_id"],
            materials=[m.model_dump(mode="json") for m in manifest.materials],
            receipts=[r.model_dump(mode="json") for r in manifest.receipts],
        )

    def issue(self, actor, session, body):
        if not self.dispatch.available():
            raise HTTPException(503, {"code": "private_research_disabled"})
        with self.store.kb.connection(actor[0]) as db, self.store.control.connection() as control:
            source = self.store._row(db, body.manifestId)
            self.store._authorize(control, *actor, source["study_id"], write=True)
            self.store._session_project(db, session, source["study_id"])
            manifest = self.store._valid(source, db, control, actor[0], actor[1])
            conflict(
                (manifest.revision, manifest.digest, manifest.sessionId)
                == (body.revision, body.digest, session)
            )
            if has_cards(db):
                prior = db.execute(
                    "SELECT * FROM private_query_cards WHERE action_id=? OR manifest_id=?",
                    (body.actionId, body.manifestId),
                ).fetchone()
                if prior is not None:
                    conflict(
                        prior["action_id"] == body.actionId
                        and prior["manifest_id"] == body.manifestId
                    )
                    card, current = self.load(actor, db, control, prior)
                    need(
                        json.loads(prior["card_meta_json"])["parent"]
                        == (body.parent.model_dump() if body.parent else None)
                    )
                    conflict(prior["run_id"] is not None or self.store.clock() < card.expires_at)
                    return self.view(prior, card, current)

        def persist(writer, card):
            self.parent(
                actor,
                writer.db,
                writer.control,
                card.project,
                card.session,
                body.parent.model_dump() if body.parent else None,
            )
            install_private_cards(writer.db)
            saved = asdict(card)
            for name in ("query", "days", "scope_json"):
                saved.pop(name)
            metadata = dict(
                card=saved,
                scope=digest(card.scope_json),
                parent=body.parent.model_dump() if body.parent else None,
            )
            writer.db.execute(
                "INSERT INTO private_query_cards VALUES(?,?,?,?,?,?,?,?,NULL,NULL)",
                (
                    card.call_id,
                    body.actionId,
                    card.manifest_id,
                    card.session,
                    card.project,
                    actor[1],
                    canonical_json(metadata),
                    card.expires_at,
                ),
            )

        try:
            card = self.approval.issue(
                actor,
                manifest_id=body.manifestId,
                session=session,
                project=manifest.projectId,
                persist=persist,
            )
        except sqlite3.IntegrityError:
            # A concurrent duplicate is read after the failed transaction has
            # rolled back both its new control capability and owner-local row.
            with (
                self.store.kb.connection(actor[0]) as db,
                self.store.control.connection() as control,
            ):
                conflict(has_cards(db))
                prior = db.execute(
                    "SELECT * FROM private_query_cards WHERE action_id=? AND manifest_id=?",
                    (body.actionId, body.manifestId),
                ).fetchone()
                conflict(prior is not None)
                card, manifest = self.load(actor, db, control, prior)
                conflict(
                    json.loads(prior["card_meta_json"])["parent"]
                    == (body.parent.model_dump() if body.parent else None)
                )
                return self.view(prior, card, manifest)
        with self.store.kb.connection(actor[0]) as db, self.store.control.connection() as control:
            row = db.execute(
                "SELECT * FROM private_query_cards WHERE call_id=?", (card.call_id,)
            ).fetchone()
            card, manifest = self.load(actor, db, control, row)
            return self.view(row, card, manifest)

    def confirm(self, actor, call, body):
        with self.store.kb.connection(actor[0]) as db, self.store.control.connection() as control:
            need(has_cards(db))
            row = db.execute(
                "SELECT * FROM private_query_cards WHERE call_id=?", (call,)
            ).fetchone()
            card, _ = self.load(actor, db, control, row)
            conflict(
                hmac.compare_digest(body.challenge, card.nonce)
                and hmac.compare_digest(body.confirmationHash, card.confirmation_hash)
            )
            if row["run_id"] is not None:
                return dict(runId=row["run_id"], attemptId=row["attempt_id"], status="approved")
        if not self.dispatch.available():
            raise HTTPException(503, {"code": "private_research_disabled"})
        changed = []

        def persist(writer, reservation):
            updated = writer.db.execute(
                "UPDATE private_query_cards SET run_id=?,attempt_id=? WHERE call_id=? AND run_id IS NULL",
                (reservation.attempt.run_id, reservation.attempt.attempt_id, call),
            ).rowcount
            current = writer.db.execute(
                "SELECT run_id,attempt_id FROM private_query_cards WHERE call_id=?", (call,)
            ).fetchone()
            conflict(tuple(current) == (reservation.attempt.run_id, reservation.attempt.attempt_id))
            changed.append(updated)

        result = self.approval.confirm(
            actor, card, Consent(digest(actor), card.confirmation_hash, PURPOSE), persist=persist
        )
        if any(changed):
            self.dispatch.start(actor, card, result)
        return dict(
            runId=result.attempt.run_id, attemptId=result.attempt.attempt_id, status="approved"
        )

    def cards(self, actor, session):
        with self.store.kb.connection(actor[0]) as db, self.store.control.connection() as control:
            row = db.execute(
                "SELECT study_id FROM agent_sessions WHERE session_id=?", (session,)
            ).fetchone()
            need(row and row[0])
            self.store._authorize(control, *actor, row[0])
            if not has_cards(db):
                return []
            result = []
            for row in db.execute(
                "SELECT * FROM private_query_cards WHERE session_id=? AND project_id=? ORDER BY expires_at",
                (session, row[0]),
            ):
                try:
                    card, manifest = self.load(actor, db, control, row)
                    result.append(self.view(row, card, manifest))
                except (HTTPException, PrivateUnavailable):
                    continue
            return result

    def run_card(self, actor, run, attempt=None):
        with self.store.kb.connection(actor[0]) as db, self.store.control.connection() as control:
            need(has_cards(db))
            row = db.execute("SELECT * FROM private_query_cards WHERE run_id=?", (run,)).fetchone()
            card, manifest = self.load(actor, db, control, row)
            need(attempt is None or row["attempt_id"] == attempt)
            ref = Attempt(run, row["attempt_id"])
            record = json.loads(_read(control, _key(actor[0], card.call_id)))
            need(
                (record["run"], record["attempt"], record["binding"]["manifest_digest"])
                == (run, ref.attempt_id, card.manifest_digest)
            )
            return card, ref, record["input"]

    def cancel(self, actor, run):
        card, ref, _ = self.run_card(actor, run)
        try:
            sock, _ = self.dispatch.connect(run, ref.attempt_id, "no_start", card.confirmation_hash)
            sock.close()
            proof = NoStart(ref, card.confirmation_hash, 0)
            self._no_start = (actor, proof)
            try:

                def persist(db, evidence):
                    db.execute(
                        "INSERT INTO wb_runtime_meta(key,value) VALUES(?,?)",
                        (
                            fence.WITNESS_PREFIX
                            + "no-start:"
                            + digest([actor[0], ref.run_id, ref.attempt_id]),
                            canonical_json(
                                dict(
                                    run=ref.run_id,
                                    attempt=ref.attempt_id,
                                    confirmation=card.confirmation_hash,
                                    policy=card.policy.version,
                                    phase="not_started",
                                    cost_nusd=evidence.cost_nusd,
                                )
                            ),
                        ),
                    )

                self.approval.refund_unstarted(actor, card, proof, persist=persist)
            finally:
                self._no_start = None
            return dict(
                runId=run, attemptId=ref.attempt_id, status="cancelled", feeStatus="refunded"
            )
        except Exception:
            self._no_start = None
        self.approval.host.cancel(actor, ref)
        return dict(
            runId=run,
            attemptId=ref.attempt_id,
            status="cancelled",
            feeStatus="pending_verification",
        )

    def history(self, actor, run, attempt):
        try:
            card, ref, inp = self.run_card(actor, run, attempt)
            with self.store.kb.connection(actor[0]) as db:
                row = db.execute(
                    "SELECT state,delivery FROM private_query_attempts WHERE run_id=? AND attempt_id=?",
                    (run, attempt),
                ).fetchone()
                need(row is not None)
                need(row["state"] != "revoked")
                if row["state"] != "sealed":
                    return dict(
                        runId=run,
                        attemptId=attempt,
                        status=row["state"],
                        feeStatus="pending_verification",
                        findings=[],
                        sources=[],
                        receipts=[],
                    )
            witness = PrivateWitness(self.store, actor, card, ref, inp)
            result = PrivateControl(self.approval).read_history(
                actor, ref, card=card, witness=witness
            )
            return dict(
                callId=card.call_id,
                sessionId=card.session,
                projectId=card.project,
                manifestId=card.manifest_id,
                revision=card.revision,
                digest=card.manifest_digest,
                runId=run,
                attemptId=attempt,
                **result,
            )
        except Exception:
            # Clear an inaccessible terminal package only after independently
            # checking this owner's exact run/attempt. A foreign attempt cannot
            # cause destructive cleanup, and no observation is reconstructed.
            try:
                with self.approval.host._writer(actor) as writer:
                    if has_cards(writer.db):
                        row = writer.db.execute(
                            "SELECT * FROM private_query_cards WHERE run_id=? AND attempt_id=? AND epoch=?",
                            (run, attempt, actor[1]),
                        ).fetchone()
                        if row is not None:
                            self.store._authorize(writer.control, *actor, row["project_id"])
                            writer.db.execute(
                                "UPDATE private_query_attempts SET state='revoked',delivery='unknown',result=NULL,binding=NULL WHERE run_id=? AND attempt_id=? AND state='sealed'",
                                (run, attempt),
                            )
                            fence.record(
                                writer.control, fence.identity(actor[0], run), "retired", attempt
                            )
            except Exception:
                pass
            raise unavailable() from None


def build_private_research_router(*, store, member_dependency, settings=None):
    service = PrivateResearchService(store, settings or PrivateResearchConfig())
    router = ServiceRouter(service, prefix="/api/agent", route_class=PrivateRoute)

    @router.post("/sessions/{session_id}/private-research/cards", status_code=201)
    async def issue(session_id: str, request: Request, member=Depends(member_dependency)):
        actor = await run_in_threadpool(store.authenticate, request, member, write=True)
        parameters(request, set())
        body = IssueCard.model_validate(
            await strict_body(
                request, set(IssueCard.model_fields), set(IssueCard.model_fields) - {"parent"}
            )
        )
        return await run_in_threadpool(service.issue, actor, session_id, body)

    @router.post("/private-research/cards/{call_id}/confirm", status_code=202)
    async def confirm(call_id: str, request: Request, member=Depends(member_dependency)):
        actor = await run_in_threadpool(store.authenticate, request, member, write=True)
        parameters(request, set())
        body = ConfirmCard.model_validate(
            await strict_body(request, set(ConfirmCard.model_fields), set(ConfirmCard.model_fields))
        )
        return await run_in_threadpool(service.confirm, actor, call_id, body)

    @router.get("/sessions/{session_id}/private-research/cards")
    def cards(session_id: str, request: Request, member=Depends(member_dependency)):
        parameters(request, set())
        return dict(cards=service.cards(store.authenticate(request, member), session_id))

    @router.post("/private-research/runs/{run_id}/cancel")
    async def cancel(run_id: str, request: Request, member=Depends(member_dependency)):
        actor = await run_in_threadpool(store.authenticate, request, member, write=True)
        parameters(request, set())
        await strict_body(request, set(), set())
        return await run_in_threadpool(service.cancel, actor, run_id)

    @router.get("/private-research/runs/{run_id}/attempts/{attempt_id}")
    def history(run_id: str, attempt_id: str, request: Request, member=Depends(member_dependency)):
        parameters(request, set())
        return service.history(store.authenticate(request, member), run_id, attempt_id)

    return router
