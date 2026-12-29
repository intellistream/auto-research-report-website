"""Two layers: immutable scoped directory, then bounded per-call packets."""

import json
import os
import re
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import replace
from itertools import zip_longest
from math import ceil
from types import SimpleNamespace

from ..project_evidence.resolver import fail
from ..retrieval.tree_builder import estimate_tokens
from .claim_checks import verified_fact
from .nature_skill_prompts import (
    FINAL_DRAFT_STAGES,
    REPORT_CONTRACT_VERSION,
    build_prompt,
    clip_utf8,
    coverage_input,
    span_input,
)
from .output_verification import compact_pages
from .paper_index import VERSION, digest, evidence_groups, evidence_topics, index, table_parts
from .reader_text import readable_markdown
from .workflow_specs import WORKFLOWS, output_cap, workflow


def enabled():
    return os.getenv("WORKBENCH_RESEARCH_V2") == "1"


def scope(base, ranges):
    return digest([base, ranges, VERSION]) if ranges is not None else base


def metadata(store, db, manifest):
    return json.loads(store._row(db, manifest.id)["body_json"]).get("_preview", {})


def order(spans, query, skill=None):
    paper = skill == "paper_reading"
    terms = set(re.findall(r"[\w.-]+|[%×]", query.lower()))
    for group in (
        "latency delay 延迟",
        "throughput capacity 吞吐",
        "ablation 消融",
        "baseline 对照",
    ):
        if terms.intersection(group.split()):
            terms.update(group.split())
    groups = {}
    for sid, s in spans.items():
        if s["text"] and s["kind"] != "axis":
            groups.setdefault(s["sourceKey"], []).append(sid)
    core_pattern = (
        r"abstract|introduction|background|motivation|problem|method|design|implementation|"
        r"algorithm|experiment|evaluation|result|limitation|conclusion|摘要|背景|问题|动机|"
        r"方法|设计|实现|算法|实验|评估|结果|局限|结论"
        if paper
        else r"abstract|method|experiment|evaluation|result|limitation|appendix|摘要|方法|实验|评估|结果|局限|附录"
    )
    deep_pattern = (
        r"method|design|implementation|algorithm|experiment|evaluation|result|"
        r"方法|设计|实现|算法|实验|评估|结果"
    )
    motivation_pattern = r"intro|background|motivation|problem|abstract|摘要|背景|问题|动机|挑战"

    def rank(ids):
        core, deep, anchors, targets, motivation, other = {}, [], [], [], [], []
        refs = set()
        for i in ids:
            s = spans[i]
            path = " ".join(s["sectionPath"]).lower()
            text = s["text"].lower()
            if s["kind"] != "heading" and re.search(core_pattern, path):
                core.setdefault(path, i)
                if (
                    paper
                    and s["kind"] == "body"
                    and len(s["sectionPath"]) >= 2
                    and re.search(deep_pattern, path)
                ):
                    deep.append(i)
            if paper and s["kind"] == "body" and re.search(motivation_pattern, path):
                motivation.append(i)
            if s["kind"] in ("caption", "table", "table_header"):
                anchors.append(i)
                refs.update(re.findall(r"(?:fig(?:ure)?\.?|table|图|表)\s*\d+", text))
            elif any(t in text or t in path for t in terms) or re.search(
                r"however|contrary|except|ablation|反例|相反|消融", text
            ):
                targets.append(i)
                refs.update(re.findall(r"(?:fig(?:ure)?\.?|table|图|表)\s*\d+", text))
            else:
                other.append(i)
        links = [i for i in other if any(r in spans[i]["text"].lower() for r in refs)]
        # Measurements and ablations get a turn before background diagrams;
        # otherwise early mechanism captions can exhaust a long paper's window.
        anchors.sort(
            key=lambda i: not bool(
                re.search(
                    r"evaluation|experiment|result|ablation|评估|实验|结果|消融",
                    " ".join(spans[i]["sectionPath"]),
                    re.I,
                )
            )
        )
        if not paper:
            return list(dict.fromkeys([*core.values(), *anchors, *targets, *links, *other]))
        # Semantic quotas are shared across every method subpath. Reserve a
        # representative of each high-value category before any deep methods.
        categories = [[] for _ in range(6)]
        methods = []
        for i in ids:
            span = spans[i]
            path = " ".join(span["sectionPath"]).lower()
            text = span["text"].lower()
            if span["kind"] == "heading":
                continue
            if re.search(r"abstract|摘要", path):
                categories[0].append(i)
            if re.search(r"intro|background|motivation|problem|背景|动机|问题|挑战", path):
                categories[1].append(i)
            if any(term in text or term in path for term in terms):
                categories[2].append(i)
            if span["kind"] in ("caption", "table", "table_header"):
                categories[3].append(i)
            if re.search(
                r"however|contrary|except|ablation|counterevidence|反例|相反|反证|消融", text
            ):
                categories[4].append(i)
            if re.search(r"limitation|局限|限制", path):
                categories[5].append(i)
            if re.search(deep_pattern, path):
                methods.append(i)
        reserved = [group[0] for group in categories if group]
        # Up to four opening paragraphs can be useful for short papers.
        opening = [*categories[0][:2], *categories[1][:4]]
        return list(
            dict.fromkeys(
                [
                    *reserved,
                    *opening,
                    *anchors,
                    *targets,
                    *methods[:6],
                    *links,
                    *other,
                    *ids,
                ]
            )
        )

    return [i for row in zip_longest(*(rank(ids) for ids in groups.values())) for i in row if i]


def size(obj):
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode())


# Ten input packets leave room for ~30 pages of dense two-column text.
MAX_EXTRA = 9
REQUEST_BYTES = 128 * 1024
FRAME_BYTES = 1024
FRAME_TOKENS = 1024
_SELECTED_ROUTE = ContextVar("nature_selected_route", default=None)


@contextmanager
def selected_route_context(stage, selected):
    token = _SELECTED_ROUTE.set((stage.runId, stage.stage.stageKey, stage.attempt, selected))
    try:
        yield
    finally:
        _SELECTED_ROUTE.reset(token)


def selected_route_identity(lease, spec, attempt):
    binding = _SELECTED_ROUTE.get()
    if binding is None:
        return None
    if binding[:3] != (lease.run_id, spec.stageKey, attempt):
        raise fail(409, "model_route_conflict")
    return binding[3]


def configured_outputs(environment):
    """Read an explicit configuration snapshot, never a second environment."""
    cap = int(environment.get("NATURE_SKILL_MAX_OUTPUT_TOKENS", "16384"))
    if not 64 <= cap <= 16384:
        raise ValueError("invalid Nature token cap")
    result = {}
    for specs in WORKFLOWS.values():
        for spec in specs:
            value = int(
                environment.get(
                    f"NATURE_SKILL_{spec.stageKey.upper()}_MAX_OUTPUT_TOKENS",
                    spec.max_output_tokens,
                )
            )
            if not 64 <= value <= 16384:
                raise ValueError("invalid stage output budget")
            result[spec.stageKey] = min(cap, value)
    return result


def configured_stages(store, skill, version):
    limits = getattr(store, "nature_skill_output_tokens", None)
    if limits is None or version != "research-v2":
        return workflow(skill, version)
    if skill not in WORKFLOWS:
        raise ValueError("unsupported_workflow")
    return tuple(replace(s, max_output_tokens=dict(limits)[s.stageKey]) for s in WORKFLOWS[skill])


def final_draft_route(config, model, *, outputs=None):
    """Non-secret identity for the one reviewed same-stage Go profile.

    Keep the existing conservative 128K/128KiB/16K envelope (not the
    provider's larger advertised window). Actual cost remains the Go receipt's
    list_cost; this version identifies that existing metering contract.
    """
    if model == "":
        return None
    from ..agent_runtime.answer_llm import ZDR_BASE_URLS, ZDR_MODELS

    if (
        model != "kimi-k2.5"
        or model not in ZDR_MODELS
        or config is None
        or config.base_url not in ZDR_BASE_URLS
        or not config.strict_zdr
        or not config.include_usage
    ):
        raise ValueError("invalid Nature final draft route")
    limits = configured_outputs(os.environ) if outputs is None else dict(outputs)
    outputs = {key: limits[key] for key in sorted(FINAL_DRAFT_STAGES)}
    if min(128000, config.context_window_tokens) <= max(outputs.values()) + FRAME_TOKENS:
        raise ValueError("invalid Nature final draft window")
    return dict(
        version="nature-final-draft-go-v1",
        provider="opencode",
        model=model,
        canonical="moonshotai/kimi-k2.5",
        priceVersion="opencode-go-list-cost-v1",
        baseUrl=config.base_url,
        strictZdr=True,
        window=min(128000, config.context_window_tokens),
        requestBytes=min(REQUEST_BYTES, config.max_request_bytes),
        maxOutputTokens=16384,
        outputs=outputs,
        reasoningEffort=config.reasoning_effort,
    )


def current_final_draft_route(store, *, config=None):
    return final_draft_route(
        config if config is not None else getattr(store, "packet_config", None),
        getattr(store, "final_draft_model", ""),
        outputs=getattr(store, "nature_skill_output_tokens", None),
    )


ROUTE_FIELDS = frozenset(
    {"finalDraftRouteSchemaVersion", "finalDraftRoute", "finalDraftRouteDigest"}
)
ROUTE_KEYS = frozenset(
    {
        "version",
        "provider",
        "model",
        "canonical",
        "priceVersion",
        "baseUrl",
        "strictZdr",
        "window",
        "requestBytes",
        "maxOutputTokens",
        "outputs",
        "reasoningEffort",
    }
)


def route_record(route):
    return dict(
        finalDraftRouteSchemaVersion=1,
        finalDraftRoute=route,
        finalDraftRouteDigest=digest([1, route]),
    )


def validate_route_record(plan, *, paper=False):
    """Validate raw JSON types before Python equality can coerce numbers."""

    def require(condition):
        if not condition:
            raise fail(409, "model_route_conflict")

    present = ROUTE_FIELDS.intersection(plan)
    require(
        not any(
            type(k) is str and k.startswith("finalDraftRoute") and k not in ROUTE_FIELDS
            for k in plan
        )
    )
    if not present:
        return None
    require(present == ROUTE_FIELDS)
    require(
        type(plan["finalDraftRouteSchemaVersion"]) is int
        and plan["finalDraftRouteSchemaVersion"] == 1
    )
    route = plan["finalDraftRoute"]
    if route is not None:
        require(type(route) is dict and set(route) == ROUTE_KEYS)
        for key in ("version", "provider", "model", "canonical", "priceVersion", "baseUrl"):
            require(type(route[key]) is str)
        require(type(route["strictZdr"]) is bool and route["strictZdr"] is True)
        for key, lo, hi in (
            ("window", 1025, 128000),
            ("requestBytes", 64, REQUEST_BYTES),
            ("maxOutputTokens", 64, 16384),
        ):
            require(type(route[key]) is int and lo <= route[key] <= hi)
        require(route["reasoningEffort"] is None or type(route["reasoningEffort"]) is str)
        outputs = route["outputs"]
        require(type(outputs) is dict and set(outputs) == FINAL_DRAFT_STAGES)
        require(
            all(type(v) is int and 64 <= v <= route["maxOutputTokens"] for v in outputs.values())
        )
        from ..agent_runtime.answer_llm import ZDR_BASE_URLS

        require(
            (
                route["version"],
                route["provider"],
                route["model"],
                route["canonical"],
                route["priceVersion"],
            )
            == (
                "nature-final-draft-go-v1",
                "opencode",
                "kimi-k2.5",
                "moonshotai/kimi-k2.5",
                "opencode-go-list-cost-v1",
            )
        )
        require(route["baseUrl"] in ZDR_BASE_URLS)
        require(route["reasoningEffort"] in {None, "none", "low", "medium", "high"})
        require(route["window"] > max(outputs.values()) + FRAME_TOKENS)
    require(type(plan["finalDraftRouteDigest"]) is str)
    require(plan["finalDraftRouteDigest"] == digest([1, route]))
    if "requestBytes" in plan:
        require(type(plan["requestBytes"]) is int)
    if paper and (route is not None or "requestBytes" in plan):
        require(
            type(plan.get("requestBytes")) is int and 64 <= plan["requestBytes"] <= REQUEST_BYTES
        )
        if route:
            require(plan["requestBytes"] == route["requestBytes"])
            require(type(plan.get("window")) is int and plan["window"] >= route["window"])
            require(type(plan.get("output")) is dict)
            require(all(type(v) is int and 64 <= v <= 16384 for v in plan["output"].values()))
            require(
                all(
                    plan["output"][k] == route["outputs"][k]
                    for k in FINAL_DRAFT_STAGES.intersection(plan["output"])
                )
            )
    return route


def route_identity(plan, *, paper=False):
    validate_route_record(plan, paper=paper)
    return (
        digest({key: plan[key] for key in ROUTE_FIELDS})
        if ROUTE_FIELDS.intersection(plan)
        else None
    )


def recheck_final_draft_route(store, plan, *, config=None, turn=False, paper=False):
    validate_route_record(plan, paper=paper)
    if not ROUTE_FIELDS.intersection(plan) or turn:
        return None
    try:
        current = current_final_draft_route(store, config=config)
    except (ValueError, AttributeError):
        raise fail(409, "model_route_conflict") from None
    if plan["finalDraftRoute"] != current:
        raise fail(409, "model_route_conflict")
    return current


def stage_final_draft_route(store, plan, spec, *, config=None):
    route = recheck_final_draft_route(store, plan, config=config, turn=bool(spec.turn), paper=True)
    if (
        not route
        or "requestBytes" not in plan
        or spec.turn
        or spec.stageKey not in FINAL_DRAFT_STAGES
    ):
        return None
    if spec.max_output_tokens != route["outputs"][spec.stageKey]:
        raise fail(409, "model_route_conflict")
    return route


def checked_turn(store, db, row, cp, manifest, spec=None):
    """Only a complete child task with its own persisted question is local."""
    info = cp.get("turn")
    if "turn" in cp and info is None:
        raise fail(409, "model_route_conflict")
    if spec is not None and bool(spec.turn) != (info is not None):
        raise fail(409, "model_route_conflict")
    if info is None:
        return False
    from ..research_contracts import ResearchReference, ResearchTurnInput

    try:
        if type(info) is not dict or set(info) != {"intent", "kind", "ref", "spanIds", "digest"}:
            raise ValueError
        ref = ResearchReference.model_validate(info["ref"])
        if info["intent"] not in {"ask", "challenge", "revise", "append_ablation"}:
            raise ValueError
        if info["kind"] not in {
            s.requiredOutputKind for group in WORKFLOWS.values() for s in group
        }:
            raise ValueError
        if (
            type(info["spanIds"]) is not list
            or not info["spanIds"]
            or any(
                type(s) is not str or not re.fullmatch(r"[0-9a-f]{16}", s) for s in info["spanIds"]
            )
        ):
            raise ValueError
        if type(info["digest"]) is not str or not re.fullmatch(r"[0-9a-f]{64}", info["digest"]):
            raise ValueError
        edge = [ref.runId, ref.artifactId, ref.revision]
        parents = cp.get("parents")
        if (
            type(parents) is not list
            or len(parents) != 1
            or type(parents[0]) is not list
            or len(parents[0]) != 3
            or [type(v) for v in parents[0]] != [str, str, int]
        ):
            raise ValueError
        if row["run_id"] == ref.runId or cp.get("parents") != [edge]:
            raise ValueError
        edges = db.execute(
            "SELECT parent_run,parent_artifact,parent_revision FROM research_parent WHERE child_run=?",
            (row["run_id"],),
        ).fetchall()
        if [list(e) for e in edges] != [edge]:
            raise ValueError
        question = db.execute(
            "SELECT body_json FROM research_stage_record WHERE run_id=? AND part=-4",
            (row["run_id"],),
        ).fetchone()
        if not question or digest(question[0]) != info["digest"]:
            raise ValueError
        request = ResearchTurnInput.model_validate(
            dict(
                ref=info["ref"],
                intent=info["intent"],
                query=json.loads(question[0])["query"],
                expectedRevision=ref.revision,
                requestKey=row["request_key"],
                judgmentRefs=getattr(manifest, "judgmentRefs", []),
                expectedDigest=manifest.digest if getattr(manifest, "judgmentRefs", []) else None,
            )
        )
        if cp.get("requestDigest") != digest([row["session_id"], request.fingerprint_payload()]):
            raise ValueError
        if spec is not None and (
            spec.turn != info["intent"] or spec.requiredOutputKind != info["kind"]
        ):
            raise ValueError
        skill = row.get("skill_key") if type(row) is dict else row["skill_key"]
        expected_stage = WORKFLOWS[skill][-1].stageKey
        if spec is not None and spec.stageKey != expected_stage:
            raise ValueError
        if cp.get("nextStage") not in {None, expected_stage}:
            raise ValueError
    except (ValueError, TypeError, KeyError, AttributeError):
        raise fail(409, "model_route_conflict") from None
    return True


CONFIRMATION_STAGE = "__nature_confirmation_v1__"
MAX_CONFIRMATION_PARENTS = 32


def confirmation_snapshot(plan, *, required=False):
    """A new routing envelope must retain both confirmation fields."""
    snapshot = plan.get("previewSnapshot")
    if required or "previewSnapshot" in plan or "previewSnapshotVersion" in plan:
        if (
            type(plan.get("previewSnapshotVersion")) is not int
            or plan["previewSnapshotVersion"] != 1
            or type(snapshot) is not str
            or not re.fullmatch(r"[0-9a-f]{64}", snapshot)
        ):
            raise fail(409, "model_route_conflict")
    return snapshot


def save_confirmation_binding(db, run_id, plan, readable_until):
    """Bind the run in private manifest metadata without adding derived rows.

    This cross-checks local checkpoint/preview drift; it is not a defense against
    an attacker who can rewrite the whole database, including this record.
    """
    if not ROUTE_FIELDS.intersection(plan):
        return
    snapshot = confirmation_snapshot(plan, required=True)
    binding = dict(
        version=1, snapshot=snapshot, route=route_identity(plan, paper=True), scope=plan["scope"]
    )
    row = db.execute(
        "SELECT m.manifest_id,m.body_json FROM agent_material_manifests m "
        "JOIN agent_skill_runs r ON r.manifest_id=m.manifest_id WHERE r.run_id=?",
        (run_id,),
    ).fetchone()
    if row is None:
        raise fail(409, "model_route_conflict")
    body = json.loads(row["body_json"])
    preview = body.get("_preview")
    if type(preview) is not dict or type(preview.get("confirmedRuns", {})) is not dict:
        raise fail(409, "model_route_conflict")
    saved = preview.setdefault("confirmedRuns", {})
    if run_id in saved and digest(saved[run_id]) != digest(binding):
        raise fail(409, "model_route_conflict")
    saved[run_id] = binding
    db.execute(
        "UPDATE agent_material_manifests SET body_json=? WHERE manifest_id=?",
        (json.dumps(body, sort_keys=True, separators=(",", ":")), row["manifest_id"]),
    )


def erase_confirmation_binding(db, row):
    """Only erase this run's private binding, including repeated revocations."""
    manifest = db.execute(
        "SELECT body_json FROM agent_material_manifests WHERE manifest_id=?",
        (row["manifest_id"],),
    ).fetchone()
    if manifest is None:
        return
    body = json.loads(manifest[0])
    if type(body) is not dict:
        return
    preview = body.get("_preview")
    if type(preview) is not dict:
        return
    saved = preview.get("confirmedRuns")
    if type(saved) is not dict or row["run_id"] not in saved:
        return
    del saved[row["run_id"]]
    if not saved:
        del preview["confirmedRuns"]
    db.execute(
        "UPDATE agent_material_manifests SET body_json=? WHERE manifest_id=?",
        (json.dumps(body, sort_keys=True, separators=(",", ":")), row["manifest_id"]),
    )


def confirmation_root(store, db, row, cp, manifest, *, spec=None):
    """Follow only verified local-task edges to the original confirmed run."""
    from fastapi import HTTPException

    from .paper_dossier import require_final

    visited = set()
    paper = cp["paper"]
    for depth in range(MAX_CONFIRMATION_PARENTS + 1):
        if row["run_id"] in visited:
            raise fail(409, "model_route_conflict")
        visited.add(row["run_id"])
        local = checked_turn(store, db, row, cp, manifest, spec)
        validate_route_record(cp["paper"], paper=True)
        if cp["paper"].get("scope") != manifest.digest or digest(cp["paper"]) != digest(paper):
            raise fail(409, "model_route_conflict")
        if not local:
            expected = digest(
                dict(
                    skillKey=row["skill_key"],
                    workflowVersion=row["workflow_version"],
                    manifestId=row["manifest_id"],
                    sessionId=row["session_id"],
                )
            )
            if cp.get("requestDigest") != expected:
                raise fail(409, "model_route_conflict")
            return row
        if row["manifest_id"] != manifest.id or row["study_id"] != manifest.projectId:
            raise fail(409, "model_route_conflict")
        if depth == MAX_CONFIRMATION_PARENTS:
            raise fail(409, "model_route_conflict")
        ref = cp["turn"]["ref"]
        parent = db.execute(
            "SELECT * FROM agent_skill_runs WHERE run_id=?", (ref["runId"],)
        ).fetchone()
        if (
            parent is None
            or parent["state"] != "completed"
            or any(
                parent[key] != row[key]
                for key in (
                    "session_id",
                    "study_id",
                    "manifest_id",
                    "skill_key",
                    "workflow_version",
                )
            )
        ):
            raise fail(409, "model_route_conflict")
        if parent["workflow_version"] != "research-v2" or parent["study_id"] != manifest.projectId:
            raise fail(409, "model_route_conflict")
        try:
            require_final(db, ref["runId"], ref["artifactId"], ref["revision"])
        except HTTPException:
            raise fail(409, "model_route_conflict") from None
        if not db.execute(
            "SELECT 1 FROM research_dossier d JOIN agent_skill_artifacts a "
            "ON a.run_id=d.run_id AND a.artifact_id=d.id AND a.revision=d.revision "
            "WHERE d.run_id=? AND d.id=? AND d.revision=? AND d.project_id=? "
            "AND d.readable_until>? AND a.readable_until>?",
            (
                ref["runId"],
                ref["artifactId"],
                ref["revision"],
                manifest.projectId,
                store.clock(),
                store.clock(),
            ),
        ).fetchone():
            raise fail(409, "model_route_conflict")
        try:
            parent_cp = json.loads(parent["checkpoint_json"])
            if type(parent_cp) is not dict or type(parent_cp.get("paper")) is not dict:
                raise ValueError
        except (ValueError, TypeError):
            raise fail(409, "model_route_conflict") from None
        row, cp, spec = parent, parent_cp, None
    raise fail(409, "model_route_conflict")


def checkpoint_route(store, db, row, manifest, *, config=None, spec=None):
    cp = json.loads(row["checkpoint_json"])
    plan = cp["paper"]
    turn = checked_turn(store, db, row, cp, manifest, spec)
    route = recheck_final_draft_route(store, plan, config=config, turn=turn, paper=True)
    identity = "local-turn-v1" if turn else route_identity(plan, paper=True)
    if manifest is not None and callable(getattr(store, "_row", None)):
        from .library_preview import verify_snapshot

        preview = metadata(store, db, manifest)
        root = confirmation_root(store, db, row, cp, manifest, spec=spec) if turn else row
        saved = preview.get("confirmedRuns", {})
        if type(saved) is not dict:
            raise fail(409, "model_route_conflict")
        stored = saved.get(root["run_id"])
        required = bool(
            ROUTE_FIELDS.intersection(plan)
            or ROUTE_FIELDS.intersection(preview)
            or "confirmedRuns" in preview
        )
        witness = confirmation_snapshot(plan, required=required)
        if required and stored is None:
            raise fail(409, "model_route_conflict")
        if stored is not None:
            try:
                binding = stored
                if (
                    type(binding) is not dict
                    or set(binding) != {"version", "snapshot", "route", "scope"}
                    or type(binding["version"]) is not int
                    or binding["version"] != 1
                    or binding["snapshot"] != witness
                    or binding["route"] != route_identity(plan, paper=True)
                    or binding["scope"] != manifest.digest
                ):
                    raise ValueError
            except (ValueError, TypeError, KeyError):
                raise fail(409, "model_route_conflict") from None
        verify_snapshot(
            store,
            db,
            manifest,
            preview,
            expected=witness,
            required=required,
        )
        recheck_final_draft_route(store, preview, config=config, turn=turn)
        if route_identity(plan, paper=True) != route_identity(preview):
            raise fail(409, "model_route_conflict")
    return route, identity


def token_bound(text):
    """Conservative estimate for dense JSON, random IDs and multilingual text."""
    return max(ceil(estimate_tokens(text) * 1.25), ceil(len(text) / 2))


def content_tokens(text):
    # Byte fallback applies only to model-visible text, never HTTP escaping.
    return max(token_bound(text), len(text.encode()))


def message_tokens(messages):
    return FRAME_TOKENS + sum(content_tokens(m["content"]) for m in messages)


def context_fits(messages, output, window):
    return message_tokens(messages) + output <= window


def encoded_span(span):
    return json.dumps(span_input(span), ensure_ascii=False, separators=(",", ":"))


def span_cost(span):
    """Reserve at least the frozen transport profile, without exposing its IDs."""
    projected = span_input(span)
    previous = {k: v for k, v in projected.items() if k != "displayName"}
    if "sourceKey" in span:
        previous["sourceKey"] = span["sourceKey"]
    versions = [
        json.dumps(s, ensure_ascii=False, separators=(",", ":")) for s in (projected, previous)
    ]
    return max(size(s) + 2 for s in versions), max(content_tokens(s) + 1 for s in versions)


def named_spans(db, manifest, spans):
    """Add live reader labels to copies, never to the frozen physical index."""
    names = {}
    for n, material in enumerate((m for m in manifest.materials if m.selected), 1):
        name = f"材料 {n}"
        if material.sourceKey.startswith("local_file:"):
            row = db.execute(
                "SELECT f.filename FROM local_files f JOIN local_file_versions v ON f.file_id=v.file_id "
                "WHERE f.file_id=? AND v.parse_version=? AND f.deleted_at IS NULL",
                (material.sourceKey[11:], material.pinnedRevision),
            ).fetchone()
            if row and row[0]:
                name = row[0]
        names[material.evidenceId] = name
    return {
        sid: span | {"displayName": names.get(span["evidenceId"], "材料")}
        for sid, span in spans.items()
    }


def input_cost(excerpts):
    # All skills start with one input pass. Leave room for the system prompt,
    # directory, overlap and prior claims before costing the terminal syntheses.
    wire = tokens = 0
    for span in excerpts:
        if span["text"] and span["kind"] != "axis":
            span_wire, span_tokens = span_cost(span)
            wire += span_wire
            tokens += span_tokens
    return wire, tokens


def planning_cost(db, manifest, spans):
    """Preview and confirmation reserve the same live display-name projection."""
    return input_cost(named_spans(db, manifest, spans).values())


def packet_budget_error(reason):
    error = fail(422, "packet_budget_exhausted")
    error.detail["reason"] = reason
    return error


def require_packet_room(stage, window, request_bytes):
    """Reject oversized input before admission; keep output and frame frozen."""
    messages = build_prompt(stage).messages
    reserve = 512 + (512 if stage.stage.order > 1 else 0)
    if (
        message_tokens(messages) + stage.stage.max_output_tokens + reserve > window
        or size(messages) + FRAME_BYTES + reserve > request_bytes
    ):
        empty_query = SimpleNamespace(
            **(
                vars(stage)
                if hasattr(stage, "__dict__")
                else {
                    "stage": stage.stage,
                    "workflowVersion": stage.workflowVersion,
                    "skillKey": stage.skillKey,
                    "materials": stage.materials,
                    "completedArtifacts": stage.completedArtifacts,
                }
            )
        )
        empty_query.query = ""
        baseline = build_prompt(empty_query).messages
        reason = (
            "packet_output_too_large"
            if (
                message_tokens(baseline) + stage.stage.max_output_tokens + reserve > window
                or size(baseline) + FRAME_BYTES + reserve > request_bytes
            )
            else "packet_query_too_long"
        )
        raise packet_budget_error(reason)


def extra_reads(cost, query, window, request_bytes, output):
    wire, tokens = cost
    question = json.dumps(query, ensure_ascii=False)
    wire_capacity = max(1, request_bytes - size(question) - 16000)
    token_capacity = max(1, window - output - content_tokens(question) - 16000)
    count = max(
        ceil(wire / wire_capacity),
        ceil(tokens / token_capacity),
    )
    return min(MAX_EXTRA, max(0, count - 1))


def packet(run, stage, chunk, plan, items):
    pages = {}
    for s in items:
        pages.setdefault(s["sourceKey"], set()).add(s["page"])
    return dict(
        run=run,
        stage=stage,
        chunk=chunk,
        planHash=plan,
        spanIds=[s["sid"] for s in items],
        injectedPagesBySource={k: sorted(v - {None}) for k, v in pages.items()},
        digest=digest(items),
    )


def coverage(spans, sent, cited=(), verified=()):
    readable = {i for i, s in spans.items() if s["text"] and s["kind"] != "axis"}

    def pages(ids):
        return sorted({spans[i]["page"] for i in ids if spans[i]["page"]})

    return dict(
        scanned=pages(spans),
        sent=pages(set(sent) & readable),
        cited=pages(set(cited) & set(sent) & readable),
        verified=pages(set(verified) & readable),
        directoryOnly=sorted(set(pages(spans)) - set(pages(set(sent) & readable))),
        readableBlocks=len(readable),
        sentBlocks=len(readable & set(sent)),
        full=bool(readable) and readable <= set(sent),
    )


def fully_read(s):
    """Also downgrade persisted snapshots produced before the visual gate."""
    return bool(
        s["full"]
        and s["readableBlocks"]
        and s["sentBlocks"] == s["readableBlocks"]
        and not any(
            s[k]
            for k in ("unparsed", "untrusted", "locatorOnly", "restricted", "visualPendingPages")
        )
    )


def summary(s):
    label = "全文已读" if fully_read(s) else "仅核对文字层"
    return (
        f"程序扫描 {len(s['scanned'])} 页 · 实际已读 {len(s['sent'])} 页（{s['sentBlocks']}/{s['readableBlocks']} 块）"
        f" · 模型引用 {len(s['cited'])} 页 · 人工复核 {len(s['verified'])} 页 · {label}"
        f" · 视觉待核页 {','.join(map(str, s['visualPendingPages']))[:180] or '无'}"
    )


def schedule(stages, extra, *, legacy=False):
    if type(extra) is not int or not 0 <= extra <= (2 if legacy else MAX_EXTRA):
        raise fail(409, "invalid_packet_plan")
    split = -1 if legacy else 1
    return [
        *stages[:split],
        *(replace(stages[0], stageKey=f"{stages[0].stageKey}_read_{n + 1}") for n in range(extra)),
        *stages[split:],
    ]


def question(db, run, cp, default):
    if "turn" not in cp:
        return default
    record = db.execute(
        "SELECT body_json FROM research_stage_record WHERE run_id=? AND part=-4", (run,)
    ).fetchone()
    if not record or digest(record[0]) != cp["turn"]["digest"]:
        raise fail(409, "source_unavailable")
    return record[0]


def frozen_spec(spec, plan, *, limits=None):
    """Respect the frozen budget and current cap without rewriting the plan."""
    tokens = plan["output"].get(spec.stageKey.split("_read_")[0])
    if type(tokens) is not int or not 64 <= tokens <= 16384:
        raise fail(409, "invalid_packet_plan")
    # Retain the live output safety cap. Explicit configuration uses its own
    # snapshot instead of consulting another process-wide environment.
    cap = dict(limits)[spec.stageKey.split("_read_")[0]] if limits is not None else output_cap()
    return replace(spec, max_output_tokens=min(tokens, cap))


def _cost(items):
    return sum(span_cost(s)[0] for s in items)


def _packet_directory(base, groups, items, fragments, gaps, limit):
    """Bound scan metadata; selected fragments and complete locators come first."""
    selected = {s["sid"] for s in items}
    sources = {s["sourceKey"] for s in items}
    memberships = groups
    figures = []
    for entry in base.get("figuresAndTables", []):
        key = (entry["sourceKey"], entry["page"], entry["label"])
        complete = (
            memberships[key] <= selected if key in memberships else entry.get("complete", False)
        )
        figures.append(entry | dict(complete=complete))
    complete = [e for e in figures if e["complete"]]
    scopes = base.get("scannedPagesBySource", {})
    result = dict(
        scannedPagesBySource={},
        figuresAndTables=complete,
        sections=[],
        sourceGaps=[],
        tableFragments=fragments,
        rule=base.get("rule", ""),
        directoryTruncated=False,
        omittedFigures=len(figures) - len(complete),
        omittedSections=len(base.get("sections", [])),
        omittedGaps=len(gaps),
        scannedSourceCount=len(scopes),
    )

    def fits():
        result["directoryTruncated"] = bool(
            result["omittedFigures"]
            or result["omittedSections"]
            or result["omittedGaps"]
            or len(result["scannedPagesBySource"]) < len(scopes)
        )
        names = {s["sourceKey"]: s["displayName"] for s in items if s.get("displayName")}
        return (
            max(
                size(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
                for data in (result, coverage_input(result, names))
            )
            <= limit
        )

    if not fits():
        return None
    # Never let thousands of directory pages crowd out actual evidence rows.
    for source in sorted(scopes, key=lambda s: (s not in sources, s)):
        result["scannedPagesBySource"][source] = scopes[source]
        if not fits():
            del result["scannedPagesBySource"][source]
    for field, omitted, entries in (
        ("figuresAndTables", "omittedFigures", [e for e in figures if not e["complete"]]),
        ("sections", "omittedSections", base.get("sections", [])),
        ("sourceGaps", "omittedGaps", sorted(gaps, key=lambda g: g["sourceKey"] not in sources)),
    ):
        for entry in entries:
            result[field].append(entry)
            result[omitted] -= 1
            if not fits():
                result[field].pop()
                result[omitted] += 1
    # Rejected entries restore their omission counters, so recheck that exact state.
    while not fits():
        for field, omitted in (
            ("sourceGaps", "omittedGaps"),
            ("sections", "omittedSections"),
            ("figuresAndTables", "omittedFigures"),
        ):
            if result[field] and (field != "figuresAndTables" or not result[field][-1]["complete"]):
                result[field].pop()
                result[omitted] += 1
                break
        else:
            if not result["scannedPagesBySource"]:
                return None
            result["scannedPagesBySource"].popitem()
    return result


def _select(
    candidates,
    directory,
    available,
    sent,
    *,
    groups=(),
    source_calls=None,
    token_limit=None,
    replay=(),
    validate=None,
):
    """Read new groups first and rotate sources by unique SIDs already sent.

    Metadata is bounded and charged only for the fragments actually selected.
    Every accepted proposal is checked against the serialized packet budget.
    """
    base = directory.copy()
    limit = max(0, min(8192, available // 2))
    if token_limit is not None:
        limit = min(limit, token_limit // 2)
    memberships = {(g["sourceKey"], g["page"], g["label"]): set(g["spanIds"]) for g in groups}
    entries, by_source = [], {}
    for members, cost in candidates:
        context, rows = table_parts(members)
        pending = [s for s in rows if s["sid"] not in sent]
        entry = dict(
            members=members,
            cost=cost,
            source=members[0]["sourceKey"],
            context={s["sid"] for s in context},
            rows=pending or rows,
            total=len(rows),
            pending=len(pending),
            large=False,
            group=digest([s["sid"] for s in members])[:16],
            fresh=any(s["sid"] not in sent for s in members),
        )
        by_source.setdefault(entry["source"], []).append(len(entries))
        entries.append(entry)

    replay_order = {sid: i for i, sid in enumerate(dict.fromkeys(replay))}
    if replay_order:
        for entry in entries:
            entry["rows"].sort(key=lambda row: replay_order.get(row["sid"], len(replay_order)))
    costs, tokens = {}, {}
    for entry in entries:
        for span in entry["members"]:
            if validate is None:
                wire, tokens_used = span_cost(span)
            else:
                raw = encoded_span(span)
                wire, tokens_used = size(raw) + 2, content_tokens(raw) + 1
            costs[span["sid"]] = wire
            if token_limit is not None:
                tokens[span["sid"]] = tokens_used
        if validate is not None:
            entry["cost"] = sum(costs[s["sid"]] for s in entry["members"])
    large = set()

    def assemble(chosen):
        items, fragments, gaps = [], [], []
        for n in sorted(chosen.keys() | large):
            entry = entries[n]
            if n in chosen:
                ids = chosen[n]
                wanted = entry["context"] | ids if ids is not None else None
                items.extend(
                    entry["members"]
                    if wanted is None
                    else [s for s in entry["members"] if s["sid"] in wanted]
                )
                if ids is not None:
                    fragments.append(
                        dict(
                            sourceKey=entry["source"],
                            group=entry["group"],
                            partial=True,
                            totalRows=entry["total"],
                            selectedRows=len(ids),
                            remainingRows=max(0, entry["pending"] - len(ids)),
                            replay=not bool(entry["pending"]),
                        )
                    )
            if entry["large"]:
                remaining = max(0, entry["pending"] - len(chosen.get(n) or ()))
                gaps.append(
                    dict(
                        sourceKey=entry["source"],
                        group=entry["group"],
                        reason="oversize_table" if entry["total"] else "oversize_group",
                        remainingRows=remaining,
                        deferred=bool(remaining) or n not in chosen,
                    )
                )
        meta = _packet_directory(base, memberships, items, fragments, gaps, limit)
        if meta is None:
            return None
        names = {s["sourceKey"]: s["displayName"] for s in items if s.get("displayName")}
        raw = json.dumps(coverage_input(meta, names), ensure_ascii=False, separators=(",", ":"))
        if sum(costs[s["sid"]] for s in items) + size(raw) + 128 > available:
            return None
        if (
            token_limit is not None
            and sum(tokens[s["sid"]] for s in items) + content_tokens(raw) + 128 > token_limit
        ):
            return None
        if validate is not None and not validate(items, meta):
            return None
        return items, meta

    for n, entry in enumerate(entries):
        entry["large"] = entry["cost"] > available or assemble({n: None}) is None
        if entry["large"]:
            large.add(n)
    # Overlap/history must not be mistaken for a new complete group.
    unread_complete = {e["source"] for e in entries if e["fresh"] and not e["large"]}
    proposals = {}
    for n, entry in enumerate(entries):
        if not entry["large"]:
            proposals[n] = None
        elif entry["rows"] and entry["source"] not in unread_complete:
            for row in entry["rows"]:
                proposal = {row["sid"]}
                if assemble({n: proposal}) is not None:
                    proposals[n] = proposal
                    break
    counts = {
        source: len({s["sid"] for n in ns for s in entries[n]["members"]} & sent)
        for source, ns in by_source.items()
    }
    source_calls = source_calls or {}

    def priority(source):
        ns = by_source[source]
        fresh = any(entries[n]["fresh"] for n in ns)
        replay = (
            not fresh
            and all(n in proposals and proposals[n] is None for n in ns)
            and assemble({n: None for n in ns}) is not None
        )
        return (
            0 if fresh else 1 if replay else 2,
            source_calls.get(source, 0) if replay else counts[source],
            counts[source],
            source,
        )

    order = sorted(by_source, key=priority)
    chosen = {}

    def accept(additions):
        proposal = chosen | additions
        if assemble(proposal) is None:
            return False
        chosen.update(additions)
        return True

    # Reserve a new table row before replay bundles can consume its space.
    for source in order:
        fresh_rows = [
            n
            for n in by_source[source]
            if n in proposals and proposals[n] is not None and entries[n]["fresh"]
        ]
        if fresh_rows and accept({fresh_rows[0]: proposals[fresh_rows[0]]}):
            break
    # Protect an entirely affordable small source (e.g. six rows) as a bundle.
    for source in order:
        ns = by_source[source]
        if all(n in proposals and proposals[n] is None for n in ns):
            bundle = {n: None for n in ns}
            if not any(entries[n]["fresh"] for n in ns):
                fresh = [n for n in proposals if entries[n]["fresh"] and n not in bundle]
                if fresh and not any(
                    assemble(chosen | bundle | {n: proposals[n]}) is not None for n in fresh
                ):
                    continue
            accept(bundle)
    # Give least-read sources their minimum complete group/row before filling.
    fresh_available = any(entries[n]["fresh"] for n in proposals)
    for source in order:
        if any(entries[n]["source"] == source for n in chosen):
            continue
        for n in by_source[source]:
            if n in proposals and (entries[n]["fresh"] or not fresh_available):
                if accept({n: proposals[n]}):
                    break
    for n in list(chosen):
        if chosen[n] is not None:
            for row in entries[n]["rows"]:
                if row["sid"] not in chosen[n]:
                    accept({n: chosen[n] | {row["sid"]}})
    used = sum(entries[n]["cost"] for n in chosen if chosen[n] is None)
    for n in proposals:
        replayable = replay_order and any(s["sid"] in replay_order for s in entries[n]["members"])
        if n not in chosen and (entries[n]["fresh"] or not fresh_available or replayable):
            cost = entries[n]["cost"] if proposals[n] is None else 0
            if used + cost <= available and accept({n: proposals[n]}):
                used += cost
    if not chosen:
        return []
    items, meta = assemble(chosen)
    directory.clear()
    directory.update(meta)
    return items


_GAP = re.compile(r"视觉待核|视觉另核|视觉未核|原文缺失|无法核对|缺页|未提取|未核实|图表待核")
_GAP_NOTICE = "缺口说明存在省略"


def _draft_lines(text):
    # Split only lines with limitations. Keep page numbers and qualifiers
    # together (never split at a comma or decimal point).
    lines, gaps = [], {}
    for line in text.splitlines():
        if not _GAP.search(line):
            lines.append(line)
            continue
        start = 0
        for sentence in re.finditer(r"[^。！？]+[。！？]?", line):
            if match := _GAP.search(sentence[0]):
                if sentence.start() > start:
                    lines.append(line[start : sentence.start()])
                gaps[len(lines)] = match
                lines.append(sentence[0])
                start = sentence.end()
        if start < len(line):
            lines.append(line[start:])
    return lines, gaps


def _gap_cost(lines, gaps):
    return sum(len(lines[i].encode()) + 6 for i in gaps)


def _latest_core(lines):
    """Prefer the last correction, otherwise the first substantive sentence."""
    first = None
    correction = update = None
    for i, line in enumerate(lines):
        for match in re.finditer(r"[^。！？]+[。！？]?", line):
            sentence = match[0].strip()
            if not sentence:
                continue
            if first is None:
                first = (i, sentence)
            if re.search(r"更正|纠正|缺口更新", sentence):
                correction = (i, sentence)
            elif re.search(r"已取得|已补齐|已核对", sentence):
                update = (i, sentence)
    return correction or update or first, bool(correction or update)


def _excerpt(text, limit, parsed=None, core=None):
    if len(text.encode()) <= limit:
        return text
    # Keep section landmarks and late corrections, in original reading order.
    lines, gaps = parsed or _draft_lines(text)

    # Serve each distinct limitation before repeating the same older warning.
    last_gap = {lines[i]: i for i in gaps}

    def rank(i):
        line = lines[i]
        if i in gaps:
            if last_gap[line] != i:
                return -1
            return -3 if len(line.encode()) <= 192 else -2
        if re.search(r"新增证据|缺口更新|反证|仍需回查|补读|失效条件", line):
            return 0
        if line.startswith("#") or re.search(r"材料:|SLO|基线|负载|吞吐|延迟|%", line):
            return 1
        return 2

    selected = {}
    if core and core[0] not in gaps:
        i, sentence = core
        # Reserve the actual sentence even when later lines contain more labels.
        if len(lines[i].encode()) + 6 <= limit:
            selected[i] = lines[i]
        elif len(sentence.encode()) + 6 <= limit:
            selected[i] = sentence
        else:
            return clip_utf8(sentence, limit)
        limit -= len(selected[i].encode()) + 6
    omitted = sum(len(lines[i].encode()) + 6 for i in gaps if i not in selected) > limit
    notice = _GAP_NOTICE if omitted and limit >= len(_GAP_NOTICE.encode()) else ""
    if notice:
        limit -= len(notice.encode()) + 1
    for i in sorted(range(len(lines)), key=lambda i: (rank(i), -i)):
        if limit < 12:
            break
        line = lines[i]
        if i in selected or not line.strip():
            continue
        cap = min(limit - 6, max(96, limit // 2))
        if i in gaps:
            cap = limit - 6
            if len(line.encode()) > cap:
                # An unpunctuated sentence can itself exceed the whole share.
                match = gaps[i]
                room = cap - len(match[0].encode()) - 6
                if room < 0:
                    continue
                left = clip_utf8(line[: match.start()][::-1], room // 2)[::-1]
                right = clip_utf8(line[match.end() :], room - len(left.encode()))
                line = "…" + left + match[0] + right + "…"
        elif len(line.encode()) > cap:
            line = (
                clip_utf8(line, (cap - 3) // 2) + "…" + clip_utf8(line[::-1], (cap - 3) // 2)[::-1]
            )
        selected[i] = line
        limit -= len(line.encode()) + 6
    excerpt = "\n".join(
        ("…\n" if i and i - 1 not in selected else "") + selected[i] for i in sorted(selected)
    )
    return "\n".join(filter(None, (excerpt, notice)))


def _waterfill(needs, weights, budget):
    """Capped proportional shares. Satisfy small demands before splitting the rest."""
    shares = [0] * len(needs)
    remaining = sum(weights)
    for i in sorted(range(len(needs)), key=lambda i: needs[i] / weights[i]):
        shares[i] = min(needs[i], budget * weights[i] // remaining)
        budget -= shares[i]
        remaining -= weights[i]
    return shares


def _draft_floors(parsed, sizes, allowance):
    # Old drafts compete only for distinct limitations, never for ordinary prose.
    needs = []
    for size, (lines, gaps) in zip(sizes[:-1], parsed[:-1], strict=True):
        cost = sum(min(192, len(line.encode()) + 6) for line in {lines[j] for j in gaps})
        if cost < _gap_cost(lines, gaps):
            cost += len(_GAP_NOTICE.encode()) + 1
        needs.append(min(size, cost))
    core, correction = _latest_core(parsed[-1][0])
    target = min(sizes[-1], 192)
    # Keep a short correction intact. Otherwise share a tight budget with
    # concrete gaps, leaving the latest at least one part of the core pool.
    minimum = allowance // (2 + sum(bool(n) for n in needs))
    if correction:
        minimum = max(minimum, len(core[1].encode()))
    latest = min(allowance, target, max(minimum, allowance - sum(needs)))
    return _waterfill(needs, [1] * len(needs), allowance - latest) + [latest], core


def _prior_drafts(records, allowance, names=None):
    drafts = [json.loads(record[0]) for record in records]
    if not drafts:
        return []
    texts = [compact_pages(d["markdown"]) for d in drafts]
    if names is not None:
        texts = [readable_markdown(text, names) for text in texts]
    parsed = [_draft_lines(text) for text in texts]
    sizes = [len(text.encode()) for text in texts]
    floors, core = _draft_floors(parsed, sizes, allowance)
    # Only the residual demand participates in the weighted second pass.
    extra = _waterfill(
        [size - floor for size, floor in zip(sizes, floors, strict=True)],
        [1] * (len(texts) - 1) + [2],
        allowance - sum(floors),
    )
    excerpts, notes = [], []
    for i, text in enumerate(texts):
        share = floors[i] + extra[i]
        excerpt = _excerpt(text, share, parsed[i], core if i == len(texts) - 1 else None)
        excerpts.append(excerpt)
        note = {}
        if excerpt != text:
            if (
                parsed[i][1]
                and _GAP_NOTICE not in excerpt
                and any(parsed[i][0][j] not in excerpt for j in parsed[i][1])
            ):
                note["notice"] = _GAP_NOTICE
            elif "…" not in excerpt:
                note["notice"] = "草稿存在省略"
        notes.append(note)
    return [
        dict(
            revision=d["revision"],
            markdown=excerpts[i],
            truncated=excerpts[i] != texts[i],
            **notes[i],
        )
        for i, d in enumerate(drafts)
    ]


def build(store, db, manifest, row, spec):
    cp = json.loads(row["checkpoint_json"])
    plan = cp["paper"]
    checkpoint_route(store, db, row, manifest, spec=spec)
    from .paper_dossier import require_method_parents

    require_method_parents(store, db, row, cp)
    spec = frozen_spec(spec, plan, limits=getattr(store, "nature_skill_output_tokens", None))
    route = stage_final_draft_route(store, plan, spec)
    spans, issues = index(store, db, manifest, plan["ranges"])
    if digest([spans, issues]) != plan["index"]:
        raise fail(409, "source_unavailable")
    prompt_spans = named_spans(db, manifest, spans)
    previous = [
        json.loads(r[0])
        for r in db.execute(
            "SELECT body_json FROM research_stage_record WHERE run_id=? AND part=-2",
            (row["run_id"],),
        )
    ]
    sent = {i for p in previous for i in p["spanIds"]}
    source_ids = {}
    for i, span in spans.items():
        if span["text"] and span["kind"] != "axis":
            source_ids.setdefault(span["sourceKey"], set()).add(i)
    source_calls = {}
    for p in previous:
        selected = set(p["spanIds"])
        for source, ids in source_ids.items():
            if ids <= selected:
                source_calls[source] = source_calls.get(source, 0) + 1
    stage = SimpleNamespace(
        stage=spec,
        query=question(db, row["run_id"], cp, manifest.query),
        judgments=getattr(manifest, "_judgments", ()),
        skillKey=row["skill_key"],
        workflowVersion="research-v2",
        materials=(),
        completedArtifacts=(),
        reportContractVersion=plan.get("reportContractVersion"),
    )
    window = min(plan["window"], getattr(store, "paper_window", plan["window"]))
    request_bytes = min(
        plan.get("requestBytes", REQUEST_BYTES),
        getattr(store, "paper_request_bytes", REQUEST_BYTES),
    )
    if route:
        window = min(window, route["window"])
        request_bytes = min(request_bytes, route["requestBytes"])
    empty = build_prompt(stage).messages
    require_packet_room(stage, window, request_bytes)
    available = request_bytes - size(empty) - FRAME_BYTES
    remaining = window - spec.max_output_tokens - message_tokens(empty)
    if "requestBytes" not in plan:
        # Legacy plans froze a byte envelope numerically equal to their window.
        legacy_bytes = plan["window"] - spec.max_output_tokens - 2048
        available = min(available, legacy_bytes - size(empty))

    def fits(items):
        stage.materials = items
        messages = build_prompt(stage).messages
        return size(messages) + FRAME_BYTES <= request_bytes and context_fits(
            messages, spec.max_output_tokens, window
        )

    if "turn" in cp:
        ids = cp["turn"]["spanIds"]
        items = [prompt_spans[i] for i in ids if i in spans]
        if not items or len(items) != len(ids) or not fits(items):
            return [], None, spans, issues
        return items, packet(row["run_id"], spec.stageKey, 0, digest(plan), items), spans, issues
    synthesis = "requestBytes" in plan and spec.order > 1
    drafts = []
    if synthesis:
        # Never let a PPT-only call supply missing reading-note evidence.
        if spec.stageKey == "ppt_outline_synthesis" and any(
            ids - sent for ids in source_ids.values()
        ):
            return [], None, spans, issues
        records = db.execute(
            "SELECT body_json FROM agent_skill_artifacts WHERE run_id=? AND state!='revoked' ORDER BY revision",
            (row["run_id"],),
        ).fetchall()
        if spec.stageKey == "ppt_outline_synthesis":
            records = records[-1:]
        allowance = min(32000, max(0, available // 3), max(0, remaining // 3))
        names = {
            key: s["displayName"]
            for s in prompt_spans.values()
            for key in (s["sourceKey"], s["evidenceId"])
        }
        drafts = _prior_drafts(records, allowance, names)
        draft_json = json.dumps(drafts, ensure_ascii=False, separators=(",", ":"))
        available -= size(draft_json) + 64
        remaining -= content_tokens(draft_json) + 64
    if min(available, remaining) <= 0:
        return [], None, spans, issues
    history = {}
    claim_replay = []
    for r in db.execute(
        "SELECT body_json FROM research_dossier WHERE run_id=? OR (id,revision) IN (SELECT parent_artifact,parent_revision FROM research_parent WHERE child_run=?) ORDER BY revision DESC",
        (row["run_id"], row["run_id"]),
    ):
        for claim in json.loads(r[0])["claims"]:
            if synthesis:
                claim_replay.extend(
                    i for i in claim.get("counterSpanIds", []) + claim["spanIds"] if i in sent
                )
            if claim["spanIds"] and (claim["status"] == "inference" or verified_fact(claim, spans)):
                history.setdefault(claim["spanIds"][0], {})[
                    digest([claim["statement"], claim["conditions"], claim["status"]])
                ] = claim
    ids = order(spans, manifest.query, skill=row["skill_key"])
    units, directory = evidence_groups(spans)
    by_id = {sid: unit for unit in units for sid in unit}
    fresh = [i for i in ids if i not in sent]
    # Guarantee each source a turn before repeating earlier evidence.
    first = {}
    for i in [*fresh, *ids]:
        first.setdefault(spans[i]["sourceKey"], i)
    overlap = []
    for source, i in first.items():
        page = spans[i]["page"]
        if page:
            overlap.extend(
                [
                    j
                    for j in ids
                    if j in sent
                    and spans[j]["sourceKey"] == source
                    and spans[j]["page"] == page - 1
                ][-1:]
            )
    candidates = []
    # In synthesis, interleave prior anchors before filling with general text.
    seen = set()
    # Keep a complete small source available for replay, rather than leaving
    # only its first overlap group. The selector still serves unread work first.
    replay = []
    if synthesis:
        # Give every prior pass a cited anchor before filling from a single pass.
        for group in zip_longest(claim_replay, *(p.get("cited", []) for p in previous)):
            replay.extend(sid for sid in group if sid)
        replay.extend(
            i
            for i in ids
            if i in sent
            and (
                spans[i]["kind"] == "table_header"
                or re.search(
                    r"(?i)\b(SLO|TTFT|TPOT|baseline|workload|latency|throughput)\b|负载|基线|吞吐|延迟",
                    spans[i]["text"],
                )
            )
        )
    for i in dict.fromkeys([*replay, *first.values(), *overlap, *fresh, *history, *ids]):
        if i not in spans:
            raise fail(409, "source_unavailable")
        if i in seen:
            continue
        members = []
        for sid in by_id[i]:
            seen.add(sid)
            s = prompt_spans[sid].copy()
            for claim in history.get(sid, {}).values():
                if claim["status"] == "supported" or set(claim["spanIds"]) == {sid}:
                    s.setdefault(
                        "前次推断" if claim["status"] == "inference" else "原文事实", []
                    ).append(
                        dict(
                            spanIds=claim["spanIds"],
                            statement=claim["statement"],
                            conditions=claim["conditions"],
                            id=claim["id"],
                        )
                    )
            members.append(s)
        candidates.append((members, _cost(members)))
    # Reserve the exact directory overhead before selection; no late clipping.
    directory_info = dict(
        scannedPagesBySource={
            key: sorted({s["page"] for s in spans.values() if s["sourceKey"] == key and s["page"]})
            for key in first
        },
        figuresAndTables=[
            {k: v for k, v in entry.items() if k != "spanIds"} | dict(complete=False)
            for entry in directory
        ],
        sections=[
            dict(
                sourceKey=s["sourceKey"],
                page=s["page"],
                title=s["text"][:140],
                topics=evidence_topics(s["text"]),
            )
            for s in spans.values()
            if s["kind"] == "heading"
        ],
        rule="未完整注入的图表不得用于断言作者没做实验；未核实/需回查原文。",
    )
    if synthesis:
        readable = set().union(*source_ids.values())
        directory_info["rule"] += (
            f"历史已读文字块 {len(sent & readable)}/{len(readable)}，本包仅所列 sid 有原文，视觉另核。"
        )

    def with_context(selected, meta):
        if not selected:
            return []
        selected = [s.copy() for s in selected]
        selected[0]["evidenceCoverage"] = meta
        if drafts:
            selected[0]["priorDrafts"] = drafts
        return selected

    def select(exact=False):
        meta = directory_info.copy()
        chosen = _select(
            candidates,
            meta,
            available,
            sent,
            groups=directory,
            replay=replay,
            source_calls=source_calls,
            token_limit=remaining if "requestBytes" in plan else None,
            validate=(lambda selected, info: fits(with_context(selected, info))) if exact else None,
        )
        return with_context(chosen, meta)

    items = select()
    if not items or not fits(items):
        # Retry whole groups/atomic rows with the actual serialized prompt at
        # every proposal; one oversized proposal must not erase an affordable one.
        items = select(exact=True)
    if not items:
        return [], None, spans, issues | {"packetBudgetReason": "packet_material_too_large"}
    if (
        "requestBytes" in plan
        and "_read_" in spec.stageKey
        and not any(s["sid"] not in sent and s["text"] and s["kind"] != "axis" for s in items)
    ):
        return [], None, spans, issues
    if not fits(items):
        return [], None, spans, issues
    # A multi-line fact may only travel with all its physical evidence.
    selected = {s["sid"] for s in items}
    for s in items:
        if "原文事实" in s:
            facts = [c for c in s.pop("原文事实") if set(c["spanIds"]) <= selected]
            if facts:
                s["原文事实"] = facts
    return (
        items,
        packet(row["run_id"], spec.stageKey, len(previous), digest(plan), items),
        spans,
        issues,
    )


def freeze(store, db, manifest, stages, preview, *, skill=None):
    if "snapshot" in preview:
        from .library_preview import verify_preview

        verify_preview(store, db, manifest, preview)
    route = recheck_final_draft_route(store, preview)
    limits = getattr(store, "nature_skill_output_tokens", None)
    if limits is not None:
        stages = [replace(s, max_output_tokens=dict(limits)[s.stageKey]) for s in stages]
    ranges = preview.get("ranges", {})
    spans, issues = index(store, db, manifest, ranges)
    if not order(spans, manifest.query, skill=skill):
        raise fail(422, "no_readable_material")
    window = store.paper_window
    output = {s.stageKey: s.max_output_tokens for s in stages}
    request_bytes = min(REQUEST_BYTES, getattr(store, "paper_request_bytes", REQUEST_BYTES))
    if skill == "paper_reading":
        for spec in stages:
            require_packet_room(
                SimpleNamespace(
                    stage=spec,
                    query=manifest.query,
                    judgments=getattr(manifest, "_judgments", ()),
                    skillKey=skill,
                    workflowVersion="research-v2",
                    materials=(),
                    completedArtifacts=(),
                ),
                window,
                request_bytes,
            )
    extra = extra_reads(
        planning_cost(db, manifest, spans),
        manifest.query,
        window,
        request_bytes,
        max(output.values()),
    )
    if len(stages) + extra > preview.get(
        "estimatedMaxCalls", 5 if "ranges" in preview else len(stages) + MAX_EXTRA
    ):
        raise fail(409, "version_conflict")
    return dict(
        **(
            {"previewSnapshot": preview["snapshot"], "previewSnapshotVersion": 1}
            if "snapshot" in preview
            else {}
        ),
        **(route_record(route) if ROUTE_FIELDS.intersection(preview) else {}),
        reportContractVersion=REPORT_CONTRACT_VERSION,
        index=digest([spans, issues]),
        ranges=ranges,
        extractor=VERSION,
        window=window,
        requestBytes=request_bytes,
        output=output,
        extra=extra,
        scope=manifest.digest,
    ), spans
