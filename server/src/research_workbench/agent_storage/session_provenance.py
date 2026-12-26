"""Reverse references for a single session deletion.

Cold edges live for the duration of the owner's cold lock. Hot edges live
only for the SQLite snapshot that supplied them. No persistent derived data
can lag a committed writer, be restored independently or need dual writes.
"""

from __future__ import annotations

import sqlite3
from contextlib import closing, contextmanager

from .replay_scan import reference_keys

# An owning session and a dependency are different things. A derivative
# message taints its turn and session metadata, not every other completed
# conversation in that session. Never index unstructured text as evidence.
_CARRIERS = {
    "agent_sessions": ("session", "session_id", "session_id,notepad_json"),
    "agent_turns": ("turn", "turn_id", "turn_id,session_id,state"),
    "agent_messages": ("message", "message_id", "message_id,session_id,turn_id,source_refs_json"),
    "agent_tool_calls": (
        "tool",
        "call_id",
        "call_id,turn_id,input_json,output_json,source_refs_json",
    ),
    "agent_turn_events": ("event", None, "turn_id,seq,payload_json,source_refs_json"),
    "agent_memories": ("memory", "memory_id", "memory_id,session_id,source_refs_json"),
    "kb_sources": ("source", "source_key", "source_key,source_type,source_id"),
    "kb_nodes": ("node", "node_id", "node_id,session_id,source_id,memory_id,parent_id"),
    "highlight_notes": ("note", "note_id", "note_id,source_id"),
}
_DEPENDENCIES = frozenset(
    {
        "source_refs_json",
        "source_id",
        "source_type",
        "memory_id",
        "notepad_json",
        "payload_json",
        "input_json",
        "output_json",
        "parent_node_id",
    }
)
_TURN_CHILDREN = {"message", "tool", "event"}

# 0 is an actual object, 1 its typed identity, 2 a prefixed reference, 3 an
# archive selected for rewriting. In particular, a source key in an old
# intent may trigger references without authorizing erasure of its carrier.
# UNION performs cycle detection, including for mutually citing turns.
_CLOSURE = """
WITH RECURSIVE reached(mode,kind,id) AS (
    SELECT mode,kind,id FROM seeds
    UNION
    SELECT e.action,e.child,e.child_id FROM reached AS r
    JOIN edges AS e ON e.typed=(r.mode!=0) AND e.kind=r.kind AND e.id=r.id
    WHERE r.mode<3
    UNION
    SELECT 1,CASE kind WHEN 'node' THEN 'kb_node' WHEN 'notepad' THEN 'session' ELSE kind END,id
    FROM reached WHERE mode=0
    UNION
    SELECT 2,kind,kind||':'||id FROM reached WHERE mode=1 AND kind!='source'
)
SELECT mode,kind,id FROM reached WHERE mode IN (0,3)
"""
_INSERT = "INSERT OR IGNORE INTO edges VALUES(?,?,?,?,?,?)"


def target(table, row):
    kind, field, _ = _CARRIERS[table]
    return kind, row[field] if field else f"{row['turn_id']}:{row['seq']}"


def _effect(source, kind, identity, *, typed=False):
    return int(typed), *source, 0, "session" if kind == "notepad" else kind, identity


def _links(deleting, table, row, *, archive=None):
    carrier = target(table, row)
    kind, identity = carrier
    if archive is not None:
        yield 0, *carrier, 3, "archive", archive
    session = row.get("session_id")
    if session == deleting or (
        kind == "turn" and row["state"] not in {"completed", "cancelled", "failed"}
    ):
        yield _effect(("session", session), *carrier)
    dependencies = {key: row[key] for key in _DEPENDENCIES.intersection(row)}
    if kind in _TURN_CHILDREN:
        if turn := row.get("turn_id"):
            dependencies["turn_id"] = turn
            yield _effect(carrier, "turn", turn)
        session = session or archive or row.get("turn_session")
    if session and (kind in _TURN_CHILDREN or kind in {"node", "memory"}):
        yield _effect(carrier, "session", session)
    if kind == "source" and row["source_id"]:
        yield _effect(carrier, row["source_type"], row["source_id"])
    for reference in reference_keys(dependencies):
        yield _effect(reference, kind, identity, typed=True)


def _hot_edges(db, deleting):
    for table, (kind, _, fields) in _CARRIERS.items():
        if kind in {"tool", "event"}:
            sql = f"SELECT {fields}, t.session_id AS turn_session FROM {table} LEFT JOIN agent_turns t USING(turn_id)"
        elif kind == "node":
            sql = f"""SELECT {fields},
                      (SELECT p.node_id FROM kb_nodes p WHERE p.id=kb_nodes.parent_id) AS parent_node_id
                      FROM kb_nodes"""
        else:
            sql = f"SELECT {fields} FROM {table}"
        for row in db.execute(sql):
            yield from _links(deleting, table, dict(row))
    for key, kind, identity in db.execute(
        "SELECT source_id,target_type,target_id FROM agent_source_refs"
    ):
        if identity:
            yield _effect(("source", key), kind, identity, typed=True)


class DeletionIndex:
    def __init__(self, scratch, deleting):
        self.db, self.deleting = scratch, deleting
        self.archives = {}
        self.affected = set()

    def index_archive(self, session, records):
        archive = session["session_id"]
        self.db.executemany(
            _INSERT,
            (
                edge
                for record in records
                for edge in _links(self.deleting, record["table"], record["row"], archive=archive)
            ),
        )
        self.archives[archive] = session

    def resolve(self, db, intent=None):
        targets = {tuple(item) for item in intent["targets"]} if intent else set()
        targets.add(("session", self.deleting))
        keys = set(intent.get("sourceKeys", ())) if intent else set()
        self.db.execute("SAVEPOINT hot")
        try:
            self.db.executemany(_INSERT, _hot_edges(db, self.deleting))
            self.db.executemany("INSERT INTO seeds VALUES (0,?,?)", targets)
            self.db.executemany("INSERT INTO seeds VALUES (1,'source',?)", ((key,) for key in keys))
            for mode, kind, identity in self.db.execute(_CLOSURE):
                if mode == 3:
                    self.affected.add(identity)
                else:
                    targets.add((kind, identity))
                    if kind == "source":
                        keys.add(identity)
            return keys, targets
        finally:
            self.db.execute("ROLLBACK TO hot")
            self.db.execute("RELEASE hot")


@contextmanager
def deletion_index(session_id):
    # Anonymous SQLite files bound the Python heap even when the owner has
    # many archives. Keep only typed IDs and edges, never decoded documents.
    with closing(sqlite3.connect("")) as scratch:
        scratch.executescript("""
            PRAGMA cache_size=-2048;
            PRAGMA temp_store=FILE;
            CREATE TABLE edges(
                typed INTEGER, kind TEXT, id TEXT, action INTEGER, child TEXT, child_id TEXT,
                PRIMARY KEY(typed,kind,id,action,child,child_id)
            ) WITHOUT ROWID;
            CREATE TABLE seeds(mode INTEGER,kind TEXT,id TEXT);
        """)
        yield DeletionIndex(scratch, session_id)


def hot_provenance(db, session_id):
    with deletion_index(session_id) as index:
        return index.resolve(db)
