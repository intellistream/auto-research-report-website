"""Offline card body/citation contracts with explicit SQLite and authorization doubles.

The sealed resolver, pin projection, reference resolver, runtime disclosure gates,
source graph, answer serializer and Markdown decoder are real. This does not
replace cookie/CSRF, real guarded stores, an HTTP stream or a model integration.
"""

import asyncio
import copy
import hashlib
import json
import os
import socket
import sqlite3
import threading
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
import test_public_card_evidence as card_tests
from test_answer_context_plan import client
from test_public_card_evidence import EMPTY, KEY

from research_workbench.agent_runtime import answer_context, card_evidence, execution
from research_workbench.agent_runtime.answer_markdown import MarkdownDecoder
from research_workbench.agent_runtime.answer_policy import GROUNDED, AnswerPolicy
from research_workbench.agent_runtime.engine import AgentRuntimeService
from research_workbench.agent_runtime.history_links import restore_links
from research_workbench.agent_runtime.material_scope import turn_scope
from research_workbench.agent_runtime.reference_contract import ReferenceResolver
from research_workbench.agent_runtime.retrieval_history import turn_sources
from research_workbench.agent_runtime.retrieval_round import routing_inputs
from research_workbench.agent_runtime.session_materials import project_chip
from research_workbench.agent_runtime.skill_contract import SkillContext, SkillOutput
from research_workbench.agent_runtime.source_graph import SourceGraph
from research_workbench.agent_runtime.sse import (
    AgentRuntimeError,
    EventJournal,
    encode_sse_frame,
    fail,
)
from research_workbench.agent_storage.user_kb_store import UserKBStore
from research_workbench.project_evidence.resolver import EvidenceResolver
from research_workbench.project_evidence.store import AddEvidence, ProjectEvidenceStore
from research_workbench.research_contracts import EvidenceLocator


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "legacy")

    def denied(*args, **kwargs):
        raise AssertionError("Live networking is forbidden")

    monkeypatch.setattr(socket, "create_connection", denied)
    monkeypatch.setattr(socket, "getaddrinfo", denied)


def seal(source, card):
    raw = json.dumps(dict(schemaVersion=1, cards=[card]), ensure_ascii=False).encode()
    revision = hashlib.sha256(raw).hexdigest()
    for name, content in {
        f"card-evidence/{revision}.json": raw,
        "card-evidence/index.json": json.dumps(dict(version=revision, sourceKeys=[KEY])).encode(),
    }.items():
        (source.static.directory / name).write_bytes(content)
        source.static.files[name] = dict(
            size=len(content), sha256=hashlib.sha256(content).hexdigest()
        )
    return revision


@pytest.fixture
def body_source(tmp_path):
    source = card_tests.source.__wrapped__(tmp_path)
    source.legacy = source.digest
    source.card["references"].append(
        dict(refId="ev-2", section="§9", sourceUrl="https://example.org/sibling")
    )
    source.card["content"] = dict(
        scope="editorial_card",
        paragraphs=["EDITORIAL_SUMMARY", "整卡包含方法解读。"],
        excerpts=[
            dict(refId="ev-1", text="SELECTED_BODY：权重分组重排，CUDA only。"),
            dict(refId="ev-2", text="SIBLING_SECRET"),
        ],
    )
    source.digest = seal(source, source.card)
    return source


@pytest.fixture
def runtime(body_source):
    """Only the storage/owner gate is a double; no watcher is disabled/replaced."""
    databases = {}
    for owner in ("owner", "other-owner"):
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.executescript("""
          PRAGMA foreign_keys=ON;
          CREATE TABLE kb_sources(source_key TEXT PRIMARY KEY,source_type TEXT,source_id TEXT,
            source_version TEXT,study_id TEXT,state TEXT,readable_until REAL);
          CREATE TABLE kb_tombstones(source_type TEXT,source_id TEXT,permanently_blocked INT);
          CREATE TABLE agent_source_refs(source_id TEXT REFERENCES kb_sources(source_key),
            target_type TEXT,target_id TEXT,UNIQUE(source_id,target_type,target_id));
          CREATE TABLE agent_project_evidence(evidence_id TEXT,study_id TEXT,source_key TEXT,
            pinned_revision TEXT,locator_key TEXT,projection_json TEXT,revision INT,created_at REAL);
          CREATE TABLE agent_sessions(session_id TEXT,study_id TEXT,archived_at REAL,deleted_at REAL);
          INSERT INTO agent_sessions VALUES('session','p1',NULL,NULL),('other-session','p2',NULL,NULL);
          CREATE TABLE agent_tool_calls(call_id TEXT PRIMARY KEY,turn_id TEXT,tool_name TEXT,output_json TEXT,created_at REAL,source_refs_json TEXT);
          CREATE TABLE kb_nodes(node_id TEXT);
          CREATE TABLE agent_turns(turn_id TEXT,session_id TEXT,state TEXT,created_at REAL);
          CREATE TABLE agent_messages(message_id TEXT,session_id TEXT,turn_id TEXT,
            role TEXT,body TEXT,source_refs_json TEXT,created_at REAL);
          CREATE TABLE agent_kb_meta(owner_user_id TEXT);
          INSERT INTO agent_kb_meta VALUES('owner');
          INSERT INTO agent_turns VALUES('turn','session','running',1);
          CREATE TABLE wb_project_settings(owner_user_id TEXT,study_id TEXT,use_reports INT,
            use_notes INT,use_public_daily INT,use_global_memory INT);
          INSERT INTO wb_project_settings VALUES('owner','p1',1,1,1,1),('owner','p2',1,1,1,1);
        """)
        databases[owner] = db

    @contextmanager
    def connection(owner="owner"):
        yield databases[owner]

    @contextmanager
    def transaction(owner):
        db = databases[owner]
        db.execute("SAVEPOINT card_test")
        try:
            yield db
            db.execute("RELEASE card_test")
        except BaseException:
            db.execute("ROLLBACK TO card_test")
            db.execute("RELEASE card_test")
            raise

    def upsert(
        owner,
        *,
        source_key,
        source_id,
        source_type,
        source_version,
        study_id=None,
        source_refs=(),
        **kwargs,
    ):
        db = databases[owner]
        db.execute(
            "INSERT INTO kb_sources VALUES(?,?,?,?,?,'ready',NULL)",
            (source_key, source_type, source_id, source_version, study_id),
        )
        db.executemany(
            "INSERT OR IGNORE INTO agent_source_refs VALUES(?,'source',?)",
            [(key, source_key) for key in source_refs],
        )

    service = object.__new__(AgentRuntimeService)
    service.kb_store = SimpleNamespace(
        connection=connection,
        transaction=transaction,
        upsert_kb_source=upsert,
        _bump=lambda db: None,
        _session=UserKBStore._session,
        _live_source=UserKBStore._live_source,
    )
    service.control_store = SimpleNamespace(connection=connection)
    service.research_store = None
    service.clock = lambda: 1
    service.public_source_resolver = body_source.public
    settings = dict(use_reports=True, use_notes=True, use_public_daily=True, use_global_memory=True)
    authorized = {("owner", "p1"), ("owner", "p2")}

    def project_settings(owner, project):
        if (owner, project) not in authorized:
            raise fail("not_found")
        return settings

    def live_session(owner, session):
        return UserKBStore._session(databases[owner], session)

    service.live_session = live_session
    service.project_settings = project_settings
    service.authorize_state = lambda state, **kwargs: project_settings(
        state.owner_user_id, live_session(state.owner_user_id, state.session_id)["study_id"]
    )
    service.skills = SimpleNamespace(service=service, settings=lambda ctx: settings)
    service.references = ReferenceResolver(service)
    service.journal = EventJournal(
        service.kb_store,
        clock=service.clock,
        control_store=service.control_store,
        public_source_validator=service.verify_public_source,
    )
    state = SimpleNamespace(
        owner_user_id="owner",
        session_id="session",
        turn_id="turn",
        references=[],
        source_ids=set(),
        excerpt_source_ids=set(),
        retained_source_ids=set(),
        public_sources={},
        thread_cancel_event=threading.Event(),
        memory_replacements=set(),
        answer_policy=AnswerPolicy(GROUNDED),
        excluded_file_ids=(),
    )
    context = SkillContext(service.skills, state)
    store = object.__new__(ProjectEvidenceStore)
    store.kb = service.kb_store
    store.clock = service.clock
    store.resolver = EvidenceResolver(
        store.kb, None, public_resolver=body_source.public, clock=store.clock
    )
    store._authorize = lambda control, owner, epoch, session, project, **kw: project_settings(
        owner, project
    )

    def pin(project="p1", *, revision=None, selected=True):
        revision = revision or body_source.digest
        locator = EMPTY | (
            dict(
                section=body_source.card["references"][0]["section"],
                locationId="ev-1",
                parseVersion=revision,
            )
            if selected
            else {}
        )
        return store._pin(
            databases["owner"],
            None,
            "owner",
            1,
            "auth",
            project,
            AddEvidence(sourceKey=KEY, pinnedRevision=revision, locator=EvidenceLocator(**locator)),
        )

    def chip(pin):
        return dict(
            id="project:" + pin.id,
            kind="project",
            label="Untrusted label",
            evidenceId=pin.id,
            pinnedRevision=pin.pinnedRevision,
        )

    yield SimpleNamespace(
        service=service,
        state=state,
        context=context,
        db=databases["owner"],
        databases=databases,
        settings=settings,
        authorized=authorized,
        pin=pin,
        chip=chip,
        source=body_source,
    )
    for db in databases.values():
        db.close()


def select(runtime, pin=None):
    chip = runtime.chip(pin or runtime.pin())
    runtime.state.references = runtime.service.references.resolve(
        "owner", [chip], context=runtime.context
    )
    return runtime.service.references.card_selection(chip, context=runtime.context)


def test_selected_body_keeps_version_locator_conditions_without_sibling_or_fulltext_claim(runtime):
    item = select(runtime)
    assert item["paperIdentity"]["version"] == 1
    assert item["target"]["locator"] == runtime.pin().locator.model_dump()
    assert item["url"] == "https://arxiv.org/html/2608.16157v1"
    assert "2608.16157v1" in item["title"] and "§3.3、§4.1" in item["title"]
    assert item["scope"] == "editorial_card" and item["readDepth"] == "sections"
    assert item["conditions"]["unknownFields"] == ["hardware"]
    assert "SELECTED_BODY" in item["excerpt"] and "CANN" in item["excerpt"]
    assert "核查日期：2026-12-09" in item["excerpt"]
    assert "SIBLING_SECRET" not in item["excerpt"] and "EDITORIAL_SUMMARY" not in item["excerpt"]
    assert card_evidence.NOTICE in item["excerpt"]
    assert runtime.state.references[0]["kind"] == "project"
    assert "excerpt" not in runtime.state.references[0]
    assert (
        project_chip(runtime.service, runtime.context, runtime.chip(runtime.pin()))["evidenceId"]
        == runtime.pin().id
    )
    _, routing_text = routing_inputs(runtime.context)
    assert routing_text == item["excerpt"]


def test_whole_card_is_explicit_editorial_body(runtime):
    item = select(runtime, runtime.pin(selected=False))
    assert all(
        text in item["excerpt"] for text in ("EDITORIAL_SUMMARY", "SELECTED_BODY", "SIBLING_SECRET")
    )
    assert item["readDepth"] == "sections" and item["scope"] == "editorial_card"
    assert item["url"].endswith("2608.16157v1")


def test_metadata_only_old_pin_never_silently_uses_new_catalog_body(runtime):
    pin = runtime.pin(revision=runtime.source.legacy, selected=False)
    # Basket metadata is still readable, but is not text for a model request.
    assert project_chip(runtime.service, runtime.context, runtime.chip(pin))["kind"] == "project"
    with pytest.raises(AgentRuntimeError) as denied:
        select(runtime, pin)
    assert denied.value.code == "not_found"
    assert runtime.source.digest != runtime.source.legacy


def test_retained_body_never_follows_a_newer_paper_version(runtime):
    pin = runtime.pin()
    newer = copy.deepcopy(runtime.source.card)
    newer["paperIdentity"]["version"] = 2
    newer["content"]["excerpts"][0]["text"] = "NEW_VERSION_BODY"
    assert seal(runtime.source, newer) != pin.pinnedRevision
    item = select(runtime, pin)
    assert "SELECTED_BODY" in item["excerpt"] and "NEW_VERSION_BODY" not in item["excerpt"]
    assert item["paperIdentity"]["version"] == 1 and item["url"].endswith("2608.16157v1")


@pytest.mark.parametrize(
    "content",
    [
        None,
        dict(scope="paper_fulltext"),
        dict(scope="editorial_card", paragraphs="metadata"),
        dict(scope="editorial_card", excerpts=[dict(refId="ev-1", text=None)]),
        dict(scope="editorial_card", paragraphs=[], excerpts=[]),
        dict(scope="editorial_card", excerpts=[dict(refId="ev-1", text="x" * 20001)]),
    ],
)
def test_missing_or_invalid_body_never_becomes_metadata_or_truncated_text(body_source, content):
    card = copy.deepcopy(body_source.card)
    card["content"] = content
    revision = seal(body_source, card)
    target = dict(
        sourceKey=KEY,
        pinnedRevision=revision,
        locator=EMPTY | dict(section="§3.3、§4.1", locationId="ev-1", parseVersion=revision),
    )
    with pytest.raises(AgentRuntimeError):
        card_evidence.read_body(body_source.public, target)


def test_registration_rechecks_unlinked_pins_and_rejects_conflicting_duplicates(runtime):
    item = select(runtime)
    with pytest.raises(AgentRuntimeError):
        card_evidence.register(runtime.service, runtime.state, [item, dict(item, excerpt="FORGED")])
    runtime.db.execute("DELETE FROM agent_project_evidence")
    with pytest.raises(ValueError):
        card_evidence.register(runtime.service, runtime.state, [item])
    assert (
        runtime.db.execute(
            "SELECT count(*) FROM kb_sources WHERE source_type='project_card'"
        ).fetchone()[0]
        == 0
    )


def test_readding_the_same_card_does_not_reauthorize_the_removed_pin(runtime):
    item = select(runtime)
    card_evidence.register(runtime.service, runtime.state, [item])
    runtime.db.execute("DELETE FROM agent_project_evidence")
    runtime.state.references, runtime.state.public_sources = [], {}
    new = select(runtime, runtime.pin())
    assert new["resourceId"] != item["resourceId"]
    runtime.state.source_ids, runtime.state.excerpt_source_ids = set(), set()
    card_evidence.register(runtime.service, runtime.state, [new])
    with pytest.raises(AgentRuntimeError):
        runtime.service.verify_sources(runtime.state, [item["resourceId"]])


@pytest.mark.parametrize(
    "change",
    [
        "owner",
        "project",
        "revision",
        "pin",
        "settings",
        "grant",
        "archived",
        "deleted",
        "client-body",
    ],
)
def test_selection_requires_current_owner_project_pin_version_and_authorization(runtime, change):
    chip = runtime.chip(runtime.pin())
    if change == "owner":
        runtime.state.owner_user_id = "other-owner"
    elif change == "project":
        runtime.state.session_id = "other-session"
    elif change == "revision":
        chip["pinnedRevision"] = "b" * 64
    elif change == "pin":
        runtime.db.execute("DELETE FROM agent_project_evidence")
    elif change == "settings":
        runtime.settings["use_public_daily"] = False
        runtime.db.execute("UPDATE wb_project_settings SET use_public_daily=0")
    elif change == "grant":
        runtime.authorized.clear()
    elif change in {"archived", "deleted"}:
        runtime.db.execute(f"UPDATE agent_sessions SET {change}_at=1")
    elif change == "client-body":
        chip["excerpt"] = "INJECTED_BODY"
    with pytest.raises((AgentRuntimeError, ValueError)):
        runtime.service.references.resolve("owner", [chip], context=runtime.context)


def test_source_registration_is_idempotent_and_persists_only_identity(runtime):
    item = select(runtime)
    first = card_evidence.register(runtime.service, runtime.state, [item, item])
    assert card_evidence.register(runtime.service, runtime.state, [item]) == first
    assert (
        runtime.db.execute(
            "SELECT count(*) FROM kb_sources WHERE source_type='project_card'"
        ).fetchone()[0]
        == 1
    )
    row = dict(
        runtime.db.execute("SELECT * FROM kb_sources WHERE source_type='project_card'").fetchone()
    )
    assert "SELECTED_BODY" not in json.dumps(row)
    assert json.loads(row["source_id"]) == item["target"]
    assert runtime.service.verify_sources(runtime.state, [item["resourceId"]])[0] == {
        item["resourceId"],
        KEY,
    }
    other = runtime.pin("p2")
    runtime.state.session_id = "other-session"
    selected = select(runtime, other)
    assert selected["resourceId"] != item["resourceId"]


@pytest.mark.parametrize(
    "change",
    [
        "pin",
        "project",
        "settings",
        "grant",
        "card-revoked",
        "account-revoked",
        "withdrawn",
        "missing",
        "tampered",
    ],
)
def test_answer_and_durable_source_graph_fail_after_revocation(runtime, change):
    item = select(runtime)
    card_evidence.register(runtime.service, runtime.state, [item])
    if change == "pin":
        runtime.db.execute("DELETE FROM agent_project_evidence")
    elif change == "project":
        runtime.db.execute("UPDATE agent_sessions SET study_id='p2' WHERE session_id='session'")
    elif change == "settings":
        runtime.settings["use_public_daily"] = False
        runtime.db.execute("UPDATE wb_project_settings SET use_public_daily=0")
    elif change == "grant":
        runtime.authorized.clear()
    elif change.endswith("revoked"):
        runtime.db.execute(
            "INSERT INTO kb_tombstones VALUES(?,?,1)",
            ("account", "owner") if change == "account-revoked" else ("card", KEY),
        )
    elif change == "withdrawn":
        path = runtime.source.static.directory / "card-evidence/index.json"
        raw = json.dumps(dict(version=runtime.source.digest, sourceKeys=[])).encode()
        path.write_bytes(raw)
        runtime.source.static.files["card-evidence/index.json"] = dict(
            size=len(raw), sha256=hashlib.sha256(raw).hexdigest()
        )
    elif change == "missing":
        del runtime.source.static.files[f"card-evidence/{runtime.source.digest}.json"]
    elif change == "tampered":
        (
            runtime.source.static.directory / f"card-evidence/{runtime.source.digest}.json"
        ).write_text("{}")
    with pytest.raises((AgentRuntimeError, ValueError)):
        runtime.service.verify_sources(runtime.state, [item["resourceId"]])
    # History has no current selected chip/text map; pin membership still gates it.
    runtime.state.references, runtime.state.public_sources = [], {}
    with pytest.raises((AgentRuntimeError, ValueError)):
        runtime.service.verify_sources(runtime.state, [item["resourceId"]])


@pytest.mark.parametrize("mode", ["legacy", "planned", "compact"])
def test_actual_answer_payload_and_markdown_citation_use_authorized_fixed_body(
    runtime, monkeypatch, mode
):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    item = select(runtime)
    evidence = SkillOutput(dict(hits=[], sources=[dict(status="unavailable")]))

    async def journal_write(operation):
        # Model the real worker boundary: mutable maps are copied, only lineage
        # sets are automatically merged. attach must publish its verified map.
        snapshot = copy.copy(runtime.state)
        snapshot.public_sources = copy.deepcopy(runtime.state.public_sources)
        return operation(SkillContext(runtime.service.skills, snapshot))

    context = SimpleNamespace(
        runtime=runtime.context.runtime, state=runtime.state, journal_write=journal_write
    )
    asyncio.run(card_evidence.attach(context, evidence, [item, item]))
    asyncio.run(card_evidence.attach(context, evidence, [item]))
    assert runtime.state.public_sources[item["resourceId"]]["text"] == item["excerpt"]
    assert len(evidence.data["selectedContent"]["items"]) == 1
    assert len(evidence.citations) == 1
    # Follow the same scope narrowing as an ordinary turn. Metadata-only project
    # pointers remain metadata; only this authorized card can supply text.
    assert turn_scope(runtime.state, "explicit")["references"] == []
    scope = turn_scope(
        runtime.state,
        "explicit",
        project_cards={runtime.state.references[0]["id"]: item["target"]["locator"]},
    )
    assert scope["skip_history"] is True and scope["metadata"] == []
    runtime.state.material_scope = scope
    runtime.state.references = scope["references"]
    model = client()
    messages, registry, encoded = answer_context.request_messages(
        model, runtime.context, "CUDA 与 CANN 的区别？", evidence
    )
    assert json.loads(encoded)["messages"] == messages
    payload = json.loads(messages[-1]["content"])
    selected = payload["evidence"]["selectedContent"]["items"][0]
    assert selected["excerpt"] == item["excerpt"] and selected["readDepth"] == "sections"
    assert selected["evidenceLevel"] == "A"
    assert selected["conditions"]["unknownFields"] == ["hardware"]
    identity = selected["citationSourceId"]
    assert registry[identity] == dict(resourceId=item["resourceId"])
    parts = MarkdownDecoder(registry).feed("CUDA only。{{cite:" + identity + "}}", final=True)
    candidate = parts[0]["citations"][0]
    result, refs = runtime.service.validate_citation(
        runtime.state, dict(resourceId=candidate["resourceId"])
    )
    assert result["url"] == item["url"] and "2608.16157v1" in result["title"]
    assert result["cardEvidence"] == card_evidence.citation_scope(selected)
    assert refs == (item["resourceId"],)
    assert "SIBLING_SECRET" not in encoded.decode() and "EDITORIAL_SUMMARY" not in encoded.decode()
    # A current sourceCatalog binds the fixed URL to the resource citation.
    assert any(
        row.get("sourceId") == identity and row.get("url") == item["url"]
        for row in payload["sourceCatalog"]
    )
    model.config = replace(model.config, max_request_bytes=4096)
    evidence.data["selectedContent"]["items"][0] = dict(item, excerpt=item["excerpt"] * 50)
    with pytest.raises(AgentRuntimeError) as denied:
        answer_context.request_messages(model, runtime.context, "q", evidence)
    assert denied.value.code == "provider_unavailable"


def test_durable_citation_returns_original_link_and_disappears_when_unlinked(runtime):
    item = select(runtime)
    card_evidence.register(runtime.service, runtime.state, [item])
    checked, _ = runtime.service.validate_citation(
        runtime.state, dict(resourceId=item["resourceId"])
    )
    event = dict(
        seq=1,
        turn_id="turn",
        source_refs_json=json.dumps([item["resourceId"]]),
        payload_json=json.dumps(dict(checked, messageId="answer", citationId="c1")),
    )

    # The archived-history path still invokes the real graph without requiring
    # a current selection map or a live turn/paid ledger fixture.
    def restore():
        return restore_links(
            runtime.service,
            "owner",
            dict(session_id="session"),
            dict(role="assistant", turn_id="turn", message_id="answer", body="CUDA only"),
            events=[event],
            meta={},
            archived=True,
            connection=runtime.db,
            authorized_sources={},
        )

    assert restore()["citations"][0]["url"] == "https://arxiv.org/html/2608.16157v1"
    runtime.db.execute("DELETE FROM agent_project_evidence")
    assert restore()["citations"] == []


def test_source_graph_isolates_same_card_between_projects(runtime):
    one = select(runtime)
    card_evidence.register(runtime.service, runtime.state, [one])
    runtime.state.public_sources = {}
    runtime.state.session_id = "other-session"
    two = select(runtime, runtime.pin("p2"))
    runtime.state.source_ids, runtime.state.excerpt_source_ids = set(), set()
    card_evidence.register(runtime.service, runtime.state, [two])
    runtime.db.execute("DELETE FROM agent_project_evidence WHERE study_id='p1'")
    graph = SourceGraph(runtime.db, runtime.service.journal)
    assert graph.check(
        "owner",
        [two["resourceId"]],
        excerpt=True,
        retained_source_ids=(),
        session_id="other-session",
        control=None,
    ).refs == {two["resourceId"], KEY}
    with pytest.raises(ValueError):
        graph.check(
            "owner",
            [one["resourceId"]],
            excerpt=True,
            retained_source_ids=(),
            session_id="other-session",
            control=None,
        )


def test_real_ordinary_retrieval_keeps_authorized_project_card_as_required_body(
    runtime, monkeypatch
):
    """Compose the actual retrieval entry with offline scheduling/accounting doubles."""

    async def sync(self, operation, **kwargs):
        return operation(self)

    async def work(service, state, operation, **kwargs):
        return operation(service, state)

    async def classify(context, query):
        return AnswerPolicy(GROUNDED)

    async def optional_search(*args):
        return SkillOutput(dict(hits=[], sources=[dict(status="unavailable")]))

    async def emit(*args, **kwargs):
        pass

    monkeypatch.setattr(SkillContext, "run_sync", sync)
    monkeypatch.setattr(SkillContext, "journal_write", sync)
    monkeypatch.setattr(execution, "context_work", work)
    monkeypatch.setattr(execution, "_memory_replacements", lambda *args: set())
    monkeypatch.setattr(execution, "check_accounting", lambda *args: None)
    monkeypatch.setattr(execution.answer_policy, "session_has_pending_send", lambda *args: False)
    monkeypatch.setattr(execution.answer_policy, "classify", classify)
    service = runtime.service
    service.answer_generator, service.systemone_client = object(), None
    service.emit = emit
    service.skills.registry = SimpleNamespace(resolve=lambda *args: None)
    service.skills.reference_arguments = lambda tool, arguments, refs: arguments
    service.skills.call = optional_search
    evidence = asyncio.run(
        execution._retrieve(
            service,
            runtime.state,
            dict(
                message="分析已选卡片的适用条件",
                tool="auto_retrieval",
                arguments=dict(automatic=True, query="分析已选卡片的适用条件"),
                references=[runtime.chip(runtime.pin())],
            ),
        )
    )
    assert runtime.state.references[0]["kind"] == "project"
    assert runtime.state.material_scope["metadata"] == []
    assert runtime.state.material_scope["skip_history"] is True
    selected = evidence.data["selectedContent"]["items"][0]
    assert "SELECTED_BODY" in selected["excerpt"] and "SIBLING_SECRET" not in selected["excerpt"]
    assert evidence.citations == (dict(resourceId=selected["resourceId"]),)
    assert runtime.state.public_sources[selected["resourceId"]]["text"] == selected["excerpt"]


def test_source_inspector_distinguishes_prepared_sent_and_revoked_card_body(runtime):
    item = select(runtime)
    card_evidence.register(runtime.service, runtime.state, [item])
    service = runtime.service
    service.turn_payload = lambda *args: dict(sessionId="session")
    service._recovery_session = lambda *args: service.live_session("owner", "session")
    service.skills.bounded_items = lambda field, items, **kwargs: {field: items, **kwargs}
    service.journal.update_metadata(
        "owner", "turn", request=dict(references=runtime.state.references)
    )
    prepared = turn_sources(service, "owner", "turn")
    assert any("已准备，未确认送入模型" in text for text in prepared["materialReadings"])
    assert "暂无正文" not in json.dumps(prepared, ensure_ascii=False)
    service.journal.update_metadata("owner", "turn", answerContextSent=True)
    sent = turn_sources(service, "owner", "turn")
    assert any("已送入本轮上下文" in text for text in sent["materialReadings"])
    runtime.db.execute("DELETE FROM agent_project_evidence")
    removed = turn_sources(service, "owner", "turn")
    assert removed["status"] == "unavailable" and "FreeToken" not in json.dumps(removed)


@pytest.mark.parametrize("level", ["A", "B"])
def test_card_grade_in_actual_request_sse_and_history(runtime, level):
    # The optional sealed build exercises the real FreeToken A card offline;
    # the default fixture and B remain explicitly synthetic portable units.
    catalog = os.environ.get("CARD_TEST_CATALOG")
    if level == "A" and catalog:
        path = Path(catalog)
        raw = path.read_bytes()
        assert hashlib.sha256(raw).hexdigest() == path.stem
        runtime.source.card = copy.deepcopy(
            next(
                card
                for card in json.loads(raw)["cards"]
                if card["paperIdentity"]["arxivId"] == "2608.16157"
            )
        )
        assert runtime.source.card["sourceKey"] == KEY
        assert runtime.source.card["references"][0]["level"] == "A"
    else:
        runtime.source.card["references"][0]["level"] = level
    runtime.source.digest = seal(runtime.source, runtime.source.card)
    pin = runtime.pin()
    assert pin.evidenceLevel == level
    item = select(runtime, pin)
    card_evidence.register(runtime.service, runtime.state, [item])
    evidence = SkillOutput(
        dict(selectedContent=dict(items=[item])), citations=(dict(resourceId=item["resourceId"]),)
    )
    messages, _, wire = answer_context.request_messages(
        client(), runtime.context, "解释选段的证据范围", evidence
    )
    assert json.loads(wire)["messages"] == messages
    payload = json.loads(messages[-1]["content"])
    selected = payload["evidence"]["selectedContent"]["items"][0]
    checked, _ = runtime.service.validate_citation(
        runtime.state, dict(resourceId=item["resourceId"])
    )
    frame = encode_sse_frame(
        "00000000-0000-0000-0000-000000000001", 1, "citation.attached", checked, at=1
    )
    citation = json.loads(
        next(line[6:] for line in frame.decode().splitlines() if line.startswith("data: "))
    )["payload"]
    print(
        json.dumps(
            dict(
                case="real-A" if catalog and level == "A" else "synthetic-" + level,
                pinLevel=pin.evidenceLevel,
                requestDepth=selected.get("readDepth"),
                requestLevel=selected.get("evidenceLevel"),
                citationScope=citation.get("cardEvidence"),
            ),
            ensure_ascii=False,
        )
    )
    assert selected.get("evidenceLevel") == level
    scope = citation["cardEvidence"]
    assert scope["readDepth"] == pin.readDepth and scope["evidenceLevel"] == level
    assert scope["conditions"] == pin.conditions.model_dump()
    assert all(limit in scope["limitations"] for limit in pin.limitations)
    assert "excerpt" not in scope and "target" not in scope and "sourceKey" not in scope
    event = dict(
        seq=1,
        turn_id="turn",
        source_refs_json=json.dumps([item["resourceId"]]),
        payload_json=json.dumps(dict(checked, messageId="answer", citationId="c")),
    )
    restored = restore_links(
        runtime.service,
        "owner",
        dict(session_id="session"),
        dict(role="assistant", turn_id="turn", message_id="answer", body="answer"),
        events=[event],
        meta={},
        archived=True,
        connection=runtime.db,
        authorized_sources={},
    )
    assert restored["citations"][0]["cardEvidence"] == scope
    replay = encode_sse_frame(
        "00000000-0000-0000-0000-000000000001",
        1,
        "citation.attached",
        restored["citations"][0],
        at=1,
    )
    assert (
        json.loads(
            next(line[6:] for line in replay.decode().splitlines() if line.startswith("data: "))
        )["payload"]["cardEvidence"]
        == scope
    )
    legacy = json.loads(event["payload_json"])
    legacy.pop("cardEvidence")
    event["payload_json"] = json.dumps(legacy)
    old = restore_links(
        runtime.service,
        "owner",
        dict(session_id="session"),
        dict(role="assistant", turn_id="turn", message_id="answer", body="answer"),
        events=[event],
        meta={},
        archived=True,
        connection=runtime.db,
        authorized_sources={},
    )
    assert old["citations"][0]["url"] == item["url"] and "cardEvidence" not in old["citations"][0]
    runtime.db.execute("DELETE FROM agent_project_evidence")
    cleared = restore_links(
        runtime.service,
        "owner",
        dict(session_id="session"),
        dict(role="assistant", turn_id="turn", message_id="answer", body="answer"),
        events=[event],
        meta={},
        archived=True,
        connection=runtime.db,
        authorized_sources={},
    )
    assert cleared["citations"] == []


@pytest.mark.parametrize(
    "depth,level,selected",
    [
        ("metadata", None, True),
        ("abstract", None, True),
        ("sections", "unknown", True),
        ("sections", "A", False),
    ],
)
def test_card_scope_never_upgrades_unknown_or_whole_card(runtime, depth, level, selected):
    runtime.source.card["readDepth"] = depth
    runtime.source.card["references"][0]["level"] = level
    runtime.source.digest = seal(runtime.source, runtime.source.card)
    pin = runtime.pin(selected=selected)
    item = select(runtime, pin)
    expected = level if selected else None
    assert item["readDepth"] == depth and item["evidenceLevel"] == expected
    card_evidence.register(runtime.service, runtime.state, [item])
    checked, _ = runtime.service.validate_citation(
        runtime.state, dict(resourceId=item["resourceId"])
    )
    assert (
        checked["cardEvidence"]["readDepth"] == depth
        and checked["cardEvidence"]["evidenceLevel"] == expected
    )
    assert checked["cardEvidence"]["conditions"]["hardware"] is None
    with pytest.raises(AgentRuntimeError):
        runtime.service.validate_citation(
            runtime.state, dict(resourceId=item["resourceId"], cardEvidence=dict(evidenceLevel="A"))
        )
    runtime.state.public_sources[item["resourceId"]]["cardEvidence"] = dict(
        checked["cardEvidence"], readDepth="full_text", evidenceLevel="A"
    )
    with pytest.raises(AgentRuntimeError):
        runtime.service.verify_sources(runtime.state, [item["resourceId"]])
