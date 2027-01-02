"""A single sibling site's browser contract. Never replace Origin, Host or Cookie headers."""

import re
from types import SimpleNamespace

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import Response

from ..security import RequestBoundary, canonicalize_request_path

WORKBENCH = "https://workbench.sage.org.ai"
SITE = "https://paperguard.sage.org.ai"
LOGIN = "/auth/paperguard/github"
GRANT = "/auth/paperguard/grant"
STATE_PREFIX = "pg."
# No valid wire secret contains ':'. Namespace the *stored* session, OAuth
# binding and notice too, without changing existing workbench DB records.
DOMAIN = "paperguard:"
_SCOPE = "workbench.paperguard"
_MARKER = object()
MANUSCRIPT = "x-paperguard-manuscript"
_ALLOWED_HEADERS = {"content-type", "x-csrf-token", "x-workspace-binding", "idempotency-key"}
_FILE = re.compile(r"/api/agent/local-files/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
_TASKS = re.compile(r"/api/agent/paperguard/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}/tasks(.*)")
_KEY = r"[a-f0-9]{64}"
_READ = re.compile(
    rf"/{_KEY}(?:/(?:progress|submission|signed|history|compare/{_KEY}|notes/{_KEY}|"
    rf"source/{_KEY}(?:/(?:0|[1-9][0-9]{{0,5}}))?))?"
)
_WRITE = re.compile(
    rf"/(?:intake/{_KEY}|{_KEY}/(?:registration|start|read|preview|pdf|issue|notes/{_KEY}))"
)


def allowed(path, method):
    if method == "GET":
        if path in {"/api/session", "/auth/session", "/api/research/studies"} or _FILE.fullmatch(
            path
        ):
            return True
    elif method == "POST":
        if path in {
            "/auth/local/login",
            "/auth/local/register",
            "/api/session/logout",
            "/api/research/studies",
            "/api/agent/local-files",
            GRANT,
        }:
            return True
    else:
        return False
    match = _TASKS.fullmatch(path)
    if not match:
        return False
    suffix = match[1]
    return not suffix or bool((_READ if method == "GET" else _WRITE).fullmatch(suffix))


def mark(scope):
    scope[_SCOPE] = _MARKER


def active(request):
    return request.scope.get(_SCOPE) is _MARKER


def expected_origin(request, config):
    return SITE if active(request) else config.workbench_origin


def cookie_name(request, name):
    if active(request) and name.startswith("__Host-workbench_"):
        return "__Host-paperguard_" + name.removeprefix("__Host-workbench_")
    return name


class PaperGuardBoundary:
    """Select the permitted request origin separately from the serving host."""

    def __init__(self, app, *, config, static_token):
        if config.origin != WORKBENCH:
            raise ValueError("unexpected PaperGuard host")
        self.standard = RequestBoundary(app, config=config, static_token=static_token)
        # Preserve the normal parser, wire limits, streaming upload policy,
        # response headers and Host check for the admitted cross-origin calls.
        self.sibling = RequestBoundary(
            app, config=SimpleNamespace(origin=SITE, host=config.host), static_token=static_token
        )
        self.host = config.host

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.standard(scope, receive, send)
        headers = Headers(scope=scope)
        origins = headers.getlist("origin")
        path = scope["path"]
        if origins != [SITE]:
            return await self.standard(scope, receive, send)
        rejected = Response(status_code=403, headers={"Cache-Control": "no-store"})
        if (
            headers.getlist("host") != [self.host]
            or canonicalize_request_path(scope) != path
            or headers.getlist("sec-fetch-site") not in ([], ["same-site"])
            or "authorization" in headers
        ):
            return await rejected(scope, receive, send)
        method = scope["method"]
        # Some navigations send an Origin. Never expose the OAuth redirect to fetch.
        if method == "GET" and path == LOGIN and headers.get("sec-fetch-mode") == "navigate":
            return await self.sibling(scope, receive, send)
        if method == "OPTIONS":
            methods = headers.getlist("access-control-request-method")
            requested = headers.getlist("access-control-request-headers")
            names = [name.strip().lower() for value in requested for name in value.split(",")]
            permitted = _ALLOWED_HEADERS
            if path == "/api/agent/local-files" and methods == ["POST"]:
                permitted = permitted | {MANUSCRIPT}
            if (
                len(methods) != 1
                or not allowed(path, methods[0])
                or len(requested) > 1
                or len(names) != len(set(names))
                or not set(names) <= permitted
                or "access-control-request-private-network" in headers
            ):
                return await rejected(scope, receive, send)
            cors = {
                "Access-Control-Allow-Origin": SITE,
                "Access-Control-Allow-Credentials": "true",
                "Access-Control-Allow-Methods": methods[0],
                "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
                "Cache-Control": "no-store",
            }
            if names:
                cors["Access-Control-Allow-Headers"] = ", ".join(names)
            return await Response(status_code=204, headers=cors)(scope, receive, send)
        if not allowed(path, method) or (
            MANUSCRIPT in headers and (method != "POST" or path != "/api/agent/local-files")
        ):
            return await rejected(scope, receive, send)

        async def reply(message):
            if message["type"] == "http.response.start":
                outgoing = MutableHeaders(scope=message)
                outgoing["Access-Control-Allow-Origin"] = SITE
                outgoing["Access-Control-Allow-Credentials"] = "true"
                outgoing["Access-Control-Expose-Headers"] = "Content-Disposition"
                outgoing.add_vary_header("Origin")
            await send(message)

        mark(scope)
        return await self.sibling(scope, receive, reply)
