"""Content-free message identities shared by runtime and durable source readers."""

import hashlib
import json

from .queries import bind_groups


def _json(value):
    return (
        json.dumps(
            value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
        )
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def history_ref(db, message):
    owner = db.execute("SELECT owner_user_id FROM agent_kb_meta").fetchone()[0]
    return _identity(owner, message)


def _identity(owner, message):
    version = hashlib.sha256(
        _json({k: message[k] for k in ("body", "role", "created_at", "source_refs_json")}).encode()
    ).hexdigest()
    return "history:" + _json(
        [
            owner,
            message["session_id"],
            message["turn_id"],
            message["message_id"],
            version,
        ]
    )


def history_message(db, key, *, session_check):
    return history_messages(db, (key,), session_check=session_check)[key]


def history_messages(db, keys, *, session_check):
    """Verify a bounded set of immutable message identities in a caller's snapshot."""
    owner = db.execute("SELECT owner_user_id FROM agent_kb_meta").fetchone()[0]
    wanted = {}
    sessions = set()
    for key in keys:
        identity = json.loads(key.removeprefix("history:"))
        if (
            not isinstance(identity, list)
            or len(identity) != 5
            or any(not isinstance(part, str) or not part for part in identity)
        ):
            raise ValueError("invalid history identity")
        principal, session_id, _, message_id, _ = identity
        if principal != owner:
            raise ValueError("foreign history owner")
        if wanted.setdefault(message_id, key) != key:
            raise ValueError("conflicting history identity")
        sessions.add(session_id)
    for session_id in sessions:
        session_check(db, session_id)
    messages = {}
    for slots, ids in bind_groups(wanted):
        rows = db.execute(
            f"""SELECT m.* FROM agent_messages m
                JOIN agent_turns t ON t.turn_id=m.turn_id AND t.session_id=m.session_id
                WHERE m.message_id IN ({slots})
                AND (m.role='user' OR (m.role='assistant' AND t.state='completed'))
                AND NOT EXISTS (
                    SELECT 1 FROM kb_tombstones WHERE permanently_blocked=1
                    AND ((source_type='turn' AND source_id IN (m.turn_id,'turn:'||m.turn_id))
                    OR (source_type='message' AND source_id IN (m.message_id,'message:'||m.message_id)))
                )""",
            ids,
        )
        for row in rows:
            key = wanted[row["message_id"]]
            if not row["body"] or _identity(owner, row) != key:
                raise ValueError("changed history message")
            messages[key] = row
    if len(messages) != len(wanted):
        raise ValueError("missing or revoked history message")
    return messages
