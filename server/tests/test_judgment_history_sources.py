"""Offline history reads over SQLite; no watcher or ledger starts.

Source authorization is a fixture boundary. Exercise production lineage/pin
reads, locator hashes, pagination and unlink snapshots, not mocked joins.
"""

import copy
import hashlib
import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from research_workbench.project_evidence.access import ProjectScope
from research_workbench.project_evidence.resolver import fail
from research_workbench.project_evidence.store import canonical
from research_workbench.project_judgments.reader import JudgmentQuery
from research_workbench.project_judgments.revocation import unlink_evidence
from research_workbench.project_judgments.store import ProjectJudgmentsStore
from research_workbench.research_contracts import ProjectEvidenceItem, WriteJudgment

DATA = json.loads(
    (Path(__file__).parent / "fixtures/judgment_locator_integration.json").read_text()
)
IDENTITY = "11111111-1111-4111-8111-111111111111"
SCOPE = ProjectScope("owner", 1, "session", "p1")


@pytest.fixture
def history():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE agent_research_judgments (
            study_id TEXT, judgment_id TEXT, revision INTEGER, body_json TEXT);
        CREATE TABLE agent_mechanism_entries (
            judgment_id TEXT, judgment_revision INTEGER, evidence_id TEXT,
            relation TEXT, body_json TEXT);
        CREATE TABLE agent_project_evidence (
            study_id TEXT, evidence_id TEXT, projection_json TEXT, locator_key TEXT);
        CREATE TABLE agent_research_dependencies (
            source_key TEXT, target_kind TEXT, target_id TEXT, target_revision INTEGER);
    """)
    allowed, revoked, calls = set(), set(), []

    def resolve(owner, project, db, control, key, version, locator):
        calls.append((key, version, locator.page, locator.section))
        if owner != SCOPE.owner or project != SCOPE.project or key in revoked:
            raise fail(404, "not_found")
        if (key, version, canonical(locator.model_dump())) not in allowed:
            raise fail(409, "version_conflict")

    store = ProjectJudgmentsStore.__new__(ProjectJudgmentsStore)
    store.resolver = SimpleNamespace(resolve=resolve)
    store.kb = SimpleNamespace(_deny_revoked=lambda *args: None)
    store.read_page = lambda scope, project: project(db, None)
    pins = {}
    for name, version, page in (("support", 1, 3), ("counter", 2, 9), ("unknown", 1, 10)):
        raw = copy.deepcopy(DATA["located"])
        raw.update(id=name, pinnedRevision=f"v{version}", displayName=name)
        raw["paperIdentity"]["version"] = version
        raw["locator"].update(page=page, section=f"section-{page}")
        pin = ProjectEvidenceItem.model_validate(raw)
        pins[name] = pin
        key = hashlib.sha256(canonical(pin.locator.model_dump()).encode()).hexdigest()
        allowed.add((pin.sourceKey, pin.pinnedRevision, canonical(pin.locator.model_dump())))
        db.execute(
            "INSERT INTO agent_project_evidence VALUES(?,?,?,?)",
            (SCOPE.project, name, pin.model_dump_json(), key),
        )

    previous = None
    for revision in (1, 2):
        raw = {
            k: copy.deepcopy(v) for k, v in DATA["card"].items() if k in WriteJudgment.model_fields
        }
        raw.update(
            claim=f"private original claim {revision}",
            supportingEvidenceIds=["support"] if revision == 1 else [],
            counterEvidenceIds=[] if revision == 1 else ["counter"],
            epistemicStatus="hypothesis" if revision == 1 else "refuted",
            mechanismEntries=[
                dict(
                    evidenceId="unknown",
                    relation="unknown",
                    unknownReason=f"original unknown reason {revision}",
                )
            ],
        )
        card, _, entries = store._prepare(
            SCOPE.owner,
            SCOPE.project,
            db,
            None,
            WriteJudgment.model_validate(raw),
            IDENTITY,
            revision,
            previous,
        )
        if revision == 1:
            card.lifecycle = "superseded"
        db.execute(
            "INSERT INTO agent_research_judgments VALUES(?,?,?,?)",
            (SCOPE.project, IDENTITY, revision, card.model_dump_json()),
        )
        for entry in entries:
            db.execute(
                "INSERT INTO agent_mechanism_entries VALUES(?,?,?,?,?)",
                (IDENTITY, revision, entry.evidenceId, entry.relation, entry.model_dump_json()),
            )
        previous = card

    calls.clear()
    query = JudgmentQuery(includeHistory=True, judgmentId=IDENTITY)
    yield SimpleNamespace(
        db=db,
        store=store,
        pins=pins,
        allowed=allowed,
        revoked=revoked,
        calls=calls,
        query=query,
        page=lambda **kwargs: query.page(store, SCOPE, **kwargs),
    )
    db.close()


def test_original_sources_reasons_and_pagination_are_read_only(history):
    before = history.db.total_changes
    first = history.page(limit=1)
    assert [card.revision for card in first["items"]] == [1]
    source = first["historyEvidence"][0]
    support = next(pin for pin in source["evidence"] if pin.id == "support")
    assert (support.pinnedRevision, support.locator.page, support.locator.section) == (
        "v1",
        3,
        "section-3",
    )
    assert {r.evidenceId: (r.relation, r.unknownReason) for r in source["relations"]} == {
        "support": ("supports", None),
        "unknown": ("unknown", "original unknown reason 1"),
    }
    second = history.page(limit=1, cursor=first["nextCursor"])
    assert second["nextCursor"] is None
    source = second["historyEvidence"][0]
    counter = next(pin for pin in source["evidence"] if pin.id == "counter")
    assert (counter.pinnedRevision, counter.locator.page) == ("v2", 9)
    assert {r.evidenceId: (r.relation, r.unknownReason) for r in source["relations"]} == {
        "counter": ("refutes", None),
        "unknown": ("unknown", "original unknown reason 2"),
    }
    assert history.db.total_changes == before


@pytest.mark.parametrize("change", ["revoke", "missing pin", "version drift", "locator drift"])
def test_ancestor_failure_hides_all_bodies_without_a_newer_pin_fallback(history, change):
    pin = history.pins["support"]
    if change == "revoke":
        history.revoked.add(pin.sourceKey)
    elif change == "missing pin":
        history.db.execute("DELETE FROM agent_project_evidence WHERE evidence_id='support'")
    else:
        history.allowed.remove(
            (pin.sourceKey, pin.pinnedRevision, canonical(pin.locator.model_dump()))
        )
        if change == "locator drift":
            altered = pin.locator.model_copy(update={"page": 99})
            history.allowed.add(
                (pin.sourceKey, pin.pinnedRevision, canonical(altered.model_dump()))
            )
    assert history.page() == {"items": [], "nextCursor": None, "historyEvidence": []}
    assert not any(version == "v2" for _, version, _, _ in history.calls)


@pytest.mark.parametrize("tamper", ["stored hash", "pin locator"])
def test_changed_original_locator_is_rejected(history, tamper):
    if tamper == "stored hash":
        history.db.execute(
            "UPDATE agent_project_evidence SET locator_key='other' WHERE evidence_id='support'"
        )
    else:
        pin = history.pins["support"].model_copy(
            update={"locator": history.pins["counter"].locator}
        )
        history.allowed.add(
            (pin.sourceKey, pin.pinnedRevision, canonical(pin.locator.model_dump()))
        )
        history.db.execute(
            "UPDATE agent_project_evidence SET projection_json=? WHERE evidence_id='support'",
            (pin.model_dump_json(),),
        )
    with pytest.raises(HTTPException) as result:
        history.page()
    assert result.value.status_code == 409


def test_unlink_preserves_each_original_reason_and_locator_without_an_auth_lease(history):
    unlink_evidence(history.db, SCOPE.project, "unknown")
    history.db.execute("DELETE FROM agent_project_evidence WHERE evidence_id='unknown'")
    page = history.page()
    assert all(card.needsReview for card in page["items"])
    for revision, source in enumerate(page["historyEvidence"], 1):
        pin = next(pin for pin in source["evidence"] if pin.id == "unknown")
        assert (pin.pinnedRevision, pin.locator.page) == ("v1", 10)
        relation = next(r for r in source["relations"] if r.evidenceId == "unknown")
        assert relation.unknownReason == f"original unknown reason {revision}"
    history.revoked.add(history.pins["unknown"].sourceKey)
    assert history.page()["items"] == []


@pytest.mark.parametrize("scope", [SCOPE._replace(owner="other"), SCOPE._replace(project="other")])
def test_history_cursor_is_bound_to_owner_and_project(history, scope):
    first = history.page(limit=1)
    with pytest.raises(HTTPException) as result:
        history.query.start(scope, first["nextCursor"])
    assert result.value.status_code == 422


def test_latest_and_legacy_cards_are_not_rewritten_by_history_reads(history):
    pin = history.pins["support"].model_copy(
        update={
            "locator": history.pins["support"].locator.model_copy(
                update={"page": None, "section": None}
            )
        }
    )
    key = hashlib.sha256(canonical(pin.locator.model_dump()).encode()).hexdigest()
    history.allowed.add((pin.sourceKey, pin.pinnedRevision, canonical(pin.locator.model_dump())))
    history.db.execute(
        "UPDATE agent_project_evidence SET projection_json=?,locator_key=? WHERE evidence_id='support'",
        (pin.model_dump_json(), key),
    )
    entry = json.loads(
        history.db.execute(
            "SELECT body_json FROM agent_mechanism_entries WHERE evidence_id='support'"
        ).fetchone()[0]
    )
    entry["locatorKey"] = key
    history.db.execute(
        "UPDATE agent_mechanism_entries SET body_json=? WHERE evidence_id='support'",
        (json.dumps(entry),),
    )
    before = history.db.total_changes
    page = history.page()
    assert len(page["items"]) == 2
    assert (
        next(
            pin for pin in page["historyEvidence"][0]["evidence"] if pin.id == "support"
        ).locator.page
        is None
    )
    assert "historyEvidence" not in JudgmentQuery().page(history.store, SCOPE)
    assert history.db.total_changes == before
