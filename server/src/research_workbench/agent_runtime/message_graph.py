"""Resolve the historical portion of a provenance graph once per read snapshot."""

import json
from collections import defaultdict
from typing import NamedTuple

from ..agent_storage.history_refs import history_messages
from ..agent_storage.queries import bind_groups
from ..agent_storage.user_kb_store import _SOURCE_BLOCK


class _Message(NamedTuple):
    parents: frozenset
    excerpts: frozenset
    source: object
    revoked: bool


class MessageGraph:
    """Only links and authority rows are shared. Never retain the message bodies."""

    def __init__(self, db, session_check):
        self.db = db
        self.session_check = session_check
        self.nodes = {}
        self.identities = {}
        self.has_retained = False
        self.edges = 0

    def clear(self):
        self.nodes.clear()
        self.identities.clear()
        self.db = None

    def preload(self, keys):
        missing = {
            key
            for key in keys
            if isinstance(key, str) and key.startswith("history:") and key not in self.nodes
        }
        for marks, group in bind_groups(missing, size=64):
            self._load(group, marks)

    def _load(self, keys, marks):
        db = self.db
        messages = history_messages(db, keys, session_check=self.session_check)
        call_ids = {m["turn_id"] + ":runtime" for m in messages.values()}
        retained = {}
        for slots, args in bind_groups(call_ids):
            for call, raw in db.execute(
                f"SELECT call_id,output_json FROM agent_tool_calls WHERE call_id IN ({slots})",
                args,
            ):
                retained[call] = json.loads(raw).get("retainedMessages", {})
        links = defaultdict(set)
        for target, parent in db.execute(
            f"""SELECT target_id,source_id FROM agent_source_refs
                WHERE target_type='source' AND target_id IN ({marks})""",
            keys,
        ):
            links[target].add(parent)
        # History may have an FK row or just the signed content identity.
        # Separate probes keep the raw and typed identities indexable even
        # when SQLite can't optimize an OR against a virtual JSON table.
        blocked = _SOURCE_BLOCK.format(kind="s.source_type", identity="s.source_id", key="k.value")
        for source in db.execute(
            f"""SELECT k.value AS ref,s.*,EXISTS({blocked}) OR EXISTS(
                 SELECT 1 FROM kb_tombstones WHERE permanently_blocked=1 AND source_id=k.value
                ) OR EXISTS(
                 SELECT 1 FROM kb_tombstones WHERE permanently_blocked=1
                 AND source_type='history' AND source_id=substr(k.value,9)) AS revoked
                FROM json_each(?) k LEFT JOIN kb_sources s ON s.source_key=k.value""",
            (json.dumps(keys),),
        ):
            key = source["ref"]
            message = messages[key]
            refs = {
                self.identities.setdefault(k, k) for k in json.loads(message["source_refs_json"])
            }
            kept = retained.get(message["turn_id"] + ":runtime", {}).get(message["message_id"], [])
            if kept:
                self.has_retained = True
            edges = links[key]
            if source["source_type"] not in {None, "history"}:
                raise ValueError("conflicting history source")
            parents = frozenset(refs | edges)
            self.edges += len(parents)
            self.nodes[key] = _Message(
                parents,
                frozenset(refs.difference(kept) | edges) if kept else parents,
                source if source["source_key"] is not None else None,
                source["revoked"] or source["state"] in {"blocked", "deleted"},
            )

    def parents(self, key, pending, *, excerpt):
        if key not in self.nodes:
            self.preload([key, *pending])
        node = self.nodes[key]
        return node.excerpts if excerpt else node.parents

    def live(self, key):
        node = self.nodes[key]
        if node.revoked:
            raise ValueError("revoked history")
        return node.source
