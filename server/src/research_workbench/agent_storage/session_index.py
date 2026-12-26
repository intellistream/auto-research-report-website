"""Incremental materialization of an already authorized session tree."""

from .queries import bind_groups
from .user_kb_store import VersionConflictError, _verified_ancestors, build_search_text


def replace_session_nodes(store, db, tree, *, session_id, study_id, version, now):
    """Publish with the manifest in the caller's private writer transaction.

    Dependencies belong to the session source. Each node links to that
    source, so erasure and expiration still traverse the full lineage.
    """
    key = "session:" + session_id
    if (
        not db.in_transaction
        or not db.execute(
            """SELECT 1 FROM kb_sources WHERE source_key=? AND source_type='session'
           AND source_id=? AND study_id IS ? AND source_version=?""",
            (key, session_id, study_id, version),
        ).fetchone()
    ):
        raise VersionConflictError("stale session tree")
    store._session(db, session_id)
    _verified_ancestors(db, {key}, now, excerpt=True)
    current = {
        row["node_id"]: row
        for row in db.execute(
            """SELECT n.node_id,n.title,n.body,n.level,n.kind,n.study_id,p.node_id AS parent
               FROM kb_nodes n LEFT JOIN kb_nodes p ON n.parent_id=p.id
               WHERE n.source_id=? AND n.session_id=? AND n.node_id LIKE 'kb:%'
               AND n.memory_id IS NULL AND n.note_id IS NULL
               AND n.retention_class NOT IN ('user_summary','user_note')""",
            (key, session_id),
        )
    }
    identities = {tree.root_id: None}
    inserts = []
    for node in tree.nodes:
        if not node.level:
            continue
        if (
            node.source_key != key
            or node.study_id != study_id
            or node.node_kind != ("", "thread", "turn_group", "message_atom")[node.level]
            or node.parent_id not in identities
        ):
            raise ValueError("invalid session tree")
        parent = identities[node.parent_id]
        identity = node.content_id(parent)
        store._check_node_identity(db, identity, node.node_kind)
        identities[node.node_id] = identity
        title = node.title[:256]
        old = current.pop(identity, None)
        if old is not None:
            if tuple(old) != (
                identity,
                title,
                node.body,
                node.level,
                node.node_kind,
                study_id,
                parent,
            ):
                raise VersionConflictError("session tree conflict")
            continue
        inserts.append(
            (
                identity,
                key,
                parent,
                node.level,
                node.node_kind,
                title,
                node.body,
                build_search_text(title + " " + node.body),
                study_id,
                session_id,
                now,
                now,
            )
        )

    if current:
        # Don't cascade to independent user nodes attached to an old branch.
        for slots, group in bind_groups(current):
            db.execute(
                f"""UPDATE kb_nodes SET parent_id=NULL WHERE parent_id IN
                    (SELECT id FROM kb_nodes WHERE node_id IN ({slots}))""",
                group,
            )
        store._delete_nodes(db, current)
    db.executemany(
        """INSERT INTO kb_nodes(node_id,source_id,parent_id,level,kind,retention_class,
            title,body,search_text,study_id,session_id,created_at,updated_at)
           VALUES(?,?,(SELECT id FROM kb_nodes WHERE node_id=?),?,?,'source_excerpt',?,?,?,?,?,?,?)""",
        inserts,
    )
    db.executemany(
        "INSERT OR IGNORE INTO agent_source_refs VALUES(?,'node',?)",
        ((key, row[0]) for row in inserts),
    )
    db.execute(
        """INSERT OR IGNORE INTO agent_source_refs
           SELECT source_id,'session',? FROM agent_source_refs WHERE target_type='source' AND target_id=?
           UNION ALL SELECT ?,'session',?""",
        (session_id, key, key, session_id),
    )
