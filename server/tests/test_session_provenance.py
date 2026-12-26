"""Typed deletion boundaries over actual session, tool and source records."""

import json
import sqlite3
from contextlib import closing

import pytest

from research_workbench.agent_storage.revocation_log import revocation_selector
from research_workbench.agent_storage.session_provenance import deletion_index
from research_workbench.agent_storage.user_kb_store import KB_DDL


@pytest.fixture
def db():
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.executescript(KB_DDL)
        db.executemany(
            "INSERT INTO agent_sessions(session_id,created_at,last_active_at) VALUES(?,1,1)",
            [("removed",), ("related",), ("independent",)],
        )
        yield db


def test_cyclic_source_edges_legacy_receipt_and_prefixed_ids(db):
    # Legacy source keys authorize dependency traversal, never erasure of
    # an unrelated carrier that merely has the same ID.
    db.executemany(
        "INSERT INTO kb_sources(source_key,source_id,source_type,state,created_at,updated_at) "
        "VALUES(?,?,'url','ready',1,1)",
        [("k0", "unrelated"), ("k1", "other"), ("k2", "last")],
    )
    db.executemany(
        "INSERT INTO agent_source_refs VALUES(?,?,?)",
        [
            ("k0", "source", "k1"),
            ("k1", "source", "k2"),
            ("k2", "source", "k1"),
            ("k2", "notepad", "related"),
        ],
    )
    db.executemany(
        "INSERT INTO agent_turns VALUES(?,'related',?,1,NULL)",
        [("active", "running"), ("preserved", "completed")],
    )
    db.execute(
        "UPDATE agent_sessions SET notepad_json=? WHERE session_id='independent'",
        (json.dumps({"text": "k2 related", "noteId": "related"}),),
    )
    with deletion_index("removed") as index:
        keys, targets = index.resolve(db, {"sourceKeys": ["k0"], "targets": []})
        assert keys == {"k0", "k1", "k2"}
        assert targets == {
            ("session", "removed"),
            ("session", "related"),
            ("turn", "active"),
            ("source", "k1"),
            ("source", "k2"),
            ("url", "other"),
            ("url", "last"),
        }
        db.execute(
            "UPDATE agent_sessions SET notepad_json=? WHERE session_id='independent'",
            (json.dumps({"sessionId": "session:related"}),),
        )
        assert ("session", "independent") in index.resolve(
            db, {"sourceKeys": ["k0"], "targets": []}
        )[1]
        assert index.resolve(db) == (set(), {("session", "removed")})


def test_opaque_facts_reach_parent_nodes_and_only_the_dependent_turn(db):
    db.execute(
        "INSERT INTO kb_sources(source_key,source_id,source_type,state,created_at,updated_at) "
        "VALUES('source','origin','url','ready',1,1)"
    )
    db.executemany(
        "INSERT INTO kb_nodes(id,node_id,source_id,parent_id,level,kind,retention_class,created_at,updated_at) "
        "VALUES(?,?,'source',?,0,'kb','metadata',1,1)",
        [(1, "one", None), (2, "two", 1), (3, "other", None)],
    )
    db.executemany(
        "INSERT INTO agent_turns VALUES(?,'related','completed',1,2)", [("read",), ("other",)]
    )
    db.executemany(
        "INSERT INTO agent_tool_calls(call_id,turn_id,tool_name,output_json,created_at) VALUES(?,?,'lookup',?,1)",
        [
            ("linked", "read", json.dumps({"results": [{"nodeId": "kb_node:two"}]})),
            ("safe", "other", json.dumps({"text": "kb_node:two", "reportId": "two"})),
        ],
    )
    db.execute(
        "INSERT INTO agent_turn_events(turn_id,seq,event_type,payload_json,created_at) "
        "VALUES('read',1,'message.delta','{}',1)"
    )
    intent = {"targets": [("kb_node", revocation_selector("kb_node", "one"))]}
    with deletion_index("removed") as index:
        _, targets = index.resolve(db, intent)
    assert {
        ("node", "two"),
        ("tool", "linked"),
        ("event", "read:1"),
        ("turn", "read"),
        ("session", "related"),
    } <= targets
    assert targets.isdisjoint({("node", "other"), ("turn", "other"), ("tool", "safe")})
