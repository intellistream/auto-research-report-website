"""Current, completed problem-definition route cards are checked before approval."""

import pytest
import test_nature_skill_executor as nature
import test_skill_workflow as wf
from fastapi import HTTPException

from research_workbench.agent_skills.private_dispatch import PrivateResearchConfig
from research_workbench.agent_skills.private_research_api import PrivateResearchService

env, evidence, manifests, runs = wf.env, wf.evidence, wf.manifests, wf.runs
no_network = wf.no_network
go = nature.go


@pytest.mark.parametrize("change", ["valid", "revision", "session", "project", "kind", "revoked"])
def test_parent_is_actual_latest_route_card(runs, env, go, change):
    from test_route_gate import card

    go.transform = lambda stage, text: card() if stage == "route_card_drafting" else text
    view, _, _ = nature.local_manifest(runs, env)
    initial, _ = wf.create(
        runs, skill="paper_reading" if change == "kind" else "problem_definition", view=view
    )
    final = wf.get(runs, initial).json()
    assert final["state"] == "completed"
    artifact = final["artifacts"][-1]
    actor = (runs.actor.owner, runs.actor.epoch, runs.actor.session_hash)
    service = PrivateResearchService(runs.runs, PrivateResearchConfig())
    project, session = final["projectId"], final["sessionId"]
    anchor = dict(artifactId=artifact["id"], revision=artifact["revision"])
    if change == "revision":
        anchor["revision"] += 1
    elif change == "session":
        session = "foreign"
    elif change == "project":
        project = "foreign"
    elif change == "revoked":
        with runs.runs.kb.transaction(actor[0]) as db:
            db.execute(
                "UPDATE agent_skill_artifacts SET state='revoked' WHERE artifact_id=?",
                (artifact["id"],),
            )
    with runs.runs.kb.connection(actor[0]) as db, runs.runs.control.connection() as control:
        if change == "valid":
            service.parent(actor, db, control, project, session, anchor)
        else:
            with pytest.raises((HTTPException, ValueError)):
                service.parent(actor, db, control, project, session, anchor)
