"""Native ASGI integration of the production write gate; no databases or watcher stubs."""

import copy
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from research_workbench.project_judgments.store import ProjectJudgmentsStore
from research_workbench.research_contracts import (
    FalsifiableJudgmentCard,
    ProjectEvidenceItem,
    WriteJudgment,
)

DATA = json.loads(
    (Path(__file__).parent / "fixtures/judgment_locator_integration.json").read_text()
)
CASES = DATA["cases"]


def payload(case):
    body = {
        key: copy.deepcopy(value)
        for key, value in DATA["card"].items()
        if key in WriteJudgment.model_fields
    }
    body.update(
        epistemicStatus=case["status"],
        supportingEvidenceIds=case["supportingEvidenceIds"][:],
        counterEvidenceIds=case["counterEvidenceIds"][:],
    )
    return body


@pytest.fixture
def client():
    # Source access is already authorized for this unit. Exercise the real _prepare
    # and HTTPException response, without starting or replacing any path watcher.
    store = ProjectJudgmentsStore.__new__(ProjectJudgmentsStore)
    pins = {
        item["id"]: ProjectEvidenceItem.model_validate(item)
        for item in (DATA["located"], DATA["missing"])
    }
    store._evidence = lambda owner, project, db, control, identity: (
        pins[identity],
        "fixture-location",
    )
    app = FastAPI()

    @app.post("/judgments", status_code=201)
    def create(body: WriteJudgment):
        card, _, _ = store._prepare("owner", "p1", None, None, body, DATA["card"]["id"], 1, None)
        return card

    with TestClient(app) as value:
        yield value


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_production_gate_matches_indexed_422_fixture(client, case):
    body = payload(case)
    response = client.post("/judgments", json=body)
    assert response.status_code == 422
    assert response.json()["detail"] == {"code": "judgment_validation", "errors": case["errors"]}
    for field in ("supportingEvidenceIds", "counterEvidenceIds"):
        body[field] = [identity for identity in body[field] if identity != "missing"]
    assert client.post("/judgments", json=body).status_code == 201


@pytest.mark.parametrize("status", ["refuted", "inconclusive"])
def test_counter_only_ready_and_unready_draft(client, status):
    body = payload(CASES[0])
    body.update(epistemicStatus=status, supportingEvidenceIds=[], counterEvidenceIds=["located"])
    assert client.post("/judgments", json=body).status_code == 201
    body.update(readiness="draft", route={}, experiment=None, counterEvidenceIds=["missing"])
    assert client.post("/judgments", json=body).status_code == 201


def test_legacy_card_parsing_is_unchanged_and_has_no_rewrite_side_effect(client):
    old = copy.deepcopy(DATA["card"])
    old.update(supportingEvidenceIds=["located", "missing"], readiness="ready")
    before = copy.deepcopy(old)
    parsed = FalsifiableJudgmentCard.model_validate(old)
    assert old == before
    body = {
        key: value
        for key, value in parsed.model_dump().items()
        if key in WriteJudgment.model_fields
    }
    assert client.post("/judgments", json=body).status_code == 422
    assert old == before
