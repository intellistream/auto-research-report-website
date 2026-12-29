"""Owner-only public execution scope, independent of returned prose and mutable sources."""

import json

import pytest
import test_deep_material_binding as binding
from fastapi import Request

from research_workbench.auth.security import cookie
from research_workbench.research.api import ResearchService

env, worlds, no_network = binding.env, binding.worlds, binding.no_network
track = binding.track


@pytest.fixture
def published(env):
    def member(request: Request):
        return env.control.verify_session_authz(
            cookie(request, env.auth_config.cookie_prefix + "session")
        )

    env.app.include_router(ResearchService(env.research, member_dependency=member).router)
    with env.client() as http:
        note = binding.note(env)
        card, _ = binding.bind(env, http, note)
        response = track.confirm_http(http, card, manifestDigest=card["manifestDigest"])
        assert response.status_code == 200
        job = response.json()["jobId"]
        env.publish({"id": job})
        yield http, job, note


def test_owner_scope_follows_publication_not_material_access_or_session(env, published):
    http, job, note = published
    project = env.study["id"]
    jobs = f"/api/research/studies/{project}/jobs"
    reports = "/api/research/reports"
    conversation = f"/api/research/conversations/legacy-{project}/jobs"
    for url in (jobs, reports, conversation):
        detail = http.get(f"{url}/{job}")
        assert detail.status_code == 200, detail.text
        assert detail.json()["researchScope"] == "public_only"
        assert http.get(url).json()[url.split("/")[-1]][0]["researchScope"] == "public_only"
        for owner in (track.OTHER, track.ADMIN):
            with env.client(owner) as other:
                assert other.get(f"{url}/{job}").status_code == 404

    moved = env.new_study()
    with env.kb.transaction(track.OWNER) as db:
        db.execute(
            "UPDATE agent_sessions SET study_id=? WHERE session_id=?", (moved["id"], env.session)
        )
    env.kb._record_revocation(track.OWNER, "note", note["evidenceId"])
    restored = http.get(f"{reports}/{job}").json()
    assert restored["researchScope"] == "public_only"
    assert note["evidenceId"] not in json.dumps(restored)
    assert http.get(f"/api/research/studies/{moved['id']}/jobs/{job}").status_code == 404
    env.clock[0] += 31 * 86400
    assert "researchScope" not in env.research.get_job(track.OWNER, project, job)


@pytest.mark.parametrize(
    "damage",
    [
        "DELETE FROM wb_research_deliveries",
        "DELETE FROM wb_artifact_operations",
        "UPDATE wb_research_deliveries SET owner_user_id='other'",
        "UPDATE wb_research_deliveries SET study_id='other'",
        "UPDATE wb_research_deliveries SET execution_id='other'",
        "UPDATE wb_research_reports SET query_snapshot='same.pdf'",
        "UPDATE wb_research_reports SET generation_config_identity='other'",
        "UPDATE wb_research_deliveries SET finalized=0",
        "UPDATE wb_artifact_operations SET execution_id='unrelated'",
        "UPDATE wb_research_deliveries SET request_digest='bad'",
        "UPDATE wb_research_deliveries SET snapshot_json='{'",
        "UPDATE wb_research_deliveries SET remote_revision=remote_revision+1",
        'UPDATE wb_research_jobs SET model_json=\'{"mode":"other"}\'',
        "UPDATE wb_artifact_operations SET report_version='wrong'",
        "UPDATE wb_artifact_operations SET manifest_hash='wrong'",
        "UPDATE wb_research_artifacts SET storage_key='other' WHERE format='html'",
        "UPDATE wb_research_artifacts SET byte_length=byte_length+1 WHERE format='json'",
    ],
)
def test_unknown_scope_does_not_hide_readable_report(env, published, damage):
    http, job, _ = published
    with env.research._connection(write=True) as db:
        db.execute(damage)
    for path in ("reports", f"studies/{env.study['id']}/jobs"):
        response = http.get(f"/api/research/{path}/{job}")
        assert response.status_code == 200
        assert "researchScope" not in response.json()
        assert response.json()["report"]["json"]


def test_unrecognized_execution_version_even_with_consistent_snapshot_hash(env, published):
    from research_workbench.research.common import _hash, _json

    http, job, _ = published
    with env.research._connection(write=True) as db:
        snapshot = json.loads(
            db.execute("SELECT snapshot_json FROM wb_research_deliveries").fetchone()[0]
        )
        snapshot["protocolVersion"] = 2
        db.execute(
            "UPDATE wb_research_deliveries SET snapshot_json=?,snapshot_hash=?",
            (_json(snapshot), _hash(snapshot)),
        )
    response = http.get(f"/api/research/reports/{job}")
    assert response.status_code == 200
    assert "researchScope" not in response.json()


def test_isolated_catalog_record_without_job_stays_unknown(env, published):
    http, job, _ = published
    with env.research._connection(write=True) as db:
        db.execute("DELETE FROM wb_research_jobs WHERE id=?", (job,))
    response = http.get(f"/api/research/reports/{job}")
    assert response.status_code == 200
    assert "researchScope" not in response.json()
