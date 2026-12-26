"""History cost, consistency and privacy under fan-out and mixed writes."""

import json
import sqlite3
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
import test_agent_runtime_and_sse as harness
import test_agent_turn_recovery as recovery
from test_agent_conversation_history import seed

from research_workbench.agent_runtime import AgentRuntimeError, session_history
from research_workbench.agent_storage.history_refs import history_ref
from research_workbench.agent_storage.user_kb_store import SourceDeletedError

env, runtime, no_network = recovery.env, recovery.runtime, recovery.no_network
OWNER = recovery.OWNER


@contextmanager
def reads(db):
    count = [0]

    def trace(statement):
        if statement.lstrip().upper().startswith(("SELECT", "WITH")):
            count[0] += 1

    db.set_trace_callback(trace)
    try:
        yield count
    finally:
        db.set_trace_callback(None)


def dense_history(env, runtime, count):
    session, turns = recovery.many_turns(env, runtime, count + 1)
    refs = []
    with env.kb.transaction(OWNER) as db:
        for turn in turns[1:]:
            env.kb.append_message(
                OWNER,
                session,
                "answer",
                role="assistant",
                turn_id=turn,
                message_id=turn + ":assistant",
            )
            for role in ("user", "assistant"):
                identity = turn + ":" + role
                db.execute(
                    "UPDATE agent_messages SET source_refs_json=? WHERE message_id=?",
                    (json.dumps(refs), identity),
                )
                refs.append(
                    history_ref(
                        db,
                        db.execute(
                            "SELECT * FROM agent_messages WHERE message_id=?", (identity,)
                        ).fetchone(),
                    )
                )
    return session, turns[1:], refs


def test_history_http_does_not_export_owner_identities_and_rechecks_all_edges(env, runtime):
    session, turns, _ = dense_history(env, runtime, 24)
    with env.kb.connection(OWNER) as db, reads(db) as cost:
        page, _ = runtime.history_candidate(OWNER, session)
        runtime.revalidate_session_detail(OWNER, page)
        assert len(page["messages"]) == 49
        assert all(m["body"] for m in page["messages"])
        # Includes body, metadata, terminal event, title and retry verification.
        # Re-checking every ancestor separately quickly exceeds this budget.
        assert cost[0] < 10 * len(page["messages"])
    app, _ = harness.app_for(env)
    with harness.OfflineClient(
        app, base_url=harness.ORIGIN, headers=harness.headers(env)
    ) as client:
        url = "/api/agent/sessions/" + session
        response = client.get(url)
        assert response.status_code == 200
        assert "history:[" not in response.text
        assert len(response.content) < 80_000
        assert all(m["body"] for m in response.json()["messages"])
        with env.kb.transaction(OWNER) as db:
            db.execute(
                "INSERT INTO kb_tombstones VALUES('message',?,1,1,?)",
                (turns[5] + ":assistant", env.clock()),
            )
        # Put the revoked source outside the first window. Dependents on
        # both sides of the cursor must lose their derived content.
        recent = client.get(url, params={"turns_limit": 8})
        assert recent.status_code == 200
        cursor = recent.json()["turnsNextCursor"]
        assert cursor
        older = client.get(url, params={"turns_cursor": cursor, "turns_limit": len(turns) + 1})
        assert older.status_code == 200 and older.json()["turnsNextCursor"] is None
        assert "history:[" not in recent.text and "history:[" not in older.text
        current = {m["messageId"]: m for m in recent.json()["messages"]}
        previous = {m["messageId"]: m for m in older.json()["messages"]}
        assert current.keys().isdisjoint(previous)
        assert turns[5] + ":assistant" in previous and turns[-1] + ":assistant" in current
        checked = previous | current
        assert len(checked) == len(page["messages"])
        assert checked[turns[5] + ":user"]["body"]
        for turn in turns[5:]:
            message = checked[turn + ":assistant"]
            assert message["sourceRedacted"] and not message["body"] and not message["citations"]


def test_turn_notices_are_bounded_independently_and_rechecked(env, runtime):
    session, turns = recovery.many_turns(env, runtime, 4)
    page, _ = runtime.history_candidate(OWNER, session)
    with env.kb.transaction(OWNER) as db:
        for turn, count in zip(turns, (1, 102, 101, 0)):
            for number in reversed(range(count)):
                file_id = f"{turn}-{number:03d}"
                db.execute(
                    "INSERT INTO note_sync_cursors VALUES(?,?,?)",
                    (
                        f"@local-files:deleted:{turn}:{file_id}",
                        json.dumps(dict(fileId=file_id, sourceState="deleted")),
                        env.clock(),
                    ),
                )
        db.execute(
            "INSERT INTO kb_tombstones VALUES('turn',?,1,1,?)",
            ("turn:" + turns[0], env.clock()),
        )
    runtime.revalidate_session_detail(OWNER, page)
    items = {item["turnId"]: item for item in page["turns"]}
    assert not items[turns[0]]["retryable"]
    assert items[turns[0]]["referencesUnavailable"]
    for turn, count in zip(turns, (1, 100, 100, 0)):
        assert [entry["fileId"] for entry in items[turn]["sourceNotices"]] == [
            f"{turn}-{number:03d}" for number in range(count)
        ]


def test_recheck_sees_revocation_committed_during_a_pinned_read(env, runtime, monkeypatch):
    session, turns, _ = dense_history(env, runtime, 4)
    page, _ = runtime.history_candidate(OWNER, session)
    original = session_history.restore_links
    fired = False

    def revoke(*args, **kwargs):
        nonlocal fired
        if not fired:
            fired = True
            path = kwargs["connection"].execute("PRAGMA database_list").fetchone()[2]
            writer = sqlite3.connect(path, timeout=1)
            try:
                with writer:
                    writer.execute(
                        "INSERT INTO kb_tombstones VALUES('message',?,1,1,?)",
                        (turns[1] + ":user", env.clock()),
                    )
            finally:
                writer.close()
        return original(*args, **kwargs)

    monkeypatch.setattr(session_history, "restore_links", revoke)
    runtime.revalidate_session_detail(OWNER, page)
    assert fired
    by_id = {m["messageId"]: m for m in page["messages"]}
    assert by_id[turns[0] + ":user"]["body"]
    assert not by_id[turns[-1] + ":assistant"]["body"]


@pytest.mark.parametrize("summary", [False, True])
@pytest.mark.parametrize("revoke", [False, True])
def test_stream_writes_do_not_starve_history_or_hide_revocation(
    env, runtime, monkeypatch, summary, revoke
):
    session, turns, refs = dense_history(env, runtime, 3)
    with env.kb.transaction(OWNER) as db:
        runtime.journal.materialize_history_sources(OWNER, db, {refs[-1]})
        env.kb._refs(db, [refs[-1]], "session", session, env.clock())
    page, _ = runtime.history_candidate(OWNER, session)
    original = runtime.journal.verify_sources
    commits = 0

    def stream_write(*args, **kwargs):
        nonlocal commits
        result = original(*args, **kwargs)
        if refs[-1] not in args[1]:
            return result
        path = kwargs["db"].execute("PRAGMA database_list").fetchone()[2]
        writer = sqlite3.connect(path, timeout=0)
        try:
            try:
                writer.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                assert exc.sqlite_errorcode == sqlite3.SQLITE_BUSY
                return result
            with writer:
                writer.execute(
                    "UPDATE agent_sessions SET last_active_at=last_active_at+1 WHERE session_id=?",
                    (session,),
                )
                if commits == 1 and revoke:
                    writer.execute(
                        "INSERT INTO kb_tombstones VALUES('message',?,1,1,?)",
                        (turns[1] + ":user", env.clock()),
                    )
            commits += 1
        finally:
            writer.close()
        return result

    monkeypatch.setattr(runtime.journal, "verify_sources", stream_write)
    if summary:
        assert bool(runtime.sessions.summaries(OWNER, [session])[0]["title"]) != revoke
    else:
        runtime.revalidate_session_detail(OWNER, page)
        by_id = {m["messageId"]: m for m in page["messages"]}
        assert by_id[turns[0] + ":user"]["body"]
        assert bool(by_id[turns[-1] + ":assistant"]["body"]) != revoke
    assert commits >= 2
    with env.kb.transaction(OWNER) as db:
        assert not db.execute("PRAGMA query_only").fetchone()[0]
        db.execute("UPDATE agent_sessions SET last_active_at=1 WHERE session_id=?", (session,))


def test_contention_gate_cannot_write_or_leak_the_reservation(env, runtime):
    from research_workbench.agent_runtime.validation import stable_validation

    session, _ = recovery.many_turns(env, runtime, 1)
    with env.kb.connection(OWNER) as db:
        timeout = db.execute("PRAGMA busy_timeout").fetchone()[0]
        with pytest.raises(sqlite3.OperationalError) as read_only:
            with stable_validation(runtime.kb_store, OWNER) as view:
                view.execute("DELETE FROM agent_sessions WHERE session_id=?", (session,))
        assert read_only.value.sqlite_errorcode == sqlite3.SQLITE_READONLY
        assert not db.in_transaction and not db.execute("PRAGMA query_only").fetchone()[0]
        path = db.execute("PRAGMA database_list").fetchone()[2]
        writer = sqlite3.connect(path, timeout=0)
        try:
            with writer, pytest.raises(AgentRuntimeError) as busy:
                writer.execute("BEGIN IMMEDIATE")
                with stable_validation(runtime.kb_store, OWNER):
                    pytest.fail("returned data without a stable recheck")
            assert busy.value.status_code == 429
        finally:
            writer.close()
        assert timeout == db.execute("PRAGMA busy_timeout").fetchone()[0]
        assert not db.in_transaction


def test_title_checks_see_concurrent_revocation_of_an_indirect_message(env, runtime, monkeypatch):
    session, turns, refs = dense_history(env, runtime, 3)
    other = env.kb.create_session(OWNER, title="unrelated")
    with env.kb.transaction(OWNER) as db:
        runtime.journal.materialize_history_sources(OWNER, db, {refs[-1]})
        env.kb._refs(db, [refs[-1]], "session", session, env.clock())
    assert runtime.sessions.summaries(OWNER, [session])[0]["title"]
    original = runtime.journal.verify_sources
    revoked = False

    def concurrent(*args, **kwargs):
        nonlocal revoked
        result = original(*args, **kwargs)
        if not revoked:
            path = kwargs["db"].execute("PRAGMA database_list").fetchone()[2]
            writer = sqlite3.connect(path, timeout=1)
            try:
                with writer:
                    writer.execute(
                        "INSERT INTO kb_tombstones VALUES('message',?,1,1,?)",
                        (turns[0] + ":user", env.clock()),
                    )
                revoked = True
            finally:
                writer.close()
        return result

    monkeypatch.setattr(runtime.journal, "verify_sources", concurrent)
    linked, safe = runtime.sessions.summaries(OWNER, [session, other])
    assert revoked and not linked["title"] and safe["title"]


def test_shared_title_evidence_checks_each_project_and_observes_expiry(env, runtime):
    study = env.studies[OWNER]
    original = env.kb.create_session(OWNER, study_id=study)
    report = harness.add_report(env, cutoff=env.clock() + 30)
    turn = seed(env, original, refs=(report,))
    matching = env.kb.create_session(OWNER, study_id=study, title="matching")
    outside = env.kb.create_session(OWNER, title="outside")
    with env.kb.transaction(OWNER) as db:
        message = db.execute(
            "SELECT * FROM agent_messages WHERE turn_id=? AND role='assistant'", (turn,)
        ).fetchone()
        ref = history_ref(db, message)
        runtime.journal.materialize_history_sources(OWNER, db, {ref})
        for sid in [matching, outside]:
            env.kb._refs(db, [ref], "session", sid, env.clock())
    for ids in ([matching, outside], [outside, matching]):
        by_id = {r["sessionId"]: r["title"] for r in runtime.sessions.summaries(OWNER, ids)}
        assert by_id == {matching: "matching", outside: ""}
    env.clock.now += 31
    assert not any(r["title"] for r in runtime.sessions.summaries(OWNER, [matching, outside]))


def test_index_append_preserves_unchanged_rows_and_revocation_crosses_shared_edges(env, runtime):
    session = env.kb.create_session(OWNER, study_id=env.studies[OWNER])
    report = harness.add_report(env)
    with env.kb.transaction(OWNER):
        for i in range(16):
            seed(
                env,
                session,
                question="first " + str(i),
                answer="uniquetransitivevalue " + str(i),
                refs=(report,),
            )
    context, _ = harness.context_for(env, runtime, session=session)
    key = "session:" + session

    def index():
        with env.kb.connection(OWNER) as db, reads(db) as cost:
            runtime._index_session(context.state)
            nodes = dict(db.execute("SELECT node_id,id FROM kb_nodes WHERE source_id=?", (key,)))
            edges = db.execute(
                """SELECT count(*) FROM agent_source_refs r JOIN kb_nodes n ON n.node_id=r.target_id
                    WHERE r.target_type='node' AND n.source_id=?""",
                (key,),
            ).fetchone()[0]
            assert edges <= len(nodes) * 2
            assert cost[0] < 100 * len(nodes)
        assert env.kb.verify_fts_integrity(OWNER)
        return nodes

    first = index()
    assert len(first) >= 32
    with env.kb.transaction(OWNER) as db:
        # Simulate a later append without relying on random tied message IDs.
        db.execute("""CREATE TEMP TRIGGER keep_appends BEFORE DELETE ON kb_nodes
               BEGIN SELECT RAISE(ABORT,'rewrote existing node'); END""")
    env.clock.now += 1
    seed(env, session)
    second = index()
    assert first.items() < second.items()
    with env.kb.connection(OWNER) as db, reads(db) as cost:
        tree, _ = runtime.skills._tree(context)
        entry = SimpleNamespace(tree=tree)
        runtime.skills._authorize_tree(context, entry)
        leaves = [n for n in tree.at_level(3) if n.source_key == key]
        assert len(leaves) >= 34
        assert all(report in n.source_ids for n in leaves)
        assert cost[0] < len(leaves) * 25
    assert env.kb.search_kb_nodes(OWNER, "uniquetransitivevalue", now=env.clock())
    with env.kb.transaction(OWNER) as db:
        db.execute("DROP TRIGGER keep_appends")
        db.execute(
            "UPDATE kb_sources SET readable_until=? WHERE source_key=?", (env.clock(), report)
        )
    assert not env.kb.search_kb_nodes(OWNER, "uniquetransitivevalue", now=env.clock())
    with pytest.raises(AgentRuntimeError):
        runtime.journal.verify_sources(OWNER, [key], session_id=session)
    with pytest.raises(AgentRuntimeError):
        runtime.skills._authorize_tree(context, entry)


def test_index_rollback_keeps_old_manifest_and_does_not_resurrect_denied_nodes(env, runtime):
    session = env.kb.create_session(OWNER)
    seed(env, session)
    context, _ = harness.context_for(env, runtime, session=session)
    runtime._index_session(context.state)
    with env.kb.transaction(OWNER) as db:
        identity = db.execute(
            "SELECT node_id FROM kb_nodes WHERE session_id=? AND level=1", (session,)
        ).fetchone()[0]
        db.execute("INSERT INTO kb_tombstones VALUES('kb_node',?,1,1,?)", (identity, env.clock()))
        old = db.execute(
            "SELECT output_json FROM agent_tool_calls WHERE call_id=?",
            (session + ":history-index",),
        ).fetchone()[0]
    seed(env, session, answer="cannotresurrect")
    with pytest.raises(SourceDeletedError):
        runtime._index_session(context.state)
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute(
                "SELECT output_json FROM agent_tool_calls WHERE call_id=?",
                (session + ":history-index",),
            ).fetchone()[0]
            == old
        )
        assert not db.execute("SELECT 1 FROM kb_nodes WHERE body='cannotresurrect'").fetchone()
    assert env.kb.verify_fts_integrity(OWNER)
