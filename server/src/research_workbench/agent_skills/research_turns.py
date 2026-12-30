"""Private research history. All projections and mutations pass through ArtifactStore.access."""

import json
import re
from uuid import uuid4

from fastapi import HTTPException

from ..project_evidence.resolver import fail
from ..research_contracts import SkillArtifact
from . import evidence_packet as packets
from . import route_gate, stage_record
from .artifact_store import iso
from .judgment_context import require_current
from .output_verification import CAPACITY, LIMIT
from .paper_dossier import require_final, require_turn_base
from .paper_index import digest, index
from .run_events import append_event
from .workflow_specs import workflow


def guard(row, write=False):
    if row["state"] == "revoked":
        raise fail(409, "source_revoked")
    if row["workflow_version"] != "research-v2":
        raise fail(404, "not_found")
    if write and not packets.enabled():
        raise fail(409, "research_disabled")
    return json.loads(row["checkpoint_json"])


def document(db, row, aid, rev, now):
    cp = guard(row)
    record = db.execute(
        "SELECT body_json FROM agent_skill_artifacts WHERE run_id=? AND artifact_id=? AND revision=? AND readable_until>? AND state!='revoked'",
        (row["run_id"], aid, rev, now),
    ).fetchone()
    if not record:
        raise fail(404, "not_found")
    a = SkillArtifact.model_validate_json(record[0])
    route_gate.project(a, cp)
    text = a.markdown
    if len(text) >= CAPACITY:
        text += (stage_record.read(db, row, now, aid, None, None, True) or {}).get("markdown", "")
        if len(text) != cp.get("artifactChars", {}).get(aid):
            raise fail(409, "artifact_incomplete")
    return a, text


def block(text, key):
    lines = text.splitlines(keepends=True)
    n = int(key[1:]) - 1
    if n >= len(lines) or not lines[n].strip() or len(lines[n]) > 12000:
        raise fail(422, "invalid_block")
    return lines, n, lines[n].rstrip("\r\n")


def matching_turn(db, row, sid, body):
    # This runs inside the same owner write transaction as admission. Rebuild
    # the original fingerprint with each historical key, including pre-upgrade
    # records, without reading or copying a stored question.
    payload = body.fingerprint_payload()
    for child in db.execute(
        """SELECT r.run_id, r.request_key, json_extract(r.checkpoint_json,'$.requestDigest')
           FROM research_parent p JOIN agent_skill_runs r ON r.run_id=p.child_run
           WHERE p.parent_run=? AND p.parent_artifact=? AND p.parent_revision=?
             AND r.study_id=? AND r.session_id=? AND r.manifest_id=?
             AND r.state!='revoked' AND json_extract(r.checkpoint_json,'$.turn.intent')=?
           ORDER BY r.rowid DESC""",
        (
            body.ref.runId,
            body.ref.artifactId,
            body.ref.revision,
            row["study_id"],
            sid,
            row["manifest_id"],
            body.intent,
        ),
    ):
        if child[2] == digest([sid, payload | {"requestKey": child[1]}]):
            return child[0]
    return None


def create(store, actor, sid, body, after=None):
    ref = body.ref
    with store.access(actor, ref.runId, write=True) as (db, control, row, manifest):
        cp = guard(row, True)
        require_current(manifest)
        if row["session_id"] != sid:
            raise fail(404, "not_found")
        require_final(db, ref.runId, ref.artifactId, ref.revision)
        if body.judgmentRefs != manifest.judgmentRefs or body.expectedDigest != (
            manifest.digest if manifest.judgmentRefs else None
        ):
            error = fail(409, "judgment_confirmation_required")
            error.detail["message"] = (
                "请刷新历史并确认本轮使用原稿的全部固定判断及材料摘要，或重新预览材料另开任务。"
            )
            raise error
        fingerprint = digest([sid, body.fingerprint_payload()])
        prior = db.execute(
            "SELECT * FROM agent_skill_runs WHERE request_key=?", (body.requestKey,)
        ).fetchone()
        if prior:
            old = guard(prior)
            if old.get("requestDigest") != fingerprint:
                raise fail(409, "request_key_conflict")
            return prior["run_id"], False
        if store._request_key_used(db, body.requestKey):
            raise fail(409, "request_key_conflict")
        store._check_confirmation_key(db, body.requestKey)
        # Only an explicit repeat of the latest match may start another run.
        # Two tabs repeating the same predecessor cannot both win.
        match = matching_turn(db, row, sid, body)
        if match != after:
            if not match:
                raise fail(409, "request_key_conflict")
            return match, None
        if body.intent in ("revise", "append_ablation") and ref.artifactId in cp.get(
            "successors", {}
        ):
            raise fail(409, "revision_conflict")
        if body.expectedRevision != ref.revision:
            raise fail(409, "revision_conflict")
        if not body.query.strip() or re.search(
            r"https?://|local_file:|\[材料:|(?:新增|加入|另读|再读|查找|引入|扩展|超出|补充|添加).{0,12}(?:材料|论文|文献|文件|范围)|联网|外部检索|(?:add|include|use) (?:another|new|external)",
            body.query,
            re.I,
        ):
            raise fail(422, "confirmation_required")
        now = store.clock()
        a, text = document(db, row, ref.artifactId, ref.revision, now)
        _, _, target = block(text, ref.blockId)
        dossier = db.execute(
            "SELECT body_json,readable_until FROM research_dossier WHERE run_id=? AND id=? AND revision=?",
            (ref.runId, a.id, a.revision),
        ).fetchone()
        if not dossier:
            raise fail(409, "source_unavailable")
        data = json.loads(dossier[0])
        spans, issues = index(store, db, manifest, cp["paper"]["ranges"])
        if digest([spans, issues]) != cp["paper"]["index"]:
            raise fail(409, "source_unavailable")
        # A focused turn can reuse a fully read source only. An earlier
        # incremental revision of a completed run may itself still have gaps.
        if not packets.coverage(spans, data["sent"])["full"]:
            raise fail(409, "draft_not_accepted")
        # Explicit page/range requests must be contained by one authorized paper.
        pages = {}
        for span in spans.values():
            if span["page"]:
                pages.setdefault(span["sourceKey"], set()).add(span["page"])
        for match in re.finditer(
            r"(?:第\s*|\bpp?\.\s*)(\d{1,8})(?:\s*[-–至到]\s*(\d{1,8}))?\s*页?", body.query, re.I
        ):
            if match[0].startswith("第") and not match[0].endswith("页"):
                continue
            start, end = int(match[1]), int(match[2] or match[1])
            if end < start or not any(
                end - start < len(allowed) and all(p in allowed for p in range(start, end + 1))
                for allowed in pages.values()
            ):
                raise fail(422, "confirmation_required")
        locators = set(re.findall(r"\[材料:([^\]\s]+)(?: p\.(\d+))?\]", target))
        ids = [
            i
            for i in data["sent"]
            if i in spans and (spans[i]["evidenceId"], str(spans[i]["page"] or "")) in locators
        ]
        if not ids:
            # A heading or uncited line is not itself a sourced claim. Rank only
            # original sent evidence, preserving existing counterexamples below.
            sent = set(data["sent"])
            ids = [i for i in packets.order(spans, target, skill=row["skill_key"]) if i in sent][
                :12
            ]
        counter = [i for c in data["claims"] for i in c["counterSpanIds"]]
        if body.intent == "challenge":
            counter.extend(
                i
                for i in data["sent"]
                if i in spans
                and re.search(
                    r"反例|局限|然而|消融|however|contrary|except|ablation|limitation",
                    spans[i]["text"],
                    re.I,
                )
            )
            counter = list(dict.fromkeys(counter))
        ordered = packets.order(spans, body.query, skill=row["skill_key"])
        if any(i not in spans for i in ids + counter) or not ids:
            raise fail(409, "source_unavailable")
        # Keep the original support and recorded counterexamples before optional rereading.
        selected = list(dict.fromkeys(counter + ids + ordered[:12]))
        if db.execute(
            "SELECT 1 FROM agent_skill_stage_attempts a JOIN agent_skill_runs r ON a.run_id=r.run_id WHERE r.manifest_id=? AND a.billing_state='unknown_pending'",
            (row["manifest_id"],),
        ).fetchone():
            raise fail(409, "billing_reconciliation_required")
        question = json.dumps(
            dict(query=body.query, target=target, counterSpanIds=counter), ensure_ascii=False
        )
        store._quota(control, actor.owner, db)
        rid = str(uuid4())
        stage = workflow(row["skill_key"], "research-v2")[-1].stageKey
        edge = [ref.runId, a.id, a.revision]
        info = dict(
            intent=body.intent,
            kind=a.kind,
            ref=ref.model_dump(),
            spanIds=selected,
            digest=digest(question),
        )
        checkpoint = dict(
            paper=cp["paper"],
            parents=[edge],
            turn=info,
            completedStages=[],
            nextStage=stage,
            requestDigest=fingerprint,
            resumeKeys={},
        )
        db.execute(
            "INSERT INTO agent_skill_runs(run_id,study_id,session_id,manifest_id,skill_key,workflow_version,state,revision,request_key,checkpoint_json,created_at,updated_at) VALUES(?,?,?,?,?,'research-v2','queued',1,?,?,?,?)",
            (
                rid,
                row["study_id"],
                sid,
                row["manifest_id"],
                row["skill_key"],
                body.requestKey,
                json.dumps(checkpoint),
                now,
                now,
            ),
        )
        db.execute("INSERT INTO research_parent VALUES(?,?,?,?)", (rid, *edge))
        store._dependencies(db, manifest, "run", rid, 1)
        until = min(dossier[1], stage_record.cutoff(db, manifest, now, rid))
        db.execute(
            "INSERT INTO research_stage_record VALUES(?,?,1,-4,NULL,'call_cursor',?,?)",
            (rid, stage, question, until),
        )
        return rid, True


def change(db, row, cp, now):
    turn = cp["turn"]
    ref = turn["ref"]
    parent = db.execute("SELECT * FROM agent_skill_runs WHERE run_id=?", (ref["runId"],)).fetchone()
    base, text = document(db, parent, ref["artifactId"], ref["revision"], now)
    lines, n, before = block(text, ref["blockId"])
    aid, rev = db.execute(
        "SELECT artifact_id,revision FROM agent_skill_artifacts WHERE run_id=? ORDER BY revision LIMIT 1",
        (row["run_id"],),
    ).fetchone()
    _, after = document(db, row, aid, rev, now)
    insert = turn["intent"] == "append_ablation"
    lines[n] = (
        ((before + "\n\n") if insert else "") + after.rstrip("\r\n") + lines[n][len(before) :]
    )
    return (
        dict(
            op="insert" if insert else "replace", blockId=ref["blockId"], before=before, after=after
        ),
        base,
        "".join(lines),
        parent,
    )


def accept(store, actor, rid, body):
    with store.access(actor, rid, write=True) as (db, _, row, manifest):
        cp = guard(row, True)
        require_current(manifest)
        if row["state"] != "completed" or cp.get("turn", {}).get("intent") not in (
            "revise",
            "append_ablation",
        ):
            raise fail(409, "not_a_revision")
        require_turn_base(db, cp)
        diff, base, text, parent = change(db, row, cp, store.clock())
        if cp.get("acceptKey") == body.requestKey and body.expectedRevision == base.revision:
            return dict(runId=rid, artifactId=cp["accepted"], revision=base.revision + 1)
        if store._request_key_used(db, body.requestKey):
            raise fail(409, "request_key_conflict")
        store._check_confirmation_key(db, body.requestKey)
        previous = guard(parent)
        winner = previous.get("successors", {}).get(base.id)
        if winner or body.expectedRevision != base.revision:
            error = fail(409, "revision_conflict")
            error.detail.update(
                diff=diff, current=winner or dict(runId=base.runId, revision=base.revision)
            )
            raise error
        if len(text) > LIMIT:
            raise fail(422, "artifact_too_large")
        now = store.clock()
        until = stage_record.cutoff(db, manifest, now, rid)
        aid = str(uuid4())
        rev = base.revision + 1
        restricted = route_gate.limitations(text) if base.kind == "route_card" else []
        if base.kind == "experiment_plan":
            restricted = ["修改后须重新核实方法依据和研究决定。本次未执行实验。"]
        new = base.model_copy(
            update=dict(
                id=aid,
                runId=rid,
                revision=rev,
                state="partial" if restricted else "ready",
                markdown=text[:CAPACITY],
                readableUntil=iso(until),
                readLimitations=restricted + ["全稿数字、引文及幻灯片待重新核验"],
            )
        )
        db.execute(
            "INSERT INTO agent_skill_artifacts VALUES(?,?,?,?,?,'source_excerpt',?,?)",
            (aid, rid, rev, new.kind, new.model_dump_json(), until, new.state),
        )
        store._dependencies(db, manifest, "artifact", aid, rev)
        original = db.execute(
            "SELECT key_digest,body_json FROM research_dossier WHERE id=?", (base.id,)
        ).fetchone()
        data = json.loads(original[1])
        proposal = json.loads(
            db.execute("SELECT body_json FROM research_dossier WHERE run_id=?", (rid,)).fetchone()[
                0
            ]
        )
        data["sent"] = sorted(set(data["sent"]) | set(proposal["sent"]))
        data["cited"] = sorted(set(data["cited"]) | set(proposal["cited"]))
        data["locations"].update(proposal["locations"])
        data.update(
            revision=rev,
            claims=[],
            inherited=[],
            mechanisms=[],
            limitations=[],
            openQuestions=[],
            parents=cp["parents"],
        )
        db.execute(
            "INSERT INTO research_dossier VALUES(?,?,?,?,?,?,?)",
            (aid, rev, manifest.projectId, rid, original[0], json.dumps(data), until),
        )
        codes = ["numbers_pending", "citations_pending", "ppt_pending"]
        diagnostic = dict(
            stage="recheck",
            attempt=1,
            finish="stop",
            charsInBody=len(text),
            charsStored=len(text),
            elapsedMs=0,
            groups=0,
            atoms=0,
            located=0,
            supported=0,
            flagged=3,
            codes=[dict(code=c, count=1) for c in codes],
            issues=[
                dict(blockId=diff["blockId"], ordinal=0, code=c, validSpanIds=[]) for c in codes
            ],
            nextAction="review",
        )
        stage_record.save(db, rid, diagnostic, text, until, aid)
        result = dict(runId=rid, artifactId=aid, revision=rev)
        previous.setdefault("successors", {})[base.id] = result
        if new.kind == "route_card" and not restricted:
            cp["readyRoute"] = aid
        cp.update(accepted=aid, acceptKey=body.requestKey)
        cp.setdefault("artifactChars", {})[aid] = len(text)
        # Reports and outlines derived from this version also lose their verification.
        affected = [(rid, cp), (base.runId, previous)]
        for child in db.execute(
            "WITH RECURSIVE linked(id) AS (SELECT child_run FROM research_parent WHERE parent_run=? UNION SELECT p.child_run FROM research_parent p JOIN linked ON p.parent_run=linked.id) SELECT run_id,checkpoint_json FROM agent_skill_runs JOIN linked ON id=run_id WHERE run_id!=? AND state!='revoked'",
            (base.runId, rid),
        ):
            affected.append((child[0], json.loads(child[1])))
        for run, checkpoint in affected:
            checkpoint["recheck"] = codes
            db.execute(
                "UPDATE agent_skill_runs SET checkpoint_json=?,revision=revision+1,updated_at=? WHERE run_id=?",
                (json.dumps(checkpoint), now, run),
            )
        append_event(
            db,
            rid,
            "artifact.updated",
            dict(artifactId=aid, artifactRevision=rev, state=new.state),
            now,
        )
        return result


def action(store, db, control, actor, row, cp):
    if not packets.enabled():
        return "read"
    if row["state"] in ("running", "queued"):
        return "cancel"
    if (
        row["state"] not in ("failed", "partial")
        or not cp.get("nextStage")
        or cp.get("errorCode") == "store_failed"
        or store._unknown(db, row["run_id"])
    ):
        return "read"
    last = db.execute(
        "SELECT billing_state,state,attempt FROM agent_skill_stage_attempts WHERE run_id=? AND stage=? ORDER BY attempt DESC LIMIT 1",
        (row["run_id"], cp["nextStage"]),
    ).fetchone()
    if last and last[2] >= 2:
        return "read"
    if not last and cp.get("completedStages") and not cp.get("errorCode"):
        return "continue"
    if (
        last
        and last[0] == "none"
        and stage_record.settlement(
            store, control, row, actor.owner, cp["nextStage"], last[2], release=False
        )
        == ("none", 0)
    ):
        return "retry"
    return "confirm_cost"


def history(store, actor, sid, cursor):
    try:
        stamp, key = cursor.split(":", 1) if cursor else ("0", "")
        stamp = float(stamp)
        if not 0 <= stamp < 1e15 or cursor and not key:
            raise ValueError
    except ValueError:
        raise fail(422, "invalid_cursor") from None
    with store.kb.connection(actor.owner) as db:
        rows = db.execute(
            "SELECT created_at,run_id FROM agent_skill_runs WHERE session_id=? AND workflow_version='research-v2' AND state!='revoked' AND (created_at,run_id)>(?,?) ORDER BY created_at,run_id LIMIT 21",
            (sid, stamp, key),
        ).fetchall()
    items = []
    for created, rid in rows[:20]:
        try:
            with store.access(actor, rid) as (db, control, row, manifest):
                cp = guard(row)
                view = store._run_view(db, row, manifest)
                refs = sorted(view.artifacts, key=lambda a: a.revision)
                info = cp.get("turn", {})
                diag = stage_record.read(
                    db, row, store.clock(), refs[-1].id if refs else None, None, None, False
                )
                item = dict(
                    runId=rid,
                    sessionId=sid,
                    projectId=view.projectId,
                    createdAt=created,
                    revision=view.revision,
                    stage=view.phase,
                    state=view.state,
                    skillKey=view.skillKey,
                    summary=manifest.query[:120],
                    verification=diag,
                    artifactRefs=refs,
                    **(
                        dict(
                            judgmentRefs=view.judgmentRefs,
                            scopeDigest=manifest.digest,
                            judgmentsNeedReview=view.judgmentsNeedReview,
                        )
                        if view.judgmentRefs
                        else {}
                    ),
                    nextAction=None
                    if view.judgmentsNeedReview
                    else action(store, db, control, actor, row, cp),
                    errorCode=view.errorCode,
                    recheck=cp.get("recheck", []),
                    accepted=cp.get("accepted"),
                    successors=cp.get("successors", {}),
                    intent=info.get("intent"),
                    ref=info.get("ref"),
                    spanIds=info.get("spanIds", []),
                )
                if info:
                    item["summary"] = json.loads(packets.question(db, rid, cp, None))["query"]
                    if view.state == "completed" and info["intent"] in ("ask", "challenge"):
                        latest = refs[-1]
                        _, answer = document(db, row, latest.id, latest.revision, store.clock())
                        item["answer"] = answer[:600] + ("…" if len(answer) > 600 else "")
                    if view.state == "completed" and info["intent"] in (
                        "revise",
                        "append_ablation",
                    ):
                        item["diff"] = change(db, row, cp, store.clock())[0]
                if (
                    not info
                    and view.skillKey == "problem_definition"
                    and view.state == "completed"
                    and refs
                    and refs[-1].state == "partial"
                ):
                    # Use the server's gate decision, never infer intent from generated prose.
                    record = db.execute(
                        "SELECT json_extract(body_json,'$.readLimitations[0]') "
                        "FROM agent_skill_artifacts WHERE artifact_id=? AND run_id=? "
                        "AND revision=? AND state='partial' AND readable_until>?",
                        (refs[-1].id, rid, refs[-1].revision, store.clock()),
                    ).fetchone()
                    if record and record[0] in route_gate.PAUSED:
                        item["routeDecision"] = route_gate.PAUSED[record[0]]
                item["anchors"] = {}
                for record in db.execute(
                    "SELECT id,body_json FROM research_dossier WHERE run_id=?", (rid,)
                ):
                    locations = json.loads(record[1])["locations"]
                    anchors = {}
                    for location in locations.values():
                        source = location["sourceKey"]
                        page = location.get("page")
                        if source.startswith("local_file:") and page and location.get("locationId"):
                            anchors.setdefault(
                                (source, page),
                                dict(
                                    fileId=source[11:],
                                    parseVersion=location["parseVersion"],
                                    locationId=location["locationId"],
                                    location=dict(kind="pdf", page=page),
                                ),
                            )
                        elif (
                            source.startswith("local_file:")
                            and not page
                            and location.get("locationId")
                        ):
                            anchors.setdefault(
                                (source, location["locationId"]),
                                dict(
                                    fileId=source[11:],
                                    parseVersion=location["parseVersion"],
                                    locationId=location["locationId"],
                                    location=dict(kind="text"),
                                ),
                            )
                    item["anchors"][record[0]] = list(anchors.values())
                items.append(item)
        except HTTPException as exc:
            if exc.status_code not in (403, 404, 409):
                raise
    return dict(
        items=items,
        cursor=f"{rows[19][0]}:{rows[19][1]}" if len(rows) > 20 else None,
        writable=packets.enabled(),
    )
