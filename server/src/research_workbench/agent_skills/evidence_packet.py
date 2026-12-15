"""Two layers: immutable scoped directory, then bounded per-call packets."""

import json
import os
import re
from dataclasses import replace
from itertools import zip_longest
from types import SimpleNamespace

from ..project_evidence.resolver import fail
from .claim_checks import verified_fact
from .nature_skill_prompts import build_prompt, span_input
from .paper_index import VERSION, digest, evidence_groups, evidence_topics, index, table_parts
from .workflow_specs import output_cap


def enabled():
    return os.getenv("WORKBENCH_RESEARCH_V2") == "1"


def scope(base, ranges):
    return digest([base, ranges, VERSION]) if ranges is not None else base


def metadata(store, db, manifest):
    return json.loads(store._row(db, manifest.id)["body_json"]).get("_preview", {})


def order(spans, query):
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

    def rank(ids):
        core, anchors, targets, other = {}, [], [], []
        refs = set()
        for i in ids:
            s = spans[i]
            path = " ".join(s["sectionPath"]).lower()
            text = s["text"].lower()
            if s["kind"] != "heading" and re.search(
                r"abstract|method|experiment|evaluation|result|limitation|appendix|摘要|方法|实验|评估|结果|局限|附录",
                path,
            ):
                core.setdefault(path, i)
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
        return list(dict.fromkeys([*core.values(), *anchors, *targets, *links, *other]))

    return [i for row in zip_longest(*(rank(ids) for ids in groups.values())) for i in row if i]


def size(obj):
    return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode())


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


def schedule(stages, extra):
    if type(extra) is not int or not 0 <= extra <= 2:
        raise fail(409, "invalid_packet_plan")
    return [
        *stages[:-1],
        *(replace(stages[0], stageKey=f"{stages[0].stageKey}_read_{n + 1}") for n in range(extra)),
        stages[-1],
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


def frozen_spec(spec, plan):
    """Respect the frozen budget and current cap without rewriting the plan."""
    tokens = plan["output"].get(spec.stageKey.split("_read_")[0])
    if type(tokens) is not int or not 64 <= tokens <= 16384:
        raise fail(409, "invalid_packet_plan")
    return replace(spec, max_output_tokens=min(tokens, output_cap()))


def _cost(items):
    return sum(
        size(json.dumps(span_input(s), ensure_ascii=False, separators=(",", ":"))) + 2
        for s in items
    )


def _select(candidates, directory, available, sent):
    """Fair source reservations; oversized tables never reserve an entire window.

    Work out metadata headroom first, then slice only complete parser rows.
    Repeated headers/conditions are context, not new reading progress.
    """
    large = {}
    deferred = [
        dict(sourceKey=source, reason="packet_budget", deferred=True)
        for source in dict.fromkeys(items[0]["sourceKey"] for items, _ in candidates)
    ]
    while True:
        directory["sourceGaps"] = [entry["gap"] for entry in large.values()] + deferred
        directory["tableFragments"] = [
            entry["fragment"] for entry in large.values() if entry["rows"]
        ]
        capacity = (
            available - size(json.dumps(directory, ensure_ascii=False, separators=(",", ":"))) - 128
        )
        added = False
        for n, (members, cost) in enumerate(candidates):
            if cost <= capacity or n in large:
                continue
            context, rows = table_parts(members)
            pending = [s for s in rows if s["sid"] not in sent]
            group = digest([s["sid"] for s in members])[:16]
            large[n] = dict(
                context=context,
                rows=pending or rows,
                gap=dict(
                    sourceKey=members[0]["sourceKey"],
                    group=group,
                    reason="oversize_table" if rows else "oversize_group",
                    remainingRows=len(pending),
                    deferred=True,
                ),
                fragment=dict(
                    sourceKey=members[0]["sourceKey"],
                    group=group,
                    partial=True,
                    totalRows=len(rows),
                    selectedRows=len(rows),
                    remainingRows=len(pending),
                    replay=not bool(pending),
                ),
            )
            added = True
        if not added:
            break
    # Do not fragment a table when this source has a complete group available.
    # Its missing table remains explicit while another page gets a turn.
    complete_sources = {items[0]["sourceKey"] for items, cost in candidates if cost <= capacity}
    prepared, minimum = [], {}
    for n, (members, cost) in enumerate(candidates):
        source = members[0]["sourceKey"]
        entry = large.get(n)
        if entry:
            if source in complete_sources or not entry["rows"]:
                continue
            base = _cost(entry["context"])
            row_costs = [(s, _cost([s])) for s in entry["rows"]]
            fitting = [(s, c) for s, c in row_costs if base + c <= capacity]
            if not fitting:
                continue
            cost = base + min(c for _, c in fitting)
            entry.update(base=base, fitting=fitting)
        minimum[source] = min(minimum.get(source, cost), cost)
        prepared.append((members, cost, entry))
    items, fragments = [], []
    totals = {}
    for members, cost, _ in prepared:
        source = members[0]["sourceKey"]
        totals[source] = totals.get(source, 0) + cost
    for source in minimum:
        if source in complete_sources and totals[source] <= capacity:
            minimum[source] = totals[source]
    eligible = set(minimum)
    if sum(minimum.values()) > capacity:
        # Even individually affordable reservations can exceed the shared
        # window. Admit fresh, complete sources first; defer the others rather
        # than making every candidate wait for an impossible reservation.
        fresh_sources = {
            s["sourceKey"] for members, _, _ in prepared for s in members if s["sid"] not in sent
        }
        admitted, budget = {}, capacity
        for source in sorted(
            minimum,
            key=lambda s: (s not in fresh_sources, s not in complete_sources, minimum[s], s),
        ):
            if minimum[source] <= budget:
                admitted[source] = minimum[source]
                budget -= minimum[source]
        minimum = admitted
    reserved = sum(minimum.values())
    remaining = capacity
    for members, cost, entry in prepared:
        source = members[0]["sourceKey"]
        allowance = remaining - reserved + minimum.get(source, 0)
        if cost > allowance:
            continue
        chosen = members
        if entry:
            row_ids, used = set(), entry["base"]
            for row, row_cost in entry["fitting"]:
                if used + row_cost <= allowance:
                    row_ids.add(row["sid"])
                    used += row_cost
            if not row_ids:
                continue
            context_ids = {s["sid"] for s in entry["context"]}
            chosen = [s for s in members if s["sid"] in context_ids | row_ids]
            cost = used
            fragment = entry["fragment"].copy()
            fragment.update(
                selectedRows=len(row_ids),
                remainingRows=max(0, entry["gap"]["remainingRows"] - len(row_ids))
                if not fragment["replay"]
                else 0,
            )
            fragments.append(fragment)
            entry["gap"].update(
                remainingRows=fragment["remainingRows"], deferred=bool(fragment["remainingRows"])
            )
        remaining -= cost
        reserved -= minimum.pop(source, 0)
        items.extend(chosen)
    directory["tableFragments"] = fragments
    directory["sourceGaps"] = [entry["gap"] for entry in large.values()]
    # An unaffordable source is a coverage gap, never a reason to drop others.
    selected_sources = {s["sourceKey"] for s in items}
    for source in sorted(eligible - selected_sources):
        directory["sourceGaps"].append(
            dict(sourceKey=source, reason="packet_budget", deferred=True)
        )
    return items


def build(store, db, manifest, row, spec):
    cp = json.loads(row["checkpoint_json"])
    plan = cp["paper"]
    spec = frozen_spec(spec, plan)
    spans, issues = index(store, db, manifest, plan["ranges"])
    if digest([spans, issues]) != plan["index"]:
        raise fail(409, "source_unavailable")
    previous = [
        json.loads(r[0])
        for r in db.execute(
            "SELECT body_json FROM research_stage_record WHERE run_id=? AND part=-2",
            (row["run_id"],),
        )
    ]
    sent = {i for p in previous for i in p["spanIds"]}
    stage = SimpleNamespace(
        stage=spec,
        query=question(db, row["run_id"], cp, manifest.query),
        skillKey=row["skill_key"],
        workflowVersion="research-v2",
        materials=(),
        completedArtifacts=(),
    )
    available = plan["window"] - spec.max_output_tokens - size(build_prompt(stage).messages) - 2048
    if "turn" in cp:
        ids = cp["turn"]["spanIds"]
        items = [spans[i] for i in ids if i in spans]
        if not items or len(items) != len(ids) or size([span_input(s) for s in items]) > available:
            return [], None, spans, issues
        return items, packet(row["run_id"], spec.stageKey, 0, digest(plan), items), spans, issues
    history = {}
    for r in db.execute(
        "SELECT body_json FROM research_dossier WHERE run_id=? OR (id,revision) IN (SELECT parent_artifact,parent_revision FROM research_parent WHERE child_run=?) ORDER BY revision DESC",
        (row["run_id"], row["run_id"]),
    ):
        for claim in json.loads(r[0])["claims"]:
            if claim["spanIds"] and (claim["status"] == "inference" or verified_fact(claim, spans)):
                history.setdefault(claim["spanIds"][0], {})[
                    digest([claim["statement"], claim["conditions"], claim["status"]])
                ] = claim
    ids = order(spans, manifest.query)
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
    # Prefer fresh sections before reading earlier evidence again.
    replay = ids if not fresh else []
    seen = set()
    for i in dict.fromkeys([*first.values(), *overlap, *fresh, *history, *replay]):
        if i not in spans:
            raise fail(409, "source_unavailable")
        if i in seen:
            continue
        members = []
        for sid in by_id[i]:
            seen.add(sid)
            s = spans[sid].copy()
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
    items = _select(candidates, directory_info, available, sent)
    if not items:
        return [], None, spans, issues
    # A multi-line fact may only travel with all its physical evidence.
    selected = {s["sid"] for s in items}
    for entry, public in zip(directory, directory_info["figuresAndTables"], strict=True):
        public["complete"] = set(entry["spanIds"]) <= selected
    if items:
        items[0]["evidenceCoverage"] = directory_info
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


def freeze(store, db, manifest, stages, preview):
    ranges = preview.get("ranges", {})
    spans, issues = index(store, db, manifest, ranges)
    if not order(spans, manifest.query):
        raise fail(422, "no_readable_material")
    window = store.paper_window
    output = {s.stageKey: s.max_output_tokens for s in stages}
    capacity = max(1, window - max(output.values()) - size(manifest.query) - 12000)
    size_needed = sum(
        size(json.dumps(span_input(s), ensure_ascii=False, separators=(",", ":"))) + 2
        for s in spans.values()
    )
    extra = min(2, max(0, (size_needed + capacity - 1) // capacity - len(stages)))
    return dict(
        index=digest([spans, issues]),
        ranges=ranges,
        extractor=VERSION,
        window=window,
        output=output,
        extra=extra,
        scope=manifest.digest,
    ), spans
