"""Actual AF_UNIX framing, native peer identity and existing-lifespan ownership."""

import os
import socket
import struct
import sys
import tempfile
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from research_execution.app import create_app
from research_execution.private_budget import AttemptDenied, prevent_start, reconcile
from research_execution.private_channel import ChannelConfig
from research_execution.private_wire import ChannelUnavailable, Duplex, decode, peer, receive, send
from research_execution.storage import EngineStore


@pytest.fixture
def local():
    directory = Path(
        tempfile.mkdtemp(prefix="pc-", dir="/private/tmp" if sys.platform == "darwin" else "/tmp")
    )
    directory.chmod(0o700)
    os.chown(directory, -1, os.getegid())
    cfg = ChannelConfig(
        True,
        directory / "m.sock",
        os.geteuid(),
        os.getegid(),
        os.geteuid(),
        os.getegid(),
        0o700,
        timeout=0.2,
    )
    yield cfg
    if cfg.path.exists() or cfg.path.is_symlink():
        cfg.path.unlink()
    directory.rmdir()


def probe(cfg):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(1)
        conn.connect(str(cfg.path))
        peer(conn, os.geteuid(), os.getegid())
        hello = receive(conn)
        send(
            conn,
            dict(
                version=1,
                challenge=hello["challenge"],
                run=None,
                attempt=None,
                channel="probe",
                link=None,
            ),
        )
        assert receive(conn) == {"ready": True}


def test_existing_lifespan_single_store_and_bind_mode(local, tmp_path):
    app = create_app(
        data_dir=tmp_path / "state",
        token="synthetic-token" * 4,
        private_config=local,
        query=lambda *a, **kw: {},
    )
    with TestClient(app):
        assert app.state.private_channel.store is app.state.engine_store
        assert local.path.stat().st_mode & 0o777 == 0o660
        probe(local)
    assert not local.path.exists()


def test_wrong_native_peer_is_rejected(local, tmp_path):
    cfg = replace(local, client_uid=os.geteuid() + 1)
    app = create_app(
        data_dir=tmp_path / "state",
        token="synthetic-token" * 4,
        private_config=cfg,
        query=lambda *a, **kw: {},
    )
    with (
        TestClient(app),
        pytest.raises((ChannelUnavailable, ConnectionResetError, BrokenPipeError)),
    ):
        probe(cfg)


@pytest.mark.parametrize("change", ["mode", "uid", "gid", "file", "symlink", "symlink-parent"])
def test_path_guards(local, tmp_path, change):
    cfg = local
    if change == "mode":
        cfg.path.parent.chmod(0o777)
    elif change == "uid":
        cfg = replace(cfg, directory_uid=os.geteuid() + 1)
    elif change == "gid":
        cfg = replace(cfg, directory_gid=os.getegid() + 1)
    elif change == "file":
        cfg.path.write_text("not a socket")
    elif change == "symlink":
        cfg.path.symlink_to(tmp_path / "target")
    else:
        link = tmp_path / "link"
        link.symlink_to(cfg.path.parent)
        cfg = replace(cfg, path=link / "m.sock")
    with pytest.raises((ChannelUnavailable, FileNotFoundError)):
        cfg.validate()


@pytest.mark.parametrize("raw", [b'{"x":1,"x":2}', b'{"x":NaN}', b"\xff", b"{}trailing"])
def test_strict_json(raw):
    with pytest.raises((ChannelUnavailable, ValueError)):
        decode(raw)


@pytest.mark.parametrize(
    "field,value",
    [
        ("sequence", 0),
        ("sequence", True),
        ("sequence", 2),
        ("challenge", "old"),
        ("run", str(uuid4())),
        ("attempt", str(uuid4())),
        ("version", 2),
        ("version", True),
    ],
)
def test_replay_or_foreign_frame(field, value):
    a, b = socket.socketpair()
    run, attempt = str(uuid4()), str(uuid4())
    channel = Duplex(a, "single-challenge", run, attempt)
    frame = dict(
        version=1,
        challenge="single-challenge",
        run=run,
        attempt=attempt,
        sequence=1,
        kind="request",
        value={},
    )
    frame[field] = value
    try:
        send(b, frame)
        with pytest.raises(ChannelUnavailable):
            channel.read()
    finally:
        a.close()
        b.close()


@pytest.mark.parametrize("length", [0, 12 * 1024 * 1024 + 1])
def test_frame_limit(length):
    a, b = socket.socketpair()
    try:
        b.sendall(struct.pack("!I", length))
        with pytest.raises(ChannelUnavailable):
            receive(a)
    finally:
        a.close()
        b.close()


def test_linux_peercred_exact_uid_and_primary_gid(monkeypatch):
    from research_execution import private_wire

    class Peer:
        def getsockopt(self, level, option, size):
            assert (level, option, size) == (socket.SOL_SOCKET, 17, 12)
            return struct.pack("3i", 55, 991, 988)

    monkeypatch.setattr(private_wire.sys, "platform", "linux")
    monkeypatch.setattr(socket, "SO_PEERCRED", 17, raising=False)
    peer(Peer(), 991, 988)
    for uid, gid in ((992, 988), (991, 989)):
        with pytest.raises(ChannelUnavailable):
            peer(Peer(), uid, gid)


def test_no_start_is_durable_and_cannot_reconcile_another_attempt(tmp_path):
    store = EngineStore(tmp_path / "state")
    run, attempt = str(uuid4()), str(uuid4())
    prevent_start(store, run, attempt, "a" * 64)
    prevent_start(store, run, attempt, "a" * 64)
    assert reconcile(store, run, attempt)["status"] == "not_started"
    assert reconcile(store, run, attempt)["total_cost_nusd"] == 0
    with pytest.raises(AttemptDenied):
        prevent_start(store, run, attempt, "b" * 64)


def test_disabled_default_has_no_socket(tmp_path):
    cfg = ChannelConfig.from_env({})
    assert not cfg.enabled and str(cfg.path) == "/root/workbench/run/private-channel/materials.sock"
    app = create_app(
        data_dir=tmp_path / "state", token="synthetic-token" * 4, query=lambda *a, **kw: {}
    )
    with TestClient(app):
        assert app.state.private_channel is None


def test_incomplete_handshake_times_out(local, tmp_path):
    app = create_app(
        data_dir=tmp_path / "state",
        token="synthetic-token" * 4,
        private_config=local,
        query=lambda *a, **kw: {},
    )
    with TestClient(app), socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(2)
        conn.connect(str(local.path))
        assert receive(conn)["version"] == 1
        with pytest.raises(ChannelUnavailable):
            receive(conn)


def test_connection_cap_rejects_an_extra_frame_before_claim(local, tmp_path):
    cfg = replace(local, timeout=3)
    app = create_app(
        data_dir=tmp_path / "state",
        token="synthetic-token" * 4,
        private_config=cfg,
        query=lambda *a, **kw: {},
    )
    held = []
    try:
        with TestClient(app):
            for _ in range(cfg.concurrency * 2):
                conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                conn.settimeout(2)
                conn.connect(str(cfg.path))
                assert receive(conn)["version"] == 1
                held.append(conn)
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as extra:
                extra.settimeout(1)
                extra.connect(str(cfg.path))
                with pytest.raises((ChannelUnavailable, ConnectionResetError)):
                    receive(extra)
    finally:
        for conn in held:
            conn.close()


@pytest.mark.parametrize("started", [False, True])
def test_host_not_sent_requires_independent_before_headers_fact(started):
    from types import SimpleNamespace

    from research_execution.private_boundary import WitnessTransport

    facts, forwarding = [], []

    def provider(request):
        if started:
            request.extensions["trace"]("http11.send_request_headers.started", {})
        raise httpx.ConnectError("synthetic failure")

    host = SimpleNamespace(
        transport=httpx.MockTransport(provider),
        transmit=lambda request: None,
        not_sent=lambda: facts.append("not_sent"),
    )
    request = httpx.Request(
        "POST", "https://opencode.ai/inference/go/openai/v1/chat/completions", content=b"{}"
    )

    def original(name, info):
        forwarding.append(name)

    request.extensions["trace"] = original
    with pytest.raises(httpx.ConnectError):
        WitnessTransport(host).handle_request(request)
    assert facts == ([] if started else ["not_sent"])
    assert bool(forwarding) is started and request.extensions["trace"] is original


def test_live_existing_socket_start_failure_preserves_endpoint_and_releases_instance(
    local, tmp_path
):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(local.path))
        os.chmod(local.path, 0o660)
        listener.listen()
        inode = local.path.stat().st_ino
        app = create_app(
            data_dir=tmp_path / "state",
            token="synthetic-token" * 4,
            private_config=local,
            query=lambda *a, **kw: {},
        )
        with pytest.raises(ChannelUnavailable), TestClient(app):
            pass
        assert local.path.stat().st_ino == inode
        local.path.unlink()
        with TestClient(app):
            probe(local)
