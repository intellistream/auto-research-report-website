"""Restricted AF_UNIX private execution, owned by the existing engine lifespan."""

import base64
import errno
import json
import os
import secrets
import socket
import stat
import threading
from dataclasses import dataclass, replace
from pathlib import Path
from time import monotonic

import httpx

from .private_boundary import HostBoundary, WitnessTransport
from .private_budget import prevent_start, reconcile
from .private_runner import Binding, Claim, Policy, PrivateRunner
from .private_wire import ChannelUnavailable, Duplex, pathname, peer, receive, require, send
from .research_policy import ResearchExecutionConfig

ENV_KEYS = frozenset(
    {
        "ENGINE_PRIVATE_CHANNEL_ENABLED",
        "ENGINE_PRIVATE_CHANNEL_PATH",
        "ENGINE_PRIVATE_CLIENT_UID",
        "ENGINE_PRIVATE_CLIENT_GID",
    }
)


@dataclass(frozen=True)
class ChannelConfig:
    enabled: bool = False
    path: Path = Path("/root/workbench/run/private-channel/materials.sock")
    client_uid: int = 992
    client_gid: int = 989
    directory_uid: int = 991
    directory_gid: int = 989
    directory_mode: int = 0o2750
    concurrency: int = 2
    timeout: float = 120

    @classmethod
    def from_env(cls, env=None):
        env = os.environ if env is None else env
        flag = env.get("ENGINE_PRIVATE_CHANNEL_ENABLED", "0")
        require(flag in {"0", "1"})
        return cls(
            enabled=flag == "1",
            path=Path(env.get("ENGINE_PRIVATE_CHANNEL_PATH", str(cls.path))),
            client_uid=int(env.get("ENGINE_PRIVATE_CLIENT_UID", "992")),
            client_gid=int(env.get("ENGINE_PRIVATE_CLIENT_GID", "989")),
        )

    def validate(self):
        require(
            type(self.enabled) is bool and 1 <= self.concurrency <= 4 and 0 < self.timeout <= 300
        )
        require(
            all(
                type(v) is int and v >= 0
                for v in (self.client_uid, self.client_gid, self.directory_uid, self.directory_gid)
            )
        )
        path = pathname(self.path)
        parent = path.parent.lstat()
        require(
            stat.S_ISDIR(parent.st_mode) and stat.S_IMODE(parent.st_mode) == self.directory_mode
        )
        require((parent.st_uid, parent.st_gid) == (self.directory_uid, self.directory_gid))
        require(self.directory_uid == os.geteuid())
        if path.exists():
            info = path.lstat()
            require(
                stat.S_ISSOCK(info.st_mode)
                and info.st_uid == os.geteuid()
                and stat.S_IMODE(info.st_mode) == 0o660
            )
        return path


class _Callback(httpx.BaseTransport):
    def __init__(self, channel):
        self.channel = channel

    def handle_request(self, request):
        action = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content)
        require(action in {"reserve", "sent", "settle"})
        require(set(body) <= {"identity", "tokens", "cost_nusd", "not_sent"})
        require(self.channel.call("budget_" + action, body) is True)
        return httpx.Response(200, json={})


class PrivateChannel:
    def __init__(self, store, config, *, token, limits, ports=None):
        self.store, self.config, self.token, self.limits, self.ports = (
            store,
            config,
            token,
            limits,
            ports,
        )
        self.stop = threading.Event()
        self.listener = self.thread = self.path = self.inode = None
        self.lock = threading.Lock()
        self.groups = {}
        self.sockets, self.threads = set(), set()
        self.capacity = threading.BoundedSemaphore(config.concurrency * 2)

    def start(self):
        self.path = self.config.validate()
        if self.path.exists():
            probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                probe.connect(str(self.path))
            except OSError as error:
                require(error.errno == errno.ECONNREFUSED)
                self.path.unlink()
            else:
                raise ChannelUnavailable()
            finally:
                probe.close()
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(str(self.path))
        os.chmod(self.path, 0o660)
        self.inode = self.path.lstat().st_ino
        require(self.path.lstat().st_gid == self.config.directory_gid)
        self.listener.listen(self.config.concurrency * 2)
        self.listener.settimeout(0.2)
        self.thread = threading.Thread(
            target=self._accept, name="private-local-listener", daemon=True
        )
        self.thread.start()

    def close(self):
        self.stop.set()
        if self.listener is not None:
            self.listener.close()
        with self.lock:
            for group in self.groups.values():
                group["closed"].set()
                group["ready"].set()
            for conn in self.sockets:
                try:
                    conn.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                conn.close()
        if self.thread is not None:
            self.thread.join(2)
        for thread in list(self.threads):
            thread.join(2)
        if self.path is not None and self.path.exists() and self.path.lstat().st_ino == self.inode:
            self.path.unlink()

    def _accept(self):
        while not self.stop.is_set():
            try:
                conn, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            if not self.capacity.acquire(blocking=False):
                conn.close()
                continue
            thread = threading.Thread(target=self._serve, args=(conn,), daemon=True)
            with self.lock:
                self.sockets.add(conn)
                self.threads.add(thread)
            thread.start()

    def _serve(self, conn):
        group = None
        try:
            conn.settimeout(self.config.timeout)
            peer(conn, self.config.client_uid, self.config.client_gid)
            challenge = secrets.token_hex(32)
            send(conn, {"version": 1, "challenge": challenge})
            hello = receive(conn)
            require(
                type(hello) is dict
                and set(hello) == {"version", "challenge", "run", "attempt", "channel", "link"}
            )
            require(
                type(hello["version"]) is int
                and hello["version"] == 1
                and hello["challenge"] == challenge
            )
            require(hello["channel"] in {"control", "facts", "probe", "no_start"})
            if hello["channel"] == "probe":
                require(hello["run"] is hello["attempt"] is hello["link"] is None)
                send(conn, {"ready": True})
                return
            require(type(hello["link"]) is str and len(hello["link"]) == 64)
            channel = Duplex(conn, challenge, hello["run"], hello["attempt"])
            if hello["channel"] == "no_start":
                with self.lock:
                    require(not any(k[:2] == (channel.run, channel.attempt) for k in self.groups))
                    prevent_start(self.store, channel.run, channel.attempt, hello["link"])
                send(conn, {"ready": True})
                return
            identity = (hello["run"], hello["attempt"], hello["link"])
            if hello["channel"] == "facts":
                with self.lock:
                    require(identity not in self.groups)
                    group = {
                        "facts": channel,
                        "ready": threading.Event(),
                        "closed": threading.Event(),
                        "created": monotonic(),
                    }
                    self.groups[identity] = group
                send(conn, {"ready": True})
                require(group["ready"].wait(10))
                group["closed"].wait(900)
            else:
                with self.lock:
                    group = self.groups.get(identity)
                    require(
                        group is not None
                        and not group["ready"].is_set()
                        and monotonic() - group["created"] < 10
                    )
                    group["ready"].set()
                send(conn, {"ready": True})
                self._run(channel, group["facts"])
        except Exception:
            # Class names, exceptions and frames may carry private bytes. No logs.
            pass
        finally:
            if group is not None:
                group["closed"].set()
                with self.lock:
                    for identity, current in list(self.groups.items()):
                        if current is group:
                            self.groups.pop(identity, None)
            conn.close()
            self.capacity.release()
            with self.lock:
                self.sockets.discard(conn)
                self.threads.discard(threading.current_thread())

    def _run(self, channel, facts):
        require(self.config.enabled and not self.stop.is_set())
        body = channel.call("claim")
        require(type(body) is dict and set(body) == {"binding", "query", "days", "snapshot"})
        binding = dict(body["binding"])
        binding["policy"] = Policy(**binding["policy"])
        b = Binding(**binding)
        require((b.run_id, b.attempt_id) == (channel.run, channel.attempt))
        require(b.policy.provider == "opencode-go" and b.policy.model == "deepseek-v4.1-flash")
        claim = Claim(b, body["query"], body["days"], body["snapshot"])

        def handler(method, value):
            require(method == "index" and value is None)
            return reconcile(self.store, b.run_id, b.attempt_id)

        channel.handler = handler
        if self.ports is None:
            from sage_vllm_daily.config import ModelConfig

            config = ModelConfig.for_report("opencode-go")
            provider = httpx.HTTPTransport(proxy=config.proxy, trust_env=False, retries=0)
            retrieval = httpx.HTTPTransport(proxy=config.proxy, trust_env=False, retries=0)
        else:
            provider, retrieval = self.ports()
        key = os.environ.get("OPENCODE_GO_API_KEY", "")
        require(key and type(self.limits) is ResearchExecutionConfig)
        boundary = HostBoundary(provider, facts, key=key)

        class Control:
            def claim(self):
                return claim

            def check(self, actual):
                require(actual == b and not self_outer.stop.is_set() and self_outer.config.enabled)
                return channel.call("check")

            def admit(self, actual, identity, request_digest):
                require(actual == b)
                return channel.call("admit", {"identity": identity, "request": request_digest})

            def seal(self, actual, raw, proof):
                require(actual == b)
                boundary.finish(raw)
                return channel.call("seal", {"raw": base64.b64encode(raw).decode("ascii")})

        self_outer = self
        runner = PrivateRunner(
            self.store,
            b.policy,
            Control(),
            provider=WitnessTransport(boundary),
            retrieval=retrieval,
            callback=_Callback(channel),
            api_key=key,
            token=self.token,
            limits=replace(self.limits, stage_policy=False),
            boundary=boundary,
        )
        try:
            runner.run()
            channel.call("done")
        finally:
            provider.close()
            retrieval.close()
            retrieval.close()
