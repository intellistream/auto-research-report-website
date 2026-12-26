"""One pinned private read of message and turn facts for a bounded history page."""

import json
from dataclasses import dataclass

from ..agent_storage.queries import bind_groups


@dataclass
class TurnFacts:
    blocked: bool
    notices: list

    @classmethod
    def read(cls, db, ids):
        """One indexed range per turn, with the notice limit applied per turn."""
        rows = db.execute(
            """SELECT t.value,
                   EXISTS(SELECT 1 FROM kb_tombstones
                          WHERE source_type='turn' AND permanently_blocked=1
                          AND source_id IN (t.value, 'turn:' || t.value)),
                   (SELECT json_group_array(cursor) FROM (
                        SELECT cursor FROM note_sync_cursors
                        WHERE source_app >= '@local-files:deleted:' || t.value || ':'
                          AND source_app < '@local-files:deleted:' || t.value || ';'
                        ORDER BY source_app LIMIT 100
                   ))
               FROM json_each(?) AS t""",
            (json.dumps(ids),),
        )
        return {
            key: cls(bool(blocked), [json.loads(entry) for entry in json.loads(notices)])
            for key, blocked, notices in rows
        }


@dataclass
class MessagePage:
    # Do not cache across snapshots. In particular, the final response gate
    # must build this view again after re-authenticating the request.
    blocked: set
    metadata: dict
    keys: set

    @classmethod
    def read(cls, db, pairs):
        pairs = set(pairs)
        identities, calls = set(), {}
        for turn_id, message_id in pairs:
            identities.add(("message", message_id))
            identities.add(("turn", turn_id))
            calls[f"{turn_id}:runtime"] = turn_id
        keys = {key for kind, value in identities for key in (value, f"{kind}:{value or ''}")}
        blocked = {
            tuple(row)
            for marks, params in bind_groups(keys)
            for row in db.execute(
                f"""SELECT source_type,source_id FROM kb_tombstones
                    WHERE permanently_blocked=1 AND source_type IN ('turn','message')
                    AND source_id IN ({marks})""",
                params,
            )
        }
        metadata = {
            calls[call_id]: json.loads(raw)
            for marks, params in bind_groups(calls)
            for call_id, raw in db.execute(
                f"SELECT call_id,output_json FROM agent_tool_calls WHERE call_id IN ({marks})",
                params,
            )
        }
        return cls(blocked, metadata, pairs)

    def denied(self, turn_id, message_id):
        return (
            (turn_id, message_id) not in self.keys
            or ("turn", turn_id) in self.blocked
            or ("turn", "turn:" + (turn_id or "")) in self.blocked
            or ("message", message_id) in self.blocked
            or ("message", "message:" + message_id) in self.blocked
        )


def current_messages(db, session_id, ids):
    return {
        row["message_id"]: row
        for marks, params in bind_groups(ids)
        for row in db.execute(
            f"""SELECT message_id,body,source_refs_json,turn_id,role FROM agent_messages
                WHERE session_id=? AND message_id IN ({marks})""",
            (session_id, *params),
        )
    }
