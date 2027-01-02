"""One-use, narrowly scoped authorization for the separate PaperGuard storage host.

The service keeps the signing key. Only the public key goes to the offline
student container. Never place a session cookie or a grant in a redirect.
"""

import asyncio
import base64
import json
import os
import re
import stat
import subprocess
import time

from .auth.models import AuthError

ORIGIN = "https://paperguard.sage.org.ai"


def _encode(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _sign(root, member, nonce):
    key = root / "history-signing.pem"
    for path, mode in ((root, stat.S_IFDIR | 0o700), (key, stat.S_IFREG | 0o600)):
        info = path.lstat()
        if info.st_mode != mode or info.st_uid != os.geteuid():
            raise ValueError
    if key.stat().st_nlink != 1 or member.status != "active":
        raise ValueError
    claims = {
        "aud": ORIGIN,
        "iss": "https://workbench.sage.org.ai",
        "sub": member.user_id,
        "exp": int(time.time()) + 30,
        "jti": nonce,
    }
    header = _encode(b'{"alg":"RS256","typ":"JWT"}')
    assertion = header + "." + _encode(json.dumps(claims, separators=(",", ":")).encode())
    signature = subprocess.run(
        ["/usr/bin/openssl", "dgst", "-sha256", "-sign", str(key)],
        input=assertion.encode("ascii"),
        capture_output=True,
        timeout=3,
        check=True,
        env={"PATH": "/usr/bin:/bin"},
    ).stdout
    return assertion + "." + _encode(signature)


async def issue(request, member):
    """The calling route requires a PaperGuard session, exact origin and CSRF."""
    if request.headers.getlist("origin") != [ORIGIN]:
        raise AuthError(403, "origin_rejected", "请从 PaperGuard 发起操作。")
    if (
        request.headers.getlist("content-type") != ["application/json"]
        or request.query_params
        or member.role == "viewer"
    ):
        raise AuthError(403, "grant_denied", "当前账号无法办理该操作。")
    try:
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > 128:
                raise ValueError
            raw.extend(chunk)
        value = json.loads(raw)
        if (
            not isinstance(value, dict)
            or set(value) != {"challenge"}
            or not isinstance(value["challenge"], str)
            or not re.fullmatch("[a-zA-Z0-9_-]{43}", value["challenge"])
        ):
            raise ValueError
    except (ValueError, RecursionError):
        raise AuthError(400, "invalid_challenge", "请重新发起操作。") from None
    try:
        grant = await asyncio.to_thread(
            _sign, request.app.state.paperguard_root, member, value["challenge"]
        )
    except (AttributeError, ValueError, TypeError, OSError, subprocess.SubprocessError):
        raise AuthError(503, "history_unavailable", "个人稿件服务暂不可用。") from None
    return {"grant": grant}
