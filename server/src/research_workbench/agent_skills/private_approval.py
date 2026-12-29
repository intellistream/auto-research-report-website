"""Unregistered A1 control service. No transport, model, routes or automatic retry."""

import hashlib
import json
import secrets
from dataclasses import asdict, dataclass
from uuid import uuid4

from fastapi import HTTPException

from ..agent_storage import private_query_fence as fence
from ..site_budget import MAX_VALUE
from .private_query_host import Attempt, PrivateQueryHost, _snapshot
from .research_skill import ResearchSkillBridge, canonical_json, compute_confirmation_hash

PURPOSE = "public_research_and_one_private_comparison_v1"


def digest(value):
    return hashlib.sha256(canonical_json(value).encode()).hexdigest()


def require(ok):
    if not ok:
        raise HTTPException(409, {"code": "private_confirmation_conflict"})


@dataclass(frozen=True, slots=True)
class Policy:
    version: str
    provider: str
    model: str
    window: int
    max_cost_nusd: int
    ttl_seconds: int


@dataclass(frozen=True, slots=True, repr=False)
class Card:
    call_id: str
    request_key: str
    nonce: str
    expires_at: float
    session: str
    project: str
    manifest_id: str
    revision: int
    manifest_digest: str
    query: str
    days: int
    scope_json: str
    policy: Policy
    purpose: str
    arguments_digest: str
    confirmation_hash: str


@dataclass(frozen=True, slots=True)
class Consent:
    """Returned only by the injected trusted user-action verifier."""

    actor_digest: str
    confirmation_hash: str
    purpose: str


@dataclass(frozen=True, slots=True)
class NoStart:
    """Trusted reconciliation result, never inferred from a local status."""

    attempt: Attempt
    confirmation_hash: str
    cost_nusd: int


@dataclass(frozen=True, slots=True)
class Reservation:
    attempt: Attempt
    input_digest: str
    confirmation_hash: str
    expires_at: float
    policy: Policy


def _key(owner, call):
    return fence.PREFIX + "a1:card:" + digest([owner, call])


def _read(db, key):
    row = db.execute("SELECT value FROM wb_runtime_meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def _insert(db, key, value):
    require(
        db.execute(
            "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,?)", (key, value)
        ).rowcount
        == 1
    )


def _binding(actor, card):
    # Persist terms and digests, never login credentials, query or excerpts.
    return dict(
        card_digest=digest([actor, asdict(card)]),
        actor_digest=digest(actor),
        manifest_id=card.manifest_id,
        revision=card.revision,
        manifest_digest=card.manifest_digest,
        project=card.project,
        session=card.session,
        call_id=card.call_id,
        request_digest=digest(card.request_key),
        confirmation_hash=card.confirmation_hash,
        expires_at=card.expires_at,
        policy=asdict(card.policy),
        purpose=card.purpose,
    )


class PrivateApproval:
    """Policy and evidence verifiers belong to the trusted host, not the request."""

    def __init__(self, store, *, policy=None, verify_consent=None, verify_no_start=None):
        self.store = store
        self.host = PrivateQueryHost(store)
        self.research = store.research
        self.bridge = ResearchSkillBridge(
            store.control, store.kb, store.research, clock=store.clock, manifests=store
        )
        self.policy = policy
        self.verify_consent = verify_consent
        self.verify_no_start = verify_no_start

    def _policy(self):
        p = self.policy
        require(
            type(p) is Policy
            and p.provider == "opencode-go"
            and all(
                type(x) is str and 0 < len(x) <= 128 and x.isprintable() and x.strip() == x
                for x in (p.version, p.model)
            )
            and type(p.window) is int
            and 4096 <= p.window <= 2**31 - 1
            and type(p.max_cost_nusd) is int
            and 0 < p.max_cost_nusd <= MAX_VALUE
            and type(p.ttl_seconds) is int
            and 0 < p.ttl_seconds <= self.bridge.confirmation_ttl_seconds
            and callable(self.verify_consent)
        )
        return p

    def _live(self, w, actor, mid, session, project, *, confirmed=False):
        owner, epoch, token = actor
        require(not fence.blocked(w.control, self.store.kb.data_dir))
        row = self.store._row(w.db, mid)
        require(row["state"] == ("confirmed" if confirmed else "draft"))
        self.store._authorize(w.control, owner, epoch, token, project, write=True)
        self.store._session_project(w.db, session, project)
        m = self.store._valid(row, w.db, w.control, owner, epoch)
        require(
            m.mode == "deep_research"
            and m.sessionId == session
            and m.projectId == project
            and self.research._query(m.query, m.days) == m.query
        )
        # Never promote a public tool card, even while still pending.
        require(
            not w.db.execute(
                "SELECT 1 FROM agent_tool_calls WHERE tool_name='research_query' "
                "AND json_extract(input_json,'$.manifestId')=?",
                (mid,),
            ).fetchone()
        )
        for public in w.db.execute(
            "SELECT input_json,output_json FROM agent_tool_calls WHERE tool_name='research_query' "
            "AND json_extract(input_json,'$.projectId')=?",
            (project,),
        ):
            args, state = json.loads(public[0]), json.loads(public[1])
            require(
                not (
                    args["query"].casefold() == m.query.casefold()
                    and args["days"] == m.days
                    and state.get("status") in {"pending_confirmation", "confirming"}
                    and state.get("confirmationExpiresAt", 0) > self.store.clock()
                )
            )
        return m, digest([m.query, m.days, _snapshot(self.store, w, m)])

    def issue(self, actor, *, manifest_id, session, project, persist=None):
        policy = self._policy()
        owner, epoch, _ = actor
        with self.bridge._confirmation_lock(owner), self.host._writer(actor) as w:
            m, inp = self._live(w, actor, manifest_id, session, project)
            call = str(uuid4())
            key = "private-a1:" + secrets.token_hex(24)
            nonce = secrets.token_hex(16)
            expires = self.store.clock() + policy.ttl_seconds
            scope = canonical_json([item.model_dump(mode="json") for item in m.materials])
            args = digest(
                [
                    PURPOSE,
                    asdict(policy),
                    digest(actor),
                    session,
                    project,
                    key,
                    m.id,
                    m.revision,
                    m.digest,
                    scope,
                    inp,
                ]
            )
            confirmation = compute_confirmation_hash(
                call_id=call,
                owner_user_id=owner,
                session_id=session,
                project_id=project,
                query=m.query,
                days=m.days,
                arguments_digest=args,
                draft_version=1,
                authz_version=epoch,
                confirmation_nonce=nonce,
                confirmation_expires_at=expires,
            )
            card = Card(
                call,
                key,
                nonce,
                expires,
                session,
                project,
                m.id,
                m.revision,
                m.digest,
                m.query,
                m.days,
                scope,
                policy,
                PURPOSE,
                args,
                confirmation,
            )
            identity = _key(owner, call)
            _insert(
                w.control,
                identity,
                canonical_json(dict(state="issued", binding=_binding(actor, card), input=inp)),
            )
            _insert(w.control, self.research._private_request(owner, key), identity)
            if persist is not None:
                persist(w, card)
            return card

    def _record(self, w, actor, card):
        require(type(card) is Card and card.policy == self._policy() and card.purpose == PURPOSE)
        identity = _key(actor[0], card.call_id)
        raw = _read(w.control, identity)
        require(
            raw
            and _read(w.control, self.research._private_request(actor[0], card.request_key))
            == identity
        )
        record = json.loads(raw)
        require(
            record["binding"] == _binding(actor, card)
            and self.store.clock() < card.expires_at
            and record["state"] != "retired"
        )
        return record

    @staticmethod
    def _save(w, actor, card, record):
        w.control.execute(
            "UPDATE wb_runtime_meta SET value=? WHERE key=?",
            (canonical_json(record), _key(actor[0], card.call_id)),
        )

    def _capacity(self, w, owner, c, *, expected_run=None):
        research = self.research
        member = research._member(w.control, owner)
        require(getattr(research, "site_budget", None) is not None)
        require(
            not w.control.execute(
                "SELECT 1 FROM wb_research_keys WHERE owner_user_id=? AND operation='job' AND key_hash=?",
                (owner, research._key(c.request_key)),
            ).fetchone()
        )
        require(
            not any(
                row[0].casefold() == c.query.casefold()
                for row in w.control.execute(
                    "SELECT query FROM wb_research_jobs WHERE owner_user_id=? AND study_id=? AND days=? AND status IN ('queued','running')",
                    (owner, c.project, c.days),
                )
            )
        )
        scope = research._private_scope(owner, c.project, c.query, c.days)
        require(_read(w.control, scope) == expected_run)
        now, day = research._check_capacity(w.control, member, owner)
        return scope, now, day

    def confirm(self, actor, card, proof, *, persist=None):
        require(type(card) is Card and card.policy == self._policy() and card.purpose == PURPOSE)
        # Evidence verification occurs outside all DB transactions.
        require(
            proof is not None
            and type(proof) is not bool
            and proof not in (card.request_key, card.confirmation_hash)
        )
        decision = self.verify_consent(actor, card.confirmation_hash, proof)
        require(
            type(decision) is Consent
            and decision == Consent(digest(actor), card.confirmation_hash, PURPOSE)
        )
        owner = actor[0]
        with self.bridge._confirmation_lock(owner):
            with self.host._writer(actor) as w:
                record = self._record(w, actor, card)
                if record["state"] == "reserved":
                    result = self._checked(w, actor, card, record)
                    if persist is not None:
                        persist(w, result)
                    return result
                require(record["state"] == "issued")
                _, inp = self._live(w, actor, card.manifest_id, card.session, card.project)
                require(inp == record["input"])
                scope, _, _ = self._capacity(w, owner, card)
                record.update(state="intent", run=str(uuid4()), attempt=str(uuid4()))
                _insert(w.control, scope, record["run"])
                self._save(w, actor, card, record)
            # Only the original stack may cross this boundary. An orphaned
            # intent is frozen, even if the owner commit was the only survivor.
            if persist is None:
                return self._reserve(actor, card, record)
            return self._reserve(actor, card, record, persist=persist)

    def _reserve(self, actor, c, intent, *, persist=None):
        owner = actor[0]
        with self.host._writer(actor) as w:
            record = self._record(w, actor, c)
            require(record == intent and record["state"] == "intent")
            _, inp = self._live(w, actor, c.manifest_id, c.session, c.project)
            require(inp == record["input"])
            _, now, day = self._capacity(w, owner, c, expected_run=record["run"])
            gate = (c.manifest_id, c.manifest_digest, c.revision)
            require(not self.store._request_key_used(w.db, c.request_key))
            self.store.confirm_manifest(*gate, c.request_key, writer=w, owner=owner)
            m = self.store.verify_manifest_before_consume(*gate, writer=w, owner=owner).manifest
            ref = self.host._insert_attempt(
                w, actor, m, c.request_key, record["run"], record["attempt"]
            )
            require(ref == Attempt(record["run"], record["attempt"]))
            w.control.execute(
                "INSERT INTO wb_research_usage(job_id,owner_user_id,study_id,day,accepted_at,outcome) "
                "VALUES (?,?,?,?,?,'private_reserved')",
                (ref.run_id, owner, c.project, day, now),
            )
            record.update(state="reserved")
            self._save(w, actor, c, record)
            result = self._checked(w, actor, c, record)
            if persist is not None:
                persist(w, result)
            return result

    def _checked(self, w, actor, c, record):
        reservation, _ = self._verify_binding(w, actor, c, record, "reserved")
        return reservation

    def _verify_binding(self, w, actor, c, record, stage):
        owner = actor[0]
        require(record["state"] == stage and self.store.clock() < c.expires_at)
        expected_state = {"reserved": "approved", "running": "running", "sealed": "sealed"}[stage]
        m, inp = self._live(w, actor, c.manifest_id, c.session, c.project, confirmed=True)
        require(
            (m.digest, m.revision, m.query, m.days)
            == (c.manifest_digest, c.revision, c.query, c.days)
            and c.scope_json
            == canonical_json([item.model_dump(mode="json") for item in m.materials])
        )
        ref = Attempt(record["run"], record["attempt"])
        row = self.host._row(w.db, ref)
        require(
            tuple(row)
            == (
                m.id,
                m.revision,
                m.digest,
                c.session,
                c.project,
                actor[1],
                c.request_key,
                expected_state,
                "unknown" if record.get("admission") else "not_sent",
            )
        )
        expected = {"approval": ref.attempt_id}
        if stage != "reserved":
            expected["claimed"] = ref.attempt_id
        if record.get("admission"):
            require(stage != "reserved")
            expected["admitted"] = ref.attempt_id
        scope = self.research._private_scope(owner, c.project, c.query, c.days)
        terminal = _read(w.control, fence.completed_scope(scope, ref.run_id))
        if terminal is None:
            require(_read(w.control, scope) == ref.run_id)
        else:
            require(stage == "sealed" and terminal == ref.attempt_id)
        require(
            inp == record["input"]
            and self.host._confirmation(w.db, m) == c.request_key
            and fence.facts(w.control, fence.identity(owner, ref.run_id)) == expected
            and w.control.execute(
                "SELECT 1 FROM wb_research_usage WHERE job_id=? AND owner_user_id=? AND study_id=? "
                "AND charged=1 AND refunded=0 AND outcome=?",
                (ref.run_id, owner, c.project, "complete" if terminal else "private_reserved"),
            ).fetchone()
        )
        return Reservation(ref, inp, c.confirmation_hash, c.expires_at, c.policy), m

    def refund_unstarted(self, actor, card, proof, *, persist=None):
        require(type(card) is Card and callable(self.verify_no_start))
        require(proof is not None and type(proof) is not bool)
        evidence = self.verify_no_start(actor, card.confirmation_hash, proof)
        require(
            type(evidence) is NoStart
            and evidence.confirmation_hash == card.confirmation_hash
            and type(evidence.cost_nusd) is int
            and evidence.cost_nusd == 0
        )
        owner = actor[0]
        with self.bridge._confirmation_lock(owner), self.host._writer(actor) as w:
            record = self._record(w, actor, card)
            ref = self._checked(w, actor, card, record).attempt
            require(evidence.attempt == ref)
            w.db.execute(
                "UPDATE private_query_attempts SET state='cancelled' WHERE run_id=?", (ref.run_id,)
            )
            fence.record(w.control, fence.identity(owner, ref.run_id), "cancelled", ref.attempt_id)
            require(
                w.control.execute(
                    "UPDATE wb_research_usage SET outcome='failed',charged=0,refunded=1 "
                    "WHERE job_id=? AND outcome='private_reserved' AND charged=1 AND refunded=0",
                    (ref.run_id,),
                ).rowcount
                == 1
            )
            w.control.execute(
                "DELETE FROM wb_runtime_meta WHERE key=? AND value=?",
                (
                    self.research._private_scope(owner, card.project, card.query, card.days),
                    ref.run_id,
                ),
            )
            record.update(state="refunded")
            self._save(w, actor, card, record)
            if persist is not None:
                persist(w.control, evidence)
