"""A2 offline control. No transport or public entry point.

The host injects independent trusted journal and phase lookups. Neither lookup
may use a report, caller fields or a model as its source of authority.
"""

import json
import re
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from uuid import UUID

from ..agent_storage import private_query_fence as fence
from ..site_budget import SiteBudget, amount
from .private_approval import Card, _insert, _read, digest
from .private_query_host import Attempt, PrivateUnavailable, _snapshot
from .private_receipts import Evidence, Grant, PrivateCall, PrivateReceipts
from .research_skill import canonical_json

ROOT = fence.PREFIX + "a2:"


def _need(ok):
    if not ok:
        raise PrivateUnavailable()


@contextmanager
def _safe():
    try:
        yield
    except Exception:
        pass
    else:
        return
    raise PrivateUnavailable() from None


@dataclass(frozen=True, slots=True, repr=False)
class Proof:
    confirmation_hash: str
    result_digest: str
    excluded: tuple[str, ...]
    outcome: str
    request_digest: str | None
    synthesis_digest: str | None
    call: dict | None
    before_headers_failure: bool = False


@dataclass(frozen=True, slots=True)
class Accounting:
    count: int
    unresolved: int
    settled_nusd: int
    bound_nusd: int
    private_identity: str | None
    private_state: str


@dataclass(frozen=True, slots=True, repr=False)
class _Session:
    actor: tuple
    card: Card
    grant: Grant


def _run_key(ref):
    return ROOT + "run:" + digest([ref.run_id, ref.attempt_id])


@dataclass(frozen=True, slots=True)
class BudgetCall:
    """Trusted host observation at reserve, independent of the B2 index."""

    attempt: Attempt
    confirmation_hash: str
    identity: str
    sequence: int
    purpose: str
    tokens: int
    cost_nusd: int


@dataclass(frozen=True, slots=True)
class BudgetReceipt:
    call: BudgetCall
    tokens: int
    cost_nusd: int
    not_sent: bool


def _dispatch(call, day, state):
    return digest([asdict(call), day, state])


def _ledger(db, ref):
    """Verify the complete station register, including its tail, before any use."""
    key = _run_key(ref)
    confirmation = _read(db, key)
    ids = json.loads(_read(db, key + ":reservations"))
    _need(confirmation and type(ids) is list and len(ids) == len(set(ids)))
    # The list, forward slots and peer index may all lose the same tail.
    # Enumerate the original UUID -> sequence records independently. The
    # ordered commitment also rejects a missing reverse record, including
    # legacy registers. Never bootstrap either proof from a replay.
    prefix = key + ":origin:"
    origins = dict(
        db.execute("SELECT key,value FROM wb_runtime_meta WHERE key GLOB ?", (prefix + "*",))
    )
    _need(origins == {prefix + uid: str(seq) for seq, uid in enumerate(ids, 1)})
    _need(_read(db, key + ":order") == digest([key, confirmation, ids]))
    _need(
        db.execute(
            "SELECT count(*) FROM wb_runtime_meta WHERE key GLOB ?", (key + ":slot:*",)
        ).fetchone()[0]
        == len(ids)
    )
    result = []
    for seq, uid in enumerate(ids, 1):
        _need(_read(db, key + ":slot:" + str(seq)) == uid)
        wallet = SiteBudget._read(db, "call:" + uid)
        _need(wallet and wallet["track"] == "research" and not wallet.get("settlement_kind"))
        call = BudgetCall(
            ref,
            confirmation,
            uid,
            seq,
            wallet["private_purpose"],
            amount(wallet["tokens"]),
            amount(wallet["cost_nusd"]),
        )
        _need(call.purpose == "public" or (call.purpose == "private" and seq == len(ids)))
        _need(_read(db, ROOT + "charge:" + uid) == digest(asdict(call)))
        marker = _read(db, ROOT + "dispatch:" + uid)
        receipt = _read(db, ROOT + "receipt:" + uid)
        if wallet["state"] == "settled":
            _need(type(wallet["private_not_sent"]) is bool)
            paid = BudgetReceipt(
                call,
                amount(wallet["actual"]["tokens"]),
                amount(wallet["actual"]["cost_nusd"]),
                wallet["private_not_sent"],
            )
            _need(receipt == digest(asdict(paid)))
            # A verified void may precede the risk transition.
            _need(
                marker == _dispatch(call, wallet["day"], "sent")
                or (paid.not_sent and marker == _dispatch(call, wallet["day"], "reserved"))
            )
        else:
            _need(wallet["state"] in ("reserved", "sent") and receipt is None)
            _need(marker == _dispatch(call, wallet["day"], wallet["state"]))
            _need("actual" not in wallet and "private_not_sent" not in wallet)
        result.append((call, wallet))
    return result


def _charges(db, ref, index):
    """Pure comparison. A peer index can never establish ownership."""
    _need((index["run_id"], index["attempt_id"]) == (ref.run_id, ref.attempt_id))
    ledger = _ledger(db, ref)
    _need(len(index["calls"]) == len(ledger))
    seen = set()
    cost = bound = tokens = unresolved = 0
    private = None
    state = "no_call"
    for seq, row in enumerate(index["calls"], 1):
        uid = row["identity"]
        _need(str(UUID(uid)) == uid and uid not in seen and uid not in (ref.run_id, ref.attempt_id))
        seen.add(uid)
        _need(type(row["sequence"]) is int and row["sequence"] == seq and private is None)
        _need(row["purpose"] in ("public", "private"))
        call, wallet = ledger[seq - 1]
        _need(uid == call.identity and row["purpose"] == call.purpose)
        for k in ("tokens", "cost_nusd"):
            _need(wallet[k] == amount(row["reserved_" + k]))
        phase = row["phase"]
        limit = amount(row["bound_nusd"])
        if phase == "settled":
            _need(wallet["state"] == "settled" and row["not_sent"] is wallet["private_not_sent"])
            for k in ("tokens", "cost_nusd"):
                _need(amount(row[k]) == amount(wallet["actual"][k]))
            _need(
                limit == row["cost_nusd"] and (not row["not_sent"] or not (limit or row["tokens"]))
            )
            tokens += row["tokens"]
            cost += limit
        else:
            _need(phase in ("sent_unknown", "pending", "preparing"))
            _need(all(row[k] is None for k in ("tokens", "cost_nusd", "not_sent")))
            _need(limit >= wallet["cost_nusd"] and wallet["state"] in ("sent", "reserved"))
            if phase == "sent_unknown":
                _need(wallet["state"] == "sent")
            unresolved += 1
        bound += limit
        if row["purpose"] == "private":
            private = row
            state = ("void" if row["not_sent"] else "settled") if phase == "settled" else "pending"
    totals = dict(
        unresolved=unresolved,
        settled_cost_nusd=cost,
        settled_tokens=tokens,
        bound_nusd=bound,
        total_cost_nusd=None if unresolved else cost,
        total_tokens=None if unresolved else tokens,
    )
    _need(all(type(index[k]) is type(v) and index[k] == v for k, v in totals.items()))
    return Accounting(
        len(seen), unresolved, cost, bound, private["identity"] if private else None, state
    ), private


class PrivateControl:
    """One object per trusted connection. Binding is an opaque local capability."""

    def __init__(
        self,
        approval,
        *,
        reconcile=None,
        attest=None,
        pending_receipt=None,
        budget_witness=None,
        witness_commit=None,
    ):
        self.approval = approval
        self.store = approval.store
        self._index = reconcile
        self._attest = attest
        self._pending_receipt = pending_receipt
        self._budget_witness = budget_witness
        self._witness_commit = witness_commit
        self._sessions = {}

    def claim(self, actor, card):
        with _safe():
            _need(type(card) is Card and callable(self._index) and callable(self._attest))
            with self.approval.host._writer(actor) as w:
                r = self.approval._record(w, actor, card)
                reservation, m = self.approval._verify_binding(w, actor, card, r, "reserved")
                ref = reservation.attempt
                _need(
                    ref.run_id != ref.attempt_id
                    and all(str(UUID(i)) == i for i in (ref.run_id, ref.attempt_id))
                )
                _need(int(card.expires_at) > self.store.clock())
                grant = Grant(ref, m.id, m.revision, m.digest, reservation.input_digest)
                snapshot = _snapshot(self.store, w, m)
                _insert(w.control, _run_key(ref), card.confirmation_hash)
                _insert(w.control, _run_key(ref) + ":reservations", "[]")
                _insert(
                    w.control,
                    _run_key(ref) + ":order",
                    digest([_run_key(ref), card.confirmation_hash, []]),
                )
                fence.record(
                    w.control, fence.identity(actor[0], ref.run_id), "claimed", ref.attempt_id
                )
                _need(
                    w.db.execute(
                        "UPDATE private_query_attempts SET state='running' WHERE run_id=? AND attempt_id=? AND state='approved' AND delivery='not_sent'",
                        (ref.run_id, ref.attempt_id),
                    ).rowcount
                    == 1
                )
                r["state"] = "running"
                self.approval._save(w, actor, card, r)
            binding = object()
            self._sessions[binding] = _Session(actor, card, grant)
            return binding, dict(
                run_id=ref.run_id,
                attempt_id=ref.attempt_id,
                confirmation_hash=card.confirmation_hash,
                policy=asdict(card.policy),
                expires_at=int(card.expires_at),
                query=m.query,
                days=m.days,
                input_digest=grant.input_digest,
                snapshot=snapshot,
            )

    def _lookup(self, binding, lookup, *args):
        # A broken duplex must not recover its prior in-memory capability.
        # No writer is active while waiting for the trusted host.
        try:
            return lookup(*args)
        except Exception:
            self.disconnect(binding)
            raise PrivateUnavailable() from None

    def _session(self, binding):
        _need(type(binding) is object)
        s = self._sessions.get(binding)
        _need(s is not None)
        return s

    @contextmanager
    def _live(self, binding, stage):
        s = self._session(binding)
        with self.approval.host._writer(s.actor) as w:
            _need(self._session(binding) is s and self.store.clock() < int(s.card.expires_at))
            r = self.approval._record(w, s.actor, s.card)
            if stage == "billing":
                stage = r["state"]
                _need(stage in ("running", "sealed"))
            res, m = self.approval._verify_binding(w, s.actor, s.card, r, stage)
            _need(s.grant == Grant(res.attempt, m.id, m.revision, m.digest, res.input_digest))
            _need(_read(w.control, _run_key(res.attempt)) == s.card.confirmation_hash)
            yield w, r, m
            _need(self._session(binding) is s and self.store.clock() < int(s.card.expires_at))

    def check(self, binding):
        try:
            with _safe(), self._live(binding, "running"):
                return True
        except PrivateUnavailable:
            self.disconnect(binding)
            raise

    def reserve(self, binding, identity):
        """Only the trusted host may supply the phase witness. No late adoption."""
        with _safe():
            s = self._session(binding)
            ref = s.grant.attempt
            self.check(binding)
            call = self._lookup(binding, self._budget_witness, ref, identity, "reserve")
            _need(
                type(call) is BudgetCall
                and call.attempt == ref
                and call.identity == identity
                and call.confirmation_hash == s.card.confirmation_hash
                and str(UUID(identity)) == identity
                and identity not in (ref.run_id, ref.attempt_id)
                and type(call.sequence) is int
                and call.sequence > 0
                and call.purpose in ("public", "private")
            )
            amount(call.tokens)
            amount(call.cost_nusd)
            with self._live(binding, "running") as (w, r, _):
                db = w.control
                ledger = _ledger(db, ref)
                if call.sequence <= len(ledger):
                    _need(ledger[call.sequence - 1][0] == call)
                    return
                _need(call.sequence == len(ledger) + 1 and "admission" not in r)
                _need(all(c.purpose == "public" for c, _ in ledger))
                _need(SiteBudget._read(db, "call:" + identity) is None)
                _need(_read(db, ROOT + "receipt:" + identity) is None)
                bound = sum(row.get("actual", row)["cost_nusd"] for _, row in ledger)
                _need(bound + call.cost_nusd <= s.card.policy.max_cost_nusd)
                wallet = self.store.research.site_budget.reserve(
                    identity, tokens=call.tokens, cost_nusd=call.cost_nusd, track="research", db=db
                )
                SiteBudget._write(
                    db, "call:" + identity, dict(wallet, private_purpose=call.purpose)
                )
                _insert(db, ROOT + "charge:" + identity, digest(asdict(call)))
                _insert(
                    db, ROOT + "dispatch:" + identity, _dispatch(call, wallet["day"], "reserved")
                )
                _insert(db, _run_key(ref) + ":slot:" + str(call.sequence), identity)
                key = _run_key(ref)
                _insert(db, key + ":origin:" + identity, str(call.sequence))
                ids = [c.identity for c, _ in ledger] + [identity]
                db.execute(
                    "UPDATE wb_runtime_meta SET value=? WHERE key=?",
                    (digest([key, call.confirmation_hash, ids]), key + ":order"),
                )
                db.execute(
                    "UPDATE wb_runtime_meta SET value=? WHERE key=?",
                    (canonical_json(ids), _run_key(ref) + ":reservations"),
                )
                if self._witness_commit is not None:
                    self._witness_commit(db, "reserve", call)

    def sent(self, binding, identity):
        """Mark one pending call at risk once. Private I/O still requires admit."""
        with _safe():
            s = self._session(binding)
            ref = s.grant.attempt
            _need(type(identity) is str and str(UUID(identity)) == identity)
            self.check(binding)
            witness = self._lookup(binding, self._budget_witness, ref, identity, "reserve")
            _need(type(witness) is BudgetCall)
            with self._live(binding, "running") as (w, r, _):
                db = w.control
                ledger = _ledger(db, ref)
                _need(ledger and "admission" not in r)
                call, row = ledger[-1]
                _need(call.identity == identity and row["state"] == "reserved")
                _need(canonical_json(asdict(witness)) == canonical_json(asdict(call)))
                _need(all(prior["state"] == "settled" for _, prior in ledger[:-1]))
                cost = sum(prior["actual"]["cost_nusd"] for _, prior in ledger[:-1])
                _need(cost + call.cost_nusd <= s.card.policy.max_cost_nusd)
                budget = self.store.research.site_budget
                summary = budget._summary(db)
                _need(not summary["blocked"])
                for unit in ("tokens", "cost_nusd"):
                    held = amount(summary["reserved"][unit])
                    _need(
                        held >= row[unit]
                        and held + amount(summary["used"][unit]) <= summary["limits"][unit]
                    )
                # The shared wallet accepts repeated sent. Narrow that to a
                # one-shot transition in this transaction, even after lost ACK.
                budget.sent(identity, track="research", db=db)
                _need(SiteBudget._read(db, "call:" + identity) == dict(row, state="sent"))
                _need(
                    db.execute(
                        "UPDATE wb_runtime_meta SET value=? WHERE key=? AND value=?",
                        (
                            _dispatch(call, row["day"], "sent"),
                            ROOT + "dispatch:" + identity,
                            _dispatch(call, row["day"], "reserved"),
                        ),
                    ).rowcount
                    == 1
                )
            return True

    def settle(self, binding, identity):
        """Persist the independent delivery classification with the actual debit."""
        with _safe():
            s = self._session(binding)
            ref = s.grant.attempt
            receipt = self._lookup(binding, self._budget_witness, ref, identity, "settle")
            _need(
                type(receipt) is BudgetReceipt
                and type(receipt.call) is BudgetCall
                and receipt.call.identity == identity
                and type(receipt.not_sent) is bool
            )
            amount(receipt.tokens)
            amount(receipt.cost_nusd)
            with self._live(binding, "billing") as (w, r, _):
                db = w.control
                ledger = _ledger(db, ref)
                call, wallet = ledger[receipt.call.sequence - 1]
                _need(canonical_json(asdict(call)) == canonical_json(asdict(receipt.call)))
                key = ROOT + "receipt:" + identity
                stamp = digest(asdict(receipt))
                if wallet["state"] == "settled":
                    _need(_read(db, key) == stamp)
                    return
                if not receipt.not_sent:
                    _need(wallet["state"] == "sent")
                if call.purpose == "private" and wallet["state"] == "sent":
                    # A missing admission cannot be repaired by a zero receipt.
                    _need(r["admission"][0] == identity)
                self.store.research.site_budget.settle(
                    identity,
                    track="research",
                    db=db,
                    tokens=receipt.tokens,
                    cost_nusd=receipt.cost_nusd,
                    not_sent=receipt.not_sent,
                )
                paid = SiteBudget._read(db, "call:" + identity)
                SiteBudget._write(
                    db, "call:" + identity, dict(paid, private_not_sent=receipt.not_sent)
                )
                _insert(db, key, stamp)
                if self._witness_commit is not None:
                    self._witness_commit(db, "settle", receipt)

    def admit(self, binding, identity, request_digest):
        with _safe():
            s = self._session(binding)
            ref = s.grant.attempt
            _need(re.fullmatch("[0-9a-f]{64}", request_digest))
            self.check(binding)
            index = self._lookup(binding, self._index, ref)
            with self._live(binding, "running") as (w, r, _):
                _need(index["status"] == "running" and "admission" not in r)
                bill, row = _charges(w.control, ref, index)
                _need(row and row["phase"] == "sent_unknown" and row["identity"] == identity)
                _need(bill.bound_nusd <= s.card.policy.max_cost_nusd)
                r["admission"] = [identity, request_digest, s.card.confirmation_hash]
                fence.record(
                    w.control, fence.identity(s.actor[0], ref.run_id), "admitted", ref.attempt_id
                )
                _need(
                    w.db.execute(
                        "UPDATE private_query_attempts SET delivery='unknown' WHERE run_id=? AND attempt_id=? AND state='running' AND delivery='not_sent'",
                        (ref.run_id, ref.attempt_id),
                    ).rowcount
                    == 1
                )
                self.approval._save(w, s.actor, s.card, r)
            return True

    def _receipts(self, binding, *, write, offered=None, finalize=False):
        s = self._session(binding)
        ref = s.grant.attempt
        # Do not request evidence for a stale login. Revalidate after all
        # external lookups too, without spanning any lookup with a writer.
        with self._live(binding, "running" if write else "sealed"):
            pass
        index = self._lookup(binding, self._index, ref)
        proof = self._lookup(binding, self._attest, ref)
        _need(
            type(proof) is Proof
            and (
                not write
                or (
                    type(offered) is Proof
                    and canonical_json(asdict(proof)) == canonical_json(asdict(offered))
                )
            )
        )
        _need(
            proof.confirmation_hash == s.card.confirmation_hash
            and type(proof.before_headers_failure) is bool
        )
        _need(index["status"] == "complete")
        pending = None
        if proof.before_headers_failure and proof.call and proof.call["phase"] == "pending":
            _need(callable(self._pending_receipt))
            pending = self._lookup(binding, self._pending_receipt, ref, proof.call["identity"])

        bill = None

        @contextmanager
        def checked(actor, attempt):
            _need(actor == s.actor and attempt == ref)
            with self._live(binding, "running" if write else "sealed") as (w, r, m):
                row = self.approval.host._row(w.db, ref)
                yield w, row, m
                if write:
                    r["state"] = "sealed"
                    self.approval._save(w, actor, s.card, r)
                # Only after A3 has stored or byte-verified the sealed result.
                # The owner commit precedes the control commit. A torn pair
                # with a running card can never enter sealed reconciliation.
                if finalize:
                    _need(bill.count and not bill.unresolved)
                if (write or finalize) and bill.count and not bill.unresolved:
                    self._complete(w.control, s)

        def authority(w, actor, attempt):
            r = self.approval._record(w, actor, s.card)
            nonlocal bill
            bill, call = _charges(w.control, attempt, index)
            _need(bill.bound_nusd <= s.card.policy.max_cost_nusd)
            expected = (
                None if not call else dict(call, run_id=ref.run_id, attempt_id=ref.attempt_id)
            )
            _need(canonical_json(proof.call) == canonical_json(expected))
            # Neither the caller nor the transport may supply a site grant,
            # journal owner or accounting classification.
            evidence = Evidence(
                s.grant,
                proof.result_digest,
                proof.excluded,
                proof.outcome,
                proof.request_digest,
                proof.synthesis_digest,
                bill.private_identity,
                bill.private_state,
            )
            if "admission" in r:
                _need(
                    call
                    and r["admission"]
                    == [call["identity"], evidence.request_digest, s.card.confirmation_hash]
                )
                if call["phase"] == "pending":
                    _need(
                        SiteBudget._read(w.control, "call:" + call["identity"])["state"] == "sent"
                    )
                verified = PrivateCall(
                    ref.run_id,
                    ref.attempt_id,
                    call["identity"],
                    call["purpose"],
                    call["phase"],
                    call["tokens"],
                    call["cost_nusd"],
                    call["not_sent"],
                )
                if proof.before_headers_failure:
                    _need(evidence.outcome == "request_not_sent")
                    if call["phase"] == "pending":
                        _need(
                            type(pending) is PrivateCall
                            and pending == replace(verified, tokens=0, cost_nusd=0, not_sent=True)
                        )
                        verified = pending
                if evidence.outcome == "consumed":
                    _need(call["phase"] in ("pending", "settled"))
                return s.grant, replace(
                    evidence, call=verified, before_headers_failure=proof.before_headers_failure
                )
            else:
                _need(not proof.before_headers_failure and evidence.request_digest is None)
            return s.grant, evidence

        class ScopedHost:
            store = self.store
            _checked = staticmethod(checked)

        return PrivateReceipts(ScopedHost(), authority=authority)

    def _complete(self, db, session):
        card, owner, ref = session.card, session.actor[0], session.grant.attempt
        scope = self.store.research._private_scope(owner, card.project, card.query, card.days)
        marker = fence.completed_scope(scope, ref.run_id)
        if _read(db, marker) == ref.attempt_id:
            return  # _verify_binding already verified the matching completed debit.
        _need(
            db.execute(
                "UPDATE wb_research_usage SET outcome='complete' WHERE job_id=? "
                "AND owner_user_id=? AND study_id=? AND charged=1 AND refunded=0 "
                "AND outcome='private_reserved'",
                (ref.run_id, owner, card.project),
            ).rowcount
            == 1
        )
        # Move the active guard to a permanent receipt. Never release the
        # request key, approval, claim, admission, or billing identities.
        _need(
            db.execute(
                "UPDATE wb_runtime_meta SET key=?,value=? WHERE key=? AND value=?",
                (marker, ref.attempt_id, scope, ref.run_id),
            ).rowcount
            == 1
        )
        if self._witness_commit is not None:
            self._witness_commit(db, "complete", ref)

    def finalize_sealed(self, actor, card):
        """Recheck a legacy seal with its original live credentials. No result or handle."""
        with _safe():
            with self.approval.host._writer(actor) as w:
                record = self.approval._record(w, actor, card)
                res, m = self.approval._verify_binding(w, actor, card, record, "sealed")
                grant = Grant(res.attempt, m.id, m.revision, m.digest, res.input_digest)
            # Keep validation isolated from every connection, including stale handles.
            verifier = PrivateControl(self.approval, reconcile=self._index, attest=self._attest)
            local = object()
            verifier._sessions[local] = _Session(actor, card, grant)
            try:
                verifier._receipts(local, write=False, finalize=True).read(actor, res.attempt)
            finally:
                verifier.disconnect(local)

    def seal(self, binding, raw, proof):
        with _safe():
            s = self._session(binding)
            self._receipts(binding, write=True, offered=proof).seal(s.actor, s.grant.attempt, raw)

    def read(self, actor, binding):
        with _safe():
            s = self._session(binding)
            _need(actor == s.actor)
            return self._receipts(binding, write=False).read(actor, s.grant.attempt)

    def read_history(self, actor, ref, *, card, witness):
        """Reauthorize durable bytes with today's actor; create no live session.

        The original login, expiry and one-use execution capability are never
        recovered. Only the current source snapshot and complete host witnesses
        can authorize this read, including after a process restart.
        """
        from urllib.parse import urlsplit

        from .private_receipts import _pack, _receipt_binding

        with _safe(), self.approval.host._writer(actor) as writer:
            _need(
                type(ref) is Attempt and not fence.blocked(writer.control, self.store.kb.data_dir)
            )
            row = writer.db.execute(
                "SELECT * FROM private_query_attempts WHERE run_id=? AND attempt_id=?",
                (ref.run_id, ref.attempt_id),
            ).fetchone()
            _need(row is not None and row["state"] == "sealed" and row["epoch"] == actor[1])
            _need(
                (
                    row["manifest_id"],
                    row["revision"],
                    row["digest"],
                    row["session_id"],
                    row["project_id"],
                    row["confirmation_key"],
                )
                == (
                    card.manifest_id,
                    card.revision,
                    card.manifest_digest,
                    card.session,
                    card.project,
                    card.request_key,
                )
            )
            self.store._authorize(writer.control, *actor, card.project)
            self.store._session_project(writer.db, card.session, card.project)
            manifest_row = self.store._row(writer.db, card.manifest_id)
            manifest = self.store._valid(
                manifest_row, writer.db, writer.control, actor[0], actor[1]
            )
            _need(
                manifest_row["state"] == "confirmed"
                and self.approval.host._confirmation(writer.db, manifest) == card.request_key
            )
            _need(
                fence.permits(
                    fence.facts(writer.control, fence.identity(actor[0], ref.run_id)),
                    ref.attempt_id,
                    "sealed",
                    row["delivery"],
                )
            )
            packed = row["result"]
            _need(
                type(packed) is bytes
                and row["binding"] == _receipt_binding(ref, manifest.digest, packed)
            )
            _, raw = packed.split(b"\n", 1)
            complete, sealed = witness.terminal(writer.control)
            _need(sealed)
            proof = witness.proof(ref, raw, writer.control)
            bill, call = _charges(writer.control, ref, complete["index"])
            _need(not bill.unresolved and bill.bound_nusd <= card.policy.max_cost_nusd)
            _need(
                proof.call
                == (dict(call, run_id=ref.run_id, attempt_id=ref.attempt_id) if call else None)
            )
            snapshot = _snapshot(self.store, writer, manifest)
            grant = Grant(
                ref,
                manifest.id,
                manifest.revision,
                manifest.digest,
                digest([manifest.query, manifest.days, snapshot]),
            )
            evidence = Evidence(
                grant,
                proof.result_digest,
                proof.excluded,
                proof.outcome,
                proof.request_digest,
                proof.synthesis_digest,
                bill.private_identity,
                bill.private_state,
                before_headers_failure=proof.before_headers_failure,
                call=PrivateCall(
                    ref.run_id,
                    ref.attempt_id,
                    call["identity"],
                    call["purpose"],
                    call["phase"],
                    call["tokens"],
                    call["cost_nusd"],
                    call["not_sent"],
                )
                if call
                else None,
            )
            rebuilt, view = _pack(manifest, snapshot, row["delivery"], grant, evidence, raw)
            _need(rebuilt == packed and grant.input_digest == witness.input)
            report = json.loads(raw)["privateReport"]
            synthesis = report["privateSynthesis"]
            findings = (
                []
                if synthesis is None
                else [
                    {
                        "evidenceId": r["evidenceId"],
                        "analysis": r["analysis"],
                        "sourceIds": r["sourceIds"],
                    }
                    for r in synthesis["findings"]
                ]
            )
            references = []
            for source in report["references"]:
                url = source.get("url")
                if type(url) is not str:
                    continue
                parsed = urlsplit(url)
                if (
                    parsed.scheme != "https"
                    or not parsed.hostname
                    or parsed.username
                    or parsed.password
                ):
                    continue
                references.append(
                    {
                        "id": source["id"],
                        "title": str(source.get("title", source["id"]))[:500],
                        "url": url,
                    }
                )
            return dict(
                status="sealed",
                receipts=[r.model_dump(mode="json") for r in view.receipts],
                findings=findings,
                sources=references,
                feeStatus="settled",
                costNusd=bill.settled_nusd,
            )

    def disconnect(self, binding):
        # Dropping this capability is final. The durable claim cannot be reopened.
        _need(type(binding) is object)
        self._sessions.pop(binding, None)

    def cancel(self, actor, binding):
        with _safe():
            s = self._session(binding)
            _need(actor == s.actor)
            self.disconnect(binding)
            self.approval.host.cancel(actor, s.grant.attempt)

    def account(self, ref):
        """Internal reconciliation only. Never load the owner's KB or evidence."""
        with _safe():
            _need(type(ref) is Attempt)
            with self.store.control.connection() as db:
                _need(_read(db, _run_key(ref)))
            index = self._index(ref)
            with self.store.control.transaction() as db:
                _need(_read(db, _run_key(ref)))
                return _charges(db, ref, index)[0]
