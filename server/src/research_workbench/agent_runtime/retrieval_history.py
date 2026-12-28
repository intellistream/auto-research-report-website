"""Read the original tool evidence for one owned turn; never rerun retrieval."""

import json

from fastapi import HTTPException

from .sse import AgentRuntimeError

SEARCH_TOOLS = ("kb_decision_search", "public_daily_search", "auto_retrieval")
FIELDS = (
    "resourceId",
    "text",
    "sourceId",
    "sourceType",
    "sourceArchived",
    "score",
    "scoreKind",
    "modelId",
    "sourcePath",
    "title",
    "level",
    "reportId",
    "sectionId",
    "jsonPointer",
    "url",
    "reportUrl",
    "day",
    "fileId",
    "parseVersion",
    "locationId",
    "location",
    "representation",
    "aiReviewed",
)


def _provenance(service, db, turn_id, call_id, refs):
    recorded = service.journal.metadata(db, turn_id).get("toolProvenance", {}).get(call_id)
    if recorded is None:
        # Legacy receipts cannot prove summary retention. Keep the excerpt gate.
        return refs, ()
    if not isinstance(recorded, dict) or recorded.get("version") != 1:
        raise ValueError("invalid tool provenance")
    values = [recorded.get(key) for key in ("sources", "retained", "excerpts")]
    if any(
        not isinstance(value, list) or any(not isinstance(key, str) or not key for key in value)
        for value in values
    ):
        raise ValueError("invalid source classification")
    roots, retained, excerpts = map(set, values)
    if retained & excerpts or retained | excerpts != roots:
        raise ValueError("incomplete source classification")
    if service.journal.source_closure(db, roots) != set(refs):
        raise ValueError("tool lineage changed")
    return roots, retained


def _source_states(output):
    """Project only the status of each lane. Never replay its nested data here."""
    from .auto_retrieval import LABELS

    sources = output.get("sources")
    if not isinstance(sources, list) or len(sources) > len(LABELS):
        return None
    states = []
    for item in sources:
        if not isinstance(item, dict) or item.get("tool") not in LABELS:
            return None
        status = item.get("status")
        if status not in ("completed", "disabled", "timeout", "skipped", "unavailable"):
            return None
        state = dict(tool=item["tool"], label=LABELS[item["tool"]], status=status)
        if status == "completed":
            count = item.get("matchCount")
            if type(count) is not int or count < 0:
                return None
            state["matchCount"] = count
            if isinstance(item.get("data"), dict) and item["data"].get("truncated") is True:
                state["truncated"] = True
        if item.get("partialFailure") is True:
            if item.get("partialReason") not in ("timeout", "skipped", "unavailable") or item.get(
                "partialPhase"
            ) not in ("supplement", "assist"):
                return None
            state.update(
                partialFailure=True,
                partialReason=item["partialReason"],
                partialPhase=item["partialPhase"],
            )
        states.append(state)
    return states


def turn_sources(service, owner, turn_id):
    turn = service.turn_payload(owner, turn_id)
    session_id = turn["sessionId"]
    session = service._recovery_session(owner, session_id)
    accepted, unavailable = [], 0
    summary = None
    selected_contexts = []
    if session["archived_at"] is not None:
        return dict(
            turnId=turn_id, sessionId=session_id, status="unavailable", hits=[], unavailableCount=1
        )
    with service.kb_store.connection(owner) as db:
        rows = db.execute(
            "SELECT call_id,tool_name,output_json,source_refs_json FROM agent_tool_calls WHERE turn_id=? AND tool_name IN (?,?,?) ORDER BY created_at,rowid LIMIT 21",
            (turn_id, *SEARCH_TOOLS),
        ).fetchall()
        for row in rows[:20]:
            try:
                output = json.loads(row["output_json"])
                refs = json.loads(row["source_refs_json"])
                roots, retained = _provenance(service, db, turn_id, row["call_id"], refs)
                service.journal.verify_sources(
                    owner, roots, retained_source_ids=retained, session_id=session_id, db=db
                )
                # Restore the authorized scope independently of the evidence
                # rows. Completed tool receipts can describe a skipped or timed
                # out reader; neither means the historical source was revoked.
                if row["tool_name"] == "auto_retrieval" or output.get("routingMode"):
                    if isinstance(output.get("summary"), str):
                        summary = (output["summary"], _source_states(output), roots, retained, refs)
                    if row["tool_name"] == "auto_retrieval":
                        continue
                if output.get("status") in {"skipped", "timeout", "disabled", "unavailable"}:
                    continue
                if "hits" not in output and "results" not in output:
                    unavailable += 1
                    continue
                hits = []
                for index, stored in enumerate(output.get("hits", output.get("results", []))[:50]):
                    if not isinstance(stored, dict):
                        continue
                    hit = {key: stored[key] for key in FIELDS if key in stored}
                    hit.setdefault("resourceId", row["call_id"] + ":" + str(index))
                    hit.setdefault("sourceId", refs[0] if refs else "")
                    hit.setdefault("sourcePath", "")
                    hit.setdefault("title", "")
                    hit.setdefault("level", 3)
                    hit.setdefault("sourceArchived", False)
                    hit.setdefault("score", None)
                    hit.setdefault("modelId", None)
                    if not isinstance(hit.get("text"), str):
                        continue
                    source = db.execute(
                        "SELECT source_type FROM kb_sources WHERE source_key=?", (hit["sourceId"],)
                    ).fetchone()
                    hit["sourceType"] = (
                        source[0]
                        if source
                        else (
                            "public_daily"
                            if row["tool_name"] == "public_daily_search"
                            else hit.get("sourceType", "unknown")
                        )
                    )
                    hits.append(hit)
                accepted.append((hits, roots, retained, refs))
            except (AgentRuntimeError, ValueError, TypeError, KeyError):
                # Do not return even titles/snippets when the old lineage is no longer readable.
                unavailable += 1
        # Full explicit input is reconstructed from immutable positions, not copied
        # into the tool journal. This bounded view does not bound the model input.
        meta = service.journal.metadata(db, turn_id)
        attached = {
            row.get("resourceId")
            for row in meta.get("answerCitations", [])
            if isinstance(row, dict)
        }
        attached.discard(None)
        statuses = []
        card_evidence_ids = set()
        for key in meta.get("selectedCardSources", []):
            try:
                from .card_evidence import read_body

                refs, _ = service.journal.verify_sources(
                    owner, (key,), session_id=session_id, db=db
                )
                source = db.execute(
                    "SELECT * FROM kb_sources WHERE source_key=? AND source_type='project_card'",
                    (key,),
                ).fetchone()
                if source is None:
                    raise ValueError("unavailable card context")
                target = json.loads(source["source_id"])
                body = read_body(service.public_source_resolver, target)
                # A prepared source is not proof that any model request was sent.
                status = (
                    "已送入本轮上下文"
                    if meta.get("answerContextSent")
                    else "已准备，未确认送入模型"
                )
                statuses.append((key, body["title"] + " · 站内解读与核验摘录 · " + status))
                accepted.append(([], (key,), (), refs))
                card_evidence_ids.add(target["evidenceId"])
            except (HTTPException, ValueError, TypeError, KeyError, OSError):
                unavailable += 1
        for selection in meta.get("selectedFileVersions", []):
            try:
                from ..local_files.policy import citation_fields

                source = "local_file:" + selection["fileId"]
                refs, _ = service.journal.verify_sources(
                    owner, (source,), session_id=session_id, db=db
                )
                ids = selection.get("locationIds")
                records = db.execute(
                    "SELECT * FROM local_file_locations_read WHERE file_id=? AND parse_version=? AND (? IS NULL OR location_id IN (SELECT value FROM json_each(?))) ORDER BY ordinal,location_id LIMIT 51",
                    (
                        selection["fileId"],
                        selection["parseVersion"],
                        None if ids is None else 1,
                        json.dumps(ids or []),
                    ),
                ).fetchall()
                if not records:
                    raise ValueError("unavailable file context")
                group = [
                    dict(
                        resourceId=row["node_id"],
                        text=row["text"],
                        sourceId=source,
                        sourceType="local_file",
                        sourceArchived=False,
                        sourcePath=row["title"],
                        title=row["title"],
                        level=3,
                        score=None,
                        scoreKind="selected_excerpt" if ids else "explicit_full_context",
                        modelId=None,
                        **citation_fields(db, row["node_id"]),
                    )
                    for row in records
                ]
                accepted.append((group, (source,), (), refs))
                current = db.execute(
                    "SELECT f.filename,v.coverage_json FROM local_files f JOIN local_file_versions v USING(file_id) WHERE f.file_id=? AND v.parse_version=? AND f.deleted_at IS NULL",
                    (selection["fileId"], selection["parseVersion"]),
                ).fetchone()
                if not current:
                    raise ValueError("unavailable version")
                coverage = json.loads(current["coverage_json"])
                cited = any(item["resourceId"] in attached for item in group)
                used = "已引用" if cited else "本轮未引用"
                if not cited and selection.get("selection", {}).get("mode") == "representative":
                    used = "仅取部分段落，本轮未引用"
                if ids is None and (coverage.get("missing") or coverage.get("issues")):
                    used += " · 部分页面不可读或待复核"
                pages = sorted(
                    {s["location"]["page"] for s in group if s.get("location", {}).get("page")}
                )
                status = f"{current['filename']} · {used} · 取到 {selection['segmentCount']} 段"
                if pages:
                    status += (
                        " · "
                        + ("已展示部分页码 " if len(pages) > 12 else "页码 ")
                        + "、".join(map(str, pages[:12]))
                    )
                statuses.append((source, status))
                selected_contexts.append(
                    dict(
                        {
                            k: v
                            for k, v in selection.items()
                            if k not in {"locationIds", "selection"}
                        },
                        contextStatus="sent" if meta.get("answerContextSent") else "prepared",
                    )
                )
            except (AgentRuntimeError, ValueError, TypeError, KeyError):
                unavailable += 1
        # Recheck only accepted groups, preserving other legal tool results if
        # a different receipt has expired or is revoked at the final boundary.
        hits = []
        authorized = set()
        for group, roots, retained, recorded_refs in accepted:
            try:
                current_refs, _ = service.journal.verify_sources(
                    owner, roots, retained_source_ids=retained, session_id=session_id, db=db
                )
                if set(current_refs) != set(recorded_refs):
                    raise ValueError("tool lineage changed during read")
                authorized.update(roots)
                hits.extend(group)
            except (AgentRuntimeError, ValueError):
                unavailable += 1
        scope = {}
        readings = [label for source, label in statuses if source in authorized]
        seen_ids = {item["fileId"] for item in selected_contexts}
        for chip in meta.get("request", {}).get("references", []):
            if chip.get("fileId") and chip["fileId"] not in seen_ids:
                try:
                    service.journal.verify_sources(
                        owner, ("local_file:" + chip["fileId"],), session_id=session_id, db=db
                    )
                    item = db.execute(
                        "SELECT filename FROM local_files WHERE file_id=? AND deleted_at IS NULL",
                        (chip["fileId"],),
                    ).fetchone()
                    if item:
                        readings.append(item[0] + " · 本轮未用")
                except AgentRuntimeError:
                    unavailable += 1
            if chip["kind"] == "project" and chip.get("evidenceId") not in card_evidence_ids:
                readings.append("项目资料仅有标识或标题，暂无正文")
        if readings:
            scope["materialReadings"] = readings
        if attached:
            # Put verified citations first so a capped history card still exposes their positions.
            for hit in hits:
                hit["cited"] = hit.get("resourceId") in attached
            hits.sort(key=lambda hit: not hit["cited"])
        if summary:
            text, states, roots, retained, recorded_refs = summary
            try:
                current, _ = service.journal.verify_sources(
                    owner, roots, retained_source_ids=retained, session_id=session_id, db=db
                )
                if set(current) == set(recorded_refs):
                    scope["summary"] = text
                    if states is not None and (hits or not unavailable):
                        scope["sources"] = states
            except AgentRuntimeError:
                unavailable += 1
        result = service.skills.bounded_items(
            "hits",
            hits,
            limit=50,
            turnId=turn_id,
            sessionId=session_id,
            status="unavailable"
            if unavailable and not hits
            else "ready"
            if rows or selected_contexts or readings
            else "not_recorded",
            unavailableCount=unavailable,
            callsTruncated=len(rows) > 20,
            selectedFileContexts=selected_contexts,
            **scope,
        )
    service._recovery_session(owner, session_id)
    return result
