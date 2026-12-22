"""Controlled v1 HTTP/SQLite peer, never a model or production authentication bypass."""

import hashlib
import json
import socket
import sqlite3
from contextlib import closing, contextmanager
from threading import Thread
from time import monotonic, sleep

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from research_workbench.engine_protocol import request_digest

TOKEN = "controlled-internal-token-for-tests-only-928347"
CONFIG = "controlled-v1"
MIMES = {"html": "text/html; charset=utf-8", "json": "application/json", "pdf": "application/pdf"}


class EngineRig:
    def __init__(self, path, clock):
        self.path, self.clock = path, clock
        self.lose_put, self.lose_ack = False, False
        self.before_get, self.before_artifact = None, None
        self.corrupt_format = None
        self.received = []
        with self.conn() as c:
            c.execute("""CREATE TABLE IF NOT EXISTS executions(
            id TEXT PRIMARY KEY,digest TEXT,payload TEXT,state TEXT,started INTEGER,revision INTEGER,
            created REAL,updated REAL,start REAL,finish REAL,cancel INTEGER,error TEXT,
            html BLOB,structured BLOB,pdf BLOB)""")
        self.app = FastAPI()
        self._routes()

    @contextmanager
    def conn(self):
        with closing(sqlite3.connect(self.path)) as c, c:
            c.row_factory = sqlite3.Row
            yield c

    def row(self, execution):
        with self.conn() as c:
            return c.execute("SELECT * FROM executions WHERE id=?", (execution,)).fetchone()

    def count(self):
        with self.conn() as c:
            return c.execute("SELECT COUNT(*) FROM executions").fetchone()[0]

    def snapshot(self, execution):
        row = self.row(execution)
        if row is None:
            raise HTTPException(404, {"code": "not_found", "message": "missing"})
        payload = json.loads(row["payload"]) if row["payload"] else None
        artifacts = {}
        if row["state"] == "complete":
            for fmt, column in (("html", "html"), ("json", "structured"), ("pdf", "pdf")):
                data = row[column]
                if data is not None:
                    artifacts[fmt] = dict(
                        sha256=hashlib.sha256(data).hexdigest(),
                        bytes=len(data),
                        version=1,
                        contentType=MIMES[fmt],
                    )
        return dict(
            protocolVersion=1,
            executionId=execution,
            requestDigest=row["digest"],
            generationConfig=payload["generationConfig"] if payload else None,
            status=row["state"],
            started=bool(row["started"]),
            stage="searching" if row["state"] == "running" else None,
            createdAt=row["created"],
            updatedAt=row["updated"],
            startedAt=row["start"],
            finishedAt=row["finish"],
            revision=row["revision"],
            cancelRequested=bool(row["cancel"]),
            errorCode=row["error"],
            artifacts=artifacts,
        )

    def running(self, execution):
        with self.conn() as c:
            c.execute(
                "UPDATE executions SET state='running',started=1,start=?,updated=?,revision=revision+1 WHERE id=?",
                (self.clock(), self.clock(), execution),
            )

    def complete(self, execution, *, pdf=True, quality="needs_revision"):
        self.running(execution)
        report = dict(
            version="controlled-report-" + execution,
            title="PRIVATE_RESULT",
            synthesisStatus="insufficient_evidence",
            review={"status": quality},
        )
        structured = json.dumps(report, ensure_ascii=False, indent=2).encode()
        html = "<p>受控 PRIVATE_RESULT</p>".encode()
        with self.conn() as c:
            c.execute(
                "UPDATE executions SET state='complete',finish=?,updated=?,revision=revision+1,html=?,structured=?,pdf=? WHERE id=?",
                (
                    self.clock(),
                    self.clock(),
                    html,
                    structured,
                    b"%PDF-controlled" if pdf else None,
                    execution,
                ),
            )
        return {"html": html, "json": structured, **({"pdf": b"%PDF-controlled"} if pdf else {})}

    def fail(self, execution, *, started, code="generation_failed"):
        with self.conn() as c:
            c.execute(
                "UPDATE executions SET state='failed',started=?,start=?,finish=?,updated=?,error=?,revision=revision+1 WHERE id=?",
                (
                    int(started),
                    self.clock() if started else None,
                    self.clock(),
                    self.clock(),
                    code,
                    execution,
                ),
            )

    def restart(self):
        with self.conn() as c:
            c.execute(
                "UPDATE executions SET state='failed',started=1,start=COALESCE(start,?),finish=?,updated=?,error='interrupted',revision=revision+1 WHERE state='running'",
                (self.clock(), self.clock(), self.clock()),
            )

    def _routes(self):
        app = self.app

        @app.middleware("http")
        async def boundary(request, call_next):
            if (
                request.headers.getlist("authorization") != [f"Bearer {TOKEN}"]
                or "origin" in request.headers
                or "cookie" in request.headers
            ):
                return JSONResponse(
                    {"detail": {"code": "unauthenticated", "message": "rejected"}}, status_code=401
                )
            self.received.append((request.method, request.url.path))
            return await call_next(request)

        @app.put("/internal/v1/executions/{execution}")
        async def submit(execution: str, request: Request):
            p = await request.json()
            if set(p) != {
                "protocolVersion",
                "requestDigest",
                "query",
                "days",
                "generationConfig",
                "expiresAt",
            }:
                raise HTTPException(422, {"code": "invalid_input", "message": "invalid"})
            if p["requestDigest"] != request_digest(
                query=p["query"],
                days=p["days"],
                generation_config=p["generationConfig"],
                expires_at=p["expiresAt"],
            ):
                raise HTTPException(422, {"code": "invalid_input", "message": "invalid"})
            old = self.row(execution)
            if old:
                if old["digest"] != p["requestDigest"]:
                    raise HTTPException(409, {"code": "execution_conflict", "message": "conflict"})
                if old["state"] == "cleared":
                    raise HTTPException(409, {"code": "execution_gone", "message": "gone"})
                return self.snapshot(execution)
            if p["expiresAt"] <= self.clock():
                raise HTTPException(422, {"code": "execution_expired", "message": "expired"})
            if p["generationConfig"] != CONFIG:
                raise HTTPException(409, {"code": "configuration_changed", "message": "changed"})
            with self.conn() as c:
                c.execute(
                    """INSERT INTO executions(id,digest,payload,state,started,revision,created,updated,cancel)
                VALUES (?,?,?,'queued',0,1,?,?,0)""",
                    (execution, p["requestDigest"], json.dumps(p), self.clock(), self.clock()),
                )
            if self.lose_put:
                self.lose_put = False
                return JSONResponse(
                    {"detail": {"code": "gateway_failure", "message": "lost acceptance response"}},
                    status_code=503,
                )
            return JSONResponse(self.snapshot(execution), status_code=202)

        @app.get("/internal/v1/executions/{execution}")
        def status(execution: str):
            if self.before_get:
                callback, self.before_get = self.before_get, None
                callback()
            return self.snapshot(execution)

        @app.get("/internal/v1/executions/{execution}/artifacts/{fmt}")
        def artifact(execution: str, fmt: str):
            if self.before_artifact:
                callback, self.before_artifact = self.before_artifact, None
                callback()
            row = self.row(execution)
            if row is None or row["state"] != "complete" or fmt not in MIMES:
                raise HTTPException(404)
            data = row[{"html": "html", "json": "structured", "pdf": "pdf"}[fmt]]
            if data is None:
                raise HTTPException(404)
            digest = hashlib.sha256(data).hexdigest()
            if fmt == self.corrupt_format:
                data = b"X" + data[1:]
            return Response(data, media_type=MIMES[fmt], headers={"ETag": '"' + digest + '"'})

        @app.post("/internal/v1/executions/{execution}/cancel")
        async def cancel(execution: str, request: Request):
            p = await request.json()
            old = self.row(execution)
            if old is None:
                with self.conn() as c:
                    c.execute(
                        """INSERT INTO executions(id,digest,state,started,revision,created,updated,finish,cancel,error)
                    VALUES (?,?,'cancelled',0,1,?,?,?,1,'cancelled')""",
                        (execution, p["requestDigest"], self.clock(), self.clock(), self.clock()),
                    )
            elif old["digest"] != p["requestDigest"]:
                raise HTTPException(409)
            elif old["state"] == "queued":
                with self.conn() as c:
                    c.execute(
                        "UPDATE executions SET state='cancelled',finish=?,updated=?,cancel=1,error='cancelled',revision=revision+1 WHERE id=?",
                        (self.clock(), self.clock(), execution),
                    )
            elif old["state"] == "running":
                with self.conn() as c:
                    c.execute(
                        "UPDATE executions SET cancel=1,updated=?,revision=revision+1 WHERE id=?",
                        (self.clock(), execution),
                    )
            return self.snapshot(execution)

        @app.post("/internal/v1/executions/{execution}/ack")
        async def ack(execution: str, request: Request):
            p = await request.json()
            row = self.row(execution)
            if row is None or row["digest"] != p["requestDigest"]:
                raise HTTPException(409)
            if row["state"] not in {"complete", "failed", "cancelled", "cleared"}:
                raise HTTPException(409)
            if row["state"] != "cleared":
                with self.conn() as c:
                    c.execute(
                        "UPDATE executions SET state='cleared',html=NULL,structured=NULL,pdf=NULL,updated=?,revision=revision+1 WHERE id=?",
                        (self.clock(), execution),
                    )
            if self.lose_ack:
                self.lose_ack = False
                return JSONResponse(
                    {"detail": {"code": "gateway_failure", "message": "lost cleanup response"}},
                    status_code=503,
                )
            return self.snapshot(execution)

    def start(self):
        self.socket = socket.socket()
        self.socket.bind(("127.0.0.1", 0))
        self.socket.listen(128)
        self.origin = "http://127.0.0.1:" + str(self.socket.getsockname()[1])
        self.server = uvicorn.Server(
            uvicorn.Config(self.app, log_config=None, access_log=False, lifespan="off")
        )
        self.thread = Thread(target=lambda: self.server.run(sockets=[self.socket]), daemon=True)
        self.thread.start()
        deadline = monotonic() + 3
        while not self.server.started and monotonic() < deadline:
            sleep(0.01)
        assert self.server.started
        return self

    def stop(self):
        self.server.should_exit = True
        self.thread.join(3)
        self.socket.close()
        assert not self.thread.is_alive()
