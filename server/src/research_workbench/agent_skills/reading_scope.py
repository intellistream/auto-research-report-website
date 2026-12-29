"""Read-only PDF scope for one authorized artifact, never the latest run cursor."""

import json
from collections import Counter
from itertools import groupby

from ..local_files.parsing import MAX_PAGES
from .paper_dossier import dossier_key
from .paper_index import digest

DETAIL_BUDGET = 320
UNKNOWN = "阅读范围未核实"


def _pages(numbers):
    groups = []
    for _, group in groupby(enumerate(sorted(numbers)), lambda pair: pair[1] - pair[0]):
        values = [page for _, page in group]
        groups.append(str(values[0]) if len(values) == 1 else f"{values[0]}–{values[-1]}")
    # Keep pathological alternating selections within ShortText, without
    # presenting a truncated page list as exhaustive.
    if len(groups) > 24:
        return "、".join(groups[:24]) + f" 等共 {len(numbers)} 页"
    return "、".join(groups) + " 页"


def _describe(total, ranges, locator, stat, turn, categories=None):
    if type(total) is not int or not 1 <= total <= MAX_PAGES:
        raise ValueError
    pages = set(range(1, total + 1))
    selected = set()
    if not isinstance(ranges, list):
        raise ValueError
    for start, end in ranges:
        if type(start) is not int or type(end) is not int or not 1 <= start <= end <= total:
            raise ValueError
        selected.update(range(start, end + 1))
    if not selected:
        selected = {locator.page} if locator.page else pages
    if not selected <= pages or (locator.locationId and selected != {locator.page}):
        raise ValueError

    def subset(key):
        values = stat[key]
        if not isinstance(values, list) or any(
            type(p) is not int or p not in selected for p in values
        ):
            raise ValueError
        if len(values) != len(set(values)):
            raise ValueError
        return set(values)

    scanned = subset("scanned")
    sent = subset("sent")
    missing = subset("unparsed")
    if not sent <= scanned or scanned & missing or (not turn and scanned | missing != selected):
        raise ValueError
    if ("cited" in stat and not subset("cited") <= sent) or (
        "directoryOnly" in stat and subset("directoryOnly") != scanned - sent
    ):
        raise ValueError
    pending = subset("visualPendingPages") - missing
    uncertain = subset("untrusted") | subset("locatorOnly")
    blocks, used = stat["readableBlocks"], stat["sentBlocks"]
    if (
        type(blocks) is not int
        or type(used) is not int
        or not 0 <= used <= blocks
        or bool(sent) != bool(used)
        or len(sent) > used
        or (blocks and not scanned)
        or sent & missing
    ):
        raise ValueError
    if not turn and (selected != pages or locator.locationId) and not stat.get("restricted"):
        raise ValueError
    if categories is not None:
        flags = {
            "仅段落": bool(locator.locationId or turn),
            "未选": not turn and selected != pages,
            "选中未读": bool(not turn and selected - sent - missing),
            "部分文字未提供": used < blocks,
            "缺页或未解析": bool(missing),
            "文字待核": bool(uncertain),
            "图表待核": bool(pending),
        }
        categories.update(key for key, active in flags.items() if active)
    parts = [f"共 {total} 页"]
    if turn:
        # A follow-up targets individual spans, not every page of its parent.
        parts.append("仅定点重读")
    elif locator.locationId:
        parts.append(f"仅第 {locator.page} 页指定段落")
    elif selected != sent:
        parts.append(f"选中第 {_pages(selected)}")
    if sent and (turn or not locator.locationId):
        parts.append(f"提供第 {_pages(sent)}文字摘录")
    if not turn and pages - selected:
        parts.append(f"未选第 {_pages(pages - selected)}")
    if not turn and (unread := selected - sent - missing):
        parts.append(f"选中未读第 {_pages(unread)}")
    if used < blocks:
        parts.append(f"未提供 {blocks - used} 个文字块")
    if missing:
        parts.append(f"缺页或未解析第 {_pages(missing)}")
    if uncertain:
        parts.append(f"文字待核第 {_pages(uncertain)}")
    if pending:
        parts.append(f"图表待核第 {_pages(pending)}")
    limited = (
        turn
        or locator.locationId
        or selected != pages
        or used < blocks
        or missing
        or uncertain
        or selected != sent
    )
    return " · ".join(parts), bool(limited), bool(pending)


def reading_scope(
    db, row, artifact, manifest, checkpoint, receipts, now, *, presentation=False, review=False
):
    """Caller holds ArtifactStore.access. Unavailable historical proof stays unknown."""
    record = db.execute(
        "SELECT CASE WHEN json_valid(body_json) THEN json_extract(body_json,'$.coverage','$.revision') END "
        "FROM research_dossier WHERE run_id=? AND project_id=? "
        "AND id=? AND revision=? AND readable_until>? AND key_digest=?",
        (
            row["run_id"],
            row["study_id"],
            artifact.id,
            artifact.revision,
            now,
            digest(dossier_key(manifest)),
        ),
    ).fetchone()
    coverage, revision_number = json.loads(record[0]) if record and record[0] else ({}, None)
    if revision_number != artifact.revision or not isinstance(coverage, dict):
        coverage = {}
    consumed = {r.evidenceId for r in receipts if r.status == "consumed" and r.consumedDigest}
    details = []
    categories = Counter()
    limited = visual = unknown = False
    for number, material in enumerate(manifest.materials, 1):
        if not material.selected or not material.sourceKey.startswith("local_file:"):
            continue
        eid = material.evidenceId
        revision = material.pinnedRevision
        file = db.execute(
            "SELECT f.format,v.coverage_json FROM local_files f LEFT JOIN local_file_versions v "
            "ON v.file_id=f.file_id AND v.parse_version=? WHERE f.file_id=? AND f.deleted_at IS NULL",
            (revision, material.sourceKey[11:]),
        ).fetchone()
        if file and file[0] != "pdf":
            continue
        label = f"材料 {number}"
        try:
            if not file or eid not in consumed or artifact.runId != row["run_id"]:
                raise ValueError
            ranges = checkpoint["paper"]["ranges"]
            if not isinstance(ranges, dict):
                raise ValueError
            text, partial, pending = _describe(
                json.loads(file[1])["totalPages"],
                ranges.get(eid, []),
                material.locator,
                coverage[eid],
                "turn" in checkpoint,
                categories,
            )
            limited |= partial
            visual |= pending
            if revision.startswith("v") and revision[1:].isascii() and revision[1:].isdigit():
                label += f"（解析 {revision}）"
        except (KeyError, TypeError, ValueError):
            categories[UNKNOWN] += 1
            text = UNKNOWN
            unknown = True
        details.append(f"{label} · {text}")
    if not details:
        return []
    summary = UNKNOWN if unknown else "阅读范围受限" if limited else "仅核对文字层"
    if visual:
        summary += " · 图表待核"
    elif limited and not unknown:
        summary += " · 仅提供文字摘录"
    # A short collection can still exceed the slide cell. Count from the
    # validated records, never from the human-readable detail strings.
    length = sum(map(len, details))
    if not review and (
        length > DETAIL_BUDGET or (presentation and (len(details) > 1 or length > 90 or unknown))
    ):
        counts = "、".join(f"{name} {count} 份" for name, count in categories.items())
        summary = f"共 {len(details)} 份材料 · " + (counts or "仅核对文字层")
    # Reserve space for existing limitations and a stale-judgment warning.
    if len(details) > 996:
        details = details[:996] + [f"另有 {len(details) - 996} 份材料未列出"]
    return [summary, *details]


def markdown_scope(scope):
    """Keep large exports compact. The artifact retains expandable page details."""
    if sum(map(len, scope[1:])) > DETAIL_BUDGET:
        return [scope[0], "各材料页码见原稿的「溯源与详情」。"]
    return scope


def review_observations(db, row, artifact, manifest, now):
    """Only a matching historical dossier links the selected observations to this revision."""
    records = manifest._mod_pr_observations
    if not any(records.values()):
        return "当时未记录 PR 观察，部署与实测未核", []
    linked = db.execute(
        """SELECT 1 FROM research_dossier d
        JOIN agent_skill_artifacts a ON a.run_id=d.run_id AND a.artifact_id=d.id AND a.revision=d.revision
        WHERE d.run_id=? AND d.project_id=? AND d.id=? AND d.revision=? AND d.key_digest=?
        AND d.readable_until>? AND json_extract(d.body_json,'$.revision')=d.revision
        AND a.state!='revoked' AND a.readable_until>?""",
        (
            row["run_id"],
            manifest.projectId,
            artifact.id,
            artifact.revision,
            digest(dossier_key(manifest)),
            now,
            now,
        ),
    ).fetchone()
    if artifact.runId != row["run_id"] or not linked:
        return "本版无法关联 PR 观察，状态、部署与实测未核", []
    result = []
    for i, m in enumerate(manifest.materials, 1):
        if not m.selected or m.evidenceId not in records:
            continue
        r = records[m.evidenceId]
        if not r:
            result.append((f"材料 {i} · 当时未记录 PR 观察", ""))
            continue
        state = {"open": "开放", "closed": "关闭", None: "开闭未知"}[r["state"]]
        merged = {True: "已合并", False: "未合并", None: "合并未知"}[r["merged"]]
        draft = "草稿" if r["draft"] else ""
        status = "记录矛盾或异常，待核" if r["conflict"] else f"{state}{draft} · {merged}"
        title = f"材料 {i} · {r['prKey']} · {r['observedOn']}（仅到日）· {status}"
        merge = r["mergeCommitSha"] or "未知"
        if r["merged"] is not True or r["conflict"]:
            merge += "（非合并凭据）"
        _, snapshot, source = m.sourceKey.split(":")
        detail = (
            f"目标 base {r['baseSha'] or '未知'} · 提交 head {r['headSha'] or '未知'} · 合并字段 merge {merge}"
            f" · 公开快照 {snapshot} · 来源 {source} · 定位 {m.locator.section or '未指定'}"
        )
        result.append((title, detail))
    return "PR 观察未送模型，未读差异，部署与实测未核", result
