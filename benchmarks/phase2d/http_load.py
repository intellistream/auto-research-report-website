"""Isolated mixed HTTP workload. The only supported target is our own loopback server.

PYTHONPATH=server/src python benchmarks/phase2d/http_load.py --users 1 4 8 16 32
Use --pause-ms 0 to locate saturation. Use --users N --seconds 28800 to soak.
Each stage is closed loop, one active request per user, including follow-up requests.
The client runs in a separate process. No live providers, persistent data or network
services are used. The output contains aggregate timings, never requests or IDs.
"""

from __future__ import annotations

import argparse
import asyncio
import gc
import json
import math
import multiprocessing
import random
import shutil
import sys
import tempfile
import threading
from collections import Counter, defaultdict
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from time import monotonic, process_time
from uuid import uuid4

import httpx
import uvicorn

from research_workbench.agent_storage.revocation_log import (
    replay_revocations,
    write_recovery_layout,
)
from research_workbench.agent_storage.writer_metrics import (
    get_writer_metrics_snapshot,
    reset_writer_metrics,
)
from research_workbench.auth.passwords import hash_password
from research_workbench.auth.security import csrf_token
from research_workbench.scheduling import MODES

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "server/tests"))
from benchmarks.phase2d.run import latency_summary, percentile, process_sample  # noqa: E402
from phase2c_http_fixture import offline_workbench  # noqa: E402


def seed(app, config, users, size):
    auth, research = app.state.workbench_auth.store, app.state.research_store
    kb, control = app.state.user_kb_store, app.state.control_store
    password = hash_password(str(uuid4()))
    identities = []
    for index in range(users):
        marker = f"owner-{index:04}"
        token = auth.register_local(marker, password, marker, config)
        uid = auth.local_credential(marker)[0]
        control.configure_agent_meta(
            uid,
            daily_turn_limit=10000,
            daily_token_limit=100_000_000,
            daily_cost_nusd_limit=1_000_000_000_000,
            execution_limit=4,
            stream_limit=4,
            burst_60s_limit=200,
        )
        projects = [
            research.create_study(
                uid, f"{marker} study {i}", idempotency_key=str(uuid4())
            )[0]["id"]
            for i in range(size)
        ]
        for i in range(size * 2):
            kb.create_session(
                uid, title=f"{marker} session {i}", study_id=projects[i % size]
            )
        sid = kb.create_session(uid, title=f"{marker} active")
        identities.append((uid, marker, config.cookie_prefix + "session", token, sid))
    return identities


def resources():
    return {
        **process_sample(),
        "threads": threading.active_count(),
        "disk_free_bytes": shutil.disk_usage(tempfile.gettempdir()).free,
    }


async def server(pipe, root, users, size, scheduling):
    async with offline_workbench(
        root, 4, accelerated=False, http_scheduling=scheduling
    ) as (
        app,
        listener,
        origin,
        auth_config,
        _,
    ):
        original = app.router.lifespan_context
        identities = []

        @asynccontextmanager
        async def seeded(application):
            async with original(application):
                identities.extend(seed(application, auth_config, users, size))
                # Exercise the enrolled authority even before the first delete.
                write_recovery_layout(
                    root, revocation_dir=app.state.control_store.revocation_dir
                )
                if not replay_revocations(root)["ready"]:
                    raise RuntimeError("offline authority is not ready")
                yield

        app.router.lifespan_context = seeded
        uv = uvicorn.Server(
            uvicorn.Config(app, log_level="error", access_log=False, lifespan="on")
        )
        task = asyncio.create_task(uv.serve(sockets=[listener]))
        while not uv.started:
            if task.done():
                await task
                raise RuntimeError("startup failed")
            await asyncio.sleep(0.01)
        lag = []

        async def monitor():
            while True:
                start = monotonic()
                await asyncio.sleep(0.01)
                lag.append(max(0, (monotonic() - start - 0.01) * 1000))

        poller = asyncio.create_task(monitor())
        try:
            pipe.send((origin, identities, resources()))
            while (command := await asyncio.to_thread(pipe.recv)) != "stop":
                if command == "measure":
                    reset_writer_metrics()
                    lag.clear()
                    cpu = process_time()
                    pipe.send(None)
                elif command == "sample":
                    pipe.send(
                        dict(
                            cpu=round(process_time() - cpu, 3),
                            lag=latency_summary(lag),
                            writers=get_writer_metrics_snapshot(),
                            **resources(),
                        )
                    )
                elif command == "idle":
                    gc.collect()
                    pipe.send(resources())
                else:
                    raise ValueError("invalid control command")
        finally:
            poller.cancel()
            await asyncio.gather(poller, return_exceptions=True)
            uv.should_exit = True
            await task


def run_server(pipe, root, users, size, scheduling):
    with pipe:
        asyncio.run(server(pipe, root, users, size, scheduling))
        # Include loop-owned executors and transports in the drain measurement.
        gc.collect()
        pipe.send(resources())


class Window:
    def __init__(self):
        self.latency = defaultdict(list)
        self.first_event = []
        self.errors = Counter()
        self.refused = Counter()

    async def request(self, client, label, url, *, method="GET", **kwargs):
        start = monotonic()
        try:
            if label == "stream":
                async with asyncio.timeout(60):
                    response = await self.read_stream(client, url, start)
            else:
                response = await client.request(method, url, **kwargs)
        except (httpx.HTTPError, TimeoutError) as error:
            self.errors[f"{label}/{type(error).__name__}"] += 1
            return None
        finally:
            self.latency[label].append((monotonic() - start) * 1000)
        if response.is_success:
            return response
        code = ""
        try:
            data = response.json()
            code = data.get("detail", data.get("error", {})).get("code", "")
        except (ValueError, AttributeError):
            pass
        name = f"{label}/{response.status_code}"
        if (
            isinstance(code, str)
            and code.replace("_", "").isalnum()
            and len(code) <= 48
        ):
            name += "/" + code
        if response.status_code in (429, 503) and "retry-after" in response.headers:
            self.refused[name] += 1
        else:
            self.errors[name] += 1
        return None

    async def read_stream(self, client, url, start):
        async with client.stream("GET", url) as response:
            if not response.is_success:
                await response.aread()
                return response
            frames = bytearray()
            seen = False
            async for chunk in response.aiter_bytes():
                frames.extend(chunk)
                if len(frames) > 8 * 1024 * 1024:
                    raise ValueError("unexpectedly large fixture stream")
                if not seen:
                    prefix = frames.replace(b"\r\n", b"\n")
                    if b"event: " in prefix.rpartition(b"\n\n")[0]:
                        self.first_event.append((monotonic() - start) * 1000)
                        seen = True
            # aiter_bytes has already decoded the body. Keep only the type
            # for the independent ordering and settlement check.
            return httpx.Response(
                response.status_code,
                headers={"Content-Type": response.headers.get("content-type", "")},
                content=bytes(frames),
            )

    def report(self, elapsed, sample):
        count = sum(map(len, self.latency.values()))
        latencies = {k: latency_summary(v) for k, v in sorted(self.latency.items())}
        read = [ms for k, v in self.latency.items() if k in LISTS for ms in v]
        return dict(
            seconds=round(elapsed, 2),
            requests=count,
            completed_per_second=round(
                (count - self.errors.total() - self.refused.total()) / elapsed, 2
            ),
            errors=self.errors,
            refused=self.refused,
            read_ms=dict(latency_summary(read), p75=percentile(read, 0.75)),
            first_event_ms=dict(
                latency_summary(self.first_event), count=len(self.first_event)
            ),
            routes={
                k: [len(self.latency[k]), round(v["p95"], 2), round(v["p99"], 2)]
                for k, v in latencies.items()
            },
            **sample,
        )


LISTS = {
    "auth",
    "workspace",
    "search",
    "projects",
    "sessions",
    "notes",
    "files",
    "conversations",
}


def histogram_summary(bins):
    """Nearest ranks across requests, not averages of per-window percentiles."""
    count = bins.total()
    result = {"count": count}
    cumulative = 0
    for ms, size in sorted(bins.items()):
        cumulative += size
        for rank in (50, 75, 95, 99):
            if cumulative * 100 >= rank * count:
                result.setdefault(f"p{rank}", ms)
    return result


class Stage:
    """Keep 1 ms buckets in the load generator, independent of soak duration."""

    def __init__(self):
        self.bins = defaultdict(Counter)
        self.errors = Counter()
        self.refused = Counter()

    def add(self, window):
        self.errors.update(window.errors)
        self.refused.update(window.refused)
        for label, values in window.latency.items():
            self.bins[label].update(math.ceil(ms) for ms in values)
        self.bins["first_event"].update(math.ceil(ms) for ms in window.first_event)

    def report(self, users):
        reads = Counter()
        for name in LISTS:
            reads.update(self.bins.get(name, {}))
        return dict(
            users=users,
            errors=self.errors,
            refused=self.refused,
            read_ms=histogram_summary(reads),
            routes_ms={k: histogram_summary(v) for k, v in self.bins.items()},
        )


@dataclass
class User:
    client: httpx.AsyncClient
    uid: str
    marker: str
    sid: str
    turns: int = 0
    iteration: int = 0


def stream_error(response, turn):
    """Check the complete journal, never emit model text, credentials or IDs."""
    previous = 0
    terminal = answer = False
    if not response.headers.get("content-type", "").startswith("text/event-stream"):
        return "format"
    try:
        for block in response.content.replace(b"\r\n", b"\n").split(b"\n\n"):
            if not block or block.startswith(b":"):
                continue
            frame = dict(line.split(b": ", 1) for line in block.split(b"\n"))
            event = frame[b"event"]
            data = json.loads(frame[b"data"])
            seq = data["seq"]
            if (
                terminal
                or data["turnId"] != turn
                or type(seq) is not int
                or seq != previous + 1
                or frame[b"id"] != f"{turn}:{seq}".encode()
            ):
                return "order"
            previous = seq
            if event == b"message.delta":
                answer = True
            if event == b"turn.completed":
                terminal = True
                if data["payload"]["status"] != "completed":
                    return "outcome"
                if data["payload"]["settlementState"] != "settled":
                    return "settlement"
    except (ValueError, TypeError, KeyError):
        return "format"
    if not terminal:
        return "terminal"
    if not answer:
        return "answer"
    return None


def endpoints(sid):
    history = "/api/agent/sessions/" + sid
    files = "/api/agent/local-files"
    read = [
        ("auth", "/api/session"),
        ("workspace", "/api/agent/workspace"),
        ("workspace", "/api/agent/workspace"),
        ("sessions", "/api/agent/sessions?limit=20"),
        ("projects", "/api/research/studies?offset=0&limit=20"),
        ("conversations", "/api/research/conversations?offset=0&limit=20"),
        ("notes", "/api/notes/v1/items?limit=50"),
        ("files", files + "?view=composer&sessionId=" + sid),
        ("history", history),
        ("usage", "/api/agent/usage"),
        ("public", "/"),
        ("auth", "/api/session"),
        ("history", history),
        ("workspace", "/api/agent/workspace"),
        ("projects", "/api/research/studies?offset=0&limit=20"),
    ]
    return history, files, read


async def exercise(window, user, stop, rng, args):
    client, uid, marker = user.client, user.uid, user.marker
    history, files, read = endpoints(user.sid)
    while monotonic() < stop:
        user.iteration += 1
        draw = rng.randrange(10000)
        if args.activity and draw < args.turns_per_10k:
            if args.turns_per_session and user.turns >= args.turns_per_session:
                title = f"{marker} active {user.iteration}"
                result = await window.request(
                    client,
                    "create",
                    "/api/agent/sessions",
                    method="POST",
                    json={"title": title},
                )
                if result is None:
                    await asyncio.sleep(args.pause_ms / 1000)
                    continue
                session = result.json()
                if session["title"] != title or session["sessionId"] == user.sid:
                    raise ValueError("wrong new session")
                user.sid = session["sessionId"]
                user.turns = 0
                history, files, read = endpoints(user.sid)
            result = await window.request(
                client,
                "reserve",
                history + "/turns",
                method="POST",
                json={"message": "Explain publication evidence"},
                headers={"Idempotency-Key": str(uuid4())},
            )
            if result is not None:
                turn = result.json()["turnId"]
                user.turns += 1
                result = await window.request(
                    client, "stream", "/api/agent/turns/" + turn + "/events"
                )
                if result is not None and (error := stream_error(result, turn)):
                    window.errors["stream/" + error] += 1
        elif args.activity and draw < args.turns_per_10k + args.uploads_per_10k:
            result = await window.request(
                client,
                "upload",
                files,
                method="POST",
                params={"sessionId": user.sid, "filename": "example.txt"},
                headers={"Idempotency-Key": str(uuid4()), "Content-Type": "text/plain"},
                content=(
                    marker
                    + " "
                    + str(uuid4())
                    + "\n"
                    + "Synthetic publication.\n" * 2048
                ).encode(),
            )
            if result is not None:
                await window.request(
                    client,
                    "delete",
                    files + "/" + result.json()["file"]["fileId"],
                    method="DELETE",
                )
        elif draw < 550:
            title = f"{marker} edit {user.iteration}"
            result = await window.request(
                client, "rename", history, method="PATCH", json={"title": title}
            )
            if result is not None and result.json()["title"] != title:
                raise ValueError("lost update")
        elif draw < 1250:
            result = await window.request(
                client,
                "search",
                "/api/agent/workspace",
                method="POST",
                json={"search": marker},
            )
            if result is not None and any(
                marker not in row["title"] for row in result.json()["sessions"]
            ):
                raise ValueError("cross-account search result")
        else:
            label, url = rng.choice(read)
            result = await window.request(client, label, url)
            if result is not None:
                if label == "auth" and result.json()["member"]["user_id"] != uid:
                    raise ValueError("cross-account session")
                if label == "history" and result.json()["sessionId"] != user.sid:
                    raise ValueError("cross-session history")
                if label in {"workspace", "sessions"} and any(
                    marker not in row["title"] for row in result.json()["sessions"]
                ):
                    raise ValueError("cross-account list")
                if label == "projects" and any(
                    marker not in row["name"] for row in result.json()["studies"]
                ):
                    raise ValueError("cross-account project")
        if args.pause_ms:
            await asyncio.sleep(rng.uniform(0.5, 1.5) * args.pause_ms / 1000)


async def load(pipe, args):
    origin, identities, initial = await asyncio.to_thread(pipe.recv)
    print(json.dumps(dict(initial=initial, parameters=vars(args))), flush=True)
    async with AsyncExitStack() as stack:
        users = []
        for uid, marker, cookie, token, sid in identities:
            client = await stack.enter_async_context(
                httpx.AsyncClient(
                    base_url=origin,
                    cookies={cookie: token},
                    trust_env=False,
                    timeout=15,
                    headers={"Origin": origin, "X-CSRF-Token": csrf_token(token)},
                )
            )
            users.append(User(client, uid, marker, sid))
        rngs = [random.Random(2026 + i) for i in range(len(users))]
        failed = False
        for level in args.users:
            remaining = args.seconds
            stage = Stage()
            while remaining > 0:
                span = min(remaining, args.report_seconds)
                remaining -= span
                window = Window()
                pipe.send("measure")
                await asyncio.to_thread(pipe.recv)
                start = monotonic()
                await asyncio.gather(
                    *(
                        exercise(window, users[i], start + span, rngs[i], args)
                        for i in range(level)
                    )
                )
                pipe.send("sample")
                report = window.report(
                    monotonic() - start, await asyncio.to_thread(pipe.recv)
                )
                print(json.dumps(dict(users=level, **report)), flush=True)
                stage.add(window)
                failed |= bool(window.errors)
            print(json.dumps(dict(stage=stage.report(level))), flush=True)
    await asyncio.sleep(1)
    pipe.send("idle")
    print(json.dumps(dict(idle=await asyncio.to_thread(pipe.recv))), flush=True)
    return failed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--users", nargs="+", type=int, default=[1, 4, 8, 16, 32])
    parser.add_argument("--size", type=int, default=21)
    parser.add_argument("--scheduling", choices=MODES, default="default")
    parser.add_argument("--seconds", type=int, default=30)
    parser.add_argument("--report-seconds", type=int, default=60)
    parser.add_argument("--pause-ms", type=int, default=100)
    parser.add_argument("--turns-per-10k", type=int, default=40)
    parser.add_argument("--uploads-per-10k", type=int, default=20)
    parser.add_argument(
        "--turns-per-session",
        type=int,
        default=0,
        help="rotate the session at this turn count, 0 to keep one",
    )
    parser.add_argument(
        "--activity", action="store_true", help="include turns and file uploads"
    )
    args = parser.parse_args()
    if (
        min(args.turns_per_10k, args.uploads_per_10k, args.turns_per_session) < 0
        or args.turns_per_10k + args.uploads_per_10k > 10000
    ):
        parser.error("invalid activity mix")
    if (
        min(*args.users, args.size, args.seconds, args.report_seconds) < 1
        or args.pause_ms < 0
    ):
        parser.error("workload dimensions must be positive and pause nonnegative")
    ctx = multiprocessing.get_context("spawn")
    with tempfile.TemporaryDirectory(prefix="workbench-mixed-") as folder:
        pipe, child = ctx.Pipe()
        process = ctx.Process(
            target=run_server,
            args=(child, Path(folder), max(args.users), args.size, args.scheduling),
        )
        process.start()
        child.close()
        try:
            failed = asyncio.run(load(pipe, args))
        finally:
            if process.is_alive():
                try:
                    pipe.send("stop")
                    if pipe.poll(45):
                        print(json.dumps(dict(stopped=pipe.recv())), flush=True)
                except (BrokenPipeError, EOFError):
                    pass
            pipe.close()
            process.join(10)
            if process.is_alive():
                process.kill()
                process.join()
            if process.exitcode != 0:
                raise RuntimeError(f"server exited with status {process.exitcode}")
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
