"""Authorized, fixed editorial text for selected project cards; never paper PDFs."""

import hashlib
import json

from fastapi import HTTPException

from ..project_evidence.public_cards import load_public_card, resolve_public_card
from ..public_content_source import SourceResolutionError
from ..research_contracts import EvidenceLocator, ProjectEvidenceItem
from .reference_contract import public_url
from .sse import fail

PREFIX = "selected-card:"
NOTICE = (
    "本次仅提供站内卡片解读与核验摘录，不含论文全文或 PDF；原卡核读范围不代表本次读取了论文全文。"
)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def pin_target(pin):
    return dict(
        projectId=pin.projectId,
        evidenceId=pin.id,
        pinnedRevision=pin.pinnedRevision,
        sourceKey=pin.sourceKey,
        locator=pin.locator.model_dump(),
    )


def read_body(public, target):
    locator = EvidenceLocator.model_validate(target["locator"])
    card, ref = load_public_card(public, target["sourceKey"], target["pinnedRevision"], locator)
    content = card.get("content")
    if not isinstance(content, dict) or content.get("scope") != "editorial_card":
        raise fail("not_found")  # A legacy metadata-only snapshot is never upgraded.
    excerpts = content.get("excerpts", [])
    if not isinstance(excerpts, list) or any(
        not isinstance(item, dict) or not isinstance(item.get("text"), str) for item in excerpts
    ):
        raise fail("not_found")
    selected = [item["text"] for item in excerpts if not ref or item.get("refId") == ref["refId"]]
    if ref and (len(selected) != 1 or not selected[0].strip()):
        raise fail("not_found")
    paragraphs = content.get("paragraphs", [])
    if not isinstance(paragraphs, list):
        raise fail("not_found")
    paragraphs = selected if ref else [*paragraphs, *selected]
    if (
        not paragraphs
        or any(not isinstance(text, str) for text in paragraphs)
        or not any(text.strip() for text in paragraphs)
    ):
        raise fail("not_found")
    projection = resolve_public_card(public, target["sourceKey"], target["pinnedRevision"], locator)
    text = "\n\n".join([NOTICE, *paragraphs, *projection.limitations])
    if len(text) > 20_000:
        raise fail("invalid_request")  # No silent truncation of selected conditions.
    identity = projection.identity
    label = card["title"]
    if identity.arxivId:
        label += f" · {identity.arxivId}v{identity.version}"
    if ref:
        label += " · " + ref["section"]
    return dict(
        excerpt=text,
        title=label[:500],
        url=public_url((ref or {}).get("sourceUrl") or card["url"]),
        scope="editorial_card",
        readDepth=card["readDepth"],
        evidenceLevel=projection.metadata["evidenceLevel"],
        paperIdentity=identity.model_dump(),
        conditions=projection.metadata["conditions"].model_dump(),
        limitations=[NOTICE, *projection.limitations],
    )


def citation_scope(body):
    """Public editorial scope only, never pin identities or selected body text."""
    return {key: body[key] for key in ("readDepth", "evidenceLevel", "conditions", "limitations")}


def selection(service, context, chip):
    from .session_materials import project_pin

    pin, actual = project_pin(service, context, chip)
    if actual.source_type != "card":
        return None
    if not service.project_settings(context.owner_user_id, pin.projectId)["use_public_daily"]:
        from .skill_contract import SkillNotAllowedError

        raise SkillNotAllowedError()
    target = pin_target(pin)
    try:
        body = read_body(service.public_source_resolver, target)
    except (HTTPException, SourceResolutionError, ValueError, KeyError, TypeError, OSError):
        raise fail("not_found") from None
    return dict(body, resourceId=PREFIX + digest(canonical(target)), target=target)


def verify_pin(db, source, project):
    target = json.loads(source["source_id"])
    if source["source_key"] != PREFIX + digest(canonical(target)) or project != target["projectId"]:
        raise ValueError("foreign card selection")
    row = db.execute(
        "SELECT projection_json FROM agent_project_evidence WHERE study_id=? AND evidence_id=?",
        (project, target["evidenceId"]),
    ).fetchone()
    if not row or pin_target(ProjectEvidenceItem.model_validate_json(row[0])) != target:
        raise ValueError("unlinked card selection")


def verify_public(public, source):
    try:
        target = json.loads(source["source_id"])
        return (
            source["source_key"] == PREFIX + digest(canonical(target))
            and digest(read_body(public, target)["excerpt"]) == source["source_version"]
        )
    except (HTTPException, SourceResolutionError, ValueError, KeyError, TypeError, OSError):
        return False


def register(service, state, selections):
    """Persist only provenance identities/digests; duplicate selection is idempotent."""
    unique = {}
    for item in selections:
        if unique.setdefault(item["resourceId"], item) != item:
            raise fail("not_found")
    with service.kb_store.transaction(state.owner_user_id) as db:
        for key, item in unique.items():
            raw, version = canonical(item["target"]), digest(item["excerpt"])
            source = db.execute(
                "SELECT source_key,source_id,source_version FROM kb_sources WHERE source_key=?",
                (key,),
            ).fetchone()
            if source:
                if (source["source_id"], source["source_version"]) != (raw, version):
                    raise fail("not_found")
            else:
                service.kb_store.upsert_kb_source(
                    state.owner_user_id,
                    source_id=raw,
                    source_key=key,
                    source_type="project_card",
                    source_version=version,
                    study_id=item["target"]["projectId"],
                    source_refs=(item["target"]["sourceKey"],),
                    now=service.clock(),
                )
            verify_pin(db, dict(source_key=key, source_id=raw), item["target"]["projectId"])
    published = {
        key: dict(
            card=True,
            target=item["target"],
            text=item["excerpt"],
            title=item["title"],
            url=item["url"],
            sourceKey=key,
            cardEvidence=citation_scope(item),
        )
        for key, item in unique.items()
    }
    state.public_sources.update(published)
    service.track_sources(state, unique)
    service.verify_sources(state, unique)
    with service.kb_store.connection(state.owner_user_id) as db:
        previous = service.journal.metadata(db, state.turn_id).get("selectedCardSources", [])
    service.journal.update_metadata(
        state.owner_user_id,
        state.turn_id,
        selectedCardSources=list(dict.fromkeys([*previous, *unique])),
    )
    return published


async def attach(context, evidence, selections):
    published = await context.journal_write(
        lambda ctx: register(ctx.runtime.service, ctx.state, selections)
    )
    # journal_write publishes lineage sets, not mutable text maps. Merge this
    # operation's verified identities on the event loop explicitly.
    context.state.public_sources.update(published)
    # Selected body and conditions are mandatory; the context planner must reject
    # an oversized request rather than silently replace them with metadata.
    content = dict(evidence.data.get("selectedContent", {}))
    existing = content.get("items", [])
    seen = {item.get("resourceId") for item in existing}
    content["items"] = [
        *existing,
        *(
            item
            for key, item in {item["resourceId"]: item for item in selections}.items()
            if key not in seen
        ),
    ]
    evidence.data = dict(evidence.data, selectedContent=content)
    cited = {item.get("resourceId") for item in evidence.citations}
    evidence.citations = (
        *evidence.citations,
        *(dict(resourceId=key) for key in published if key not in cited),
    )
