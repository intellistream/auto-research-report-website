"""Pure sealed-source and pin units; no control-plane watcher replacement."""

import copy
import hashlib
import json
import sqlite3
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from research_workbench.project_evidence.public_cards import resolve_public_card
from research_workbench.project_evidence.resolver import EvidenceResolver
from research_workbench.project_evidence.store import AddEvidence, ProjectEvidenceStore
from research_workbench.public_content_source import PublicSourceResolver, SourceResolutionError
from research_workbench.research_contracts import EvidenceLocator

KEY = "card:aclgraph:p1:paper-freetoken2026"
EMPTY = dict(page=None, section=None, locationId=None, parseVersion=None)
IDENTITY = dict(
    arxivId="2608.16157", version=1, prKey=None, baseSha=None, headSha=None, checkedAt=None
)


@pytest.fixture
def source(tmp_path):
    card = dict(
        sourceKey=KEY,
        title="FreeToken",
        url="https://arxiv.org/abs/2608.16157v1",
        to="/topics/aclgraph?view=analysis&problem=p1&card=paper-freetoken2026",
        paperIdentity=IDENTITY,
        readDepth="sections",
        conditions=dict(unknownFields=["hardware"]),
        limitations=["CUDA 图兼容不代表 CANN 支持", "实验条件：v1；§3.3 与 §4.1"],
        references=[
            dict(
                refId="ev-1",
                section="§3.3、§4.1",
                level="A",
                checkedAt="2026-12-09",
                sourceRevision="2608.16157v1",
                applicability="CUDA only",
                sourceUrl="https://arxiv.org/html/2608.16157v1",
            )
        ],
    )
    raw = json.dumps(dict(schemaVersion=1, cards=[card]), ensure_ascii=False).encode()
    digest = hashlib.sha256(raw).hexdigest()
    documents = {
        f"card-evidence/{digest}.json": raw,
        "card-evidence/index.json": json.dumps(dict(version=digest, sourceKeys=[KEY])).encode(),
    }
    static = SimpleNamespace(directory=tmp_path, files={})
    for name, content in documents.items():
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(content)
        static.files[name] = dict(size=len(content), sha256=hashlib.sha256(content).hexdigest())
    return SimpleNamespace(
        public=PublicSourceResolver(static), digest=digest, card=card, static=static
    )


def test_sealed_reference_locks_identity_conditions_depth_and_locator(source):
    locator = EvidenceLocator(
        **(EMPTY | dict(section="§3.3、§4.1", locationId="ev-1", parseVersion=source.digest))
    )
    projection = resolve_public_card(source.public, KEY, source.digest, locator)
    assert projection.identity.model_dump() == IDENTITY
    assert projection.locator == locator
    assert projection.metadata["readDepth"] == "sections"
    assert projection.metadata["evidenceLevel"] == "A"
    assert projection.metadata["conditions"].unknownFields == ["hardware"]
    assert any("CANN" in value for value in projection.limitations)
    assert "核查日期：2026-12-09" in projection.limitations
    assert "证据版本：2608.16157v1" in projection.limitations


@pytest.mark.parametrize(
    "patch",
    [
        dict(page=3),
        dict(locationId="missing"),
        dict(section="§9"),
        dict(locationId="ev-1", section="§3.3、§4.1", parseVersion="b" * 64),
    ],
)
def test_unverified_locations_never_fall_back_to_a_whole_card(source, patch):
    with pytest.raises(HTTPException) as failure:
        resolve_public_card(source.public, KEY, source.digest, EvidenceLocator(**(EMPTY | patch)))
    assert failure.value.status_code == 422


def test_missing_withdrawn_modified_and_replaced_sources_fail_closed(source):
    locator = EvidenceLocator(**EMPTY)
    with pytest.raises(HTTPException) as failure:
        resolve_public_card(source.public, KEY, "b" * 64, locator)
    assert failure.value.status_code == 404
    with pytest.raises(HTTPException) as failure:
        resolve_public_card(source.public, KEY + "-missing", source.digest, locator)
    assert failure.value.status_code == 404
    del source.static.files[f"card-evidence/{source.digest}.json"]
    with pytest.raises(HTTPException):
        resolve_public_card(source.public, KEY, source.digest, locator)
    del source.static.files["card-evidence/index.json"]
    with pytest.raises(SourceResolutionError):
        resolve_public_card(source.public, KEY, source.digest, locator)


def test_retained_fixed_revision_survives_an_unrelated_catalog_update_but_not_withdrawal(source):
    path = source.static.directory / "card-evidence/index.json"

    def update(keys):
        raw = json.dumps(dict(version="b" * 64, sourceKeys=keys)).encode()
        path.write_bytes(raw)
        source.static.files["card-evidence/index.json"] = dict(
            size=len(raw), sha256=hashlib.sha256(raw).hexdigest()
        )

    update([KEY])
    assert (
        resolve_public_card(
            source.public, KEY, source.digest, EvidenceLocator(**EMPTY)
        ).identity.version
        == 1
    )
    update([])
    with pytest.raises(HTTPException) as failure:
        resolve_public_card(source.public, KEY, source.digest, EvidenceLocator(**EMPTY))
    assert failure.value.status_code == 404


def test_changed_bytes_are_not_accepted_under_a_pinned_revision(source):
    path = source.static.directory / f"card-evidence/{source.digest}.json"
    raw = path.read_bytes().replace(b"FreeToken", b"WrongText")
    path.write_bytes(raw)
    with pytest.raises(SourceResolutionError):
        resolve_public_card(source.public, KEY, source.digest, EvidenceLocator(**EMPTY))


@pytest.mark.parametrize("kind,identity", [("card", KEY), ("account", "owner")])
def test_a_card_cannot_be_recreated_after_source_or_account_tombstone(source, kind, identity):
    # Exercise the real tombstone lookup in memory, before a source row exists.
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(
        "CREATE TABLE kb_sources(source_key TEXT,source_type TEXT,source_id TEXT,state TEXT); CREATE TABLE kb_tombstones(source_type TEXT,source_id TEXT,permanently_blocked INTEGER);"
    )
    resolver = EvidenceResolver(None, None, public_resolver=source.public, clock=lambda: 1)
    locator = EvidenceLocator(**EMPTY)
    assert (
        resolver.resolve("owner", "p1", db, None, KEY, source.digest, locator).identity.version == 1
    )
    db.execute("INSERT INTO kb_tombstones VALUES(?,?,1)", (kind, identity))
    with pytest.raises(HTTPException) as denied:
        resolver.resolve("owner", "p1", db, None, KEY, source.digest, locator)
    assert denied.value.status_code == 404
    db.close()


def test_pin_unit_uses_authoritative_metadata_and_deduplicates_per_project_and_locator(source):
    # Explicit in-memory persistence double for _pin only, not an auth/HTTP test.
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(
        "CREATE TABLE kb_sources(source_key TEXT); CREATE TABLE agent_project_evidence(evidence_id TEXT,study_id TEXT,source_key TEXT,pinned_revision TEXT,locator_key TEXT,projection_json TEXT,revision INTEGER,created_at REAL);"
    )
    store = object.__new__(ProjectEvidenceStore)
    store.resolver = SimpleNamespace(
        resolve=lambda owner, project, db, control, key, rev, loc: resolve_public_card(
            source.public, key, rev, loc
        )
    )
    store.kb = SimpleNamespace(
        upsert_kb_source=lambda owner, **kwargs: db.execute(
            "INSERT INTO kb_sources VALUES(?)", (kwargs["source_key"],)
        ),
        _bump=lambda db: None,
    )
    checks = []
    store._authorize = lambda *args, **kwargs: checks.append((args, kwargs))
    store.clock = lambda: 1
    body = AddEvidence(
        sourceKey=KEY,
        pinnedRevision=source.digest,
        locator=EvidenceLocator(**EMPTY),
        readDepth="visual_checked",
        evidenceLevel="forged",
        conditions=dict(hardware="forged"),
        limitations=["forged"],
    )
    before = copy.deepcopy(body)

    def pin(project, body=body):
        return store._pin(db, None, "owner", 1, "session", project, body)

    one = pin("p1")
    assert pin("p1").id == one.id
    assert pin("p2").id != one.id
    assert body == before
    assert one.readDepth == "sections" and one.evidenceLevel is None
    assert one.conditions.hardware is None and "forged" not in one.limitations
    referenced = body.model_copy(
        update={
            "locator": EvidenceLocator(
                **(
                    EMPTY
                    | dict(section="§3.3、§4.1", locationId="ev-1", parseVersion=source.digest)
                )
            )
        }
    )
    assert pin("p1", referenced).id != one.id
    assert db.execute("SELECT count(*) FROM agent_project_evidence").fetchone()[0] == 3
    assert all(check[1] == dict(write=True) for check in checks)
    db.close()


def test_daily_text_anchor_resolves_the_fixed_paper_version_and_exact_scope(source):
    day, version = "2026-12-29", "c" * 64
    report = dict(
        day=day,
        sha256=version,
        intro=[],
        sections=[
            dict(
                key="papers",
                blocks=[
                    dict(
                        kind="entry",
                        number="P1",
                        title="FreeToken",
                        workId="paper:2608.16157v1",
                        paragraphs=[
                            [
                                dict(
                                    text="效果与边界：CUDA only",
                                    url="https://arxiv.org/html/2608.16157v1#S4",
                                )
                            ]
                        ],
                    )
                ],
            )
        ],
    )
    raw = json.dumps(report).encode()
    name = f"word-reports/{day}/{version}/report.json"
    path = source.static.directory / name
    path.parent.mkdir(parents=True)
    path.write_bytes(raw)
    source.static.files[name] = dict(size=len(raw), sha256=hashlib.sha256(raw).hexdigest())
    anchor = "pub-sel:v1?ptr=%2Fsections%2F0%2Fblocks%2F0%2Fparagraphs%2F0&s=0&e=10"
    resolver = EvidenceResolver(None, None, public_resolver=source.public, clock=lambda: 1)
    projection = resolver._public(
        f"daily:{day}@{version}", version, EvidenceLocator(**(EMPTY | dict(section=anchor)))
    )
    assert projection.identity.model_dump() == IDENTITY
    assert projection.locator.section == anchor
    with pytest.raises(HTTPException) as conflict:
        resolver._public(f"daily:{day}@{version}", "d" * 64, projection.locator)
    assert conflict.value.status_code == 409
