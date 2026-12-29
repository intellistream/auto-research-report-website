"""Three isolated local processes; only production channel and site dispatch cross the socket."""

import base64
import contextlib
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

from research_workbench.auth.security import csrf_token


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Processes:
    def __init__(self, e, root, *, defer=False):
        self.e, self.root, self.procs, self.logs = e, root, {}, []
        self.defer = defer
        self.repo = Path(__file__).resolve().parents[2]
        self.engine_python = os.environ["RESEARCH_ENGINE_PYTHON"]
        self.directory = Path(
            tempfile.mkdtemp(
                prefix="pm-", dir="/private/tmp" if sys.platform == "darwin" else "/tmp"
            )
        )
        self.directory.chmod(0o700)
        os.chown(self.directory, -1, os.getegid())
        self.socket = self.directory / "m.sock"
        self.journal = root / "provider-wire.jsonl"
        self.invalid = root / "provider-invalid"
        self.provider_port, self.engine_port, self.site_port = port(), port(), port()
        try:
            self.start_provider()
            self.start_engine()
            self.start_site()
        except BaseException:
            self.close()
            raise

    def spawn(self, name, command):
        log = (self.root / (name + ".log")).open("ab")
        self.logs.append(log)
        self.procs[name] = subprocess.Popen(
            command,
            cwd=self.repo,
            stdout=log,
            stderr=subprocess.STDOUT,
            env={k: v for k, v in os.environ.items() if k in {"PATH", "HOME", "LANG", "LC_ALL"}},
            start_new_session=True,
        )

    def wait(self, name, number, path="/healthz"):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            assert self.procs[name].poll() is None, (self.root / (name + ".log")).read_text()[
                -4000:
            ]
            try:
                with httpx.Client(trust_env=False, timeout=0.2) as http:
                    if http.get(f"http://127.0.0.1:{number}" + path).status_code == 200:
                        return
            except httpx.HTTPError:
                pass
            time.sleep(0.05)
        raise AssertionError("controlled process readiness expired: " + name)

    def start_provider(self):
        self.spawn(
            "provider",
            [
                self.engine_python,
                "-B",
                str(self.repo / "engine/tests/serve_private_provider_acceptance.py"),
                "--port",
                str(self.provider_port),
                "--journal",
                str(self.journal),
                "--invalid",
                str(self.invalid),
            ],
        )
        deadline = time.monotonic() + 10
        while not self.journal.exists():
            assert time.monotonic() < deadline and self.procs["provider"].poll() is None
            time.sleep(0.05)

    def start_engine(self):
        self.spawn(
            "engine",
            [
                self.engine_python,
                "-B",
                str(self.repo / "engine/tests/serve_private_channel_acceptance.py"),
                "--root",
                str(self.root / "engine-state"),
                "--socket",
                str(self.socket),
                "--provider",
                f"http://127.0.0.1:{self.provider_port}",
                "--port",
                str(self.engine_port),
                "--clock",
                str(self.e.now()),
            ],
        )
        self.wait("engine", self.engine_port)

    def start_site(self):
        self.spawn(
            "site",
            [
                sys.executable,
                "-B",
                str(self.repo / "server/tests/serve_private_site_acceptance.py"),
                "--root",
                str(self.e.root),
                "--socket",
                str(self.socket),
                "--port",
                str(self.site_port),
                "--clock",
                str(self.e.now()),
                *(["--defer"] if self.defer else []),
            ],
        )
        self.wait("site", self.site_port)

    def stop(self, name):
        process = self.procs.pop(name, None)
        if process is not None:
            process.terminate()
            try:
                process.wait(5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(5)

    def close(self):
        for name in list(self.procs):
            self.stop(name)
        for log in self.logs:
            log.close()
        with contextlib.suppress(FileNotFoundError):
            self.socket.unlink()
        self.directory.rmdir()

    def client(self, token):
        return httpx.Client(
            base_url=f"http://127.0.0.1:{self.site_port}",
            trust_env=False,
            timeout=10,
            headers={
                "Cookie": self.e.auth_config.cookie_prefix + "session=" + token,
                "Origin": "https://workbench.example.test",
                "X-CSRF-Token": csrf_token(token),
            },
        )

    def wires(self):
        return [
            dict(row, body=json.loads(base64.b64decode(row["raw"])))
            for line in self.journal.read_text().splitlines()
            if (row := json.loads(line))["method"] == "POST"
        ]


def wait_result(http, run, *, timeout=25):
    path = f"/api/agent/private-research/runs/{run['runId']}/attempts/{run['attemptId']}"
    deadline = time.monotonic() + timeout
    states = []
    while time.monotonic() < deadline:
        response = http.get(path)
        states.append((response.status_code, response.json()))
        if response.status_code == 200 and response.json()["status"] == "sealed":
            return response.json()
        time.sleep(0.05)
    raise AssertionError("private attempt did not seal: " + str(states[-3:]))
