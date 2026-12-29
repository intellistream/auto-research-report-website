"""Private, immutable artifact revisions. Only extractive facts cross runs."""

import json
import os
import unicodedata

from fastapi import HTTPException
from markdown_it import MarkdownIt

from ..project_evidence.resolver import fail
from . import route_gate
from .claim_checks import verified_fact
from .evidence_packet import coverage, fully_read
from .nature_skill_prompts import _CITATION_WITH_LABEL
from .paper_index import VERSION, digest, index
from .workflow_specs import WORKFLOWS


def reject():
    raise fail(409, "source_unavailable")


def require_final(db, run, aid, revision):
    """Authorize the exact durable output, never a cumulative draft cursor."""
    row = db.execute(
        "SELECT r.skill_key,r.checkpoint_json,a.kind FROM agent_skill_runs r "
        "JOIN agent_skill_artifacts a ON a.run_id=r.run_id "
        "WHERE r.run_id=? AND r.state='completed' AND r.workflow_version='research-v2' "
        "AND a.artifact_id=? AND a.revision=? AND a.state='ready' "
        "AND json_extract(a.body_json,'$.state')='ready' "
        "AND json_extract(a.body_json,'$.id')=a.artifact_id "
        "AND json_extract(a.body_json,'$.revision')=a.revision "
        "AND json_extract(a.body_json,'$.runId')=r.run_id "
        "AND json_extract(a.body_json,'$.kind')=a.kind",
        (run, aid, revision),
    ).fetchone()
    if not row:
        raise fail(409, "draft_not_accepted")
    skill, raw, kind = row
    cp = json.loads(raw)
    if route_gate.state(kind, aid, "ready", cp) != "ready":
        raise fail(409, "draft_not_accepted")
    if "turn" in cp:
        turn = cp["turn"]
        if (
            cp.get("accepted") == aid
            and turn["kind"] == kind
            and turn["intent"] in ("revise", "append_ablation")
            and revision == turn["ref"]["revision"] + 1
        ):
            return
        raise fail(409, "draft_not_accepted")
    # Legacy plans published only their terminal stage. In particular the
    # last partial note might be a supplementary fragment, never promote it.
    stages = WORKFLOWS[skill]
    role = stages[-1]
    if skill == "paper_reading" and kind == "reading_note" and "requestBytes" in cp["paper"]:
        role = stages[1]
    if (
        kind != role.requiredOutputKind
        or not db.execute(
            "SELECT 1 FROM research_stage_record WHERE run_id=? AND artifact_id=? AND stage=? AND part=-2",
            (run, aid, role.stageKey),
        ).fetchone()
    ):
        raise fail(409, "draft_not_accepted")


def _question(markdown):
    """Compatibility identity for standalone cards, never a semantic comparison."""
    tokens = MarkdownIt().parse(_CITATION_WITH_LABEL.sub("", markdown))
    active = seen = False
    question = None
    for i, token in enumerate(tokens):
        if token.type == "heading_open" and token.level == 0:
            if active and token.tag != "h2":
                return None
            active = token.tag == "h2" and tokens[i + 1].content.strip() == "可证伪问题"
            if active and seen:
                return None
            seen |= active
        elif active and token.type == "inline" and tokens[i - 1].type == "paragraph_open":
            if question is not None or token.level not in (1, 3):
                return None
            parts = []
            for child in token.children or ():
                if child.type in ("text", "code_inline"):
                    parts.append(child.content)
                elif child.type in ("softbreak", "hardbreak"):
                    parts.append(" ")
                elif child.type not in ("strong_open", "strong_close", "em_open", "em_close"):
                    return None
            # Match the route field's invisible fillers and selectors after
            # entity decoding, before normalization (CGJ can block composition).
            # Keep ordinary combining marks and reject ambiguous format controls.
            visible = "".join(
                c
                for c in "".join(parts)
                if c not in "\u034f\u115f\u1160\u3164\uffa0"
                and not "\ufe00" <= c <= "\ufe0f"
                and not "\U000e0100" <= c <= "\U000e01ef"
            )
            text = unicodedata.normalize("NFKC", visible)
            if text.count("?") > 1 or any(unicodedata.category(c) == "Cf" for c in text):
                return None
            question = " ".join(text.split())
            if not any(c.isalnum() for c in question) or question in ("未知", "待补充", "待查"):
                return None
        elif active and token.type in ("fence", "code_block", "html_block", "blockquote_open"):
            return None
    return question


def _current_problem(db, project, edge, now):
    # A scope limits the search, but cannot identify the question. Check every
    # intervening run: an unrelated card must not hide a prior withdrawal.
    seen = set()
    newer = set()
    for row in db.execute(
        "SELECT d.run_id,d.id,d.revision "
        "FROM research_dossier d JOIN agent_skill_runs r ON r.run_id=d.run_id "
        "WHERE d.project_id=? AND d.readable_until>? AND r.state='completed' "
        "AND r.skill_key='problem_definition' AND json_type(r.checkpoint_json,'$.turn') IS NULL "
        "AND d.key_digest=(SELECT key_digest FROM research_dossier WHERE run_id=? AND id=? AND revision=?) "
        "ORDER BY r.created_at DESC,d.rowid DESC",
        (project, now, *edge),
    ):
        if row[0] in seen:
            continue
        seen.add(row[0])
        if tuple(row) == edge and not newer:
            return True
        card = db.execute(
            "SELECT json_extract(a.body_json,'$.markdown') FROM agent_skill_artifacts a "
            "JOIN research_stage_record s ON s.run_id=a.run_id AND s.artifact_id=a.artifact_id "
            "WHERE a.run_id=? AND a.artifact_id=? AND a.revision=? AND a.kind='route_card' "
            "AND a.state!='revoked' AND s.stage='route_card_drafting' AND s.part=-2",
            tuple(row),
        ).fetchone()
        question = _question(card[0]) if card and isinstance(card[0], str) else None
        if not question:
            return False
        if tuple(row) == edge:
            return question not in newer
        newer.add(question)
    return False


def require_method_parents(store, db, row, cp):
    # Frozen pre-upgrade edges must stay readable for history and erasure,
    # but may no longer authorize a new model request.
    if row["skill_key"] == "method_design":
        for parent, aid, revision in cp.get("parents", []):
            source = store.run_row(db, parent)
            if source["skill_key"] == "problem_definition":
                original = json.loads(source["checkpoint_json"])
                if (
                    original.get("recheck")
                    or aid in original.get("successors", {})
                    or not _current_problem(
                        db, row["study_id"], (parent, aid, revision), store.clock()
                    )
                ):
                    raise HTTPException(
                        409,
                        detail={
                            "code": "draft_not_accepted",
                            "message": "原问题卡已更新或需复核。请重新选择可用的问题卡后再设计方法。",
                        },
                    )
                require_final(db, parent, aid, revision)


def require_turn_base(db, cp):
    ref = cp["turn"]["ref"]
    edge = [ref["runId"], ref["artifactId"], ref["revision"]]
    if cp["parents"] != [edge]:
        raise fail(409, "draft_not_accepted")
    require_final(db, *edge)


def validate(store, db, control, identity, row, manifest):
    pending = [(row, manifest, set())]
    seen = set()
    while pending:
        current, scope, path = pending.pop()
        rid = current["run_id"]
        if rid in path:
            reject()
        if rid in seen:
            continue
        seen.add(rid)
        cp = json.loads(current["checkpoint_json"])
        if (
            not cp.get("paper")
            or cp["paper"]["scope"] != scope.digest
            or cp["paper"]["extractor"] != VERSION
        ):
            reject()
        if db.execute(
            "SELECT 1 FROM research_dossier WHERE run_id=? AND readable_until<=?",
            (rid, store.clock()),
        ).fetchone():
            reject()
        edges = list(
            db.execute(
                "SELECT parent_run,parent_artifact,parent_revision FROM research_parent WHERE child_run=?",
                (rid,),
            )
        )
        if sorted(map(list, edges)) != sorted(cp.get("parents", [])):
            reject()
        for parent, aid, rev in edges:
            if not db.execute(
                "SELECT 1 FROM research_dossier d JOIN agent_skill_artifacts a ON a.artifact_id=d.id AND a.run_id=d.run_id AND a.revision=d.revision WHERE d.run_id=? AND d.id=? AND d.revision=? AND d.project_id=? AND d.readable_until>? AND a.state!='revoked'",
                (parent, aid, rev, scope.projectId, store.clock()),
            ).fetchone():
                reject()
            p, m = authorized(store, db, control, identity, parent, scope)
            pending.append((p, m, path | {rid}))


def authorized(store, db, control, identity, parent, scope):
    p = store.run_row(db, parent)
    if p["study_id"] != scope.projectId or p["state"] != "completed":
        reject()
    store._session_project(db, p["session_id"], p["study_id"])
    raw = store._row(db, p["manifest_id"])
    if raw["state"] != "confirmed":
        reject()
    m = store._valid(raw, db, control, identity.owner, identity.epoch)
    store._verify_dependencies(db, p, m)

    def sources(s):
        return {(x.sourceKey, x.pinnedRevision) for x in s.materials if x.selected}

    # Inherited facts must never carry a private claim into an unselected run.
    if m.judgmentRefs and m.judgmentRefs != scope.judgmentRefs:
        reject()
    if not sources(m) <= sources(scope):
        reject()
    return p, m


def parents(store, db, control, identity, manifest, spans):
    if os.getenv("WORKBENCH_RESEARCH_REUSE", "1") != "1":
        return []
    edges = []
    route_scopes = set()
    for row in db.execute(
        "SELECT d.* FROM research_dossier d JOIN agent_skill_runs r ON r.run_id=d.run_id WHERE d.project_id=? AND d.readable_until>? AND r.state='completed' ORDER BY r.created_at DESC,d.rowid DESC",
        (manifest.projectId, store.clock()),
    ):
        parent = store.run_row(db, row["run_id"])
        cp = json.loads(parent["checkpoint_json"])
        if "turn" in cp:
            continue
        body = json.loads(row["body_json"])
        if parent["skill_key"] == "problem_definition":
            # Never fall back to an earlier stage or a superseded proposal on
            # the identical confirmed scope after an explicit withdrawal.
            scope = row["key_digest"]
            if scope in route_scopes:
                continue
            route_scopes.add(scope)
            if cp.get("readyRoute") != row["id"]:
                continue
        if cp.get("recheck"):
            continue
        if not set(body["directory"]) <= spans.keys() or not any(
            verified_fact(c, spans) for c in body["claims"]
        ):
            continue
        try:
            p, m = authorized(store, db, control, identity, row["run_id"], manifest)
            validate(store, db, control, identity, p, m)
        except HTTPException:
            continue
        if not any(e[0] == row["run_id"] for e in edges):
            edges.append([row["run_id"], row["id"], row["revision"]])
        if len(edges) == 4:
            break
    return edges


def dossier_key(manifest):
    return [
        [
            manifest.ownerId,
            manifest.projectId,
            m.sourceKey,
            m.pinnedRevision,
            manifest.digest,
            VERSION,
        ]
        for m in manifest.materials
        if m.selected
    ]


def save(db, row, manifest, artifact, attempt, packet, spans, issues, claims, until):
    run = row["run_id"]
    db.execute(
        "INSERT INTO research_stage_record VALUES(?,?,?,-2,?,'call_cursor',?,?)",
        (run, packet["stage"], attempt, artifact.id, json.dumps(packet), until),
    )
    cp = json.loads(row["checkpoint_json"])
    previous = db.execute(
        "SELECT body_json FROM research_dossier WHERE run_id=? ORDER BY rowid DESC LIMIT 1", (run,)
    ).fetchone()
    prior = json.loads(previous[0]) if previous else {}
    merged = prior.get("claims", []) + [
        dict(c, id=f"{artifact.id}-{n}", originRevision=artifact.revision)
        for n, c in enumerate(claims, 1)
    ]
    sent = set(prior.get("sent", [])) | set(packet["spanIds"])
    # Preserve independently grounded parent facts only if their actual source
    # spans were re-injected. They are not new model citations.
    inherited = {c["id"]: c for c in prior.get("inherited", []) if verified_fact(c, spans)}
    for _, aid, rev in cp["parents"]:
        parent = json.loads(
            db.execute(
                "SELECT body_json FROM research_dossier WHERE id=? AND revision=?", (aid, rev)
            ).fetchone()[0]
        )
        for c in parent["claims"]:
            if verified_fact(c, spans) and set(c["spanIds"]) <= sent:
                inherited[c["id"]] = c
    cited = {i for c in merged for i in c["spanIds"] + c["counterSpanIds"]}
    cited.update(packet["cited"])
    cited.update(prior.get("cited", []))
    located = cited | {i for c in inherited.values() for i in c["spanIds"]}
    key = dossier_key(manifest)
    # A turn is a single, explicitly scoped reread. Require both a complete
    # original dossier and exact delivery of the frozen target. Never add
    # parent SIDs to this call's cursor or label it as a new full reading.
    scoped = spans
    if "turn" in cp:
        require_turn_base(db, cp)
        target = cp["turn"]["spanIds"]
        if not target or packet["spanIds"] != target or len(cp["parents"]) != 1:
            reject()
        original = db.execute(
            "SELECT body_json FROM research_dossier WHERE run_id=? AND id=? AND revision=?",
            cp["parents"][0],
        ).fetchone()
        if not original or not coverage(spans, json.loads(original[0])["sent"])["full"]:
            reject()
        scoped = {sid: spans[sid] for sid in target}
    stats = {
        eid: coverage({i: s for i, s in scoped.items() if s["evidenceId"] == eid}, sent, cited)
        | issue
        for eid, issue in issues.items()
    }
    for eid, stat in stats.items():
        # The same parent sentence can appear at multiple stage revisions.
        stat["inheritedFacts"] = len(
            {
                _fact_identity(claim, scoped)
                for claim in inherited.values()
                if all(i in scoped and scoped[i]["evidenceId"] == eid for i in claim["spanIds"])
            }
        )
        if "turn" in cp:
            stat["restricted"] = True
        stat["full"] = fully_read(stat)
    body = dict(
        key=key,
        revision=artifact.revision,
        coverage=stats,
        claims=merged,
        inherited=list(inherited.values()),
        parents=cp["parents"],
        directory=list(spans),
        sent=sorted(sent),
        cited=sorted(cited),
        mechanisms=[c["id"] for c in merged if c["role"] == "mechanism"],
        limitations=[c["id"] for c in merged if c["role"] == "limitation"],
        openQuestions=[c["id"] for c in merged if c["status"] != "supported"],
        locations={
            i: {
                k: v
                for k, v in spans[i].items()
                if k in ("page", "locationId", "start", "end", "bbox", "sourceKey", "parseVersion")
            }
            for i in located
        },
    )
    db.execute(
        "INSERT INTO research_dossier VALUES(?,?,?,?,?,?,?)",
        (
            artifact.id,
            artifact.revision,
            manifest.projectId,
            run,
            digest(key),
            json.dumps(body, ensure_ascii=False),
            until,
        ),
    )
    return stats


def _fact_identity(claim, spans):
    span = spans[claim["spanIds"][0]]
    return (
        (span["sourceKey"], span["page"]),
        claim["statement"],
        tuple(sorted(claim["conditions"].items())),
    )


def public_facts(body, spans):
    """No partial quotes: truncation could remove a qualifier or reverse polarity."""
    remaining = {}
    for span in spans.values():
        key = (span["sourceKey"], span["page"])
        remaining[key] = remaining.get(key, 0) + len(span["text"])
    # Shared across inherited and direct facts, including echoed condition strings.
    remaining = {k: min(192, max(0, (n - 1) // 4)) for k, n in remaining.items()}
    seen = set()
    quoted = set()
    for claim in (*body["claims"], *body["inherited"]):
        if not verified_fact(claim, spans):
            continue
        sid = claim["spanIds"][0]
        span = spans[sid]
        key = (span["sourceKey"], span["page"])
        statement = claim["statement"]
        identity = _fact_identity(claim, spans)
        if identity in seen:
            continue
        seen.add(identity)
        fact = {
            field: claim[field] for field in ("id", "role", "status", "originRevision", "spanIds")
        }
        cost = len(statement) + sum(len(v) for v in claim["conditions"].values())
        quote = (key, statement.strip().rstrip(".。;；"))
        if quote not in quoted and cost <= min(96, remaining[key]):
            quoted.add(quote)
            remaining[key] -= cost
            yield dict(fact, statement=statement, conditions=claim["conditions"])
        else:
            yield dict(
                fact,
                statement="仅提供定位，请回原页核对完整原句。",
                conditions={},
                locatorOnly=True,
            )


def read(store, identity, project, aid, revision):
    args = (project, aid, revision)
    where = " FROM research_dossier WHERE project_id=? AND id=? AND revision=?"
    with store.kb.connection(identity.owner) as db:
        row = db.execute("SELECT run_id" + where, args).fetchone()
    if not row:
        raise fail(404, "not_found")
    with store.access(identity, row[0]) as (db, _, run, manifest):
        row = db.execute(
            "SELECT run_id,body_json" + where + " AND readable_until>? AND run_id=?",
            (*args, store.clock(), run["run_id"]),
        ).fetchone()
        if not row or not manifest or run["state"] == "revoked" or run["study_id"] != project:
            raise fail(404, "not_found")
        plan = json.loads(run["checkpoint_json"])["paper"]
        spans, issues = index(store, db, manifest, plan["ranges"])
        # Reproduce legacy hashes only for authorization. Never use legacy
        # headings, table roles or sentence boundaries to approve a fact.
        if digest([spans, issues]) != plan["index"]:
            old, old_issues = index(store, db, manifest, plan["ranges"], legacy=True)
            if digest([old, old_issues]) != plan["index"]:
                for line in old.values():
                    line.pop("continuesFrom", None)
                    line.pop("continuesTo", None)
                if digest([old, old_issues]) != plan["index"]:
                    raise fail(404, "not_found")
        body = json.loads(row[1])
        facts = (
            []
            if json.loads(run["checkpoint_json"]).get("recheck")
            else list(public_facts(body, spans))
        )
        for stat in body["coverage"].values():
            stat["full"] = fully_read(stat)
        return dict(
            revision=revision,
            **(
                dict(
                    judgmentRefs=manifest.judgmentRefs,
                    judgmentsNeedReview=manifest._judgments_stale,
                )
                if manifest.judgmentRefs
                else {}
            ),
            coverage=body["coverage"],
            facts=facts,
            locations={i: body["locations"][i] for c in facts for i in c["spanIds"]},
        )
