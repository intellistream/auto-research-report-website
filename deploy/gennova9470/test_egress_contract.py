"""Apply the pinned host script patch offline; all sockets are local test doubles."""

import asyncio
import hashlib
import socket
import subprocess
import sys
import types
from pathlib import Path

import pytest

BASELINE_SHA256 = "9e281cedc8605abc778949cb7a7bdc49b9a3a6f0ff2f5af55bb43f4002c605ad"


@pytest.fixture
def gateway(tmp_path):
    assert hashlib.sha256(ORIGINAL_SOURCE.encode()).hexdigest() == BASELINE_SHA256
    script = tmp_path / "scripts/workbench_egress_gateway.py"
    script.parent.mkdir()
    script.write_text(ORIGINAL_SOURCE)
    patch = str(Path(__file__).with_name("egress-gateway.patch").resolve())
    for args in (("--check",), ()):
        subprocess.run(
            ["git", "apply", *args, patch],
            cwd=tmp_path,
            check=True,
            capture_output=True,
        )
    subprocess.run(
        ["git", "apply", "--check", "-R", patch],
        cwd=tmp_path,
        check=True,
        capture_output=True,
    )
    module = types.ModuleType("offline_workbench_egress_gateway")
    module.__file__ = str(script)
    before = list(sys.path)
    try:
        exec(compile(script.read_text(), str(script), "exec"), module.__dict__)
    finally:
        sys.path[:] = before
    return module


class PeerWriter:
    def __init__(self):
        self.data = bytearray()
        self.closed = False

    def write(self, data):
        self.data.extend(data)

    async def drain(self):
        pass

    def close(self):
        self.closed = True

    async def wait_closed(self):
        assert self.closed


class Harness:
    """Exercise real CONNECT parsing without any external destination connection."""

    def __init__(
        self,
        module,
        tmp_path,
        monkeypatch,
        *,
        enabled=True,
        pinned="93.184.216.34:443",
    ):
        self.module, self.monkeypatch = module, monkeypatch
        self.connections, self.releases = [], []
        self.original_connect = asyncio.open_connection
        self.gateway = module.Gateway(
            tmp_path / "unused.sock",
            gennova9470=enabled,
            allow=module.phase2d_allow(
                module.DEFAULT_ALLOW,
                answer_llm=True,
                gennova9470=enabled,
            ),
        )

        async def pin(_host, _port):
            return pinned

        async def connect(host, port, **kwargs):
            reader, writer = asyncio.StreamReader(), PeerWriter()
            reader.feed_data(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            self.connections.append((host, port, kwargs, writer))
            return reader, writer

        async def relay(*_):
            release = asyncio.Event()
            self.releases.append(release)
            await release.wait()

        monkeypatch.setattr(module, "pinned_authority", pin)
        monkeypatch.setattr(module.asyncio, "open_connection", connect)
        monkeypatch.setattr(module, "relay", relay)

    async def start(self):
        server = await asyncio.start_server(self.gateway.accept, "127.0.0.1", 0)
        self.gateway.server = server
        self.port = server.sockets[0].getsockname()[1]

    async def tunnel(self, authority):
        reader, writer = await self.original_connect("127.0.0.1", self.port)
        writer.write(
            f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode(),
        )
        await writer.drain()
        status = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 1)
        return status.split(b"\r\n")[0], writer

    async def close(self):
        for release in self.releases:
            release.set()
        await self.gateway.shutdown()


def test_flag_does_not_widen_base_allowlist(gateway):
    assert "coder-9470.sage.org.ai:443" not in gateway.phase2d_allow(
        gateway.DEFAULT_ALLOW,
    )
    assert set(
        gateway.phase2d_allow(
            gateway.DEFAULT_ALLOW,
            gennova9470=True,
        ).split(",")
    ) == {
        "github.com:443",
        "api.github.com:443",
        "coder-9470.sage.org.ai:443",
    }
    with pytest.raises(ValueError):
        gateway.phase2d_allow(
            gateway.DEFAULT_ALLOW + ",evil.example.test:443",
            gennova9470=True,
        )


@pytest.mark.parametrize(
    ("enabled", "authority"),
    [
        (False, "coder-9470.sage.org.ai:443"),
        (True, "coder-9470.sage.org.ai:444"),
        (True, "x.coder-9470.sage.org.ai:443"),
        (True, "coder-9470.sage.org.ai.evil.test:443"),
        (True, "93.184.216.34:443"),
        (True, "127.0.0.1:443"),
        (True, "coder-9470.sage.org.ai.:443"),
    ],
)
def test_default_and_unapproved_authorities_refused_before_connect(
    gateway, tmp_path, monkeypatch, enabled, authority
):
    async def scenario():
        harness = Harness(gateway, tmp_path, monkeypatch, enabled=enabled)
        await harness.start()
        try:
            status, writer = await harness.tunnel(authority)
            assert status == b"HTTP/1.1 403 Forbidden"
            assert not harness.connections
            writer.close()
            await writer.wait_closed()
        finally:
            await harness.close()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    ("pinned", "host", "family"),
    [
        ("93.184.216.34:443", "93.184.216.34", socket.AF_INET),
        ("[2606:4700:4700::1111]:443", "2606:4700:4700::1111", socket.AF_INET6),
    ],
)
def test_only_pinned_numeric_target_direct_and_no_second_dns(
    gateway, tmp_path, monkeypatch, pinned, host, family
):
    async def scenario():
        harness = Harness(gateway, tmp_path, monkeypatch, pinned=pinned)
        await harness.start()
        try:
            status, writer = await harness.tunnel("coder-9470.sage.org.ai:443")
            assert status == b"HTTP/1.1 200 Connection Established"
            actual_host, port, kwargs, peer = harness.connections[0]
            assert (actual_host, port) == (host, 443)
            assert (
                kwargs["family"] == family  # Both pinning constraints are required.
                and kwargs["flags"] == socket.AI_NUMERICHOST
            )
            assert not peer.data  # No upstream proxy CONNECT and no credential bytes.
            writer.close()
            await writer.wait_closed()
        finally:
            await harness.close()

    asyncio.run(scenario())


def test_opencode_keeps_18080_and_original_pinned_connect(
    gateway,
    tmp_path,
    monkeypatch,
):
    async def scenario():
        harness = Harness(gateway, tmp_path, monkeypatch)
        await harness.start()
        try:
            status, writer = await harness.tunnel("opencode.ai:443")
            assert status == b"HTTP/1.1 200 Connection Established"
            host, port, _, peer = harness.connections[0]
            assert (host, port) == ("127.0.0.1", 18080)
            assert (
                bytes(peer.data)
                == b"CONNECT 93.184.216.34:443 HTTP/1.1\r\nHost: 93.184.216.34:443\r\n\r\n"
            )
            writer.close()
            await writer.wait_closed()
        finally:
            await harness.close()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "addresses",
    [
        ["127.0.0.1"],
        ["10.0.0.1"],
        ["169.254.169.254"],
        ["::1"],
        ["93.184.216.34", "192.168.1.1"],
        ["2606:4700:4700::1111", "::ffff:127.0.0.1"],
    ],
)
def test_real_pinned_resolver_rejects_private_and_mixed_answers(
    gateway,
    monkeypatch,
    addresses,
):
    async def scenario():
        async def resolve(*_, **__):
            return [
                (
                    socket.AF_INET6 if ":" in address else socket.AF_INET,
                    socket.SOCK_STREAM,
                    6,
                    "",
                    (address, 443),
                )
                for address in addresses
            ]

        monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolve)
        with pytest.raises(ValueError, match="destination_not_public"):
            await gateway.pinned_authority("coder-9470.sage.org.ai", 443)

    asyncio.run(scenario())


def test_two_tunnel_limit_bounded_429_and_cleanup(gateway, tmp_path, monkeypatch):
    async def scenario():
        harness = Harness(gateway, tmp_path, monkeypatch)
        await harness.start()
        writers = []
        try:
            for _ in range(2):
                status, writer = await harness.tunnel("coder-9470.sage.org.ai:443")
                assert status == b"HTTP/1.1 200 Connection Established"
                writers.append(writer)
            started = asyncio.get_running_loop().time()
            status, writer = await harness.tunnel("coder-9470.sage.org.ai:443")
            writers.append(writer)
            assert status == b"HTTP/1.1 429 Too Many Requests"
            assert asyncio.get_running_loop().time() - started < 0.8
            assert len(harness.connections) == 2
            assert harness.gateway.gennova_slots.locked()
            harness.releases[0].set()
            for _ in range(100):
                if (
                    harness.connections[0][3].closed  # Do not recycle a live peer.
                    and not harness.gateway.gennova_slots.locked()
                ):
                    break
                await asyncio.sleep(0.001)
            assert harness.connections[0][3].closed
            status, writer = await harness.tunnel("coder-9470.sage.org.ai:443")
            writers.append(writer)
            assert status == b"HTTP/1.1 200 Connection Established"
            assert len(harness.connections) == 3
        finally:
            for writer in writers:
                writer.close()
                await writer.wait_closed()
            await harness.close()
            assert all(connection[3].closed for connection in harness.connections)

    asyncio.run(scenario())


def test_cancelled_tunnel_releases_only_after_peer_close(
    gateway,
    tmp_path,
    monkeypatch,
):
    async def scenario():
        harness = Harness(gateway, tmp_path, monkeypatch)
        await harness.start()
        try:
            status, writer = await harness.tunnel("coder-9470.sage.org.ai:443")
            assert status == b"HTTP/1.1 200 Connection Established"
            tasks = list(harness.gateway.tasks)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            assert harness.connections[0][3].closed
            assert harness.gateway.gennova_slots._value == 2
            writer.close()
            await writer.wait_closed()
        finally:
            await harness.close()

    asyncio.run(scenario())


def test_cancellation_while_closing_does_not_release_live_slot(
    gateway,
    tmp_path,
    monkeypatch,
):
    async def scenario():
        harness = Harness(gateway, tmp_path, monkeypatch)
        entered, release = asyncio.Event(), asyncio.Event()
        original_close = gateway.close_writer

        async def delayed_close(writer):
            if isinstance(writer, PeerWriter):
                entered.set()
                await release.wait()
            await original_close(writer)

        monkeypatch.setattr(gateway, "close_writer", delayed_close)
        await harness.start()
        try:
            _, writer = await harness.tunnel("coder-9470.sage.org.ai:443")
            harness.releases[0].set()
            await entered.wait()
            task = next(iter(harness.gateway.tasks))
            task.cancel()
            await asyncio.sleep(0)
            assert harness.gateway.gennova_slots._value == 1
            assert not harness.connections[0][3].closed
            release.set()
            await asyncio.gather(task, return_exceptions=True)
            assert harness.connections[0][3].closed
            assert harness.gateway.gennova_slots._value == 2
            writer.close()
            await writer.wait_closed()
        finally:
            release.set()
            await harness.close()

    asyncio.run(scenario())


class ClosingProofWriter(PeerWriter):
    """Requesting close or abort is deliberately distinct from connection_lost."""

    def __init__(self, *, fault="timeout", abort="delayed"):
        super().__init__()
        self.fault, self.abort_mode = fault, abort
        self.close_requested, self.abort_requested = asyncio.Event(), asyncio.Event()
        self.physically_closed = asyncio.Event()
        self.abort_count = 0
        self.transport = None if abort == "unavailable" else self

    def close(self):
        self.close_requested.set()
        if self.fault == "close_error":
            raise OSError("synthetic close failure")

    async def wait_closed(self):
        if self.fault == "wait_error" and not self.abort_requested.is_set():
            raise OSError("synthetic wait failure")
        if self.fault == "abort_wait_error" and self.abort_requested.is_set():
            raise OSError("synthetic abort wait failure")
        await self.physically_closed.wait()
        self.closed = True

    def abort(self):
        self.abort_count += 1
        self.abort_requested.set()
        if self.abort_mode == "raises":
            raise OSError("synthetic abort failure")


async def closing_gateway(gateway, tmp_path, monkeypatch, destination, *, client=None):
    service = gateway.Gateway(
        tmp_path / "close-proof.sock",
        allow=gateway.phase2d_allow(gateway.DEFAULT_ALLOW, gennova9470=True),
        gennova9470=True,
    )

    async def pin(*_):
        return "93.184.216.34:443"

    async def connect(*_, **__):
        return asyncio.StreamReader(), destination

    async def relay(*_):
        return

    monkeypatch.setattr(gateway, "pinned_authority", pin)
    monkeypatch.setattr(gateway.asyncio, "open_connection", connect)
    monkeypatch.setattr(gateway, "relay", relay)
    reader = asyncio.StreamReader()
    request = b"CONNECT coder-9470.sage.org.ai:443 HTTP/1.1\r\n"
    reader.feed_data(request + b"Host: coder-9470.sage.org.ai:443\r\n\r\n")
    reader.feed_eof()
    writer = client if client is not None else PeerWriter()
    task = asyncio.create_task(service.handle(reader, writer))
    return service, task, writer


@pytest.mark.parametrize("abort", ["unavailable", "stuck", "raises"])
def test_close_timeout_without_confirmation_keeps_tunnel_slot(
    gateway, tmp_path, monkeypatch, abort
):
    async def scenario():
        destination = ClosingProofWriter(abort=abort)
        service, task, client = await closing_gateway(
            gateway,
            tmp_path,
            monkeypatch,
            destination,
        )
        try:
            await asyncio.wait_for(destination.close_requested.wait(), 0.5)
            await asyncio.sleep(1.1)
            assert not destination.physically_closed.is_set()
            assert service.gennova_slots._value == 1
            await asyncio.wait_for(task, 2)
            assert service.gennova_slots._value == 1
            assert client.closed and not destination.closed
            assert destination.abort_count == (0 if abort == "unavailable" else 1)
        finally:
            destination.physically_closed.set()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())


@pytest.mark.parametrize("fault", ["timeout", "close_error", "wait_error"])
def test_abort_returns_tunnel_slot_only_after_closed_confirmation(
    gateway, tmp_path, monkeypatch, fault
):
    async def scenario():
        destination = ClosingProofWriter(fault=fault)
        service, task, client = await closing_gateway(
            gateway,
            tmp_path,
            monkeypatch,
            destination,
        )
        try:
            await asyncio.wait_for(destination.abort_requested.wait(), 1.5)
            assert destination.close_requested.is_set() and destination.abort_count == 1
            assert not destination.closed and not destination.physically_closed.is_set()
            assert service.gennova_slots._value == 1 and not task.done()
            destination.physically_closed.set()
            await asyncio.wait_for(task, 0.5)
            assert destination.closed and client.closed
            assert service.gennova_slots._value == 2
        finally:
            destination.physically_closed.set()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())


def test_abort_wait_exception_does_not_prove_closed(gateway, tmp_path, monkeypatch):
    async def scenario():
        destination = ClosingProofWriter(fault="abort_wait_error")
        service, task, client = await closing_gateway(
            gateway,
            tmp_path,
            monkeypatch,
            destination,
        )
        await asyncio.wait_for(task, 2)
        assert destination.abort_count == 1 and not destination.closed
        assert client.closed and service.gennova_slots._value == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel_stage", ["normal_close", "abort_wait"])
def test_cancelled_close_and_abort_wait_still_require_closed_proof(
    gateway, tmp_path, monkeypatch, cancel_stage
):
    async def scenario():
        destination = ClosingProofWriter()
        service, task, client = await closing_gateway(
            gateway,
            tmp_path,
            monkeypatch,
            destination,
        )
        try:
            stage = (
                destination.close_requested
                if cancel_stage == "normal_close"
                else destination.abort_requested
            )
            await asyncio.wait_for(stage.wait(), 1.5)
            task.cancel()
            await asyncio.wait_for(destination.abort_requested.wait(), 1.5)
            await asyncio.sleep(0)
            assert service.gennova_slots._value == 1
            assert not destination.closed and not task.done()
            destination.physically_closed.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert destination.closed and client.closed
            assert service.gennova_slots._value == 2
        finally:
            destination.physically_closed.set()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())


def test_unconfirmed_client_close_also_retains_tunnel_slot(
    gateway,
    tmp_path,
    monkeypatch,
):
    async def scenario():
        destination, client = PeerWriter(), ClosingProofWriter(abort="unavailable")
        service, task, _ = await closing_gateway(
            gateway, tmp_path, monkeypatch, destination, client=client
        )
        await asyncio.wait_for(task, 2)
        assert destination.closed and not client.closed
        assert service.gennova_slots._value == 1

    asyncio.run(scenario())


class ProtocolCloseTransport(asyncio.Transport):
    """Only the transport is synthetic; StreamWriter and its protocol are real."""

    def __init__(self, protocol, *, abort_closes):
        super().__init__()
        self.protocol, self.abort_closes = protocol, abort_closes
        self.close_requested, self.abort_requested = asyncio.Event(), asyncio.Event()
        self.aborts = 0

    def close(self):
        self.close_requested.set()

    def is_closing(self):
        return self.close_requested.is_set()

    def abort(self):
        self.aborts += 1
        self.abort_requested.set()
        if self.abort_closes:
            self.protocol.connection_lost(None)


@pytest.mark.parametrize("abort_closes", [True, False])
@pytest.mark.parametrize("external_cancel", [False, True])
def test_real_streamwriter_timeout_preserves_shared_close_future(
    gateway, abort_closes, external_cancel
):
    async def scenario():
        loop = asyncio.get_running_loop()
        errors = []
        loop.set_exception_handler(lambda _loop, context: errors.append(context))
        protocol = asyncio.StreamReaderProtocol(asyncio.StreamReader())
        transport = ProtocolCloseTransport(protocol, abort_closes=abort_closes)
        destination = asyncio.StreamWriter(transport, protocol, None, loop)
        client, slots = PeerWriter(), asyncio.Semaphore(2)
        await slots.acquire()
        task = asyncio.create_task(gateway.close_direct(destination, client, slots))
        try:
            await asyncio.wait_for(transport.close_requested.wait(), 0.5)
            if external_cancel:
                task.cancel()
            await asyncio.wait_for(transport.abort_requested.wait(), 1.5)
            assert client.closed  # Endpoint cleanup is independent of destination.
            result = (await asyncio.gather(task, return_exceptions=True))[0]
            assert isinstance(result, asyncio.CancelledError) is external_cancel
            assert task.cancelling() == int(external_cancel)
            assert not protocol._closed.cancelled()
            assert protocol._closed.done() is abort_closes
            assert transport.aborts == 1 and destination.is_closing()
            assert slots._value == (2 if abort_closes else 1)
            if abort_closes:
                await destination.wait_closed()  # Repeated real wait remains usable.
        finally:
            if not protocol._closed.done():
                protocol.connection_lost(None)
            await asyncio.gather(task, return_exceptions=True)
            await asyncio.sleep(0)
        assert not errors  # No unconsumed waiter failure after either timeout.

    asyncio.run(scenario())


def test_pre_cancelled_protocol_signal_is_not_external_cleanup_cancellation(gateway):
    async def scenario():
        loop = asyncio.get_running_loop()
        protocol = asyncio.StreamReaderProtocol(asyncio.StreamReader())
        transport = ProtocolCloseTransport(protocol, abort_closes=True)
        destination = asyncio.StreamWriter(transport, protocol, None, loop)
        protocol._closed.cancel()
        client, slots = PeerWriter(), asyncio.Semaphore(2)
        await slots.acquire()
        task = asyncio.create_task(gateway.close_direct(destination, client, slots))
        await task
        assert not task.cancelling() and not task.cancelled()
        assert client.closed and transport.aborts == 1
        assert slots._value == 1  # A cancelled shared Future is never close proof.

    asyncio.run(scenario())


# Read-only host baseline, SHA-256 verified above; never executed before patching.
ORIGINAL_SOURCE = r'''"""Bounded, allowlisted CONNECT gateway. Never log headers or relayed bytes."""
import argparse
import asyncio
import contextlib
import ipaddress
import os
import re
import signal
import socket
import stat
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

HEADER_LIMIT = 4096
HEADER_TIMEOUT = 5
CONNECT_TIMEOUT = 5
IDLE_TIMEOUT = 120
SHUTDOWN_TIMEOUT = 5
DEFAULT_ALLOW = 'github.com:443,api.github.com:443'


def phase2d_allow(base, answer_llm=False, decisionrag=False):
    # Reject widening --allow itself; each optional destination has an explicit flag.
    if frozenset(base.split(',')) != frozenset(DEFAULT_ALLOW.split(',')):
        raise ValueError('base_allowlist')
    allowed = set(DEFAULT_ALLOW.split(','))
    if answer_llm or decisionrag:
        allowed.add('opencode.ai:443')
    return ','.join(sorted(allowed))


def authority(value):
    match = re.fullmatch(r'([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):([1-9][0-9]{0,4})', value)
    if not match:
        raise ValueError('authority')
    host, port = match[1].lower(), int(match[2])
    if port > 65535 or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', p) for p in host.split('.')):
        raise ValueError('authority')
    try:
        ipaddress.ip_address(host)
    except ValueError:
        if '.' in host and not host.rsplit('.', 1)[-1].isdigit():
            return host, port
    raise ValueError('authority')


async def pinned_authority(host, port):
    # Resolve once on the host side, before contacting the upstream proxy.
    # Reject mixed public/private answers too; pass only the validated numeric
    # authority upstream so a second DNS lookup cannot rebind the destination.
    records = await asyncio.wait_for(
        asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM),
        CONNECT_TIMEOUT,
    )
    addresses = []
    for family, _, _, _, address in records:
        if family not in (socket.AF_INET, socket.AF_INET6):
            raise ValueError('destination_family')
        ip = ipaddress.ip_address(address[0])
        mapped = getattr(ip, 'ipv4_mapped', None)
        if not ip.is_global or ip.is_multicast or (mapped and not mapped.is_global):
            raise ValueError('destination_not_public')
        addresses.append(ip)
    if not addresses:
        raise ValueError('destination_empty')
    ip = addresses[0]
    return f'[{ip}]:{port}' if ip.version == 6 else f'{ip}:{port}'


def loopback(value):
    match = re.fullmatch(r'127\.0\.0\.1:([1-9][0-9]{0,4})', value)
    if not match or int(match[1]) > 65535:
        raise ValueError('loopback_required')
    return '127.0.0.1', int(match[1])


async def headers(reader):
    data = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), HEADER_TIMEOUT)
    if len(data) > HEADER_LIMIT:
        raise ValueError('headers_too_large')
    lines = data[:-4].split(b'\r\n')
    for line in lines[1:]:
        if not re.fullmatch(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+:[\t\x20-\x7e]*", line):
            raise ValueError('header_invalid')
    return lines[0]


async def close_writer(writer):
    if writer is not None:
        writer.close()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(writer.wait_closed(), 1)


async def relay(left_r, left_w, right_r, right_w, idle_timeout=IDLE_TIMEOUT):
    """Shared inactivity deadline, bounded buffers, and TCP half-close support."""
    loop = asyncio.get_running_loop()
    activity = loop.time()

    async def copy(reader, writer):
        nonlocal activity
        while data := await reader.read(65536):
            activity = loop.time()
            writer.write(data)
            await asyncio.wait_for(writer.drain(), idle_timeout)
            activity = loop.time()
        if writer.can_write_eof():
            writer.write_eof()
            await asyncio.wait_for(writer.drain(), idle_timeout)

    tasks = [asyncio.create_task(copy(left_r, right_w)), asyncio.create_task(copy(right_r, left_w))]
    try:
        while tasks:
            remaining = idle_timeout - (loop.time() - activity)
            if remaining <= 0:
                raise TimeoutError('idle')
            done, _ = await asyncio.wait(tasks, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
                tasks.remove(task)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


class Connections:
    def __init__(self, max_connections=32):
        if type(max_connections) is not int or not 1 <= max_connections <= 1024:
            raise ValueError('connections')
        self.maximum = max_connections
        self.tasks = set()
        self.server = None

    def accept(self, reader, writer):
        if len(self.tasks) >= self.maximum:
            writer.close()
            return
        task = asyncio.create_task(self.handle(reader, writer))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def shutdown(self):
        if self.server:
            self.server.close()
        pending = list(self.tasks)
        if pending:
            _, pending = await asyncio.wait(pending, timeout=SHUTDOWN_TIMEOUT)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
        if self.server:
            await asyncio.wait_for(self.server.wait_closed(), 2)


class Gateway(Connections):
    def __init__(self, socket_path, upstream=('127.0.0.1', 18080), allow=DEFAULT_ALLOW, mode=0o660, max_connections=32):
        super().__init__(max_connections)
        self.path = Path(socket_path)
        self.upstream = loopback(f'{upstream[0]}:{upstream[1]}')
        self.allow = frozenset(authority(item) for item in allow.split(','))
        if not self.allow or mode != 0o660:
            raise ValueError('configuration')
        self.mode = mode
        self.inode = None

    async def start(self):
        if not self.path.is_absolute() or '..' in self.path.parts or any(p.is_symlink() for p in self.path.parents):
            raise ValueError('socket_path')
        if os.path.lexists(self.path):
            info = self.path.lstat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.geteuid():
                raise ValueError('socket_not_owned')
            probe = socket.socket(socket.AF_UNIX)
            try:
                probe.settimeout(0.2)
                result = probe.connect_ex(str(self.path))
            finally:
                probe.close()
            import errno
            if result != errno.ECONNREFUSED:
                raise ValueError('socket_in_use')
            if self.path.lstat().st_ino != info.st_ino:
                raise ValueError('socket_changed')
            self.path.unlink()
        # start_unix_server's implicit unlink is avoided by binding ourselves.
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.bind(str(self.path))
            self.inode = self.path.lstat().st_ino
            os.chmod(self.path, self.mode)
            sock.setblocking(False)
            sock.listen(self.maximum)
            self.server = await asyncio.start_unix_server(self.accept, sock=sock, limit=HEADER_LIMIT)
        except BaseException:
            sock.close()
            raise
        return self.server

    async def shutdown(self):
        await super().shutdown()
        if self.inode is not None:
            with contextlib.suppress(FileNotFoundError):
                info = self.path.lstat()
                if stat.S_ISSOCK(info.st_mode) and info.st_ino == self.inode:
                    self.path.unlink()

    async def handle(self, reader, writer):
        upstream_w = None
        status, target, allowed, established = 400, '-', False, False
        async def respond(code):
            nonlocal status
            status = code
            reason = {200: 'Connection Established', 400: 'Bad Request', 403: 'Forbidden', 405: 'Method Not Allowed', 502: 'Bad Gateway'}[code]
            extra = '' if code == 200 else 'Connection: close\r\nContent-Length: 0\r\n'
            writer.write(f'HTTP/1.1 {code} {reason}\r\n{extra}\r\n'.encode())
            await asyncio.wait_for(writer.drain(), HEADER_TIMEOUT)
        try:
            line = await headers(reader)
            if line.split(b' ', 1)[0] != b'CONNECT':
                await respond(405)
                return
            match = re.fullmatch(rb'CONNECT ([!-~]+) HTTP/1\.[01]', line)
            try:
                host, port = authority(match[1].decode('ascii')) if match else (None, None)
                if (host, port) not in self.allow:
                    raise ValueError('denied')
            except ValueError:
                await respond(403)
                return
            allowed, target = True, f'{host}:{port}'
            status = 502
            pinned = await pinned_authority(host, port)
            upstream_r, upstream_w = await asyncio.wait_for(asyncio.open_connection(*self.upstream, limit=HEADER_LIMIT), CONNECT_TIMEOUT)
            upstream_w.write(f'CONNECT {pinned} HTTP/1.1\r\nHost: {pinned}\r\n\r\n'.encode())
            await asyncio.wait_for(upstream_w.drain(), HEADER_TIMEOUT)
            response = await headers(upstream_r)
            if not re.fullmatch(rb'HTTP/1\.[01] 2[0-9]{2}(?: [\x20-\x7e]*)?', response):
                await respond(502)
                return
            await respond(200)
            established = True
            await relay(reader, writer, upstream_r, upstream_w)
        except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            if not established:
                with contextlib.suppress(Exception):
                    await respond(502 if allowed else 400)
        except asyncio.CancelledError:
            raise
        except Exception:
            # No unhandled asyncio task traceback may contain peer input.
            pass
        finally:
            print(f'{"allowed" if allowed else "denied"} target={target} status={status}', flush=True)
            await close_writer(upstream_w)
            await close_writer(writer)


async def serve(service):
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda *_: print('egress error=runtime', file=sys.stderr))
    stop = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    try:
        await service.start()
        await stop.wait()
    finally:
        await service.shutdown()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.remove_signal_handler(sig)


def main(argv=None):
    from run_workbench_tunnel import SafeParser
    try:
        parser = SafeParser(description=__doc__)
        parser.add_argument('--socket', default='/root/workbench/run/egress/github-oauth.sock')
        parser.add_argument('--upstream', default='127.0.0.1:18080')
        parser.add_argument('--allow', default=DEFAULT_ALLOW)
        parser.add_argument('--enable-answer-llm-egress', action='store_true')
        parser.add_argument('--enable-decisionrag-egress', action='store_true')
        parser.add_argument('--mode', type=lambda v: int(v, 8), default=0o660)
        parser.add_argument('--max-connections', type=int, default=32)
        args = parser.parse_args(argv)
        os.umask(0o077)
        asyncio.run(serve(Gateway(args.socket, loopback(args.upstream), phase2d_allow(args.allow, args.enable_answer_llm_egress, args.enable_decisionrag_egress), args.mode, args.max_connections)))
        return 0
    except Exception:
        print('egress-gateway refused: error=runtime', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
'''
