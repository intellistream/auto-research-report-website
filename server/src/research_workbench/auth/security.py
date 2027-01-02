"""Same-origin, CSRF and logging protection for the composing application."""

import asyncio
import hashlib
import hmac
from urllib.parse import urlsplit

from starlette.requests import Request
from starlette.responses import JSONResponse

from . import paperguard
from .models import SECRET, AuthError


def fingerprint(secret):
    return hashlib.sha256(secret.encode("ascii")).hexdigest()


def csrf_token(session_secret):
    return hmac.new(
        session_secret.encode("ascii"), b"workbench-csrf-v1", hashlib.sha256
    ).hexdigest()


def read_binding(csrf):
    """Match an in-memory page to its browser cookie. Grants no authority."""
    return hashlib.sha256(("workspace-v1:" + csrf).encode()).hexdigest()


def check_read_binding(request, session_secret):
    # Direct downloads and the two speculative reads can precede session
    # discovery. A confirmed tab sends its expected login on private reads.
    # Reject a switched cookie before looking up or touching the new member.
    values = request.headers.getlist("x-workspace-binding")
    if values and (
        len(values) != 1
        or len(values[0]) != 64
        or not values[0].isascii()
        or not hmac.compare_digest(values[0], read_binding(csrf_token(session_secret)))
    ):
        raise AuthError(401, "session_changed", "登录状态已变化，请重新确认。")


def cookie(request, name):
    name = paperguard.cookie_name(request, name)
    values = []
    for header in request.headers.getlist("cookie"):
        for part in header.split(";"):
            key, sep, value = part.strip().partition("=")
            if sep and key == name:
                values.append(value)
    if len(values) == 1 and SECRET.fullmatch(values[0]):
        return (paperguard.DOMAIN if paperguard.active(request) else "") + values[0]
    return None


def check_host(request, config):
    if request.headers.getlist("host") != [urlsplit(config.workbench_origin).netloc]:
        raise AuthError(400, "invalid_host", "请通过固定研究工作台地址访问。")


def check_local_origin(request, config):
    if (
        request.headers.getlist("origin") != [paperguard.expected_origin(request, config)]
        or request.headers.get("sec-fetch-site") == "cross-site"
    ):
        raise AuthError(403, "origin_rejected", "请求来源验证未通过。")


def check_csrf(request, config, session_secret, *, allow_same_origin_fetch_get=False):
    origins = request.headers.getlist("origin")
    tokens = request.headers.getlist("x-csrf-token")
    # Same-origin browser GET fetches may omit Origin. Only the SSE caller opts
    # into this alternative, with all browser-controlled metadata required.
    # Cookie authentication and the exact CSRF secret remain mandatory below.
    same_origin_fetch = (
        allow_same_origin_fetch_get
        and request.method == "GET"
        and not origins
        and request.headers.getlist("sec-fetch-site") == ["same-origin"]
        and request.headers.getlist("sec-fetch-mode") in (["cors"], ["same-origin"])
        and request.headers.getlist("sec-fetch-dest") == ["empty"]
    )
    if (
        (origins != [paperguard.expected_origin(request, config)] and not same_origin_fetch)
        or request.headers.get("sec-fetch-site") == "cross-site"
        or len(tokens) != 1
        or len(tokens[0]) != 64
        or not tokens[0].isascii()
        or not hmac.compare_digest(tokens[0], csrf_token(session_secret))
    ):
        raise AuthError(403, "csrf_failed", "请求验证未通过，请刷新页面后重试。")


class AuthSecurityMiddleware:
    """Install outside the routers; proxies must separately omit auth query strings.

    Uvicorn keeps the original ASGI scope for its access log. Scrub that scope's
    callback query, while a private copy carries it only to the callback handler.
    Also configure uvicorn access_log=False: other servers and upstream proxies
    need their own safe logging policy.
    """

    def __init__(self, app, config):
        self.app = app
        self.config = config

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        protected = path.startswith(("/auth/", "/api/"))
        inner = scope
        if path.startswith("/auth/"):
            inner = dict(scope)
            scope["query_string"] = b""
        if protected:
            hosts = [v.decode("latin1") for k, v in scope["headers"] if k.lower() == b"host"]
            if hosts != [urlsplit(self.config.workbench_origin).netloc]:
                response = JSONResponse(
                    {
                        "detail": {
                            "code": "invalid_host",
                            "message": "请通过固定研究工作台地址访问。",
                        }
                    },
                    status_code=400,
                    headers={
                        "Cache-Control": "no-store",
                        "Referrer-Policy": "no-referrer",
                        "Vary": "Cookie",
                    },
                )
                return await response(scope, receive, send)

        async def safe_send(message):
            if protected and message["type"] == "http.response.start":
                replace = {b"cache-control", b"referrer-policy", b"x-content-type-options"}
                message["headers"] = [
                    (k, v) for k, v in message.get("headers", []) if k.lower() not in replace
                ] + [
                    (b"cache-control", b"no-store"),
                    (b"referrer-policy", b"no-referrer"),
                    (b"x-content-type-options", b"nosniff"),
                ]
                vary = [v for k, v in message["headers"] if k.lower() == b"vary"]
                if not any(b"cookie" in v.lower().split(b", ") for v in vary):
                    message["headers"].append((b"vary", b"Cookie"))
            await send(message)

        # Apply policy to authenticated sessions before dispatch. Independently
        # authenticated Notes routes check the owner after resolving credentials.
        if (
            self.config.read_only_user_ids
            and protected
            and scope.get("method", "GET") not in {"GET", "HEAD", "OPTIONS"}
            and path != "/auth/local/login"
        ):
            request = Request(inner)
            service = getattr(request.app.state, "workbench_auth", None)
            if (
                self.config.read_only_user_ids
                and cookie(request, self.config.cookie_prefix + "session")
                and service
            ):
                try:
                    await asyncio.to_thread(service.authenticate_request, request, touch=False)
                except AuthError as exc:
                    return await JSONResponse(
                        {"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers
                    )(scope, receive, safe_send)
        await self.app(inner, receive, safe_send)
