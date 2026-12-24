"""Short-lived website builds. Only approved public inputs may be handed to a terminal."""

import asyncio
import json
import os
import re
import secrets
import shlex
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic

from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from .workload_tools import body

TTL = 900
LIMIT = 24 * 1024 * 1024
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


@dataclass
class Task:
    owner: str
    expires: float
    state: str = "building"
    summary: dict | None = None
    payload: bytes | None = None


def command(origin, fingerprint):
    if not re.fullmatch(
        r"https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?|http://127\.0\.0\.1:[0-9]{1,5}", origin
    ):
        raise ValueError("Unsupported site origin")
    if not re.fullmatch("[0-9a-f]{64}", fingerprint):
        raise ValueError("Invalid payload digest")
    client = "HTTPSConnection" if origin.startswith("https:") else "HTTPConnection"
    # No shell interpolation of a recipe, hostname from a form, model name, or data.
    code = (
        "import hashlib,http.client,os,pathlib,sys,tempfile,subprocess;"
        "sys.version_info>=(3,11) or sys.exit('需要 Python 3.11 或更高版本');"
        f"h='{fingerprint}';c=http.client.{client}('{origin.split('//')[1]}',timeout=60);"
        f"""c.request('POST','/api/workloads/v1/claim',h,{{'Content-Type':'text/plain','Origin':'{origin}'}});"""
        "r=c.getresponse();r.status==200 or sys.exit('领取失败或已领取，请检查已有日志，勿重复运行');"
        f"b=r.read({LIMIT + 1});hashlib.sha256(b).hexdigest()==h or sys.exit('内容校验失败，未运行');"
        "os.umask(0o077);p=pathlib.Path(tempfile.mkdtemp(prefix='studio-run-',dir='.')).resolve()/'run.pyz';"
        "p.write_bytes(b);rc=subprocess.call([sys.executable,'-I','-S',str(p),*sys.argv[1:]]);p.unlink();sys.exit(rc)"
    )
    return "python3 -I -S -c " + shlex.quote(code)


async def construct(data):
    # Fixed executable from site configuration. Nothing in the job can choose a program or a path.
    python = os.environ.get("STUDIO_WEB_PYTHON", "")
    if not os.path.isabs(python) or not os.path.isfile(python):
        raise RuntimeError("网站尚未接入构造服务，请联系维护人。无需在实验服务器上安装 Studio。")
    env = {
        k: os.environ[k]
        for k in (
            "HOME",
            "PATH",
            "LOCALAPPDATA",
            "HF_HOME",
            "STUDIO_WEB_PUBLIC_SOURCES",
            "STUDIO_WEB_DEPS",
        )
        if k in os.environ
    }
    if home := os.getenv("STUDIO_WEB_HOME"):
        env.update(HOME=home, LOCALAPPDATA=home, HF_HOME=str(Path(home) / ".cache/huggingface"))
    env.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    with TemporaryDirectory(prefix="studio-build-") as td:
        env["TMPDIR"] = td
        child = await asyncio.create_subprocess_exec(
            python,
            "-I",
            "-B",
            "-m",
            "llm_serving_workloads.studio.web_plan",
            td,
            env=env,
            cwd=td,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            raw, _ = await asyncio.wait_for(
                child.communicate(json.dumps(data, ensure_ascii=False, allow_nan=False).encode()),
                180,
            )
        finally:
            if child.returncode is None:
                child.kill()
                await child.wait()
        info = json.loads(raw)
        if child.returncode:
            if isinstance(info.get("error"), str) and len(info["error"]) <= 120:
                raise RuntimeError(info["error"])
            raise ValueError
        if data.get("preview") is True:
            if info["config"] != data["config"] or info["profile"]["config_id"] != data["config"]:
                raise ValueError
            return info, None
        path = Path(td) / "run.pyz"
        if path.is_symlink() or not 0 < path.stat().st_size <= LIMIT:
            raise ValueError
        payload = path.read_bytes()
        if info["fingerprint"] != sha256(payload).hexdigest() or info["config"] != data["config"]:
            raise ValueError
        return info, payload


def attach_launch(router, config, writer):
    jobs = {}
    tasks = set()
    lock = Lock()

    def prune():
        for k, t in list(jobs.items()):
            if monotonic() >= t.expires:
                del jobs[k]

    def expire(key):
        with lock:
            jobs.pop(key, None)

    async def build(key, task, data):
        try:
            info, payload = await construct(data)
            with lock:
                if jobs.get(key) is not task:
                    return
                if payload is None:
                    task.summary, task.state = info, "profile"
                    return
                if (
                    sum(len(t.payload or b"") for t in jobs.values()) + len(payload)
                    > 96 * 1024 * 1024
                ):
                    raise RuntimeError("站点暂存空间不足，请稍后再试。")
                task.summary, task.payload, task.state = info, payload, "ready"
        except Exception as exc:
            with lock:
                task.state = "failed"
                task.summary = {
                    "error": str(exc)
                    if type(exc) is RuntimeError
                    else "网站构造或独立回读未通过，请检查数据范围和服务配置。未发起推理。"
                }

    @router.get("/sources")
    def available(member=Depends(writer)):
        ids = os.getenv("STUDIO_WEB_PUBLIC_SOURCES", "").split(",")
        return JSONResponse({"sources": [key for key in ids if key]}, headers=PRIVATE)

    @router.post("/build")
    async def start(request: Request, member=Depends(writer)):
        if (
            not os.environ.get("STUDIO_WEB_PUBLIC_SOURCES")
            or not os.environ.get("STUDIO_WEB_PYTHON")
            or not os.environ.get("STUDIO_WEB_DEPS")
        ):
            raise HTTPException(503, "该站尚未开放网站端构造。请联系站点维护人配置获准来源。")
        data = await body(request)
        if not re.fullmatch("[0-9a-f]{64}", str(data.get("config", ""))):
            raise HTTPException(422)
        key = secrets.token_hex(16)
        task = Task(member.user_id, monotonic() + TTL)
        with lock:
            prune()
            if (
                len(jobs) >= 32
                or sum(t.state == "building" for t in jobs.values()) >= 2
                or sum(t.owner == member.user_id and t.state != "claimed" for t in jobs.values())
                >= 5
            ):
                raise HTTPException(429)
            jobs[key] = task
        loop = asyncio.get_running_loop()
        loop.call_later(TTL, expire, key)
        work = loop.create_task(build(key, task, data))
        tasks.add(work)
        work.add_done_callback(tasks.discard)
        return JSONResponse({"id": key}, headers=PRIVATE, status_code=202)

    @router.get("/build/{key}")
    def status(key: str, member=Depends(writer)):
        with lock:
            prune()
            task = jobs.get(key)
            if task is None or member.user_id != task.owner:
                raise HTTPException(404)
            result = dict(state=task.state, expires_in=max(0, int(task.expires - monotonic())))
            if task.summary is not None:
                result.update(task.summary)
            if task.state == "ready":
                result["command"] = command(config.origin, task.summary["fingerprint"])
            if task.state in ("profile", "failed", "claimed"):
                del jobs[key]
            return JSONResponse(result, headers=PRIVATE)

    @router.post("/claim")
    async def claim(request: Request):
        # No cookie session or durable data; one HTTPS POST atomically consumes
        # the fingerprint of a randomized, explicitly transferable public job.
        if (
            config.maintenance
            or "cookie" in request.headers
            or "authorization" in request.headers
            or request.headers.getlist("origin") != [config.origin]
            or request.headers.get("content-type") != "text/plain"
        ):
            raise HTTPException(403)
        raw = bytearray()
        async for part in request.stream():
            if len(raw) + len(part) > 64:
                raise HTTPException(400)
            raw.extend(part)
        if not re.fullmatch(b"[0-9a-f]{64}", raw):
            raise HTTPException(400)
        with lock:
            prune()
            for key, task in jobs.items():
                if task.state == "ready" and secrets.compare_digest(
                    task.summary["fingerprint"], raw.decode()
                ):
                    payload = task.payload
                    task.payload = None
                    task.summary = None
                    task.state = "claimed"
                    asyncio.get_running_loop().call_later(30, expire, key)
                    return Response(payload, media_type="application/octet-stream", headers=PRIVATE)
        raise HTTPException(410)
