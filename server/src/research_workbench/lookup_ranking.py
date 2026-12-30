"""Explainable, single-experiment matching over a sealed public index."""

from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .lookup_evidence import MAX_VALUE, NUM_FIELDS, SCHEMA, project_entry

Tag = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$")]
Count = Annotated[int, Field(ge=0, le=MAX_VALUE)]
Span = Annotated[list[Count | None], Field(min_length=2, max_length=2)]
Positive = Annotated[int, Field(ge=1, le=65536)]


class Conditions(BaseModel):
    """Only public descriptors. Omit unknowns. Bounds are inclusive, null is open."""

    model_config = ConfigDict(extra="forbid", strict=True)
    backend: Tag | None = None
    device: Tag | None = None
    cards: Positive | None = None
    model: Tag | None = None
    architecture: Tag | None = None
    precision: Tag | None = None
    tp: Positive | None = None
    pp: Positive | None = None
    ep: Positive | None = None
    input_tokens: Count | Span | None = None
    output_tokens: Count | Span | None = None
    concurrency: Positive | Span | None = None
    pattern: Tag | None = None
    objective: Tag | None = None
    statistic: Tag | None = None
    mechanism: Tag | None = None
    engine: Tag | None = None
    baseline: Tag | None = None

    @model_validator(mode="after")
    def check(self):
        fields = self.model_dump(exclude_none=True)
        if not fields:
            raise ValueError("conditions must contain at least one known field")
        for key, value in fields.items():
            if isinstance(value, list):
                lo, hi = value
                if (lo is None and hi is None) or (lo is not None and hi is not None and lo > hi):
                    raise ValueError("invalid closed interval")
                if key == "concurrency" and (
                    0 in value or any(x is not None and x > 65536 for x in value)
                ):
                    raise ValueError("invalid concurrency")
        return self

    def normalized(self):
        result = self.model_dump(exclude_none=True)
        for key, value in result.items():
            if isinstance(value, str):
                value = value.lower()
                if key == "model":
                    value = value.replace("_", "").replace("-", "")
                result[key] = value
        return result


def evidence(entry, identity, visible):
    paragraphs = []
    for i in range(len(entry.roles) if entry.roles else max(visible, default=-1) + 1):
        if entry.roles:
            role = entry.roles[i]
            if i in entry.setup_indices:
                role = "experiment_setup"
        else:
            # Legacy prose has no role witness. Never treat the background as a benchmark.
            role = entry.legacy_roles[i] if i < len(entry.legacy_roles) else None
        paragraphs.append((role, visible.get(i, "")))
    return project_entry(entry.work, identity, paragraphs)["groups"]


def bounds(value):
    if isinstance(value, list):
        lo, hi = value
        return (0 if lo is None else lo, MAX_VALUE if hi is None else hi)
    return value, value


def compare(field, condition, wanted):
    if field not in NUM_FIELDS:
        return "matched" if wanted == condition else "different"
    a, b = bounds(condition)
    c, d = bounds(wanted)
    if a <= c and d <= b:
        return "matched"
    if a > d or b < c:
        return "different"
    return "partial"


_IDENTITY = {"device", "model"}
_WORKLOAD = {"pattern", "input_tokens", "output_tokens", "concurrency"}
_CONTEXT = _WORKLOAD | {"backend", "architecture", "mechanism", "objective"}


def _proximity(marks, wanted, title_hits):
    """Prefer evidence about the target over incidental reporting conventions."""
    hit = set(marks["matched"])
    different = set(marks["different"])
    overlap = set(marks["partial"])
    identity = len(hit & _IDENTITY)
    context = len(hit & _CONTEXT)
    workload_overlap = len(overlap & _WORKLOAD)
    # A statistic alone is not evidence for the same optimization problem.
    # A different measured setting can still inform a transfer.
    if marks["conflict"]:
        tier = 0
    elif hit == wanted.keys():
        tier = 4
    elif identity:
        tier = 3
    elif context or workload_overlap or title_hits:
        tier = 2
    else:
        tier = 1
    return (
        tier,
        identity,
        context,
        workload_overlap,
        title_hits,
        -len(different & (_IDENTITY | _CONTEXT)),
        len(hit - {"statistic"}) - len(different),
        -len(marks["ambiguous"]),
        "statistic" in hit,
    )


def assessment(groups, wanted, version, pointer, *, title_hits=0):
    # An explicit prerequisite applies to the work. Measurements stay in a single group.
    required = {}
    for g in groups:
        if g["kind"] == "required":
            for name, rows in g["facts"].items():
                if name in wanted:
                    required.setdefault(name, []).extend((g, v) for v in rows)

    def evaluate(experiment):
        details = {}
        for name, want in wanted.items():
            claims = required.get(name, [])
            if not claims and experiment:
                claims = [(experiment, v) for v in experiment["facts"].get(name, [])]
            if not claims:
                continue
            g, fact = claims[0]
            ambiguous = any(other["value"] != fact["value"] for _, other in claims)
            verdict = "ambiguous" if ambiguous else compare(name, fact["value"], want)
            if verdict == "different" and g["kind"] == "required":
                verdict = "conflict"
            details[name] = {
                "status": verdict,
                "basis": g["kind"],
                "value": fact["value"],
                "paragraph": g["paragraph"],
                "start": fact["start"],
                "end": fact["end"],
            }
        marks = {
            status: sorted(k for k, v in details.items() if v["status"] == status)
            for status in ("matched", "different", "partial", "conflict", "ambiguous")
        }
        unknown = sorted(wanted.keys() - details.keys())
        hard = bool(marks["conflict"])
        soft = len(marks["different"])
        hits = len(marks["matched"])
        maybe = len(marks["partial"])
        if hard:
            grade = "conflict"
        elif soft:
            grade = "transfer"
        elif hits and not (maybe or marks["ambiguous"]):
            grade = "review"
        else:
            grade = "unknown"
        score = _proximity(marks, wanted, title_hits)
        return score, dict(
            schema=SCHEMA,
            grade=grade,
            **marks,
            unknown=unknown,
            group=experiment["id"] if experiment else None,
            version=version,
            pointer=pointer,
            fields=details,
        )

    experiments = [g for g in groups if g["kind"] == "measured"]
    # A sentence about throughput alone must not hide a measured device
    # mismatch when the question is about the device.
    relevant = wanted.keys() - required.keys()
    experiments = [g for g in experiments if relevant.intersection(g["facts"])]
    if not experiments:
        experiments = [
            g for g in groups if g["kind"] == "mechanism" and relevant.intersection(g["facts"])
        ]
    return max((evaluate(g) for g in experiments or [None]), key=lambda row: row[0])
