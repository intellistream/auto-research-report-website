"""Minimal HTTP/SSE client for the production PA API.

Only public product routes are called.  The client keeps cookie + CSRF headers
in memory for the lifetime of an isolated benchmark instance and never logs
credential values.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Any, Iterator
from uuid import uuid4

import httpx


class ApiError(RuntimeError):
    def __init__(self, status: int, code: str, message: str = ""):
        self.status = status
        self.code = code
        self.message = message
        super().__init__(f"HTTP {status} {code}: {message[:200]}")


def _error_from_response(response: httpx.Response) -> ApiError:
    code = "http_error"
    message = ""
    try:
        body = response.json()
        if isinstance(body, dict):
            detail = body.get("detail", body.get("error", body))
            if isinstance(detail, dict):
                code = str(detail.get("code", code))
                message = str(detail.get("message", detail.get("reason", "")))
            else:
                message = str(detail)[:300]
    except ValueError:
        message = response.text[:300]
    return ApiError(response.status_code, code, message)


def parse_sse_text(text: str) -> list[dict[str, Any]]:
    """Parse a complete SSE body into event records."""
    frames: list[dict[str, Any]] = []
    event: str | None = None
    event_id: str | None = None
    data_lines: list[str] = []

    def flush() -> None:
        nonlocal event, event_id, data_lines
        if not data_lines and event is None and event_id is None:
            return
        raw = "\n".join(data_lines)
        payload: Any = raw
        try:
            payload = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            pass
        frames.append({"event": event or "message", "id": event_id, "data": payload})
        event, event_id, data_lines = None, None, []

    for line in text.splitlines():
        if line == "":
            flush()
            continue
        if line.startswith(":"):
            continue
        field_name, sep, value = line.partition(":")
        if not sep:
            field_name, value = line, ""
        value = value.lstrip(" ")
        if field_name == "event":
            event = value
        elif field_name == "id":
            event_id = value
        elif field_name == "data":
            data_lines.append(value)
    flush()
    return frames


@dataclass
class PaClient:
    base_url: str
    cookie: str
    csrf: str
    origin: str | None = None
    timeout_s: float = 60.0
    _http: httpx.Client = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self.origin = self.origin or self.base_url
        self._http = httpx.Client(
            base_url=self.base_url,
            headers={
                "Cookie": f"workbench_session={self.cookie}",
                "X-CSRF-Token": self.csrf,
                "Origin": self.origin,
                "Accept": "application/json",
            },
            timeout=httpx.Timeout(self.timeout_s, connect=10.0),
            follow_redirects=False,
        )

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "PaClient":
        return self

    def __exit__(self, *_):
        self.close()

    # -- low-level ---------------------------------------------------------
    def request(self, method: str, path: str, *, expected: tuple[int, ...] = (200,), **kwargs) -> httpx.Response:
        try:
            response = self._http.request(method, path, **kwargs)
        except httpx.HTTPError as exc:
            raise ApiError(0, "network_error", type(exc).__name__) from None
        if response.status_code not in expected:
            raise _error_from_response(response)
        return response

    def get_json(self, path: str, **kwargs) -> Any:
        return self.request("GET", path, **kwargs).json()

    def post_json(self, path: str, payload: dict[str, Any] | None = None, *, expected: tuple[int, ...] = (200, 201, 202), **kwargs) -> Any:
        return self.request("POST", path, json=payload or {}, expected=expected, **kwargs).json()

    # -- projects / sessions ----------------------------------------------
    def create_study(self, name: str) -> dict[str, Any]:
        return self.post_json(
            "/api/research/studies",
            {"name": name, "description": "Isolated benchmark project"},
            headers={"Idempotency-Key": str(uuid4())},
            expected=(200, 201),
        )

    def create_session(self, study_id: str, title: str = "") -> dict[str, Any]:
        return self.post_json("/api/agent/sessions", {"studyId": study_id, **({"title": title} if title else {})}, expected=(200, 201))

    # -- local files -------------------------------------------------------
    def upload_file(self, *, study_id: str, filename: str, content: bytes, mime: str = "application/octet-stream") -> dict[str, Any]:
        response = self.request(
            "POST",
            "/api/agent/local-files",
            params={"filename": filename, "studyId": study_id},
            content=content,
            expected=(202,),
            headers={
                "Content-Type": "application/octet-stream",
                "Idempotency-Key": str(uuid4()),
            },
        )
        return response.json()["file"]

    def wait_file_ready(self, file_id: str, *, study_id: str, timeout_s: float = 60.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout_s
        last: dict[str, Any] = {}
        while time.monotonic() < deadline:
            body = self.get_json(f"/api/agent/local-files/{file_id}", params={"studyId": study_id})
            last = body.get("file", body)
            state = last.get("state")
            if state == "ready":
                return last
            if state == "failed":
                raise ApiError(422, "local_file_failed", str(last.get("errorCode", "parse failed")))
            time.sleep(0.05)
        raise ApiError(0, "local_file_timeout", f"file {file_id} state={last.get('state')}")

    def file_segments(self, file_id: str, *, session_id: str, parse_version: str) -> list[dict[str, Any]]:
        segments: list[dict[str, Any]] = []
        offset = 0
        while True:
            body = self.get_json(
                f"/api/agent/local-files/{file_id}/content",
                params={"sessionId": session_id, "parseVersion": parse_version, "limit": 100, "offset": offset},
            )
            batch = body.get("segments", [])
            segments.extend(batch)
            if len(batch) < 100:
                break
            offset += len(batch)
        return segments

    # -- turns -------------------------------------------------------------
    def submit_turn(
        self,
        session_id: str,
        message: str,
        *,
        tool: str | None = None,
        arguments: dict[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"message": message}
        if tool is not None:
            payload["tool"] = tool
            if arguments is not None:
                payload["arguments"] = arguments
        return self.post_json(
            f"/api/agent/sessions/{session_id}/turns",
            payload,
            expected=(201,),
            headers={"Idempotency-Key": idempotency_key or str(uuid4())},
        )

    def get_turn(self, turn_id: str) -> dict[str, Any]:
        return self.get_json(f"/api/agent/turns/{turn_id}")

    def cancel_turn(self, turn_id: str) -> dict[str, Any]:
        return self.post_json(f"/api/agent/turns/{turn_id}/cancel", expected=(200, 202))

    def sources(self, turn_id: str) -> dict[str, Any]:
        try:
            return self.get_json(f"/api/agent/turns/{turn_id}/sources")
        except ApiError:
            return {}

    def stream_turn(self, turn_id: str, *, started_at: float, timeout_s: float = 120.0) -> dict[str, Any]:
        """Read SSE frames from the turn event stream until completion/timeout."""
        events: list[dict[str, Any]] = []
        text_parts: list[str] = []
        first_content_at: float | None = None
        error_code = None
        terminal_payload: Any = None
        timed_out = False
        try:
            with self._http.stream(
                "GET",
                f"/api/agent/turns/{turn_id}/events",
                headers={"Accept": "text/event-stream"},
                timeout=httpx.Timeout(timeout_s, connect=10.0),
            ) as response:
                if response.status_code != 200:
                    raise _error_from_response(response)
                event: str | None = None
                event_id: str | None = None
                data_lines: list[str] = []

                def dispatch() -> bool:
                    nonlocal event, event_id, data_lines, first_content_at, error_code, terminal_payload
                    if not data_lines and event is None and event_id is None:
                        return False
                    raw = "\n".join(data_lines)
                    try:
                        payload: Any = json.loads(raw) if raw else None
                    except json.JSONDecodeError:
                        payload = raw
                    record = {"event": event or "message", "id": event_id, "data": payload}
                    events.append(record)
                    name = record["event"]
                    # The product wraps every SSE data object in an envelope:
                    # {"v":1,"turnId":...,"seq":...,"at":...,"payload":{...}}.
                    inner = payload
                    if isinstance(payload, dict) and isinstance(payload.get("payload"), dict):
                        inner = payload["payload"]
                    if isinstance(inner, dict):
                        if name == "message.delta" and isinstance(inner.get("text"), str) and inner["text"]:
                            if first_content_at is None:
                                first_content_at = time.monotonic()
                            text_parts.append(inner["text"])
                        if name == "error":
                            error_code = inner.get("code") or (inner.get("error") or {}).get("code")
                        if name == "turn.completed":
                            terminal_payload = inner
                    event, event_id, data_lines = None, None, []
                    return name == "turn.completed"

                for line in response.iter_lines():
                    line = line.rstrip("\r")
                    if line == "":
                        if dispatch():
                            break
                        continue
                    if line.startswith(":"):
                        continue
                    field_name, sep, value = line.partition(":")
                    if not sep:
                        field_name, value = line, ""
                    value = value.lstrip(" ")
                    if field_name == "event":
                        event = value
                    elif field_name == "id":
                        event_id = value
                    elif field_name == "data":
                        data_lines.append(value)
                else:
                    dispatch()
        except httpx.TimeoutException:
            timed_out = True
        except httpx.HTTPError as exc:
            error_code = type(exc).__name__
        return {
            "events": events,
            "answer": "".join(text_parts),
            "firstContentMs": None if first_content_at is None else (first_content_at - started_at) * 1000.0,
            "terminal": terminal_payload,
            "errorCode": error_code,
            "timedOut": timed_out,
        }

    # -- skills / materials ------------------------------------------------
    def preview_materials(
        self,
        session_id: str,
        *,
        project_id: str,
        query: str,
        files: list[dict[str, Any]],
        evidence_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        return self.post_json(
            f"/api/agent/sessions/{session_id}/research-materials/preview",
            {
                "projectId": project_id,
                "query": query,
                "files": files,
                "evidenceIds": evidence_ids or [],
                "requestKey": str(uuid4()),
            },
            expected=(201,),
        )

    def confirm_and_start(self, session_id: str, manifest_id: str, preview: dict[str, Any], *, skill_key: str, workflow_version: str = "v1") -> dict[str, Any]:
        return self.post_json(
            f"/api/agent/sessions/{session_id}/material-manifests/{manifest_id}/confirm-and-start",
            {
                "skillKey": skill_key,
                "workflowVersion": workflow_version,
                "confirmExplicit": True,
                "expectedRevision": preview["revision"],
                "expectedDigest": preview["scopeDigest"],
                "requestKey": str(uuid4()),
            },
            expected=(202,),
        )

    def get_run(self, run_id: str) -> dict[str, Any]:
        return self.get_json(f"/api/agent/skill-runs/{run_id}")

    def get_artifact(self, run_id: str, artifact_id: str) -> dict[str, Any]:
        return self.get_json(f"/api/agent/skill-runs/{run_id}/artifacts/{artifact_id}")

    def get_verification(self, run_id: str) -> dict[str, Any]:
        try:
            return self.get_json(f"/api/agent/skill-runs/{run_id}/verification")
        except ApiError:
            return {}

    def skill_run_events(self, run_id: str, *, timeout_s: float = 15.0) -> dict[str, Any]:
        started = time.monotonic()
        try:
            response = self.request(
                "GET",
                f"/api/agent/skill-runs/{run_id}/events",
                headers={"Accept": "text/event-stream"},
                timeout=httpx.Timeout(timeout_s, connect=10.0),
            )
            frames = parse_sse_text(response.text)
            return {"events": frames, "timedOut": False, "elapsedMs": (time.monotonic() - started) * 1000.0}
        except httpx.TimeoutException:
            return {"events": [], "timedOut": True, "elapsedMs": (time.monotonic() - started) * 1000.0}
        except ApiError as exc:
            return {"events": [], "errorCode": exc.code, "timedOut": False, "elapsedMs": (time.monotonic() - started) * 1000.0, "status": exc.status}

    # -- deep research -----------------------------------------------------
    def confirm_tool_call(self, call_id: str, confirmation_hash: str) -> dict[str, Any]:
        return self.post_json(
            f"/api/agent/tool-calls/{call_id}/confirm",
            {"confirmationHash": confirmation_hash},
            expected=(200, 202),
        )

    def get_tool_call(self, call_id: str) -> dict[str, Any]:
        return self.get_json(f"/api/agent/tool-calls/{call_id}")

    def get_research_job(self, study_id: str, job_id: str) -> dict[str, Any]:
        return self.get_json(f"/api/research/studies/{study_id}/jobs/{job_id}")

    def get_research_report(self, study_id: str, job_id: str) -> str:
        response = self.request(
            "GET",
            f"/api/research/studies/{study_id}/jobs/{job_id}/report.md",
            expected=(200,),
            headers={"Accept": "text/markdown"},
        )
        return response.text
