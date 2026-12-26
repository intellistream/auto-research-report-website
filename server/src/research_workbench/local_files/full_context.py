"""Resolve each selection independently; only scoped excerpts leave owner storage."""

import hashlib
import json

from ..agent_runtime.sse import fail
from .policy import location_filter, selected_ranges, verify_selected_versions

MAX_CONTEXT_SEGMENTS = 12000
MAX_CONTEXT_TEXT_BYTES = 16 * 1024 * 1024


def selected_context(service, state):
    """Read one immutable published version per selected file, in selection order."""
    files, seen, sources = [], set(), set()
    from ..agent_runtime.context_work import check_cancelled

    text_bytes, visited = 0, 0
    remaining_files = len(
        {chip["fileId"] for chip in state.references if chip.get("kind") == "local_file"}
    )
    state.selected_file_revisions = {}
    with (
        service.kb_store.connection(state.owner_user_id) as db,
        service.control_store.connection() as control,
    ):
        verify_selected_versions(db, control, state)
        for chip in state.references:
            check_cancelled(state)
            if chip.get("kind") != "local_file" or chip["fileId"] in seen:
                continue
            identity, version = chip["fileId"], chip["parseVersion"]
            if identity in getattr(state, "excluded_file_ids", ()):
                raise fail("invalid_request")
            seen.add(identity)
            row = db.execute(
                "SELECT * FROM local_files WHERE file_id=? AND deleted_at IS NULL", (identity,)
            ).fetchone()
            if row is None:
                raise fail("source_deleted")
            if row["parse_version"] is None or row["state"] not in {"ready", "processing"}:
                raise fail("version_conflict")
            state.selected_file_revisions[identity] = tuple(
                row[key] for key in ("parse_version", "sha256", "updated_at")
            )
            published = db.execute(
                "SELECT coverage_json FROM local_file_versions WHERE file_id=? AND parse_version=?",
                (identity, version),
            ).fetchone()
            if published is None:
                verify_selected_versions(db, control, state)
                raise fail("version_conflict")
            # Legacy explicit lookups can replay an immutable old version. A
            # saved choice must be reconfirmed if its published version changed.
            if (
                row["parse_version"] != version
                and db.execute(
                    "SELECT 1 FROM agent_session_materials WHERE session_id=? AND file_id=?",
                    (state.session_id, identity),
                ).fetchone()
            ):
                raise fail("version_conflict")
            restriction, values = location_filter(state, identity)
            predicate = "file_id=? AND parse_version=?" + restriction
            params = (identity, version, *values)
            stats = db.execute(
                "SELECT count(*),COALESCE(sum(length(CAST(text AS BLOB))),0) FROM local_file_locations_read WHERE "
                + predicate,
                params,
            ).fetchone()
            segments = []
            # Reserve each remaining file a share before reading any segments;
            # one large selection must not consume the later files' read cap.
            remaining = (MAX_CONTEXT_SEGMENTS - visited) // remaining_files
            byte_share = (MAX_CONTEXT_TEXT_BYTES - text_bytes) // remaining_files
            remaining_files -= 1
            if remaining <= 0 or byte_share <= 0:
                raise fail("local_file_context_too_large")
            stride = max(
                1,
                (stats[0] + remaining - 1) // remaining,
                (stats[1] + byte_share - 1) // byte_share,
            )
            file_text_bytes = 0
            for location in db.execute(
                "SELECT * FROM local_file_locations_read WHERE "
                + predicate
                + " AND ordinal % ? = 0 ORDER BY ordinal,location_id LIMIT ?",
                (*params, stride, remaining),
            ):
                check_cancelled(state)
                visited += 1
                size = len(location["text"].encode())
                if file_text_bytes + size > byte_share:
                    break
                file_text_bytes += size
                text_bytes += size
                segments.append(
                    dict(
                        resourceId=location["node_id"],
                        text=location["text"],
                        title=location["title"],
                        fileId=identity,
                        parseVersion=version,
                        locationId=location["location_id"],
                        location=json.loads(location["location_json"]),
                        representation=location["representation"],
                        aiReviewed=bool(location["ai_reviewed"]),
                    )
                )
            if not segments:
                raise fail("local_file_context_too_large" if stats[0] else "version_conflict")
            files.append(
                dict(
                    fileId=identity,
                    parseVersion=version,
                    filename=row["filename"],
                    coverage=json.loads(published[0]),
                    contextStats=dict(totalSegments=stats[0], textBytes=stats[1]),
                    segments=segments,
                )
            )
            if restriction:
                # Whole-file diagnostics can disclose unrelated page/region locations.
                pages = {seg["location"].get("page") for seg in segments} - {None}
                _, whole_pages = selected_ranges(state, identity)
                coverage = files[-1]["coverage"]
                files[-1]["coverage"] = dict(
                    usablePages=sorted(pages),
                    **{
                        field: [
                            item
                            for item in coverage.get(field, [])
                            if item.get("page") in whole_pages
                        ]
                        for field in ("missing", "issues")
                    },
                )
                files[-1]["selection"] = dict(
                    mode="exact",
                    selectedSegments=len(segments),
                    totalSegments=stats[0],
                    notice=(
                        "这里是直接选中的页或段落。其他检索命中按各自来源和位置单独列出。"
                        if getattr(state, "material_scope", None)
                        else "仅可使用用户选定的页或段落。范围外的内容未知。"
                    ),
                )
            sources.add("local_file:" + identity)
    state.local_file_evidence = {s["resourceId"] for file in files for s in file["segments"]}
    service.track_sources(state, sources)
    service.verify_sources(state, sources)
    state.full_file_context_bytes = json.dumps(
        files, ensure_ascii=False, separators=(",", ":")
    ).encode()
    return files


def check_selected_settings(context):
    feature_flags = {
        "report": "use_reports",
        "section": "use_reports",
        "note": "use_notes",
        "daily_report": "use_public_daily",
        "public_selection": "use_public_daily",
    }
    flags = {
        feature_flags[chip["kind"]]
        for chip in context.state.references
        if chip["kind"] in feature_flags
    }
    settings = context.runtime.settings(context)
    if any(not settings[flag] for flag in flags):
        from ..agent_runtime.skill_contract import SkillNotAllowedError

        raise SkillNotAllowedError()


async def prepare_selected_context(service, state, query):
    from ..agent_runtime.context_work import context_work
    from ..agent_runtime.skill_contract import SkillContext

    if not any(chip.get("kind") == "local_file" for chip in state.references):
        return
    check_budget = getattr(service.answer_generator, "check_budget", None)
    if check_budget is not None:
        check_budget(query)
    context = SkillContext(service.skills, state)
    await context.run_sync(check_selected_settings, content=False)
    state.full_file_context = await context_work(
        service,
        state,
        selected_context,
        publish=("local_file_evidence", "selected_file_revisions", "full_file_context_bytes"),
    )
    # The existing selected report/note rules are bounded independently of files.
    selected = await context.run_sync(
        lambda ctx: ctx.runtime._selected_decision_evidence(ctx, query, mandatory=True)
    )
    service.track_sources(state, selected.source_refs, selected.retained_source_ids)
    await context_work(
        service,
        state,
        lambda worker, snapshot: worker.verify_sources(snapshot, selected.source_refs),
        content=False,
    )
    required = dict(selectedMaterials=selected.data)
    selections = []
    for index, chip in enumerate(state.references):
        if chip["kind"] == "public_selection":
            item = service.references.public_selection(chip)
            service.register_public_source(state, item["target"], item["highlightText"])
            selections.append(dict(target=item["target"], excerpt=item["highlightText"]))
        elif chip["kind"] == "section" and "anchor" in chip:

            def resolve_selection(worker, snapshot, position=index):
                from ..agent_runtime.context_work import check_cancelled

                check_cancelled(snapshot)
                return worker.references.private_selection(
                    snapshot.owner_user_id,
                    snapshot.references[position],
                    context=SkillContext(worker.skills, snapshot),
                )

            item = await context_work(service, state, resolve_selection, content=False)
            selections.append(dict(target=item["target"], excerpt=item["highlightText"]))
    if selections:
        required["selectedContent"] = service.skills.bounded_items("items", selections)
    state.required_answer_data = required
    await preflight_selected(context, query)
    await context_work(service, state, persist_selected_context)


async def preflight_selected(context, query):
    import inspect

    preflight = getattr(context.runtime.service.answer_generator, "preflight", None)
    if preflight is not None:
        result = preflight(context=context, query=query)
        if inspect.isawaitable(result):
            await result


def persist_selected_context(service, state):
    with service.kb_store.transaction(state.owner_user_id) as db:
        service.journal.persist_refs(
            state.owner_user_id,
            db,
            {"local_file:" + file["fileId"] for file in state.full_file_context},
            "turn",
            state.turn_id,
            session_id=state.session_id,
        )
    # Preparation is not a record of model delivery. Only final assembly writes
    # selectedFileVersions with the exact positions that enter the request.
    prepared = getattr(state, "prepared_local_context", None)
    files = json.loads(prepared[1]) if prepared else state.full_file_context
    # No original text is duplicated into history, events or performance logs.
    service.journal.update_metadata(
        state.owner_user_id,
        state.turn_id,
        preparedFileVersions=[
            dict(
                fileId=f["fileId"],
                parseVersion=f["parseVersion"],
                segmentCount=len(f["segments"]),
                **(
                    dict(
                        locationIds=[s["locationId"] for s in f["segments"]],
                        selection=f["selection"],
                    )
                    if f.get("selection")
                    else {}
                ),
                contentSha256=hashlib.sha256(
                    json.dumps(f["segments"], ensure_ascii=False, sort_keys=True).encode()
                ).hexdigest(),
            )
            for f in files
        ],
    )
