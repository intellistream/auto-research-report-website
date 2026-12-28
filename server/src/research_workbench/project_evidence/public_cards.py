"""Fixed editorial card metadata from the sealed website, never client assertions."""

import re

from ..research_contracts import Conditions, EvidenceLocator, PaperIdentity
from .resolver import Projection, fail


def load_public_card(public, key, revision, locator):
    if public is None or not re.fullmatch(r"card:[a-z0-9-]+:[a-z0-9-]+:[a-z0-9-]+", key):
        raise fail(404, "not_found")
    if not re.fullmatch(r"[a-f0-9]{64}", revision):
        raise fail(409, "version_conflict")
    with public.snapshot(website_asset=True) as (root, files):
        index = public.read_document(root, files, "card-evidence/index.json")
        # An active source may keep earlier sealed revisions. Withdrawal removes
        # the key; never replace a requested revision with the current catalog.
        if key not in index.get("sourceKeys", []):
            raise fail(404, "not_found")
        path = f"card-evidence/{revision}.json"
        if files.get(path, {}).get("sha256") != revision:
            raise fail(404, "not_found")
        document = public.read_document(root, files, path)
    cards = [card for card in document["cards"] if card["sourceKey"] == key]
    if len(cards) != 1:
        raise fail(404, "not_found")
    card = cards[0]
    if card["paperIdentity"]["arxivId"] and card["paperIdentity"]["version"] is None:
        raise fail(422, "fixed_arxiv_version_required")
    ref = None
    if locator.locationId:
        refs = [row for row in card["references"] if row["refId"] == locator.locationId]
        if len(refs) != 1:
            raise fail(422, "locator_mismatch")
        ref = refs[0]
        expected = EvidenceLocator(
            page=None, section=ref["section"], locationId=ref["refId"], parseVersion=revision
        )
    else:
        expected = EvidenceLocator(page=None, section=None, locationId=None, parseVersion=None)
    if locator != expected:
        raise fail(422, "locator_mismatch")
    return card, ref


def resolve_public_card(public, key, revision, locator):
    card, ref = load_public_card(public, key, revision, locator)
    limits = list(card["limitations"])
    for row in [ref] if ref else card["references"]:
        limits.extend(
            f"{label}：{row[field]}"
            for field, label in (
                ("section", "已核读定位"),
                ("sourceRevision", "证据版本"),
                ("checkedAt", "核查日期"),
                ("applicability", "适用条件"),
                ("sourceUrl", "原文"),
            )
            if row.get(field)
        )
    return Projection(
        "topic",
        PaperIdentity.model_validate(card["paperIdentity"]),
        locator,
        "card",
        key,
        tuple(limits),
        card["title"],
        metadata=dict(
            readDepth=card["readDepth"],
            evidenceLevel=ref.get("level") if ref else None,
            conditions=Conditions.model_validate(card["conditions"]),
        ),
    )
