"""Explicit selections bypass lexical retrieval; originals remain owner-private."""

import hashlib
import json

from ..agent_runtime.sse import fail
from .policy import allowed, citation_fields


def selected_context(service, state):
    """Read one immutable published version per selected file, in selection order."""
    files, seen, evidence, sources = [], set(), set(), set()
    config = getattr(service.answer_generator, "config", None)
    byte_floor = 0
    cap = (
        min(config.max_request_bytes, config.context_window_tokens - config.max_tokens - 1024)
        if config
        else None
    )
    with (
        service.kb_store.connection(state.owner_user_id) as db,
        service.control_store.connection() as control,
    ):
        for chip in state.references:
            if chip.get("kind") != "local_file" or chip["fileId"] in seen:
                continue
            identity, version = chip["fileId"], chip["parseVersion"]
            if identity in getattr(state, "excluded_file_ids", ()):
                raise fail("invalid_request")
            seen.add(identity)
            row = db.execute(
                "SELECT * FROM local_files WHERE file_id=? AND deleted_at IS NULL", (identity,)
            ).fetchone()
            if row is None or not allowed(
                db, identity, state.session_id, control=control, owner=state.owner_user_id
            ):
                raise fail("not_found")
            if row["parse_version"] is None or row["state"] not in {"ready", "processing"}:
                raise fail("version_conflict")
            published = db.execute(
                "SELECT coverage_json FROM local_file_versions WHERE file_id=? AND parse_version=?",
                (identity, version),
            ).fetchone()
            if published is None:
                raise fail("version_conflict")
            segments = []
            for location in db.execute(
                "SELECT * FROM local_file_locations_read WHERE file_id=? AND parse_version=? ORDER BY ordinal,location_id",
                (identity, version),
            ):
                node = db.execute(
                    "SELECT body FROM kb_nodes WHERE node_id=?", (location["node_id"],)
                ).fetchone()
                if node is None or node[0] != location["text"]:
                    raise fail("not_found")
                byte_floor += len(location["text"].encode())
                if cap is not None and byte_floor > cap:
                    raise fail("local_file_context_too_large")
                segments.append(
                    dict(
                        resourceId=location["node_id"],
                        text=location["text"],
                        title=location["title"],
                        **citation_fields(db, location["node_id"]),
                    )
                )
                evidence.add(location["node_id"])
            if not segments:
                raise fail("version_conflict")
            files.append(
                dict(
                    fileId=identity,
                    parseVersion=version,
                    filename=row["filename"],
                    coverage=json.loads(published[0]),
                    segments=segments,
                )
            )
            sources.add("local_file:" + identity)
    state.local_file_evidence = evidence
    service.track_sources(state, sources)
    service.verify_sources(state, sources)
    return files


async def prepare_selected_context(service, state, query):
    from ..agent_runtime.engine import SkillContext

    if not any(chip.get("kind") == "local_file" for chip in state.references):
        return
    context = SkillContext(service.skills, state)
    settings = service.skills.settings(context)
    for chip in state.references:
        flag = {
            "report": "use_reports",
            "section": "use_reports",
            "note": "use_notes",
            "daily_report": "use_public_daily",
            "public_selection": "use_public_daily",
        }.get(chip["kind"])
        if flag and not settings[flag]:
            from ..agent_runtime.engine import SkillNotAllowedError

            raise SkillNotAllowedError()
    state.full_file_context = selected_context(service, state)
    # The existing selected report/note rules are bounded independently of files.
    selected = await service.skills._private_decision_search(context, query)
    service.track_sources(state, selected.source_refs, selected.retained_source_ids)
    service.verify_sources(state, selected.source_refs)
    required = dict(selectedMaterials=selected.data)
    selections = []
    for chip in state.references:
        if chip["kind"] == "public_selection":
            item = service.references.public_selection(chip)
            service.register_public_source(state, item["target"], item["highlightText"])
            selections.append(dict(target=item["target"], excerpt=item["highlightText"]))
        elif chip["kind"] == "section" and "anchor" in chip:
            item = service.references.private_selection(state.owner_user_id, chip, context=context)
            selections.append(dict(target=item["target"], excerpt=item["highlightText"]))
    if selections:
        required["selectedContent"] = service.skills.bounded_items("items", selections)
    state.required_answer_data = required
    preflight = getattr(service.answer_generator, "preflight", None)
    if preflight is not None:
        preflight(context=context, query=query)
    with service.kb_store.transaction(state.owner_user_id) as db:
        service.journal.persist_refs(
            state.owner_user_id,
            db,
            {"local_file:" + file["fileId"] for file in state.full_file_context},
            "turn",
            state.turn_id,
            session_id=state.session_id,
        )
    # No original text is duplicated into history, events or performance logs.
    service.journal.update_metadata(
        state.owner_user_id,
        state.turn_id,
        selectedFileVersions=[
            dict(
                fileId=f["fileId"],
                parseVersion=f["parseVersion"],
                segmentCount=len(f["segments"]),
                contentSha256=hashlib.sha256(
                    json.dumps(f["segments"], ensure_ascii=False, sort_keys=True).encode()
                ).hexdigest(),
            )
            for f in state.full_file_context
        ],
    )
