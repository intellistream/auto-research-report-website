"""Website-owned private socket lifecycle. No producer or engine imports."""

import base64
import secrets
import socket
import threading
from dataclasses import dataclass
from pathlib import Path

from .private_approval import Policy, digest
from .private_control import PrivateControl
from .private_wire import Duplex, endpoint, peer, receive, require, send
from .private_witness import PrivateWitness


@dataclass(frozen=True)
class PrivateResearchConfig:
    enabled: bool = False
    path: Path = Path("/root/workbench/run/private-channel/materials.sock")
    server_uid: int = 991
    server_gid: int = 988
    socket_gid: int = 989
    version: str = "private-v1"
    max_cost_nusd: int = 1_000_000_000
    ttl_seconds: int = 300

    @classmethod
    def from_env(cls, env):
        flag = env.get("WORKBENCH_PRIVATE_RESEARCH_ENABLED", "0")
        require(flag in {"0", "1"})
        return cls(
            enabled=flag == "1",
            path=Path(env.get("WORKBENCH_PRIVATE_CHANNEL_PATH", str(cls.path))),
            server_uid=int(env.get("WORKBENCH_PRIVATE_ENGINE_UID", "991")),
            server_gid=int(env.get("WORKBENCH_PRIVATE_ENGINE_GID", "988")),
        )

    def policy(self):
        require(
            type(self.enabled) is bool
            and 0 < self.max_cost_nusd <= 10**15
            and 0 < self.ttl_seconds <= 900
        )
        return Policy(
            self.version,
            "opencode-go",
            "deepseek-v4.1-flash",
            128000,
            self.max_cost_nusd,
            self.ttl_seconds,
        )


class PrivateDispatch:
    def __init__(self, service, settings):
        self.service, self.settings = service, settings
        self.lock = threading.Lock()
        self.active = {}

    def connect(self, run=None, attempt=None, kind="probe", link=None):
        cfg = self.settings
        require(cfg.enabled)
        endpoint(cfg.path, cfg.server_uid, cfg.socket_gid)
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(120)
        try:
            sock.connect(str(cfg.path))
            peer(sock, cfg.server_uid, cfg.server_gid)
            hello = receive(sock)
            require(
                type(hello) is dict
                and set(hello) == {"version", "challenge"}
                and hello["version"] == 1
            )
            require(type(hello["challenge"]) is str and len(hello["challenge"]) == 64)
            send(
                sock,
                dict(
                    version=1,
                    challenge=hello["challenge"],
                    run=run,
                    attempt=attempt,
                    channel=kind,
                    link=link,
                ),
            )
            require(receive(sock) == {"ready": True})
            return sock, hello["challenge"]
        except Exception:
            sock.close()
            raise

    def available(self):
        if not self.settings.enabled:
            return False
        try:
            sock, _ = self.connect()
            sock.close()
            return True
        except Exception:
            return False

    def start(self, actor, card, reservation):
        identity = (actor[0], reservation.attempt.run_id)
        with self.lock:
            require(identity not in self.active)
            run = _Run(self, actor, card, reservation)
            self.active[identity] = run
        run.thread.start()

    def close(self):
        with self.lock:
            runs = list(self.active.values())
        for run in runs:
            run.close()
        for run in runs:
            run.thread.join(3)


class _Run:
    def __init__(self, dispatch, actor, card, reservation):
        self.dispatch, self.actor, self.card, self.reservation = dispatch, actor, card, reservation
        self.service = dispatch.service
        self.sockets = []
        self.finished = threading.Event()
        self.thread = threading.Thread(
            target=self.run, daemon=True, name="private-research-dispatch"
        )
        self.binding = None

    def close(self):
        for sock in self.sockets:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            sock.close()

    def run(self):
        ref = self.reservation.attempt
        self.witness = PrivateWitness(
            self.service.store, self.actor, self.card, ref, self.reservation.input_digest
        )
        self.control = PrivateControl(
            self.service.approval,
            reconcile=lambda actual: self.index(actual),
            attest=self.witness.proof,
            budget_witness=self.witness.lookup,
            witness_commit=self.witness.atomic,
        )
        try:
            link = secrets.token_hex(32)
            facts_socket, nonce = self.dispatch.connect(ref.run_id, ref.attempt_id, "facts", link)
            self.sockets.append(facts_socket)
            facts = Duplex(facts_socket, nonce, ref.run_id, ref.attempt_id, handler=self.observe)
            control_socket, nonce = self.dispatch.connect(
                ref.run_id, ref.attempt_id, "control", link
            )
            self.sockets.append(control_socket)
            self.channel = Duplex(
                control_socket, nonce, ref.run_id, ref.attempt_id, handler=self.handle
            )

            def consume():
                try:
                    while not self.finished.is_set():
                        facts.dispatch(*facts.read())
                except Exception:
                    self.close()

            observer = threading.Thread(target=consume, daemon=True, name="private-host-facts")
            observer.start()
            while not self.finished.is_set():
                self.channel.dispatch(*self.channel.read())
        except Exception:
            # Connection loss is unknown, never a refund or a new dispatch.
            pass
        finally:
            self.finished.set()
            self.close()
            if self.binding is not None:
                self.control.disconnect(self.binding)
            with self.dispatch.lock:
                self.dispatch.active.pop((self.actor[0], ref.run_id), None)

    def index(self, ref):
        require(ref == self.reservation.attempt)
        return self.channel.call("index")

    def observe(self, method, value):
        require(method == "observe" and self.binding is not None)
        if value.get("phase") in {"reserve", "transmit"}:
            require(self.dispatch.settings.enabled)
            self.service.current(self.actor, self.card)
        return self.witness.observe(value, self.control, self.binding)

    def handle(self, method, value):
        if method == "claim":
            require(value is None and self.binding is None and self.dispatch.settings.enabled)
            self.service.current(self.actor, self.card)
            self.binding, data = self.control.claim(self.actor, self.card)
            binding = dict(
                run_id=data["run_id"],
                attempt_id=data["attempt_id"],
                authorization=digest([self.actor[0], self.card.call_id]),
                confirmation_hash=data["confirmation_hash"],
                manifest_id=self.card.manifest_id,
                revision=self.card.revision,
                manifest_digest=self.card.manifest_digest,
                input_digest=data["input_digest"],
                expires_at=data["expires_at"],
                policy=data["policy"],
                slots=1,
                purpose=self.card.purpose,
            )
            return dict(
                binding=binding, query=data["query"], days=data["days"], snapshot=data["snapshot"]
            )
        require(self.binding is not None)
        if method == "check":
            require(value is None and self.dispatch.settings.enabled)
            self.service.current(self.actor, self.card)
            return self.control.check(self.binding)
        if method == "admit":
            require(type(value) is dict and set(value) == {"identity", "request"})
            self.service.current(self.actor, self.card)
            return self.control.admit(self.binding, value["identity"], value["request"])
        if method in {"budget_reserve", "budget_sent", "budget_settle"}:
            require(
                type(value) is dict
                and "identity" in value
                and set(value) <= {"identity", "tokens", "cost_nusd", "not_sent"}
            )
            getattr(self.control, method.removeprefix("budget_"))(self.binding, value["identity"])
            return True
        if method == "seal":
            require(type(value) is dict and set(value) == {"raw"})
            raw = base64.b64decode(value["raw"], validate=True)
            require(0 < len(raw) <= 8 * 1024 * 1024)
            self.witness.raw = raw
            proof = self.witness.proof(self.reservation.attempt)
            self.control.seal(self.binding, raw, proof)
            self.witness.raw = None
            return True
        if method == "done":
            require(value is None)
            self.finished.set()
            return True
        raise ValueError("Unknown private control operation")
