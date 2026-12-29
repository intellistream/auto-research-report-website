"""Offline trusted host, owner SQLite and local model/opaque-result substitutes."""

import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from types import SimpleNamespace

import pytest
import test_deep_material_binding as fx
from fastapi import HTTPException

from research_workbench.agent_skills.private_query_host import (
    Attempt,
    PrivateQueryHost,
    PrivateUnavailable,
)
from research_workbench.agent_storage.recovery import _verify_private
from research_workbench.auth.security import fingerprint

env, worlds, no_network, OWNER = fx.env, fx.worlds, fx.no_network, fx.OWNER


class Access:
    def __init__(self, adapter):
        self.adapter = adapter

    def read_json(self, result):
        if result.access is not self:
            raise ValueError("wrong capability")
        self.adapter.reads += 1
        self.adapter.hook("decode")
        return result.raw


class Local:
    options = object()
    fail = None
    reads = 0

    def __init__(self):
        self.sent = []
        self.accesses = []
        self.hook = lambda phase: None

    def new_access(self):
        access = Access(self)
        self.accesses.append(access)
        return access

    def new_model(self, **guards):
        return SimpleNamespace(**guards)

    def run_query(
        self, query, *, days, model, private_context, private_access, private_context_options
    ):
        assert query == fx.track.QUERY and days == 30 and private_context_options is self.options
        self.hook("before")
        if self.fail == "prepare":
            raise RuntimeError("private-SECRET")
        if self.fail == "mutated":
            private_context["items"][0]["text"] = "mutated"
        if self.fail != "excluded":
            model.before_send()
            self.sent.append(private_context)
            if self.fail == "timeout":
                raise TimeoutError("private-SECRET")
            if self.fail == "retry":
                model.before_send()
            self.hook("sent")
            self.cancelled = model.cancelled()
        digest = private_context["manifestDigest"]
        raw = json.dumps(
            dict(
                privateReport=dict(
                    manifestDigest="wrong" if self.fail == "digest" else digest,
                    version="private-SECRET-" + str(len(self.sent)),
                    materialReceipts=[],
                    privateSynthesis=None,
                ),
                privateTrace=[{"request_hash": "trace-SECRET"}],
            )
        ).encode()
        return SimpleNamespace(
            access=object() if self.fail == "foreign" else private_access, raw=raw
        )


@pytest.fixture
def case(env):
    token = env.control.create_v4_session(OWNER, absolute_seconds=86400)
    actor = (OWNER, 1, fingerprint(token))
    with env.client(token=token) as http:
        pin = fx.file_pin(env, http, "v2", "selected file")
        excluded = fx.file_pin(env, http, "v1", "excluded file") | dict(selected=False)
        view = fx.create(env, http, pin, excluded, fx.note(env), fx.original(env)).json()
        gate = (view["id"], view["manifest"]["digest"], view["revision"])
        args = dict(
            session=env.session,
            project=env.study["id"],
            manifest_id=gate[0],
            revision=gate[2],
            digest=gate[1],
            allow_private=True,
            run_id="run1",
        )
        adapter = Local()
        host = PrivateQueryHost(env.manifests, adapter=adapter)
        with pytest.raises(HTTPException):
            host.approve(actor, **args)
        with env.manifests.writer_transaction(
            owner=OWNER, authz_version=1, auth_session_hash=actor[2]
        ) as writer:
            env.manifests.confirm_manifest(*gate, "confirm", writer=writer, owner=OWNER)
        with pytest.raises(PrivateUnavailable):
            host.approve(actor, **(args | dict(allow_private=False)))
        ref = host.approve(actor, **args)
        yield SimpleNamespace(
            actor=actor,
            env=env,
            gate=gate,
            adapter=adapter,
            host=host,
            ref=ref,
            args=args,
            http=http,
            view=view,
        )
    fx.track.assert_no_submission(env)


def test_isolated_attempts_and_no_public_projection(case, caplog):
    c = case
    disabled = PrivateQueryHost(c.env.manifests)
    assert disabled.execute(c.actor, c.ref) == ("approved", "not_sent")
    assert not c.adapter.sent
    refs = [c.ref, c.host.approve(c.actor, **(c.args | dict(run_id="run2")))]
    assert refs[0].attempt_id != refs[1].attempt_id
    for n, ref in enumerate(refs, 1):
        assert c.host.execute(c.actor, ref) == ("sealed", "unknown")
        assert c.host.execute(c.actor, ref) == ("sealed", "unknown")
        raw = c.host.read_json(c.actor, ref)
        assert json.loads(raw)["privateReport"]["version"] == "private-SECRET-" + str(n)
        assert b"trace-SECRET" in raw
        snapshot = c.adapter.sent[n - 1]
        assert snapshot["manifestDigest"] == c.gate[1]
        assert {m["text"] for m in snapshot["items"]} == {
            "selected file",
            "笔记正文",
            "作者原文\nX",
        }
        assert all(
            m["authorized"] and m["textDigest"] == fx.sha(m["text"]) for m in snapshot["items"]
        )
    assert len(set(c.adapter.accesses)) == len(c.adapter.sent) == 2
    assert c.host.approve(c.actor, **c.args) == c.ref
    with pytest.raises(PrivateUnavailable):
        c.host.read_json(c.actor, Attempt("run2", c.ref.attempt_id))
    c.host.cancel(c.actor, c.ref)
    with pytest.raises(PrivateUnavailable):
        c.host.read_json(c.actor, c.ref)
    assert b"private-SECRET-2" in c.host.read_json(c.actor, refs[1])
    view = c.http.get("/api/agent/material-manifests/" + c.gate[0]).json()
    assert view["manifest"] == c.view["manifest"]
    assert "SECRET" not in caplog.text + json.dumps(view)
    assert not c.env.rows("SELECT * FROM wb_research_reports")
    assert not c.env.rows("SELECT * FROM sqlite_master WHERE name='private_query_attempts'")
    assert not c.env.private_rows("SELECT * FROM agent_skill_runs")
    with c.env.kb.connection(OWNER) as db:
        with closing(sqlite3.connect(":memory:")) as backup:
            db.backup(backup)
            _verify_private(backup, OWNER)


@pytest.mark.parametrize(
    "failure", ["prepare", "timeout", "retry", "foreign", "digest", "mutated", "excluded"]
)
def test_uncertain_never_replays(case, failure, caplog):
    c = case
    c.adapter.fail = failure
    sent = failure not in {"prepare", "excluded", "mutated"}
    expected = ("sealed" if failure == "excluded" else "failed", "unknown" if sent else "not_sent")
    for _ in range(2):
        assert c.host.execute(c.actor, c.ref) == expected
    assert len(c.adapter.sent) == int(sent)
    assert len(c.adapter.accesses) == 1
    if failure != "excluded":
        with pytest.raises(PrivateUnavailable):
            c.host.read_json(c.actor, c.ref)
    assert "SECRET" not in caplog.text


@pytest.mark.parametrize("phase", ["before", "sent", "decode", "read"])
@pytest.mark.parametrize("reason", ["cancel", "grant", "message", "version", "manifest"])
def test_live_checks(case, phase, reason):
    c = case

    def interrupt(where):
        if phase != where:
            return
        if reason == "cancel":
            c.host.cancel(c.actor, c.ref)
        else:
            with c.env.kb.transaction(OWNER) as db:
                db.execute(
                    {
                        "grant": "DELETE FROM local_file_bindings",
                        "message": "DELETE FROM agent_messages",
                        "version": "UPDATE highlight_notes SET version=2",
                        "manifest": "UPDATE agent_material_manifests SET state='revoked'",
                    }[reason]
                )

    c.adapter.hook = interrupt
    if phase == "read":
        assert c.host.execute(c.actor, c.ref)[0] == "sealed"
        interrupt("read")
    else:
        with pytest.raises(PrivateUnavailable):
            c.host.execute(c.actor, c.ref)
    with pytest.raises(PrivateUnavailable):
        c.host.read_json(c.actor, c.ref)
    assert len(c.adapter.sent) == int(phase != "before")
    if phase == "sent":
        assert c.adapter.cancelled
    assert c.adapter.reads == int(phase in {"decode", "read"})
    assert c.env.private_rows("SELECT result FROM private_query_attempts") == [dict(result=None)]


def test_session_revocation_and_cross_owner(case):
    c = case
    c.host.execute(c.actor, c.ref)
    with pytest.raises((PrivateUnavailable, HTTPException)):
        c.host.read_json((fx.track.OTHER, 1, c.actor[2]), c.ref)
    with c.env.control.transaction() as db:
        db.execute("UPDATE wb_auth_sessions SET revoked_at=1")
    with pytest.raises(HTTPException):
        c.host.read_json(c.actor, c.ref)


def test_concurrent_claim_and_restart(case):
    c = case

    def launch(_):
        return PrivateQueryHost(c.env.manifests, adapter=c.adapter).execute(c.actor, c.ref)

    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(launch, range(3)))
    assert len(c.adapter.sent) == 1
    assert launch(None) == ("sealed", "unknown")
    assert len(c.adapter.sent) == 1


def test_crash_after_admission_and_new_host_cannot_retry(case):
    c = case

    def crash(phase):
        if phase == "sent":
            raise SystemExit()

    c.adapter.hook = crash
    with pytest.raises(SystemExit):
        c.host.execute(c.actor, c.ref)
    restarted = PrivateQueryHost(c.env.manifests, adapter=c.adapter)
    assert restarted.execute(c.actor, c.ref) == ("running", "unknown")
    assert len(c.adapter.sent) == 1
    with pytest.raises(PrivateUnavailable):
        restarted.read_json(c.actor, c.ref)


def test_swapped_result_and_scope_confusion(case):
    c = case
    c.host.execute(c.actor, c.ref)
    other = c.host.approve(c.actor, **(c.args | dict(run_id="other")))
    c.host.execute(c.actor, other)
    with c.env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE private_query_attempts SET (result,binding)=(SELECT result,binding FROM private_query_attempts WHERE run_id='other') WHERE run_id='run1'"
        )
    with pytest.raises(PrivateUnavailable):
        c.host.read_json(c.actor, c.ref)
    for patch in [
        dict(project="other"),
        dict(session="other"),
        dict(revision=2),
        dict(digest="0" * 64),
    ]:
        with pytest.raises((PrivateUnavailable, HTTPException)):
            c.host.approve(c.actor, **(c.args | patch))
