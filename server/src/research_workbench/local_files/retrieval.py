"""Local-file selection policy and evidence materialization for every retrieval path."""

import json
import re

from ..agent_runtime.sse import fail
from ..agent_storage.queries import bind_groups
from .policy import allowed, citation_fields, selected_ranges
from .service import uuid_value


def owner_fts_cursor(db, expression, scope):
    """Literal owner FTS with source-diverse candidates for ordinary turns."""
    if not expression:
        return None
    base = (
        "FROM kb_nodes_fts JOIN kb_nodes n ON n.id=kb_nodes_fts.rowid "
        "JOIN kb_sources s ON s.source_key=n.source_id WHERE kb_nodes_fts MATCH ? "
    )
    if not scope:
        return db.execute(
            "SELECT n.*,s.source_type,s.source_id AS original_source_id,rank AS fts_rank "
            + base
            + "ORDER BY fts_rank,node_id",
            (expression,),
        )
    # Materialize only identities/ranks, not original bodies. Window ordering
    # admits a best hit from each document before its next hit; the caller's
    # existing authorization, cancellation and 20-item cap remain unchanged.
    select = "SELECT n.id AS node_rowid,n.source_id AS document_source,rank AS fts_rank " + base
    query, values = select, (expression,)
    if not scope.get("quoted"):
        terms = expression.split(" AND ")
        pairs = [term for term in terms if term[1:-1].isascii() or len(term[1:-1]) == 2]
        if len(pairs) > 1:
            query = (
                select
                + "AND s.source_type!='local_file' UNION ALL "
                + select
                + "AND s.source_type='local_file' "
            )
            values = (expression, " OR ".join(pairs))
    return db.execute(
        "WITH matches AS MATERIALIZED (" + query + "), ranked AS ("
        "SELECT *,row_number() OVER (PARTITION BY document_source ORDER BY fts_rank,node_rowid) AS document_position FROM matches) "
        "SELECT n.*,s.source_type,s.source_id AS original_source_id,r.fts_rank "
        "FROM ranked r JOIN kb_nodes n ON n.id=r.node_rowid JOIN kb_sources s ON s.source_key=n.source_id "
        "ORDER BY r.document_position,r.fts_rank,n.node_id",
        values,
    )


def filter_refs(context, db, refs):
    excluded = set(getattr(context.state, "excluded_file_ids", ()))
    if not excluded:
        return
    refs = set(refs)
    if any("local_file:" + identity in refs for identity in excluded):
        raise fail("stream_resume_unavailable")
    for slots, group in bind_groups(refs):
        for (identity,) in db.execute(
            f"SELECT source_id FROM kb_sources WHERE source_type='local_file' AND source_key IN ({slots})",
            group,
        ):
            if identity in excluded:
                raise fail("stream_resume_unavailable")


def verify_derived_range(context, db, row, refs):
    """Only an exact in-range note target can prove a derived node is in scope."""
    for key in refs:
        if not key.startswith("local_file:"):
            continue
        identity = key.removeprefix("local_file:")
        locations, pages = selected_ranges(context.state, identity)
        if not locations and not pages:
            continue
        # Summary and memory nodes do not carry a verified physical location.
        # Absolute TXT selections may span multiple locations.
        if not row["note_id"]:
            raise fail("stream_resume_unavailable")
        wire = db.execute(
            "SELECT body FROM kb_nodes WHERE note_id=? AND kind='notes_wire_metadata'",
            (row["note_id"],),
        ).fetchone()
        target = json.loads(wire[0]).get("target", {}) if wire else {}
        if target.get("fileId") != identity or "textSelection" in target:
            raise fail("stream_resume_unavailable")
        page = db.execute(
            "SELECT l.page_number FROM local_file_locations l JOIN local_files f "
            "ON f.file_id=l.file_id AND f.parse_version=l.parse_version "
            "WHERE l.file_id=? AND l.parse_version=? AND l.location_id=?",
            (identity, target.get("parseVersion"), target.get("locationId")),
        ).fetchone()
        if not page or (target["locationId"] not in locations and page[0] not in pages):
            raise fail("stream_resume_unavailable")


def validate_exclusions(service, owner, session_id, value, references):
    if type(value) is not list or len(value) > 100:
        raise fail("invalid_request")
    result = []
    try:
        with service.kb_store.connection(owner) as db:
            for identity in value:
                identity = uuid_value(identity)
                if identity in {c.get("fileId") for c in references}:
                    raise fail("invalid_request")
                # Exclusion never grants access. Keep an owned identity excluded
                # on retry even after it was deleted or left this session's scope.
                owned = db.execute(
                    "SELECT 1 FROM local_files_read WHERE file_id=?", (identity,)
                ).fetchone()
                revoked = db.execute(
                    "SELECT 1 FROM kb_tombstones WHERE source_type='local_file' AND source_id=? AND permanently_blocked=1",
                    (identity,),
                ).fetchone()
                if not (owned or revoked):
                    raise fail("not_found")
                if identity not in result:
                    result.append(identity)
    except Exception as error:
        if hasattr(error, "code"):
            raise
        raise fail("invalid_request") from None
    return result


def selected_hits(runtime, context, query):
    # A selected document can be summarized without a lexical match. Representative
    # sections are bounded and preserve each leaf's persistent physical location.
    selected = {c["fileId"] for c in context.state.references if c.get("kind") == "local_file"}
    hits = []
    refs = set()
    lineage = {}
    from ..agent_storage.user_kb_store import build_safe_fts_query

    expression = build_safe_fts_query(query)
    with runtime.service.kb_store.connection(context.owner_user_id) as db:
        for file_id in (
            [] if getattr(context.state, "full_file_context", None) else sorted(selected)
        ):
            chosen = next(
                c.get("parseVersion")
                for c in context.state.references
                if c.get("fileId") == file_id
            )
            source = "local_file:" + file_id
            candidates = []
            overview = any(
                word in query.lower()
                for word in ("概述", "总结", "全文", "summary", "summarize", "overview")
            )
            if expression and not overview:
                candidates = db.execute(
                    """SELECT n.* FROM kb_nodes_fts JOIN kb_nodes n ON n.id=kb_nodes_fts.rowid
                    WHERE kb_nodes_fts MATCH ? AND n.source_id=? AND n.level=3 AND n.node_id IN (SELECT node_id FROM local_file_locations WHERE parse_version=?) ORDER BY rank,n.node_id LIMIT 12""",
                    (expression, source, chosen),
                ).fetchall()
            if expression and not candidates and not overview:
                candidates = db.execute(
                    "SELECT n.* FROM kb_nodes_fts JOIN kb_nodes n ON n.id=kb_nodes_fts.rowid "
                    "WHERE kb_nodes_fts MATCH ? AND n.source_id=? AND n.level=3 AND n.node_id IN (SELECT node_id FROM local_file_locations WHERE parse_version=?) ORDER BY rank,n.node_id LIMIT 12",
                    (expression.replace(" AND ", " OR "), source, chosen),
                ).fetchall()
            page_match = re.search(r"第\s*(\d+)\s*页|page\s+(\d+)", query, re.I)
            if page_match:
                requested_page = int(next(v for v in page_match.groups() if v))
                candidates = db.execute(
                    "SELECT n.* FROM kb_nodes n JOIN local_file_locations l ON l.node_id=n.node_id WHERE l.file_id=? "
                    "AND json_extract(l.location_json,'$.page')=? AND l.parse_version=? ORDER BY l.ordinal LIMIT 12",
                    (file_id, requested_page, chosen),
                ).fetchall()
            if overview:
                # Pick substantive text per page/heading, then spread the budget
                # across the document instead of retrieving only heading labels.
                representatives = {}
                for item in db.execute(
                    "SELECT node_id,ordinal,length(text) AS size,json_extract(location_json,'$.page') AS page,json_extract(location_json,'$.heading') AS heading FROM local_file_locations_read WHERE file_id=? AND parse_version=? ORDER BY ordinal",
                    (file_id, chosen),
                ):
                    section = item["page"] or item["heading"] or item["ordinal"]
                    previous = representatives.get(section)
                    if previous is None or item["size"] > previous["size"]:
                        representatives[section] = dict(item)
                choices = sorted(representatives.values(), key=lambda item: item["ordinal"])
                if len(choices) > 12:
                    choices = [choices[round(i * (len(choices) - 1) / 11)] for i in range(12)]
                candidates = [
                    db.execute(
                        "SELECT * FROM kb_nodes WHERE node_id=?", (item["node_id"],)
                    ).fetchone()
                    for item in choices
                ]
            for row in candidates:
                own, archived = runtime.authorize_node(context, db, row)
                refs.update(own)
                lineage[row["node_id"]] = (own, ())
                hits.append(
                    dict(
                        resourceId=row["node_id"],
                        sourceId=source,
                        sourceType="local_file",
                        text=row["body"],
                        title=row["title"],
                        sourcePath=row["title"],
                        level=3,
                        sourceArchived=False,
                        score=None,
                        scoreKind="retrieval_relevance",
                        modelId="fts5_local",
                        **citation_fields(db, row["node_id"]),
                    )
                )
        for chip in context.state.references:
            if chip.get("kind") == "daily_report":
                source = db.execute(
                    "SELECT * FROM kb_sources WHERE source_type='public_daily' AND (source_id=? OR source_key=?)",
                    (chip["dailyReportId"], chip["dailyReportId"]),
                ).fetchone()
                if not source or source["source_version"] != chip["dailyVersion"]:
                    raise fail("version_conflict")
                rows = db.execute(
                    "SELECT * FROM kb_nodes WHERE source_id=? AND body!='' AND note_id IS NULL AND memory_id IS NULL ORDER BY id LIMIT 12",
                    (source["source_key"],),
                ).fetchall()
                for row in rows:
                    own, archived = runtime.authorize_node(context, db, row)
                    refs.update(own)
                    lineage[row["node_id"]] = (own, ())
                    hits.append(
                        dict(
                            resourceId=row["node_id"],
                            sourceId=row["source_id"],
                            sourceType="public_daily",
                            title=row["title"] or source["title"],
                            sourcePath=chip["label"],
                            text=row["body"][:2500],
                            sourceArchived=archived,
                            score=None,
                            modelId=None,
                            level=row["level"],
                        )
                    )
                continue
            if chip.get("kind") != "note":
                continue
            for row in db.execute(
                "SELECT * FROM kb_nodes WHERE note_id=? AND kind!='notes_wire_metadata' AND body!='' ORDER BY id",
                (chip["noteId"],),
            ):
                own, archived = runtime.authorize_node(context, db, row)
                retained = own if row["retention_class"] != "source_excerpt" else ()
                refs.update(own)
                lineage[row["node_id"]] = (own, retained)
                hits.append(
                    dict(
                        resourceId=row["node_id"],
                        sourceId=row["source_id"],
                        sourceType="note",
                        contentKind="个人笔记"
                        if row["retention_class"] == "user_note"
                        else "划线原文",
                        noteId=chip["noteId"],
                        text=row["body"][:3000],
                        textTruncated=len(row["body"]) > 3000,
                        title=row["title"] or chip["label"],
                        sourcePath=chip["label"],
                        sourceArchived=archived,
                        score=None,
                        scoreKind="retrieval_relevance",
                        modelId=None,
                        level=3,
                    )
                )
    return hits, refs, lineage


def enrich_output(runtime, context, output):
    from ..agent_runtime.skill_contract import SkillOutput

    data = dict(output.data)
    hits = data.get("hits")
    if type(hits) is not list:
        return output
    files = set()
    updated = []
    with (
        runtime.service.kb_store.connection(context.owner_user_id) as db,
        runtime.service.control_store.connection() as control,
    ):
        for original in hits:
            hit = dict(original)
            if hit.get("resourceId"):
                fields = citation_fields(db, hit["resourceId"])
                hit.update(fields)
                if fields:
                    files.add(fields["fileId"])
                    hit["filename"] = db.execute(
                        "SELECT filename FROM local_files_read WHERE file_id=?", (fields["fileId"],)
                    ).fetchone()[0]
            updated.append(hit)
        # Also report missing pages on selected documents when retrieval has no hit.
        files.update(c["fileId"] for c in context.state.references if c.get("kind") == "local_file")
        coverage = []
        for file_id in sorted(files):
            # The scoped context already carries the permitted diagnostics.
            # Never reattach a whole-file coverage report to a search hit.
            if any(selected_ranges(context.state, file_id)):
                continue
            if not allowed(
                db, file_id, context.session_id, control=control, owner=context.owner_user_id
            ):
                raise fail("not_found")
            row = db.execute(
                "SELECT parse_version,coverage_json FROM local_files_read WHERE file_id=?",
                (file_id,),
            ).fetchone()
            chosen = next(
                (
                    c.get("parseVersion")
                    for c in context.state.references
                    if c.get("fileId") == file_id
                ),
                row["parse_version"],
            )
            saved = db.execute(
                "SELECT coverage_json FROM local_file_versions WHERE file_id=? AND parse_version=?",
                (file_id, chosen),
            ).fetchone()
            value = json.loads(saved[0] if saved else row["coverage_json"])
            coverage.append(
                dict(
                    fileId=file_id,
                    parseVersion=chosen,
                    totalPages=value.get("totalPages", 0),
                    usablePages=value.get("usablePages", []),
                    missing=value.get("missing", [])[:12],
                    missingTruncated=len(value.get("missing", [])) > 12,
                    issues=value.get("issues", [])[:6],
                )
            )
    if not files:
        return output
    data["hits"] = updated
    if coverage:
        data["fileCoverage"] = coverage
        data["coverageNotice"] = (
            "选文与检索命中分别列出，未送入本轮的段落不能作为依据。已识别页数不代表缺失区域已经可读，须依据各版本的 coverage 说明缺口。"
            if getattr(context.state, "full_file_context", None)
            else "本轮仅取材下列片段；概述整篇时说明取材范围，问到缺失页/区域时说明缺口。文件的已识别总页数不代表本轮已取材的页数。无命中时说明未找到依据。"
        )
    # Preserve the existing 32 KB tool evidence budget including new locations.
    while len(json.dumps(data, ensure_ascii=False).encode()) > 29000 and data["hits"]:
        data["hits"].pop()
    while len(json.dumps(data, ensure_ascii=False).encode()) > 29000 and data.get("fileCoverage"):
        data["fileCoverage"].pop()
        data["fileCoverageTruncated"] = True
    if "returnedSections" in data:
        data["returnedSections"] = len(data["hits"])
        data["omittedSections"] = max(
            0, data.get("totalSections", len(data["hits"])) - len(data["hits"])
        )
        data["truncated"] = bool(data.get("truncated") or data["omittedSections"])
    context.state.local_file_evidence = set(getattr(context.state, "local_file_evidence", ())) | {
        h["resourceId"] for h in data["hits"] if h.get("fileId")
    }
    # Bound lineage to text actually supplied to the answer model.
    result = runtime._selected_search_output(
        SkillOutput(
            data,
            output.source_refs,
            output.citations,
            output.source_archived,
            output.retained_source_ids,
            output.hit_sources,
        ),
        data,
    )
    return SkillOutput(
        result.data,
        tuple(sorted(set(result.source_refs) | {"local_file:" + f for f in files})),
        result.citations,
        result.source_archived,
        result.retained_source_ids,
        result.hit_sources,
    )
