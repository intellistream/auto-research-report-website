"""Private, per-conversation pointers. Never store excerpts or model answers here."""

import json

from fastapi import HTTPException

from .reference_contract import clean_string, validate_chips
from .sse import fail


def remember_upload(db, session_id, file_id, study_id):
    session = db.execute(
        "SELECT study_id FROM agent_sessions WHERE session_id=? AND deleted_at IS NULL AND archived_at IS NULL",
        (session_id,),
    ).fetchone()
    if not session or (study_id and session[0] != study_id):
        raise fail("not_found")
    if db.execute(
        "SELECT 1 FROM agent_session_materials WHERE session_id=? AND file_id=?",
        (session_id, file_id),
    ).fetchone():
        return True
    if (
        db.execute(
            "SELECT count(*) FROM agent_session_materials WHERE session_id=?", (session_id,)
        ).fetchone()[0]
        >= 16
    ):
        return False
    version = db.execute(
        "SELECT parse_version FROM local_files WHERE file_id=?", (file_id,)
    ).fetchone()[0]
    chip = dict(id="local:" + file_id, kind="local_file", fileId=file_id, label="上传文件")
    if version:
        chip["parseVersion"] = version
    db.execute(
        "INSERT INTO agent_session_materials VALUES(?,?,?,?)",
        (session_id, chip["id"], file_id, json.dumps(chip)),
    )
    return True


def check_count(db, session_id):
    if (
        db.execute(
            "SELECT count(*) FROM agent_session_materials WHERE session_id=?", (session_id,)
        ).fetchone()[0]
        > 16
    ):
        raise fail("invalid_request")


def project_pin(service, context, chip):
    """Resolve the project pin through its existing authorizer, including the exact locator."""
    from ..project_evidence.resolver import EvidenceResolver
    from ..research_contracts import ProjectEvidenceItem

    owner = context.owner_user_id
    project = service.live_session(owner, context.session_id)["study_id"]
    if not project:
        raise fail("not_found")
    service.project_settings(owner, project)
    with service.kb_store.connection(owner) as db, service.control_store.connection() as control:
        row = db.execute(
            "SELECT projection_json FROM agent_project_evidence WHERE study_id=? AND evidence_id=?",
            (project, chip["evidenceId"]),
        ).fetchone()
        if not row:
            raise fail("not_found")
        pin = ProjectEvidenceItem.model_validate_json(row[0])
        if (
            pin.id != chip["evidenceId"]
            or pin.pinnedRevision != chip["pinnedRevision"]
            or pin.projectId != project
        ):
            raise fail("version_conflict")
        try:
            actual = EvidenceResolver(
                service.kb_store,
                service.research_store,
                public_resolver=service.public_source_resolver,
                clock=service.clock,
            ).resolve(owner, project, db, control, pin.sourceKey, pin.pinnedRevision, pin.locator)
        except HTTPException as error:
            raise fail("version_conflict" if error.status_code == 409 else "not_found") from None
    return pin, actual


def project_chip(service, context, chip):
    pin, actual = project_pin(service, context, chip)
    project = pin.projectId
    base = dict(id=chip["id"], label=pin.sourceKey[:300])
    loc = pin.locator
    if actual.source_type == "card":
        return dict(
            chip,
            label=(actual.display_name or base["label"])
            + (" · " + loc.section if loc.section else " · 站内解读"),
        )
    if actual.kind == "local_file":
        result = dict(
            base,
            kind="local_file",
            fileId=actual.source_id,
            parseVersion=pin.pinnedRevision,
            evidenceId=pin.id,
            pinnedRevision=pin.pinnedRevision,
        )
        if loc.locationId:
            result["locationId"] = loc.locationId
        if loc.page:
            result["page"] = loc.page
        return result
    if actual.kind == "report_excerpt":
        result = dict(
            base,
            kind="report",
            reportId=actual.source_id,
            reportVersion=pin.pinnedRevision,
            studyId=project,
        )
        if loc.section:
            result.update(kind="section", sectionId=loc.section)
            if loc.section.startswith("/"):
                result["jsonPointer"] = loc.section
        elif loc.page is not None:
            raise fail("version_conflict")
        return result
    if actual.kind in {"daily", "topic"} and actual.source_type != "mod":
        target = (
            json.loads(actual.source_id)
            if actual.source_type == "public_daily"
            else dict(dailyReportId=pin.sourceKey, anchor=loc.section)
        )
        return dict(base, kind="public_selection", **target)
    return dict(chip, label=pin.sourceKey[:300] + " · 暂无正文")


def pointer(chip):
    result = {k: v for k, v in chip.items() if k != "nodeIds"}
    if "jsonPointer" in result or result["kind"] == "report":
        result.pop("nodeId", None)
    if chip["kind"] == "note":
        result["label"] = "个人笔记与划线"
    if "anchor" in result:
        result["label"] = "公开选文" if chip["kind"] == "public_selection" else "报告选段"
    return result


def session_materials(service, state, body=None):
    from .skill_contract import SkillContext

    owner, session_id = state.owner_user_id, state.session_id
    session = service.live_session(owner, session_id)
    context = SkillContext(service.skills, state)
    if session["study_id"]:
        service.project_settings(owner, session["study_id"])
    if body is not None:
        if body["studyId"] != session["study_id"] or session["archived_at"] is not None:
            raise fail("version_conflict")
        remove = body["remove"]
        if not isinstance(remove, list) or len(remove) > 32:
            raise fail("invalid_request")
        remove = [clean_string(key) for key in remove]
        additions = []
        for chip in validate_chips(body["add"]):
            resolved = service.references.resolve(owner, [chip], context=context)[0]
            additions.append(pointer(chip if chip["kind"] == "project" else resolved))
        with service.kb_store.transaction(owner) as db:
            current = db.execute(
                "SELECT study_id FROM agent_sessions WHERE session_id=? AND deleted_at IS NULL AND archived_at IS NULL",
                (session_id,),
            ).fetchone()
            if not current or current["study_id"] != body["studyId"]:
                raise fail("version_conflict")
            db.executemany(
                "DELETE FROM agent_session_materials WHERE session_id=? AND chip_id=?",
                [(session_id, key) for key in remove],
            )
            for chip in additions:
                file_id = chip.get("fileId")
                if file_id:
                    # Switching between an excerpt and the entire document is explicit.
                    db.execute(
                        "DELETE FROM agent_session_materials WHERE session_id=? AND file_id=? AND (? OR json_extract(chip_json,'$.locationId') IS NULL AND json_extract(chip_json,'$.page') IS NULL)",
                        (session_id, file_id, not (chip.get("locationId") or chip.get("page"))),
                    )
                db.execute(
                    "INSERT OR REPLACE INTO agent_session_materials VALUES(?,?,?,?)",
                    (session_id, chip["id"], file_id, json.dumps(chip, ensure_ascii=False)),
                )
            check_count(db, session_id)
            service.kb_store._bump(db)
    with service.kb_store.connection(owner) as db:
        rows = db.execute(
            "SELECT m.chip_json,f.state,f.parse_version,f.deleted_at FROM agent_session_materials m LEFT JOIN local_files f ON m.file_id=f.file_id WHERE m.session_id=? ORDER BY m.rowid",
            (session_id,),
        ).fetchall()
    result, pending = [], False
    for row in rows:
        chip = json.loads(row["chip_json"])
        if chip.get("fileId") and not chip.get("parseVersion") and row["deleted_at"] is None:
            pending |= row["state"] == "processing"
            if row["state"] in {"processing", "failed"}:
                continue
        try:
            if chip.get("fileId") and chip.get("parseVersion") != row["parse_version"]:
                raise fail("version_conflict")
            resolved = service.references.resolve(owner, [chip], context=context)[0]
            if chip["kind"] == "project":
                chip["label"] = resolved["label"]
                if resolved.get("sectionId"):
                    chip["label"] += " · 章节 " + resolved["sectionId"][:90]
                if resolved.get("anchor"):
                    chip["label"] += " · 选段"
            else:
                chip = pointer(resolved)
            result.append(chip)
        except HTTPException as error:
            changed = error.status_code == 409 and row["deleted_at"] is None
            result.append(
                dict(
                    id=chip["id"],
                    kind=chip["kind"],
                    label="版本已变化，请重新选择" if changed else "资料已失效，请移除或重新授权",
                    unavailable=True,
                    **({"fileId": chip["fileId"]} if chip.get("fileId") else {}),
                )
            )
    return dict(references=result, pending=pending, studyId=session["study_id"])
