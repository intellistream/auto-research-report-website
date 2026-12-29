"""Unregistered, owner-local final receipts. No public serializer or billing writes.

The host must supply a trusted local authority under the active writer. It checks
the live private grant (including login, purpose and policy) and joins independent
execution evidence and reconciled call ownership. Never build it from report,
trace, client fields, or the legacy manifest confirmation. No authority by default.
"""

import hashlib
import json
import math
import re
from dataclasses import dataclass
from uuid import UUID

from ..project_evidence.store import canonical
from ..research_contracts import MaterialReceipt, compute_manifest_digest
from .deep_materials import check_limits, digest
from .material_manifest import _initial_receipt
from .private_query_host import Attempt, PrivateUnavailable, _binding, _snapshot

_MAX_BYTES = 8 * 1024 * 1024
_NOT_SENT = {
    "model_unavailable",
    "request_not_sent",
    "not_sent_context_limit",
    "not_sent_context_unavailable",
    "deadline",
}
_FAILED = {
    "delivery_unknown",
    "provider_rejected",
    "usage_unknown",
    "deadline_after_response",
    "response_invalid",
}


@dataclass(frozen=True, slots=True, repr=False)
class Grant:
    attempt: Attempt
    manifest_id: str
    revision: int
    manifest_digest: str
    input_digest: str


@dataclass(frozen=True, slots=True, repr=False)
class PrivateCall:
    """Local projection of the verified B2 private call and its receipt.

    For pending calls the index omits actuals. A2 must independently verify
    the same-identity journal receipt before supplying its values here.
    """

    run_id: str
    attempt_id: str
    identity: str
    purpose: str
    phase: str
    tokens: int | None
    cost_nusd: int | None
    not_sent: bool | None


@dataclass(frozen=True, slots=True, repr=False)
class Evidence:
    """Attested terminal facts for the sole private phase, independent of JSON.

    request_digest covers the actual decoded {public, materials} payload.
    synthesis_digest covers the validated response findings object. Exclusions
    are ordered guard decisions. Only the credential guard can exclude a valid
    host snapshot. The identity is the unique private journal call, if any.
    """

    grant: Grant
    result_digest: str
    excluded: tuple[str, ...]
    outcome: str
    request_digest: str | None
    synthesis_digest: str | None
    identity: str | None
    fee_state: str
    # Independent transport observation, never inferred from fee or report.
    before_headers_failure: bool = False
    call: PrivateCall | None = None


@dataclass(frozen=True, slots=True, repr=False)
class Batch:
    identity: str
    fee_state: str
    evidence_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True, repr=False)
class PrivateView:
    attempt: Attempt
    receipts: tuple[MaterialReceipt, ...]
    batch: Batch | None


def _require(condition):
    if not condition:
        raise PrivateUnavailable()


def _finite(token):
    number = float(token)
    _require(math.isfinite(number))
    return number


def _receipt_binding(ref, manifest_digest, packed):
    # Legacy read_json only checks the original host binding. Keep its raw
    # result reader from releasing an A3 envelope without the grant gate.
    return "receipts-v1:" + _binding(ref, manifest_digest, packed)


def _unique(pairs):
    result = dict(pairs)
    _require(len(result) == len(pairs))
    return result


def _findings(value, selected, references):
    _require(type(value) is dict and set(value) == {"findings"})
    rows = value["findings"]
    _require(type(rows) is list and len(rows) == len(selected) > 0)
    allowed = [ref["id"] for ref in references]
    _require(len(set(allowed)) == len(allowed) and all(type(i) is str for i in allowed))
    for row, item in zip(rows, selected, strict=True):
        _require(type(row) is dict and set(row) == {"evidenceId", "analysis", "sourceIds"})
        _require(row["evidenceId"] == item["evidenceId"])
        text, ids = row["analysis"], row["sourceIds"]
        _require(type(text) is str and text.strip() and len(text) <= 1200)
        _require(type(ids) is list and len(ids) <= 12 and len(set(ids)) == len(ids))
        _require(all(re.fullmatch(r"[\w.:/-]{1,160}", i) and i in allowed for i in ids))


def _check_delivery(delivery, proof):
    # Admission is permanent even when transport failed before any headers.
    admitted = delivery == "unknown"
    _require(delivery in {"unknown", "not_sent"})
    unsent = admitted and proof.outcome == "request_not_sent"
    _require(proof.before_headers_failure is unsent)
    _require(admitted == (unsent or proof.outcome in _FAILED or proof.outcome == "consumed"))
    call = proof.call
    if call is not None or unsent:
        _require(admitted and type(call) is PrivateCall)
        _require(Attempt(call.run_id, call.attempt_id) == proof.grant.attempt)
        _require(call.identity == proof.identity and call.purpose == "private")
        if unsent:
            _require(call.not_sent is True)
            _require(type(call.tokens) is int and call.tokens == 0)
            _require(type(call.cost_nusd) is int and call.cost_nusd == 0)
            _require((call.phase, proof.fee_state) in {("settled", "void"), ("pending", "pending")})
        else:
            _require(call.not_sent is False or call.not_sent is None)
            _require(
                (call.phase, proof.fee_state)
                in {("settled", "settled"), ("pending", "pending"), ("sent_unknown", "pending")}
            )
    return admitted


def _project(raw, manifest, snapshot, delivery, proof):
    _require(type(raw) is bytes and 0 < len(raw) <= _MAX_BYTES)
    _require(hashlib.sha256(raw).hexdigest() == proof.result_digest)
    envelope = json.loads(
        raw.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_finite, parse_float=_finite
    )
    _require(type(envelope) is dict and set(envelope) == {"privateReport", "privateTrace"})
    _require(type(envelope["privateTrace"]) is list)
    report = envelope["privateReport"]
    _require(type(report) is dict)
    version = report.pop("version")
    _require(version == digest(canonical(report) + "\n"))
    _require(report["manifestDigest"] == manifest.digest and report["query"] == manifest.query)
    _require(type(report["requestedDays"]) is int and report["requestedDays"] == manifest.days)
    rows, synthesis = report["materialReceipts"], report["privateSynthesis"]
    items = snapshot["items"]
    _require(type(rows) is list and len(rows) == len(items))
    selected, excluded, projected = [], [], {}
    for row, item in zip(rows, items, strict=True):
        _require(type(row) is dict)
        for key in ("pinnedRevision", "contentDigest"):
            _require(type(row[key]) is str and row.pop(key) == item[key])
        receipt = MaterialReceipt.model_validate(row)
        _require(
            receipt.evidenceId == item["evidenceId"]
            and receipt.consumerStage == "private_synthesis"
        )
        projected[receipt.evidenceId] = receipt
        if receipt.status == "excluded":
            _require(receipt.reason == "credential_detected" and receipt.consumedDigest is None)
            excluded.append(receipt.evidenceId)
            continue
        selected.append({k: v for k, v in item.items() if k != "authorized"})
        if proof.outcome == "consumed":
            _require(receipt.status == "consumed" and receipt.reason is None)
            _require(receipt.consumedDigest == item["textDigest"])
        else:
            _require(receipt.reason == proof.outcome and receipt.consumedDigest is None)
            _require(
                (receipt.status == "failed" and receipt.reason in _FAILED)
                or (receipt.status == "not_sent" and receipt.reason in _NOT_SENT)
            )
    _require(tuple(excluded) == proof.excluded)
    _require(bool(selected) == (proof.outcome != "all_excluded"))
    admitted = _check_delivery(delivery, proof)
    if admitted:
        public = {k: report[k] for k in ("query", "abstract", "sections", "references")}
        _require(type(public["references"]) is list)
        _require(proof.request_digest == digest(canonical(dict(public=public, materials=selected))))
        _require(proof.identity is not None)
    else:
        _require(proof.request_digest is None)
    if proof.outcome == "consumed":
        _findings(synthesis, selected, public["references"])
        _require(digest(canonical(synthesis)) == proof.synthesis_digest)
    else:
        _require(synthesis is None and proof.synthesis_digest is None)
    batch = None
    if proof.identity is None:
        _require(proof.fee_state == "no_call")
    else:
        _require(selected and str(UUID(proof.identity)) == proof.identity)
        _require(proof.identity not in (proof.grant.attempt.run_id, proof.grant.attempt.attempt_id))
        attempted = admitted and not proof.before_headers_failure
        _require(proof.fee_state in ({"pending", "settled"} if attempted else {"pending", "void"}))
        batch = Batch(proof.identity, proof.fee_state, tuple(i["evidenceId"] for i in selected))
    return PrivateView(
        proof.grant.attempt,
        tuple(projected.get(r.evidenceId, r.model_copy()) for r in manifest.receipts),
        batch,
    )


def _pack(manifest, snapshot, delivery, grant, proof, raw):
    _require(type(grant) is Grant and type(proof) is Evidence and proof.grant == grant)
    ids = [m.evidenceId for m in manifest.materials]
    _require(ids == sorted(set(ids)) and manifest.mode == "deep_research")
    _require(manifest.digest == compute_manifest_digest(manifest))
    _require(1 <= manifest.days <= 365)
    _require(all(item["text"].strip() for item in snapshot["items"]))
    _require(
        manifest.receipts
        == [_initial_receipt(m.model_copy(), manifest.mode) for m in manifest.materials]
    )
    check_limits(manifest.materials)
    expected = Grant(
        grant.attempt,
        manifest.id,
        manifest.revision,
        manifest.digest,
        digest(canonical([manifest.query, manifest.days, snapshot])),
    )
    _require(type(grant.revision) is int and grant == expected)
    view = _project(raw, manifest, snapshot, delivery, proof)
    # Freeze projection and original bytes together. Reconciled fee state can
    # advance independently, never mutate the result or store a second charge.
    header = canonical(
        dict(
            version=1,
            run=grant.attempt.run_id,
            attempt=grant.attempt.attempt_id,
            manifest=grant.manifest_id,
            revision=grant.revision,
            digest=grant.manifest_digest,
            input=grant.input_digest,
            result=proof.result_digest,
            identity=proof.identity,
            receipts=[r.model_dump() for r in view.receipts],
        )
    )
    return header.encode() + b"\n" + raw, view


class PrivateReceipts:
    def __init__(self, host, *, authority=None):
        self._host = host
        self._authority = authority

    def seal(self, actor, ref, raw):
        """Single running -> sealed transition. No fallback to unverified results."""
        self._access(actor, ref, raw, write=True)

    def read(self, actor, ref):
        """Reauthorize and reconstruct under the writer on every private read."""
        return self._access(actor, ref, None, write=False)

    def _access(self, actor, ref, raw, *, write):
        try:
            _require(self._authority is not None and type(ref) is Attempt)
            _require(
                str(UUID(ref.run_id)) == ref.run_id and str(UUID(ref.attempt_id)) == ref.attempt_id
            )
            _require(ref.run_id != ref.attempt_id)
            with self._host._checked(actor, ref) as (writer, row, manifest):
                _require(row["state"] == ("running" if write else "sealed"))
                grant, proof = self._authority(writer, actor, ref)
                _require(grant.attempt == ref)
                snapshot = _snapshot(self._host.store, writer, manifest)
                keys = (ref.run_id, ref.attempt_id)
                if not write:
                    stored, binding = writer.db.execute(
                        "SELECT result,binding FROM private_query_attempts WHERE run_id=? AND attempt_id=?",
                        keys,
                    ).fetchone()
                    _require(
                        type(stored) is bytes
                        and binding == _receipt_binding(ref, manifest.digest, stored)
                    )
                    raw = stored.split(b"\n", 1)[1]
                packed, view = _pack(manifest, snapshot, row["delivery"], grant, proof, raw)
                if write:
                    changed = writer.db.execute(
                        """UPDATE private_query_attempts SET state='sealed',result=?,binding=?
                        WHERE run_id=? AND attempt_id=? AND state='running'
                        AND result IS NULL AND binding IS NULL""",
                        (packed, _receipt_binding(ref, manifest.digest, packed), *keys),
                    )
                    _require(changed.rowcount == 1)
                else:
                    _require(stored == packed)
                    return view
        except Exception:
            # Leave the transaction before discarding all parser/source details.
            pass
        else:
            return
        raise PrivateUnavailable()
