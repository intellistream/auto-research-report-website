"""Host-owned observations at the real provider transport, before model adoption.

The runner cannot supply observation fields or install an observer. Only the
private channel host constructs this boundary around its dedicated transport.
No excerpts, locators, responses or credentials enter the facts connection.
"""

import hashlib
import html
import json

import httpx

from .private_budget import reconcile
from .private_wire import decode, require
from .site_budget import RESERVATION_NUSD_PER_TOKEN, _source


def digest(value):
    return hashlib.sha256(
        json.dumps(
            value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
        ).encode()
    ).hexdigest()


class HostBoundary:
    def __init__(self, transport, facts, *, key):
        self.transport, self.facts, self.key = transport, facts, key
        self.current = None
        self.calls = []
        self.serial = 0

    def bind(self, claim, journal):
        from sage_vllm_daily.topics import private_materials
        from sage_vllm_daily.topics.github_search_policy import KnownSecretGuard

        require(not hasattr(self, "claim"))
        self.claim, self.journal = claim, journal
        self.selected, self.excluded = [], []
        self.texts = [item["text"] for item in claim.snapshot["items"]]
        guard, remaining = KnownSecretGuard([self.key]), 24000
        for item in private_materials.snapshot(claim.snapshot).items:
            reason = private_materials._exclusion(item, guard, remaining)
            require(reason in (None, "credential_detected"))
            if reason:
                self.excluded.append(item.evidenceId)
            else:
                self.selected.append(item.model_dump(exclude={"authorized"}))
                remaining -= len(item.text.encode())

    def event(self, phase, **values):
        self.serial += 1
        b = self.claim.binding
        value = dict(
            run=b.run_id,
            attempt=b.attempt_id,
            confirmation=b.confirmation_hash,
            input=b.input_digest,
            policy=b.policy.version,
            commit=self.serial,
            phase=phase,
            **values,
        )
        require(self.facts.call("observe", value) is True)

    def prepare(self, request, purpose):
        require(self.current is None or self.current.get("response") is not None)
        raw = request.read()
        value = decode(raw)
        require(purpose in ("public", "private"))
        row = dict(
            request=request,
            wire=hashlib.sha256(raw).hexdigest(),
            purpose=purpose,
            length=len(raw),
            output=value["max_tokens"],
            model=value["model"],
            response=None,
        )
        if purpose == "public":
            require(all(text not in json.dumps(value, ensure_ascii=False) for text in self.texts))
        else:
            require(not any(c["purpose"] == "private" for c in self.calls))
            text = value["messages"][1]["content"]
            payload = decode(html.unescape("\n".join(text.split("\n")[1:-1])).encode())
            require(
                set(payload) == {"public", "materials"} and payload["materials"] == self.selected
            )
            require(
                payload["public"]["query"] == self.claim.query
                and not value.get("tools")
                and value["stream"] is False
            )
            row.update(
                request_digest=digest(payload),
                sources={r["id"] for r in payload["public"]["references"]},
            )
        self.current = row

    def created(self, identity, sequence, tokens, cost_nusd):
        row = self.current
        require(row is not None and "identity" not in row and sequence == len(self.calls) + 1)
        require(
            tokens == row["length"] + 1024 + row["output"]
            and cost_nusd == tokens * RESERVATION_NUSD_PER_TOKEN[row["model"]]
        )
        row.update(
            identity=identity,
            sequence=sequence,
            reserved_tokens=tokens,
            reserved_cost_nusd=cost_nusd,
        )
        self.calls.append(row)
        self.event(
            "reserve",
            identity=identity,
            sequence=sequence,
            purpose=row["purpose"],
            wire=row["wire"],
            request=row.get("request_digest"),
            tokens=tokens,
            cost_nusd=cost_nusd,
        )

    def transmit(self, request):
        row = self.current
        require(
            row
            and row["request"] is request
            and row["wire"] == hashlib.sha256(request.read()).hexdigest()
        )
        self.event("transmit", identity=row["identity"], sequence=row["sequence"])

    def response(self, response, data):
        row = self.current
        value = dict(
            tokens=None, cost_nusd=None, not_sent=False, outcome="provider_rejected", synthesis=None
        )
        if response.status_code == 200:
            tokens, cost, source = _source(data)
            value.update(tokens=tokens, cost_nusd=cost, source=source, outcome="response_invalid")
            if row["purpose"] == "private":
                from sage_vllm_daily.agents.harness import _valid_usage
                from sage_vllm_daily.topics.private_materials import _Analysis

                try:
                    envelope = decode(data)
                    require(_valid_usage(envelope["usage"]))
                    (choice,) = envelope["choices"]
                    require(choice["finish_reason"] == "stop")
                    parsed = decode(choice["message"]["content"].encode())
                    analysis = _Analysis.model_validate(parsed)
                    require(
                        [r.evidenceId for r in analysis.findings]
                        == [r["evidenceId"] for r in self.selected]
                    )
                    require(
                        all(
                            len(r.sourceIds) == len(set(r.sourceIds))
                            and set(r.sourceIds) <= row["sources"]
                            for r in analysis.findings
                        )
                    )
                    value.update(outcome="consumed", synthesis=digest(analysis.model_dump()))
                except Exception:
                    pass
        row["response"] = value
        self.event(
            "response",
            identity=row["identity"],
            sequence=row["sequence"],
            **value,
            response=hashlib.sha256(data).hexdigest(),
        )

    def not_sent(self):
        row = self.current
        row["response"] = dict(
            tokens=0, cost_nusd=0, not_sent=True, outcome="request_not_sent", synthesis=None
        )
        self.event(
            "not_sent", identity=row["identity"], sequence=row["sequence"], **row["response"]
        )

    def finish(self, raw):
        b = self.claim.binding
        index = reconcile(self.journal.store, b.run_id, b.attempt_id)
        require(index["status"] == "complete" and len(index["calls"]) == len(self.calls))
        require([r["identity"] for r in index["calls"]] == [r["identity"] for r in self.calls])
        private = [r for r in self.calls if r["purpose"] == "private"]
        require(len(private) <= 1)
        report = decode(raw)["privateReport"]
        require(report["manifestDigest"] == b.manifest_digest)
        if private:
            row = private[0]
            observed = row["response"]
            require(observed is not None)
            outcome, request_digest, synthesis_digest = (
                observed["outcome"],
                row["request_digest"],
                observed["synthesis"],
            )
            require(
                digest(report["privateSynthesis"]) == synthesis_digest
                if synthesis_digest
                else report["privateSynthesis"] is None
            )
            call = dict(
                next(c for c in index["calls"] if c["identity"] == row["identity"]),
                run_id=b.run_id,
                attempt_id=b.attempt_id,
            )
        else:
            require(not self.selected)
            outcome, request_digest, synthesis_digest, call = "all_excluded", None, None, None
        expected = {r["evidenceId"]: outcome for r in self.selected}
        expected.update(dict.fromkeys(self.excluded, "credential_detected"))
        require(len(report["materialReceipts"]) == len(expected))
        for receipt in report["materialReceipts"]:
            require(expected.pop(receipt["evidenceId"]) == (receipt["reason"] or receipt["status"]))
        require(not expected)
        self.event(
            "complete",
            index=index,
            result=hashlib.sha256(raw).hexdigest(),
            excluded_digest=digest(self.excluded),
            outcome=outcome,
            request=request_digest,
            synthesis=synthesis_digest,
            call=call,
        )


class WitnessTransport(httpx.BaseTransport):
    def __init__(self, boundary):
        self.boundary = boundary

    def handle_request(self, request):
        host = self.boundary
        host.transmit(request)
        started = False
        previous = request.extensions.get("trace")

        def trace(name, info):
            nonlocal started
            if ".send_request_" in name or ".receive_response_" in name:
                started = True
            if previous is not None:
                previous(name, info)

        request.extensions["trace"] = trace
        try:
            response = host.transport.handle_request(request)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
            if not started:
                host.not_sent()
            raise
        finally:
            request.extensions["trace"] = previous
        try:
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                require(len(data) <= 2 * 1024 * 1024)
            host.response(response, bytes(data))
            return httpx.Response(
                response.status_code,
                content=bytes(data),
                headers={
                    k: v
                    for k, v in response.headers.items()
                    if k.lower() not in {"content-length", "content-encoding", "transfer-encoding"}
                },
            )
        finally:
            response.close()

    def close(self):
        self.boundary.transport.close()
