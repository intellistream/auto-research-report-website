"""Offline ranges over real SQLite stores, existing ACLs and persisted anchors."""

import asyncio
import hashlib
import json
import os
import random
import socket
import sqlite3
import sys
import threading
from contextlib import closing, contextmanager
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
import test_agent_runtime_and_sse as h

from research_workbench.agent_runtime import SkillContext
from research_workbench.agent_runtime import evidence_tools as tools
from research_workbench.auth.security import fingerprint
from research_workbench.local_files import context_selection as selection

env = h.env
OWNER, OTHER = h.OWNER, h.OTHER
CANARY = "私有原文-canary-不可泄漏-98361"


@pytest.fixture(scope="module", autouse=True)
def stable_fixture_paths_on_macos():
    """Adapt stable fixture paths only; Linux exercises native inotify guards.

    Keep real schemas, SQLite, pool, authorization, revocation and retention.
    This explicitly does not validate Linux directory-replacement race guards.
    No existing test module uses this fixture.
    """
    if sys.platform != "darwin":
        yield
        return
    from research_workbench.agent_storage import control_schema as control
    from research_workbench.agent_storage import user_kb_store as kb

    class StableFixturePath:
        def __init__(self, path):
            self.verified_dir = Path(path).resolve(strict=True)
            self.directory = os.open(self.verified_dir, os.O_RDONLY | os.O_DIRECTORY)

        def verify(self):
            expected, current = os.fstat(self.directory), self.verified_dir.stat()
            assert (expected.st_dev, expected.st_ino) == (current.st_dev, current.st_ino)

        def enable_entries(self):
            self.verify()

        def check(self, name):
            self.verify()
            control._safe_file(os.stat(name, dir_fd=self.directory, follow_symlinks=False))

        def close(self):
            os.close(self.directory)

    @contextmanager
    def open_fixture(path, *, readonly=False):
        path = Path(path).resolve(strict=True)
        control._safe_file(path.stat())
        db = sqlite3.connect(
            path.as_uri() + ("?mode=ro" if readonly else "?mode=rw"),
            uri=True,
            isolation_level=None,
        )
        try:
            yield db
        finally:
            db.close()

    with pytest.MonkeyPatch.context() as patch:
        original = control._open_control
        for module in list(sys.modules.values()):
            if (
                getattr(module, "__name__", "").startswith("research_workbench")
                and getattr(module, "_open_control", None) is original
            ):
                patch.setattr(module, "_open_control", open_fixture)
        patch.setattr(kb, "_ControlPathGuard", StableFixturePath)
        yield


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.setenv("WORKBENCH_RANGE_TOOLS_MODE", "on")

    def denied(*args, **kwargs):
        raise AssertionError("network/model calls forbidden")

    monkeypatch.setattr(socket, "create_connection", denied)
    monkeypatch.setattr(socket, "getaddrinfo", denied)


@pytest.fixture
def rig(env):
    runtime = h.service(env)
    project = env.studies[OWNER]
    session = env.kb.create_session(OWNER, study_id=project)
    # Server-created context, using the real auth session and ledger checks.
    state = SimpleNamespace(
        owner_user_id=OWNER,
        session_id=session,
        authz_version=env.control.get_member_authz(OWNER)["authz_version"],
        auth_session_hash=fingerprint(env.tokens[OWNER]),
        thread_cancel_event=threading.Event(),
        references=[],
    )
    context = SkillContext(runtime.skills, state)
    yield SimpleNamespace(
        env=env,
        service=runtime,
        runtime=runtime.skills,
        context=context,
        project=project,
        session=session,
    )
    asyncio.run(runtime.aclose())


def material():
    return [
        dict(
            text=text,
            location=dict(
                kind="pdf",
                page=page,
                bbox=[10, part * 30, 200, part * 30 + 20],
                charStart=part * 100,
                charEnd=part * 100 + len(text),
                pageWidth=600,
                pageHeight=800,
                rotation=0,
                span=f"original-span-{page}-{part}",
            ),
        )
        for page in range(1, 101)
        for part, text in enumerate(
            [
                f"第 {page} 页 English throughput {page * 123}.5 tokens/s 中文🙂 {CANARY}",
                json.dumps(
                    {"page": page, "metric": [1.25, 1024], "方法": "缓存压缩"},
                    ensure_ascii=False,
                    indent=2,
                ),
                f"```python\n# 页 {page}\nvalue = {page} * 2\n```",
                f"| page | latency |\n| {page} | 12.5 ms |",
            ]
        )
    ]


def add_file(rig, segments=None):
    env = rig.env
    segments = material() if segments is None else segments
    identity, version = str(uuid4()), "parse-original-1"
    source = "local_file:" + identity
    digest = hashlib.sha256(json.dumps(segments, ensure_ascii=False).encode()).hexdigest()
    env.kb.upsert_kb_source(
        OWNER,
        source_key=source,
        source_id=identity,
        source_type="local_file",
        study_id=rig.project,
    )
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO local_files VALUES(?,?,'pdf',?,?,'ready','completed',?,NULL,?,?,NULL)",
            (
                identity,
                "synthetic.pdf",
                sum(len(s["text"].encode()) for s in segments),
                digest,
                version,
                env.clock(),
                env.clock(),
            ),
        )
        db.execute(
            "INSERT INTO local_file_versions VALUES(?,?,?)",
            (
                identity,
                version,
                json.dumps(
                    dict(
                        totalPages=max(
                            (s.get("location", {}).get("page", 0) for s in segments), default=0
                        )
                    )
                ),
            ),
        )
        db.execute(
            "INSERT INTO local_file_bindings VALUES(?,?,'study',?,?)",
            (str(uuid4()), identity, rig.project, env.clock()),
        )
        for index, segment in enumerate(segments):
            node = f"file:{identity}:{index}"
            env.kb._node(
                db,
                node,
                source,
                level=3,
                kind="paragraph",
                retention_class="source_excerpt",
                title="",
                body=segment["text"],
                now=env.clock(),
                study_id=rig.project,
            )
            db.execute(
                "INSERT INTO local_file_locations VALUES(?,?,?,?,?,?, 'native',0,?,0)",
                (
                    str(uuid4()),
                    identity,
                    version,
                    node,
                    index,
                    json.dumps(segment.get("location", {})),
                    segment.get("location", {}).get("page"),
                ),
            )
    rig.context.state.references.append(
        dict(kind="local_file", fileId=identity, parseVersion=version)
    )
    return source


def add_document(rig, kind="kb_document", *, count=6):
    env = rig.env
    if kind == "report":
        source = h.add_report(env)
        h.add_control_report(env)
    else:
        source = "document:" + str(uuid4())
        env.kb.upsert_kb_source(
            OWNER,
            source_key=source,
            source_id=source,
            source_type="document",
            study_id=rig.project,
        )
    for index in range(count):
        env.kb.upsert_kb_node(
            OWNER,
            source + f":paragraph:{index}",
            source,
            source_version=1,
            level=3,
            body=f"{CANARY} section {index} 中文指标 1024 ms",
            study_id=rig.project,
        )
    if kind == "note":
        result = env.kb.upsert_highlight_note(
            OWNER,
            source_app="offline",
            external_note_id=str(uuid4()),
            source_id=source,
            version=1,
            highlight_text=CANARY,
            note_markdown="User note 中文 12.5 ms",
        )
        source = "note:" + result["note_id"]
    return source


def read(rig, source, kind="local_file", **kwargs):
    args = dict(user_id=OWNER, project_id=rig.project, source_id=source, source_kind=kind)
    args.update(kwargs)
    return tools.read_evidence_range(rig.runtime, rig.context, **args)


def assert_denied(result, code=None):
    assert result["ok"] is False, result
    assert result["items"] == [] and result["content_bytes"] == 0
    assert not result["has_more"] and result["next_cursor"] is None
    assert result["error"]["code"] == code if code else bool(result["error"]["code"])
    assert CANARY not in json.dumps(result, ensure_ascii=False)
    assert "source_hash" not in result


def collect(rig, source, kind="local_file", **kwargs):
    result = read(rig, source, kind, **kwargs)
    assert result["ok"], result
    items = list(result["items"])
    seen = set()
    while result["has_more"]:
        cursor = result["next_cursor"]
        assert cursor not in seen
        seen.add(cursor)
        result = read(rig, source, kind, cursor=cursor)
        assert result["ok"], result
        items += result["items"]
    return items


def test_100_pages_random_access_and_cursor_exact_union(rig):
    original = material()
    source = add_file(rig, original)
    pages = list(range(1, 101))
    random.Random(158).shuffle(pages)
    for page in pages:
        response = read(rig, source, page=page, limit=3)
        assert response["ok"], response
        items = collect(rig, source, page=page, limit=3)
        assert [item["segment"] for item in items] == list(range((page - 1) * 4 + 1, page * 4 + 1))
        assert [item["text"] for item in items] == [
            s["text"] for s in original[(page - 1) * 4 : page * 4]
        ]
    items = collect(rig, source, limit=17)
    assert [item["segment"] for item in items] == list(range(1, 401))
    assert len({item["resourceId"] for item in items}) == 400
    assert [item["location"] for item in items] == [s["location"] for s in original]
    assert [item["text"] for item in items] == [s["text"] for s in original]
    for item in items:
        assert item["text"].encode().decode() == item["text"]
        if (item["segment"] - 1) % 4 == 1:
            assert json.loads(item["text"])["page"] == item["location"]["page"]
        if (item["segment"] - 1) % 4 == 2:
            assert item["text"].count("```") == 2
    response = read(rig, source)
    assert (response["total_segments"], response["total_pages"], response["total_chars"]) == (
        400,
        100,
        sum(len(s["text"]) for s in original),
    )


@pytest.mark.parametrize("mode", ["preview", "index"])
def test_preview_omitted_ranges_and_cursor_fill_losslessly(rig, mode):
    source = add_file(rig)
    preview = read(rig, source, mode=mode, limit=9, query="第73页")
    assert preview["ok"], preview
    selected = {item["segment"] for item in preview["items"]}
    if mode == "preview":
        assert {1, 400} <= selected
        assert any(item["location"]["page"] == 73 for item in preview["items"])
    else:
        assert preview["items"] == [] and preview["content_bytes"] == 0
    omitted = set()
    for entry in preview["omitted_ranges"]:
        first, last = entry["segment_range"]
        restored = collect(rig, source, segment_range=[first, last], limit=31)
        assert [item["segment"] for item in restored] == list(range(first, last + 1))
        omitted.update(item["segment"] for item in restored)
    assert not selected & omitted
    assert selected | omitted == set(range(1, 401))
    combined = collect(rig, source, mode=mode, limit=9, query="第73页")
    assert len(combined) == 400 and {i["segment"] for i in combined} == set(range(1, 401))
    assert len({i["resourceId"] for i in combined}) == 400


@pytest.mark.parametrize("kind", ["kb_document", "report", "note"])
def test_authorized_document_report_note_adapters(rig, kind):
    source = add_document(rig, kind)
    result = read(rig, source, kind, limit=1)
    assert result["ok"], result
    items = collect(rig, source, kind, limit=1)
    assert len(items) == (7 if kind == "report" else 2 if kind == "note" else 6)
    assert all(item["resourceId"] and item["text"] for item in items)
    assert result["source_kind"] == kind and result["source_id"] == source


def test_lines_expand_to_complete_json_and_table_anchors(rig):
    segments = [
        dict(
            text='{"缓存": [\n  1,\n  2\n]}',
            location=dict(kind="text", lineStart=1, lineEnd=4, charStart=0, charEnd=23),
        ),
        dict(
            text="| 名称 | 值 |\n| KV | 1024 |",
            location=dict(kind="text", lineStart=5, lineEnd=6, charStart=24, charEnd=50),
        ),
    ]
    source = add_file(rig, segments)
    first = read(rig, source, line_range=[2, 2])
    assert first["ok"] and len(first["items"]) == 1
    assert first["items"][0]["text"] == segments[0]["text"]
    assert first["items"][0]["location"] == segments[0]["location"]
    assert json.loads(first["items"][0]["text"]) == {"缓存": [1, 2]}
    table = read(rig, source, line_range=[6, 6])
    assert table["ok"] and table["items"][0]["text"] == segments[1]["text"]
    assert len(collect(rig, source, segment_range=[1, 2], limit=1)) == 2


@pytest.mark.parametrize("kind", ["local_file", "kb_document", "report", "note"])
@pytest.mark.parametrize(
    "change", ["deleted", "archived", "expired", "revoked", "body_changed", "revision_changed"]
)
def test_source_lifecycle_is_live_on_every_continuation(rig, kind, change):
    source = add_file(rig) if kind == "local_file" else add_document(rig, kind)
    first = read(rig, source, kind, limit=1)
    assert first["ok"] and first["has_more"], first
    with rig.env.kb.transaction(OWNER) as db:
        key = (
            db.execute(
                "SELECT source_id FROM highlight_notes WHERE note_id=?", (source[5:],)
            ).fetchone()[0]
            if kind == "note"
            else source
        )
        if change == "deleted":
            if kind == "note":
                db.execute(
                    "UPDATE highlight_notes SET deleted_at=? WHERE note_id=?",
                    (rig.env.clock(), source[5:]),
                )
            elif kind == "local_file":
                db.execute(
                    "UPDATE local_files SET deleted_at=? WHERE file_id=?",
                    (rig.env.clock(), source.split(":", 1)[1]),
                )
            else:
                db.execute("UPDATE kb_sources SET state='deleted' WHERE source_key=?", (key,))
        elif change == "archived":
            db.execute("UPDATE kb_sources SET state='summary_only' WHERE source_key=?", (key,))
        elif change == "expired":
            db.execute(
                "UPDATE kb_sources SET readable_until=? WHERE source_key=?", (rig.env.clock(), key)
            )
        elif change == "revoked":
            db.execute(
                "INSERT INTO kb_tombstones VALUES('kb_node',?,1,1,?)",
                (first["items"][0]["resourceId"], rig.env.clock()),
            )
        elif change == "body_changed":
            db.execute(
                "UPDATE kb_nodes SET body=body||' changed' WHERE node_id=?",
                (first["items"][0]["resourceId"],),
            )
        else:
            db.execute("UPDATE kb_sources SET source_version='2' WHERE source_key=?", (key,))
    resumed = read(rig, source, kind, cursor=first["next_cursor"])
    assert_denied(resumed, "source_changed" if "changed" in change else None)
    if "changed" not in change:
        assert_denied(read(rig, source, kind))


@pytest.mark.parametrize(
    "change",
    ["cold", "expired", "deleted", "not_ready", "missing", "owner", "project", "tombstone"],
)
def test_report_control_catalog_live_fail_closed(rig, change):
    source = add_document(rig, "report")
    first = read(rig, source, "report", limit=1)
    assert first["ok"], first
    with rig.env.control.transaction() as db:
        if change == "cold":
            db.execute("UPDATE wb_research_reports SET archive_state='archived'")
        elif change == "expired":
            rig.env.clock.now += 30 * 86400
            # Keep the caller authenticated and the KB source live so this
            # case actually exercises the control catalog's 30-day cutoff.
            db.execute(
                "UPDATE wb_auth_sessions SET expires_at=? WHERE user_id=?",
                (rig.env.clock() + 86400, OWNER),
            )
            with rig.env.kb.transaction(OWNER) as private:
                private.execute(
                    "UPDATE kb_sources SET readable_until=? WHERE source_key=?",
                    (rig.env.clock() + 86400, source),
                )
        elif change == "deleted":
            db.execute("UPDATE wb_research_reports SET delete_requested_at=?", (rig.env.clock(),))
        elif change == "not_ready":
            db.execute("UPDATE wb_research_reports SET content_state='unavailable'")
        elif change == "missing":
            db.execute("DELETE FROM wb_research_reports")
        elif change == "owner":
            db.execute("UPDATE wb_research_reports SET owner_user_id=?", (OTHER,))
        elif change == "project":
            db.execute("UPDATE wb_research_reports SET study_id=?", (rig.env.studies[OTHER],))
        else:
            db.execute(
                "INSERT INTO wb_research_tombstones VALUES('report',?,?,?,?, 'deleted')",
                (source, OWNER, rig.project, rig.env.clock()),
            )
    assert_denied(read(rig, source, "report"))
    assert_denied(read(rig, source, "report", cursor=first["next_cursor"]))


@pytest.mark.parametrize(
    "change",
    [
        "user",
        "project",
        "session_project",
        "binding",
        "source_project",
        "node_project",
        "session_deleted",
        "session_archived",
        "auth_revoked",
        "member_disabled",
        "settings",
        "excluded",
    ],
)
def test_scope_auth_and_policy_changes_deny_current_and_resumed_reads(rig, change):
    source = add_file(rig)
    first = read(rig, source, limit=1)
    assert first["ok"], first
    arguments = {}
    if change == "user":
        arguments["user_id"] = OTHER
    elif change == "project":
        arguments["project_id"] = rig.env.studies[OTHER]
    elif change in {"auth_revoked", "member_disabled"}:
        with rig.env.control.transaction() as db:
            if change == "auth_revoked":
                db.execute(
                    "UPDATE wb_auth_sessions SET revoked_at=? WHERE user_id=?",
                    (rig.env.clock(), OWNER),
                )
            else:
                db.execute("UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (OWNER,))
    elif change == "excluded":
        rig.context.state.excluded_file_ids = {source.split(":", 1)[1]}
    elif change == "settings":
        # The same flag must apply to the report adapter, including cursor reads.
        source = add_document(rig, "report")
        first = read(rig, source, "report", limit=1)
        with rig.env.control.transaction() as db:
            db.execute(
                "INSERT INTO wb_project_settings(owner_user_id,study_id,use_reports,use_notes,use_global_memory,use_public_daily,updated_at) VALUES(?,?,0,1,1,1,?)",
                (OWNER, rig.project, rig.env.clock()),
            )
        arguments["source_kind"] = "report"
    else:
        with rig.env.kb.transaction(OWNER) as db:
            if change == "binding":
                db.execute("DELETE FROM local_file_bindings")
            elif change == "source_project":
                db.execute(
                    "UPDATE kb_sources SET study_id=? WHERE source_key=?",
                    (rig.env.studies[OTHER], source),
                )
            elif change == "node_project":
                db.execute(
                    "UPDATE kb_nodes SET study_id=? WHERE source_id=?",
                    (rig.env.studies[OTHER], source),
                )
            elif change == "session_project":
                db.execute(
                    "UPDATE agent_sessions SET study_id=? WHERE session_id=?",
                    (rig.env.studies[OTHER], rig.session),
                )
            else:
                column = "deleted_at" if change == "session_deleted" else "archived_at"
                db.execute(
                    f"UPDATE agent_sessions SET {column}=? WHERE session_id=?",
                    (rig.env.clock(), rig.session),
                )
    assert_denied(read(rig, source, **arguments))
    assert_denied(read(rig, source, cursor=first["next_cursor"], **arguments))


@pytest.mark.parametrize(
    "arguments",
    [
        dict(page=0),
        dict(page=-1),
        dict(page=101),
        dict(page=True),
        dict(limit=0),
        dict(limit=51),
        dict(limit=10**9),
        dict(limit=True),
        dict(segment_range=[-1, 2]),
        dict(segment_range=[2, 1]),
        dict(segment_range=[1, 401]),
        dict(segment_range=[0, 1]),
        dict(line_range=[-1, 3]),
        dict(line_range=[1, 2]),
        dict(page=1, segment_range=[1, 3]),
        dict(mode="preview", page=1),
        dict(mode="unknown"),
        dict(query="x" * 4097),
    ],
)
def test_bad_ranges_are_zero_disclosure(rig, arguments):
    source = add_file(rig)
    assert_denied(read(rig, source, **arguments))


def test_cursor_tamper_source_and_parameter_binding(rig):
    source = add_file(rig)
    other = add_file(
        rig, [dict(text="other evidence " + str(i), location=dict(page=1)) for i in range(3)]
    )
    first = read(rig, source, page=73, limit=1)
    cursor = first["next_cursor"]
    for value in (
        "!",
        "",
        cursor[:-1],
        cursor + "=",
        ("A" if cursor[0] != "A" else "B") + cursor[1:],
    ):
        assert_denied(read(rig, source, cursor=value), "invalid_cursor")
    assert_denied(read(rig, other, cursor=cursor), "cursor_scope_mismatch")
    for args in (dict(limit=2), dict(page=74), dict(mode="index"), dict(query="different")):
        assert_denied(read(rig, source, cursor=cursor, **args), "cursor_scope_mismatch")
    payload = tools._decode_cursor(cursor)
    for offset in (-1, 400, True):
        payload["offset"] = offset
        assert_denied(read(rig, source, cursor=tools._encode_cursor(payload)), "invalid_cursor")
    assert read(rig, source, cursor=cursor, page=73, limit=1)["ok"]


@pytest.mark.parametrize("mode", [None, "off", "false", "1", "disabled", "shadow"])
def test_default_off_does_not_read_or_change_legacy_selection(monkeypatch, mode):
    segments = [dict(text="缓存 word", location=dict(page=p)) for p in range(1, 8)]
    files = [dict(segments=segments)]
    state = SimpleNamespace(thread_cancel_event=threading.Event())
    expected = selection.ranked_segments(files, "word", state)
    expected_excerpt = selection.excerpt_files(files, expected[0][:3], expected[1])
    if mode is None:
        monkeypatch.delenv("WORKBENCH_RANGE_TOOLS_MODE", raising=False)
    else:
        monkeypatch.setenv("WORKBENCH_RANGE_TOOLS_MODE", mode)

    class NoReads:
        def __getattr__(self, name):
            raise AssertionError("disabled entry must not access services or content")

    assert_denied(
        tools.read_evidence_range(
            NoReads(), NoReads(), user_id="", project_id="", source_id="", source_kind=""
        ),
        "disabled",
    )
    assert selection.ranked_segments(files, "word", state) == expected
    assert selection.excerpt_files(files, expected[0][:3], expected[1]) == expected_excerpt
    with pytest.raises(selection.EvidenceRangeError, match="disabled"):
        selection.evidence_range_index(segments)


def test_actual_reads_are_readonly_and_do_not_replay_or_call_models(rig, monkeypatch):
    source = add_file(rig)
    before = {}
    for name, path in (
        ("control", rig.env.control.database_path),
        ("private", rig.env.kb.data_dir / "private-agents" / OWNER / "agent_kb.sqlite3"),
    ):
        # Native logical snapshots capture all tables without counting WAL locks.
        with closing(sqlite3.connect(path)) as db, db:
            before[name] = "\n".join(db.iterdump())

    def forbidden(*args, **kwargs):
        raise AssertionError("writable connection/model/paid call is forbidden")

    monkeypatch.setattr(rig.env.kb, "connection", forbidden)
    monkeypatch.setattr(rig.env.kb, "transaction", forbidden)
    monkeypatch.setattr(rig.env.control, "connection", forbidden)
    monkeypatch.setattr(rig.env.control, "transaction", forbidden)
    monkeypatch.setattr(rig.service, "answer_generator", forbidden)
    assert len(collect(rig, source, limit=13)) == 400
    for name, path in (
        ("control", rig.env.control.database_path),
        ("private", rig.env.kb.data_dir / "private-agents" / OWNER / "agent_kb.sqlite3"),
    ):
        with closing(sqlite3.connect(path)) as db, db:
            assert "\n".join(db.iterdump()) == before[name]


def test_concurrent_source_commit_is_denied_before_disclosure(rig, monkeypatch):
    source = add_file(rig)
    original = tools._segments

    def changed(*args, **kwargs):
        result = original(*args, **kwargs)
        with rig.env.kb.transaction(OWNER) as db:
            db.execute("UPDATE kb_nodes SET body=body||' changed' WHERE source_id=?", (source,))
        return result

    monkeypatch.setattr(tools, "_segments", changed)
    assert_denied(read(rig, source), "source_changed")


def test_pending_restore_fails_closed_without_writing(rig):
    source = add_file(rig)
    marker = rig.env.kb.data_dir / "restore-pending.json"
    marker.write_text("{}")
    try:
        assert_denied(read(rig, source), "source_unavailable")
    finally:
        marker.unlink()


def test_oversized_atomic_segment_rejected_without_cutting_json(rig):
    source = add_file(rig, [dict(text=json.dumps({"中文": CANARY * 3000}), location=dict(page=1))])
    assert_denied(read(rig, source), "segment_too_large")


def test_empty_source_and_kind_confusion(rig):
    source = add_document(rig, count=0)
    result = read(rig, source, "kb_document")
    assert result["ok"] and result["items"] == [] and result["total_segments"] == 0
    assert not result["has_more"]
    assert_denied(read(rig, source, "report"), "source_kind_mismatch")


@pytest.mark.parametrize(
    "field,value",
    [("sha256", "new-original-digest"), ("parse_version", "new-version"), ("state", "failed")],
)
def test_file_revision_or_unreadable_state_invalidates_cursor(rig, field, value):
    source = add_file(rig)
    first = read(rig, source, limit=1)
    assert first["ok"], first
    with rig.env.kb.transaction(OWNER) as db:
        db.execute(
            f"UPDATE local_files SET {field}=? WHERE file_id=?", (value, source.split(":", 1)[1])
        )
    assert_denied(read(rig, source, cursor=first["next_cursor"]))


def test_owner_global_file_still_binds_cursor_to_one_project(rig):
    source = add_file(rig)
    with rig.env.kb.transaction(OWNER) as db:
        db.execute("UPDATE kb_sources SET study_id=NULL WHERE source_key=?", (source,))
        db.execute("UPDATE kb_nodes SET study_id=NULL WHERE source_id=?", (source,))
        db.execute(
            "UPDATE local_file_bindings SET scope='global',target_id='' WHERE file_id=?",
            (source.split(":", 1)[1],),
        )
    first = read(rig, source, limit=1)
    assert first["ok"], first
    project = str(uuid4())
    with rig.env.control.transaction() as db:
        db.execute(
            "INSERT INTO wb_research_studies VALUES(?,?,?,?,?,?,1)",
            (project, OWNER, "Other project", "", rig.env.clock(), rig.env.clock()),
        )
    session = rig.env.kb.create_session(OWNER, study_id=project)
    rig.context.state.session_id = session
    rig.context = SkillContext(rig.runtime, rig.context.state)
    assert read(rig, source, project_id=project)["ok"]
    assert_denied(
        read(rig, source, project_id=project, cursor=first["next_cursor"]), "cursor_scope_mismatch"
    )


@pytest.mark.parametrize("cap", ["MAX_CONTEXT_SEGMENTS", "MAX_CONTEXT_TEXT_BYTES"])
def test_source_caps_never_silently_drop_material(rig, monkeypatch, cap):
    source = add_file(rig, material()[:4])
    monkeypatch.setattr(tools, cap, 3)
    assert_denied(read(rig, source), "source_too_large")


def test_result_byte_budget_paginates_only_at_whole_segment_boundaries(rig):
    segments = [
        dict(
            text=json.dumps({"page": i, "中文": "缓存🙂" * 800}, ensure_ascii=False),
            location=dict(page=i + 1),
        )
        for i in range(12)
    ]
    source = add_file(rig, segments)
    first = read(rig, source, limit=50)
    assert first["ok"] and len(first["items"]) < 12 and first["has_more"], first
    items = collect(rig, source, limit=50)
    assert [item["text"] for item in items] == [s["text"] for s in segments]
    assert all(json.loads(item["text"])["page"] == i for i, item in enumerate(items))


@pytest.mark.parametrize("mode", ["on", "enabled", " ON "])
def test_explicit_enable_values(monkeypatch, mode):
    monkeypatch.setenv("WORKBENCH_RANGE_TOOLS_MODE", mode)
    assert selection.range_tools_enabled()


def test_unreplayed_revocation_denies_without_replaying_database_writes(rig):
    source = add_file(rig)
    first = read(rig, source, limit=1)
    assert first["ok"], first
    rig.env.kb._record_revocation(OWNER, "kb_node", first["items"][0]["resourceId"])
    with rig.env.kb.existing_readonly_connection(OWNER) as db:
        before = list(db.iterdump())
    assert_denied(read(rig, source, cursor=first["next_cursor"]), "source_unavailable")
    with rig.env.kb.existing_readonly_connection(OWNER) as db:
        assert list(db.iterdump()) == before


@pytest.mark.parametrize(
    "table,column,value",
    [
        ("local_file_versions", "coverage_json", "[]"),
        ("local_file_locations", "location_json", "null"),
    ],
)
def test_corrupt_position_metadata_is_closed_and_structured(rig, table, column, value):
    source = add_file(rig)
    with rig.env.kb.transaction(OWNER) as db:
        db.execute(f"UPDATE {table} SET {column}=?", (value,))
    assert_denied(read(rig, source), "source_unavailable")


def test_cursor_key_rotation_invalidates_old_cursor(rig, monkeypatch):
    source = add_file(rig)
    first = read(rig, source, limit=1)
    assert first["ok"], first
    monkeypatch.setattr(tools, "_CURSOR_KEY", b"replacement-process-key-for-test")
    assert_denied(read(rig, source, cursor=first["next_cursor"]), "invalid_cursor")


@pytest.mark.parametrize(
    "mode,query",
    [
        ("read", "x" * 2048),
        ("preview", "研" * 682 + "xx"),
        ("index", "🙂" * 512),
        ("read", "a研🙂" * 256),
        ("preview", '\n"\\' * 341 + "xx"),
        ("index", "\x00" * 341 + "xx"),
    ],
)
def test_maximum_length_queries_issue_consumable_cursors(rig, mode, query):
    texts = ["short head", "中" * 2500, "中" * 2500, "short next", "short next", "short tail"] * 4
    source = add_file(
        rig,
        [dict(text=text, location=dict(page=i + 1)) for i, text in enumerate(texts)],
    )
    assert len(query.encode()) <= tools._MAX_QUERY_UTF8_BYTES
    assert len(tools._json(query).encode()) <= tools._MAX_QUERY_JSON_BYTES
    assert (
        len(query.encode()) == tools._MAX_QUERY_UTF8_BYTES
        or len(tools._json(query).encode()) == tools._MAX_QUERY_JSON_BYTES
    )
    result = read(rig, source, mode=mode, limit=2, query=query)
    assert result["ok"] and result["next_cursor"], result
    items = list(result["items"])
    while result["has_more"]:
        assert len(tools._json(result).encode()) <= tools._MAX_RESULT_BYTES
        cursor = result["next_cursor"]
        assert len(cursor) == len(cursor.encode()) <= tools._MAX_CURSOR_CHARS
        assert tools._decode_cursor(cursor)["params"]["query"] == query
        result = read(rig, source, cursor=cursor)
        assert result["ok"], result
        items.extend(result["items"])
    assert len(tools._json(result).encode()) <= tools._MAX_RESULT_BYTES
    ordered = sorted(items, key=lambda item: item["segment"])
    assert [item["segment"] for item in ordered] == list(range(1, 25))
    assert [item["text"] for item in ordered] == texts


def test_exact_encoded_query_budget_reserves_all_later_offsets(rig):
    import base64

    source = add_file(
        rig, [dict(text=f"Evidence {i}", location=dict(page=i + 1)) for i in range(24)]
    )
    first = read(rig, source, mode="preview", limit=2)
    assert first["ok"], first
    payload = tools._decode_cursor(first["next_cursor"])

    def query_for(count):
        return "\x00" * count + "xx"

    def reserved_size(count):
        # Independent wire-size oracle: include signature bytes, JSON escaping
        # and worst-case offset digits, then perform actual unpadded base64.
        candidate = dict(payload, params=dict(payload["params"], query=query_for(count)))
        candidate["offset"] = tools.MAX_CONTEXT_SEGMENTS
        raw = json.dumps(
            candidate, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode()
        return len(base64.urlsafe_b64encode(bytes(32) + raw).rstrip(b"="))

    def fits(count):
        value = query_for(count)
        return (
            len(value.encode()) <= tools._MAX_QUERY_UTF8_BYTES
            and len(json.dumps(value, ensure_ascii=False).encode()) <= tools._MAX_QUERY_JSON_BYTES
            and reserved_size(count) <= tools._MAX_CURSOR_CHARS
        )

    low, high = 0, tools._MAX_QUERY_UTF8_BYTES
    while low < high:
        middle = (low + high + 1) // 2
        if fits(middle):
            low = middle
        else:
            high = middle - 1
    assert fits(low) and not fits(low + 1)
    result = read(rig, source, mode="preview", limit=2, query=query_for(low))
    assert result["ok"] and result["has_more"], result
    indices = [item["segment"] for item in result["items"]]
    while result["has_more"]:
        assert len(result["next_cursor"]) <= tools._MAX_CURSOR_CHARS
        assert len(tools._json(result).encode()) <= tools._MAX_RESULT_BYTES
        result = read(rig, source, cursor=result["next_cursor"])
        assert result["ok"], result
        indices.extend(item["segment"] for item in result["items"])
    assert sorted(indices) == list(range(1, 25))
    assert_denied(
        read(rig, source, mode="preview", limit=2, query=query_for(low + 1)), "invalid_request"
    )


@pytest.mark.parametrize(
    "mode,query,code",
    [
        ("read", "x" * 2049, "invalid_request"),
        ("preview", "研" * 683, "invalid_request"),
        ("index", "🙂" * 513, "invalid_request"),
        ("read", "a研🙂" * 256 + "a", "invalid_request"),
        ("preview", '\n"\\' * 341 + "xxx", "invalid_request"),
        ("index", "\x00" * 342, "invalid_request"),
        ("read", "🙂" * 4096, "invalid_request"),
    ],
)
def test_over_budget_query_is_rejected_on_first_request(rig, mode, query, code):
    source = add_file(
        rig, [dict(text=f"Evidence {i}", location=dict(page=i + 1)) for i in range(6)]
    )
    assert_denied(read(rig, source, mode=mode, limit=2, query=query), code)


def test_shared_cursor_limit_and_complete_envelope_remain_bounded(rig):
    source = add_file(rig, [dict(text="x" * 4000, location=dict(page=i + 1)) for i in range(6)])
    assert len(collect(rig, source, mode="preview", limit=2, query="🙂" * 512)) == 6
    assert_denied(read(rig, source, mode="preview", limit=2, query="🙂" * 4096), "invalid_request")
    assert_denied(read(rig, source, cursor="A" * (tools._MAX_CURSOR_CHARS + 1)), "invalid_cursor")


@pytest.mark.parametrize(
    "mode,response_budget,query",
    [
        ("read", 29000, "研" * 682 + "xx"),
        ("read", 14000, '\n"\\' * 341 + "xx"),
        ("preview", 29000, "🙂" * 512),
        ("preview", 14000, "研" * 682 + "xx"),
        ("index", 29000, '\n"\\' * 341 + "xx"),
        ("index", 14000, "🙂" * 512),
    ],
)
def test_dynamic_envelope_budget_splits_medium_segments_before_overflow(
    rig, monkeypatch, mode, response_budget, query
):
    texts = ["short head", "中" * 2500, "中" * 2500, "short next", "short next", "short tail"]
    source = add_file(
        rig, [dict(text=text, location=dict(page=i + 1)) for i, text in enumerate(texts)]
    )
    # Each middle segment fits with cursor/metadata. Under the tighter envelope,
    # the pair overflows despite being below the fixed 22000-byte item cap.
    monkeypatch.setattr(tools, "_MAX_RESULT_BYTES", response_budget)
    result = read(rig, source, mode=mode, limit=2 if mode == "preview" else 4, query=query)
    assert result["ok"] and result["has_more"], result
    items = list(result["items"])
    while result["has_more"]:
        assert len(tools._json(result).encode()) <= tools._MAX_RESULT_BYTES
        result = read(rig, source, cursor=result["next_cursor"])
        assert result["ok"], result
        items.extend(result["items"])
    assert len(tools._json(result).encode()) <= tools._MAX_RESULT_BYTES
    ordered = sorted(items, key=lambda item: item["segment"])
    assert [item["segment"] for item in ordered] == list(range(1, 7))
    assert [item["text"] for item in ordered] == texts


def test_items_budget_counts_array_separator_bytes():
    segments = [dict(text="中"), dict(text="🙂")]
    two_without_separator = sum(
        len(tools._json(dict(s, segment=i + 1)).encode()) for i, s in enumerate(segments)
    )
    assert tools._bounded(segments, [0, 1], budget=two_without_separator) == [0]
    assert tools._bounded(segments, [0, 1], budget=two_without_separator + 1) == [0, 1]


def test_oversized_query_is_rejected_before_any_service_read():
    class NoReads:
        def __getattr__(self, name):
            raise AssertionError("oversized query must be rejected before service/content access")

    assert_denied(
        tools.read_evidence_range(
            NoReads(),
            NoReads(),
            user_id="user",
            project_id="project",
            source_id="source",
            source_kind="local_file",
            query="🙂" * 4096,
        ),
        "invalid_request",
    )


def test_exact_selected_ranges_bound_reads_preview_and_continuation(rig):
    source = add_file(rig, material()[:12])
    state = rig.context.state
    (chip,) = state.references
    original = read(rig, source, limit=1)
    assert original["next_cursor"]
    with rig.env.kb.connection(OWNER) as db:
        ids = [
            r[0]
            for r in db.execute(
                "SELECT location_id FROM local_file_locations WHERE file_id=? AND page_number=2 ORDER BY ordinal",
                (chip["fileId"],),
            )
        ]
    state.references = [dict(chip, locationId=ids[i], page=2) for i in (1, 3)]
    assert_denied(read(rig, source, cursor=original["next_cursor"]))
    assert_denied(read(rig, source, page=1))
    for kwargs in ({}, {"page": 2}, {"mode": "preview", "query": "throughput"}):
        result = read(rig, source, **kwargs)
        assert result["ok"] and result["total_segments"] == 2
        assert result["total_pages"] == 2
        assert [item["locationId"] for item in result["items"]] == [ids[1], ids[3]]
        assert CANARY not in json.dumps(result, ensure_ascii=False)
    state.excluded_file_ids = [chip["fileId"]]
    assert_denied(read(rig, source))
