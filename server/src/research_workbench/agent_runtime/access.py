"""Session, CSRF and current-role checks shared by private workspace requests."""

import math
from dataclasses import dataclass
from types import SimpleNamespace

from fastapi import HTTPException

from ..auth.models import AuthConfig
from ..auth.security import check_csrf, cookie, fingerprint
from ..request_timing import measure
from .ledger import AgentLedgerManager, member_field
from .sse import fail


@dataclass(frozen=True, slots=True)
class AgentAccess:
    """Bind shared request authentication to the authoritative application ledger."""

    ledger: AgentLedgerManager
    auth_config: AuthConfig | None

    @measure("auth_db_ms")
    def authenticate(self, request, member, *, write=False, stream=False):
        owner = member_field(member, "user_id")
        if not isinstance(owner, str):
            raise fail("unauthenticated")
        config = self.auth_config or getattr(
            getattr(request.app.state, "workbench_auth", None), "config", None
        )
        if config is not None:
            token = cookie(request, config.cookie_prefix + "session")
            if token is None:
                raise fail("unauthenticated")
        else:
            tokens = [
                token
                for name in ("__Host-workbench_session", "workbench_session")
                if (token := cookie(request, name)) is not None
            ]
            if len(tokens) > 1:
                raise fail("unauthenticated")
            token = tokens[0] if tokens else None
        session_hash = (
            fingerprint(token) if token else getattr(request.state, "auth_session_hash", None)
        )
        if session_hash is None:
            raise fail("unauthenticated")
        if write or stream or request.method in {"POST", "PATCH", "DELETE"}:
            if token is None:
                raise fail("unauthenticated")
            try:
                check_csrf(
                    request,
                    config or SimpleNamespace(workbench_origin=str(request.base_url).rstrip("/")),
                    token,
                    allow_same_origin_fetch_get=stream,
                )
            except HTTPException:
                if stream:
                    expected = (
                        config.workbench_origin if config else str(request.base_url).rstrip("/")
                    )
                    request.state.agent_handshake_reason = (
                        "origin_mismatch"
                        if request.headers.getlist("origin") != [expected]
                        else "csrf_rejected"
                    )
                raise fail("forbidden") from None
        with self.ledger.control_store.connection() as db:
            session = db.execute(
                "SELECT * FROM wb_auth_sessions WHERE token_hash=?", (session_hash,)
            ).fetchone()
            if (
                session is None
                or session["user_id"] != owner
                or session["revoked_at"] is not None
                or type(session["expires_at"]) not in (int, float)
                or not math.isfinite(session["expires_at"])
                or session["expires_at"] <= self.ledger.clock()
            ):
                raise fail("unauthenticated")
            epoch = member_field(member, "authz_version", None)
            if epoch is None:
                epoch = session["authz_version"]
            authoritative = self.ledger.authorize(
                owner, epoch, write=write, auth_session_hash=session_hash, db=db
            )
        # CurrentMember.role is intentionally not an authorization authority.
        request.state.agent_authz_version = authoritative["authz_version"]
        request.state.agent_auth_session_hash = session_hash
        return owner, authoritative["authz_version"], session_hash
