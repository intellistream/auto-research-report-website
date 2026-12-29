"""Content-free, append-only host observations, committed with the site wallet.

Only the separately authenticated facts connection can stage observations.
Normal budget callbacks, reports, runner proofs and final ledgers cannot create
or repair them. Missing/conflicting events permanently deny release.
"""

import hashlib
import json
import re
from uuid import UUID

from ..agent_storage import private_query_fence as fence
from .private_approval import digest
from .private_control import BudgetCall, BudgetReceipt, Proof
from .private_wire import require
from .research_skill import canonical_json

PREFIX = fence.WITNESS_PREFIX
FIELDS = {
    "reserve": {"identity", "sequence", "purpose", "wire", "request", "tokens", "cost_nusd"},
    "transmit": {"identity", "sequence"},
    "response": {
        "identity",
        "sequence",
        "tokens",
        "cost_nusd",
        "not_sent",
        "outcome",
        "synthesis",
        "response",
        "source",
    },
    "not_sent": {"identity", "sequence", "tokens", "cost_nusd", "not_sent", "outcome", "synthesis"},
    "complete": {"index", "result", "excluded_digest", "outcome", "request", "synthesis", "call"},
}


def key(owner, ref):
    return PREFIX + digest([owner, ref.run_id, ref.attempt_id])


class PrivateWitness:
    def __init__(self, store, actor, card, ref, input_digest):
        self.store, self.actor, self.card, self.ref = store, actor, card, ref
        self.input = input_digest
        self.root = key(actor[0], ref)
        self.pending = None
        self.raw = None

    def events(self, db, *, pending=False):
        head_row = db.execute(
            "SELECT value FROM wb_runtime_meta WHERE key=?", (self.root,)
        ).fetchone()
        rows = list(
            db.execute(
                "SELECT key,value FROM wb_runtime_meta WHERE key GLOB ? ORDER BY key",
                (self.root + ":event:*",),
            )
        )
        if head_row is None:
            require(not rows)
            events, chain = [], "0" * 64
        else:
            head = json.loads(head_row[0])
            require(head["count"] == len(rows) and head["binding"] == self.binding())
            events, chain = [], "0" * 64
            for number, (name, encoded) in enumerate(rows, 1):
                require(name == self.root + ":event:" + f"{number:08d}")
                item = json.loads(encoded)
                require(item["commit"] == number)
                chain = digest([chain, item])
                events.append(item)
            require(chain == head["chain"])
        if pending and self.pending is not None:
            require(self.pending["commit"] == len(events) + 1)
            events.append(self.pending)
        return events, chain

    def binding(self):
        return digest(
            [
                self.actor[0],
                self.ref.run_id,
                self.ref.attempt_id,
                self.card.confirmation_hash,
                self.input,
                self.card.policy.version,
            ]
        )

    def commit(self, db, event):
        events, chain = self.events(db)
        require(event["commit"] == len(events) + 1)
        db.execute(
            "INSERT INTO wb_runtime_meta(key,value) VALUES(?,?)",
            (self.root + ":event:" + f"{event['commit']:08d}", canonical_json(event)),
        )
        head = canonical_json(
            dict(count=len(events) + 1, chain=digest([chain, event]), binding=self.binding())
        )
        db.execute(
            "INSERT INTO wb_runtime_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (self.root, head),
        )

    def atomic(self, db, stage, value):
        if stage == "complete":
            events, _ = self.events(db)
            require(events and events[-1]["phase"] == "complete")
            event = dict(events[-1])
            event = {k: event[k] for k in ("run", "attempt", "confirmation", "input", "policy")}
            event.update(commit=len(events) + 1, phase="sealed")
            self.commit(db, event)
        else:
            require(self.pending is not None)
            require(
                self.pending["phase"]
                == ("reserve" if stage == "reserve" else self.pending["phase"])
            )
            self.commit(db, self.pending)

    def lookup(self, ref, identity, stage):
        require(ref == self.ref)
        with self.store.control.connection() as db:
            events, _ = self.events(db, pending=True)
        reserves = [e for e in events if e["phase"] == "reserve" and e["identity"] == identity]
        require(len(reserves) == 1)
        event = reserves[0]
        call = BudgetCall(
            ref,
            self.card.confirmation_hash,
            identity,
            event["sequence"],
            event["purpose"],
            event["tokens"],
            event["cost_nusd"],
        )
        if stage == "reserve":
            return call
        responses = [
            e
            for e in events
            if e["phase"] in {"response", "not_sent"} and e["identity"] == identity
        ]
        require(len(responses) == 1)
        result = responses[0]
        require(type(result["tokens"]) is int and type(result["cost_nusd"]) is int)
        return BudgetReceipt(call, result["tokens"], result["cost_nusd"], result["not_sent"])

    def observe(self, event, control, binding):
        require(type(event) is dict and event.get("phase") in FIELDS)
        phase = event["phase"]
        fields = FIELDS[phase]
        # A rejected provider can have no measurable usage/source.
        if phase == "response" and event.get("cost_nusd") is None:
            fields = fields - {"source"}
        require(
            set(event)
            == {"run", "attempt", "confirmation", "input", "policy", "commit", "phase"} | fields
        )
        require(
            (event["run"], event["attempt"], event["confirmation"], event["input"], event["policy"])
            == (
                self.ref.run_id,
                self.ref.attempt_id,
                self.card.confirmation_hash,
                self.input,
                self.card.policy.version,
            )
        )
        require(self.pending is None and len(canonical_json(event).encode()) <= 128 * 1024)
        with self.store.control.connection() as db:
            history, _ = self.events(db)
        require(
            type(event["commit"]) is int
            and event["commit"] == len(history) + 1
            and not any(e["phase"] in {"complete", "sealed"} for e in history)
        )
        if "identity" in event:
            require(
                str(UUID(event["identity"])) == event["identity"] and type(event["sequence"]) is int
            )
        reserves = [e for e in history if e["phase"] == "reserve"]
        if phase == "reserve":
            require(
                event["sequence"] == len(reserves) + 1 and event["purpose"] in {"public", "private"}
            )
            require(not any(e["purpose"] == "private" for e in reserves))
            require(
                event["identity"]
                not in {self.ref.run_id, self.ref.attempt_id, *(e["identity"] for e in reserves)}
            )
            require(
                all(
                    type(event[k]) is int and 0 < event[k] <= 10**15
                    for k in ("tokens", "cost_nusd")
                )
            )
        elif phase != "complete":
            require(
                reserves
                and (event["identity"], event["sequence"])
                == (reserves[-1]["identity"], reserves[-1]["sequence"])
            )
            require(
                not any(
                    e["phase"] == phase and e.get("identity") == event["identity"] for e in history
                )
            )
            if phase in {"response", "not_sent"}:
                require(
                    any(
                        e["phase"] == "transmit" and e["identity"] == event["identity"]
                        for e in history
                    )
                )
                require(
                    not any(
                        e["phase"] in {"response", "not_sent"}
                        and e.get("identity") == event["identity"]
                        for e in history
                    )
                )
                if phase == "not_sent":
                    require(
                        event["tokens"] == event["cost_nusd"] == 0
                        and event["not_sent"] is True
                        and event["outcome"] == "request_not_sent"
                    )
                elif event["cost_nusd"] is not None:
                    self.verify_price(event)
        else:
            index = event["index"]
            require(
                index["status"] == "complete"
                and (index["run_id"], index["attempt_id"]) == (self.ref.run_id, self.ref.attempt_id)
            )
            require([c["identity"] for c in index["calls"]] == [e["identity"] for e in reserves])
            for row in index["calls"]:
                receipt = self.lookup(self.ref, row["identity"], "settle")
                require(
                    row["phase"] == "settled"
                    and (row["tokens"], row["cost_nusd"], row["not_sent"])
                    == (receipt.tokens, receipt.cost_nusd, receipt.not_sent)
                )
            private = [
                e
                for e in history
                if e["phase"] in {"response", "not_sent"}
                and e["identity"] in {r["identity"] for r in reserves if r["purpose"] == "private"}
            ]
            require(len(private) <= 1)
            if private:
                require(
                    event["outcome"] == private[0]["outcome"]
                    and event["synthesis"] == private[0]["synthesis"]
                )
                require(
                    event["call"]
                    == dict(
                        index["calls"][-1], run_id=self.ref.run_id, attempt_id=self.ref.attempt_id
                    )
                )
                require(event["request"] == reserves[-1]["request"])
            else:
                require(
                    event["outcome"] == "all_excluded"
                    and event["call"] is event["request"] is event["synthesis"] is None
                )
        self.pending = event
        try:
            if phase == "reserve":
                control.reserve(binding, event["identity"])
            elif phase in {"response", "not_sent"} and event["cost_nusd"] is not None:
                control.settle(binding, event["identity"])
            else:
                with control._live(binding, "running") as (writer, _, _):
                    self.commit(writer.control, event)
        finally:
            self.pending = None
        return True

    @staticmethod
    def verify_price(event):
        from decimal import Decimal

        source = event["source"]
        require(
            set(source)
            == {"parser", "prompt_tokens", "completion_tokens", "billing_source", "list_cost_token"}
        )
        require(
            source["parser"] == "strict-json-nusd-v1"
            and source["billing_source"] in {"go", "go-plus", "go-teams"}
        )
        inp, out = source["prompt_tokens"], source["completion_tokens"]
        require(type(inp) is int and type(out) is int and min(inp, out) >= 0)
        token = source["list_cost_token"]
        require(type(token) is str and len(token) <= 8192)
        raw = json.loads(token, parse_float=Decimal)
        if type(raw) is str:
            require(re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?", raw))
            raw = Decimal(raw)
        require(type(raw) in (int, Decimal))
        price = Decimal(raw)
        require(price.is_finite() and price >= 0)
        if price.is_zero():
            cost = 0
        else:
            _, digits, exponent = price.as_tuple()
            split = len(digits) + exponent + 9
            require(1 <= split <= 16 and not any(digits[split:]))
            cost = 0
            for digit in digits[:split]:
                cost = cost * 10 + digit
            cost *= 10 ** max(0, split - len(digits))
            require(cost <= 10**15)
        require(
            (event["tokens"], event["cost_nusd"], event["not_sent"])
            == (inp + out, int(cost), False)
        )

    def terminal(self, db):
        events, _ = self.events(db)
        complete = [e for e in events if e["phase"] == "complete"]
        require(len(complete) == 1)
        return complete[0], events[-1]["phase"] == "sealed"

    def proof(self, ref, raw=None, db=None):
        require(ref == self.ref)
        if db is None:
            with self.store.control.connection() as connection:
                return self.proof(ref, raw, connection)
        event, _ = self.terminal(db)
        raw = self.raw if raw is None else raw
        require(type(raw) is bytes and hashlib.sha256(raw).hexdigest() == event["result"])
        report = json.loads(raw)["privateReport"]
        excluded = tuple(
            r["evidenceId"] for r in report["materialReceipts"] if r["status"] == "excluded"
        )
        require(digest(list(excluded)) == event["excluded_digest"])
        return Proof(
            self.card.confirmation_hash,
            event["result"],
            excluded,
            event["outcome"],
            event["request"],
            event["synthesis"],
            event["call"],
            event["outcome"] == "request_not_sent",
        )
