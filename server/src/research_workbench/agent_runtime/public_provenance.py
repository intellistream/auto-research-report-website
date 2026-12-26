"""Persist immutable citation identities, never another copy of the source text."""

import hashlib
import json

from .sse import fail


def _digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def verify(resolver, source):
    if resolver is None:
        return False
    try:
        raw = source["source_id"]
        if source["source_key"] != "sealed-public:" + _digest(raw):
            return False
        target = json.loads(raw)
        return (
            isinstance(target, dict)
            and _digest(resolver.verified_text(target)) == source["source_version"]
        )
    except (ValueError, TypeError, KeyError, OSError):
        return False


def register(service, state, selections):
    """Deduplicate the set, write once, then apply the full live source gate."""
    identities = {}
    keys = []
    for target, text in selections:
        raw = json.dumps(target, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        key = "sealed-public:" + _digest(raw)
        value = (raw, _digest(text))
        if identities.setdefault(key, value) != value:
            raise fail("not_found")
        keys.append(key)
    if not keys:
        return keys
    owner = state.owner_user_id
    marks = ",".join("?" for _ in identities)
    with service.kb_store.connection(owner) as db:
        existing = db.execute(
            f"SELECT source_key,source_id,source_version FROM kb_sources WHERE source_key IN ({marks})",
            tuple(identities),
        ).fetchall()
        for key, raw, version in existing:
            if identities.pop(key) != (raw, version):
                raise fail("not_found")
        if identities:
            with service.kb_store.transaction(owner):
                for key, (raw, version) in identities.items():
                    service.kb_store.upsert_kb_source(
                        owner,
                        source_id=raw,
                        source_key=key,
                        source_type="public_daily",
                        source_version=version,
                        now=service.clock(),
                    )
        service.verify_sources(state, keys, db=db)
    service.track_sources(state, keys)
    return keys
