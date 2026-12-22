"""Serve only an isolated, sealed build and an anonymous session for the browser checks."""

import os
import socket
from pathlib import Path
from types import SimpleNamespace

import uvicorn
from fastapi import FastAPI

from research_workbench.reader_delivery import reader_router
from research_workbench.security import (
    RequestBoundary,
    StaticCacheToken,
    error_response,
)
from research_workbench.web import WorkbenchStaticFiles, negotiate_encoding


def site(root, host):
    token = StaticCacheToken()
    static = WorkbenchStaticFiles(root, cache_token=token)
    if "/" not in static.publication().pages:
        raise RuntimeError("Missing renderer or publication")
    app = FastAPI(docs_url=None, openapi_url=None)
    app.include_router(reader_router(static.publication, negotiate_encoding))

    @app.get("/api/session")
    @app.get("/api/agent/workspace")
    def guest():
        return error_response(401, "unauthenticated", "Guest")

    app.mount("/", static)
    return RequestBoundary(
        app,
        config=SimpleNamespace(host=host, origin=f"http://{host}"),
        static_token=token,
    )


if __name__ == "__main__":
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        host = "127.0.0.1:" + str(sock.getsockname()[1])
        app = site(Path(os.environ["WORKBENCH_OUT"]).resolve(), host)
        sock.listen()
        print("http://" + host, flush=True)
        uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="warning")).run(
            sockets=[sock]
        )
