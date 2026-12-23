"""Owner-bound workload summaries. Only an authenticated browser can persist an item."""

import json
import os
import re
import sqlite3
import stat
import time
from contextlib import closing
from hashlib import sha256
from threading import Lock
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .auth import require_member

Key = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Millis = Annotated[float, Field(ge=0, le=1e12, allow_inf_nan=False)]
TIMEOUT = 150


class Receipt(BaseModel):
    """No raw events, text, hostnames, arbitrary notes, credentials or user-supplied owner."""

    model_config = ConfigDict(extra="forbid", strict=True)
    version: Literal[1, 2, 3]
    diagnostic: Literal["prefill-1"] | None = None
    at_limit: Annotated[int, Field(ge=0, le=5000)] | None = None
    input_tokens: Annotated[int, Field(ge=0, le=10**12)] | None = None
    submitted: Annotated[int, Field(ge=1, le=5000)] | None = None
    finished: Annotated[int, Field(ge=1, le=5000)] | None = None
    goal: (
        Annotated[
            str,
            Field(pattern=r"^(success|correct|ttft|throughput|tail):[1-9][0-9]{0,8}$"),
        ]
        | None
    ) = None
    study: Key
    run: Key
    config: Digest
    plan: Digest
    inputs: Digest
    environment: Digest
    conditions: Digest
    result: Digest
    arm: Literal["off", "on"]
    mod: Annotated[str, Field(pattern=r"^[a-z0-9-]{1,128}$")]
    group: Annotated[str, Field(pattern=r"^[A-Za-z0-9_.-]{1,128}$")] | None
    planned: Annotated[int, Field(ge=1, le=5000)]
    success: Annotated[int, Field(ge=0, le=5000)]
    correct: Annotated[int, Field(ge=0, le=5000)] | None
    ttft_ms: Millis | None
    tpot_ms: Millis | None
    tail_ms: Millis | None
    output_tokens: Annotated[int, Field(ge=0, le=10**12)]
    elapsed_ns: Annotated[int, Field(ge=0, le=2**53 - 1)]

    @model_validator(mode="after")
    def counts(self):
        if self.version == 3:
            if (
                self.diagnostic != "prefill-1"
                or self.at_limit is None
                or self.at_limit > self.success
                or self.input_tokens is None
                or not self.success <= self.input_tokens <= self.success * 1048576
                or self.output_tokens != self.success
                or self.tpot_ms is not None
                or self.correct is not None
                or self.goal
                and not self.goal.startswith(("ttft:", "success:", "tail:"))
            ):
                raise ValueError("Invalid first-token diagnostic")
        elif self.model_fields_set & {"diagnostic", "at_limit", "input_tokens"}:
            raise ValueError("Unexpected diagnostic fields")
        if self.goal:
            metric, limit = self.goal.split(":")
            if self.version == 1 or (metric in {"success", "correct"} and int(limit) > 100):
                raise ValueError("Invalid expected result")
        if self.version == 1:
            # A legacy summary cannot distinguish an error from a request never sent.
            if self.success != self.planned or self.model_fields_set & {
                "submitted",
                "finished",
            }:
                raise ValueError("Full report required")
        elif self.submitted != self.planned or self.finished != self.planned:
            raise ValueError("Incomplete run")
        if (
            # The producer rounds milliseconds to four decimal places.
            any(
                t is not None and t * 1_000_000 > self.elapsed_ns + 51
                for t in (self.ttft_ms, self.tail_ms, self.tpot_ms)
            )
            or (
                self.ttft_ms is not None
                and self.tail_ms is not None
                and self.ttft_ms > self.tail_ms
            )
            or (self.output_tokens == self.success and self.tpot_ms is not None)
            or self.success > self.planned
            or self.correct is not None
            and self.correct > self.success
            or self.mod == "baseline"
            and self.arm != "off"
            or (
                self.success == 0
                and (
                    self.output_tokens
                    or any(n is not None for n in (self.ttft_ms, self.tpot_ms, self.tail_ms))
                )
            )
            or self.success > 0
            and (self.ttft_ms is None or self.tail_ms is None or self.output_tokens < self.success)
            or not self.elapsed_ns
        ):
            raise ValueError("Inconsistent experiment summary")
        return self


class Transfer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    challenge: Digest


class Mailbox:
    """Bounded volatile rendezvous. No owner or record data is returned to the CLI."""

    def __init__(self):
        self.items = {}
        self.lock = Lock()

    def _expire(self):
        now = time.monotonic()
        self.items = {k: v for k, v in self.items.items() if v["until"] > now}

    def accept(self, challenge, owner):
        with self.lock:
            self._expire()
            old = self.items.get(challenge)
            if old:
                if old["owner"] != owner:
                    raise HTTPException(409)
                return old["state"], old.get("receipt")
            if (
                len(self.items) >= 256
                or sum(x["owner"] == owner for x in self.items.values()) >= 12
            ):
                raise HTTPException(429)
            self.items[challenge] = dict(
                state="ready", owner=owner, until=time.monotonic() + TIMEOUT
            )
            return "ready", None

    def offer(self, proof, value):
        challenge = sha256(proof.encode("ascii")).hexdigest()
        with self.lock:
            self._expire()
            item = self.items.get(challenge)
            if not item:
                return "waiting"
            if value:
                if item["state"] != "ready":
                    raise HTTPException(409)
                try:
                    row = Receipt.model_validate(value)
                except ValueError:
                    raise HTTPException(422) from None
                item.update(state="received", receipt=row)
            return item["state"]

    def complete(self, challenge, owner):
        with self.lock:
            item = self.items.get(challenge)
            if item and item["owner"] == owner:
                item.pop("receipt", None)
                item["state"] = "saved"


def connect(path, *, create=False):
    if create:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(fd)
    try:
        st = path.lstat()
    except FileNotFoundError:
        # An empty listing must not create files, including during maintenance.
        return None
    if (
        not stat.S_ISREG(st.st_mode)
        or st.st_uid != os.geteuid()
        or st.st_nlink != 1
        or st.st_mode & 0o077
    ):
        raise HTTPException(503)
    return sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=3)


def normalized(receipt):
    return {
        **receipt.model_dump(
            exclude=({"goal"} if receipt.goal is None else set())
            | ({"diagnostic", "at_limit", "input_tokens"} if receipt.version != 3 else set())
        ),
        "version": max(receipt.version, 2),
        "submitted": receipt.planned,
        "finished": receipt.planned,
    }


def save(path, owner, receipt):
    payload = json.dumps(normalized(receipt), sort_keys=True, allow_nan=False)
    connection = connect(path, create=True)
    if connection is None:
        raise HTTPException(503)
    with closing(connection) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS wb_workload_receipts (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, run TEXT NOT NULL,
          created_ms INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(owner,run))""")
        db.execute("CREATE INDEX IF NOT EXISTS wb_receipt_owner ON wb_workload_receipts(owner,seq)")
        prior = db.execute(
            "SELECT payload FROM wb_workload_receipts WHERE owner=? AND run=?",
            (owner, receipt.run),
        ).fetchone()
        if prior:
            try:
                previous = normalized(Receipt.model_validate_json(prior[0]))
            except ValueError:
                # A member can replace an ambiguous v1 summary only with a complete
                # report for the identical run, result and measurements.
                raw = json.loads(prior[0])
                if (
                    receipt.version == 3
                    or raw.get("version") != 1
                    or raw
                    != {
                        **{
                            k: v
                            for k, v in normalized(receipt).items()
                            if k not in {"submitted", "finished"}
                        },
                        "version": 1,
                    }
                ):
                    raise HTTPException(409) from None
                db.execute(
                    "UPDATE wb_workload_receipts SET payload=? WHERE owner=? AND run=?",
                    (payload, owner, receipt.run),
                )
                return {"state": "saved", "duplicate": False}
            if previous != normalized(receipt):
                raise HTTPException(409, "Conflicting receipt")
            return {"state": "saved", "duplicate": True}
        count = db.execute("SELECT COUNT(*) FROM wb_workload_receipts WHERE owner=?", (owner,))
        if count.fetchone()[0] >= 5000:
            raise HTTPException(429)
        db.execute(
            "INSERT INTO wb_workload_receipts (owner,run,created_ms,payload) VALUES(?,?,?,?)",
            (owner, receipt.run, time.time_ns() // 1_000_000, payload),
        )
        return {"state": "saved", "duplicate": False}


def build_workload_router(config):
    router = APIRouter(prefix="/api/workloads/v1")
    transfers = Mailbox()
    from .workload_tools import attach

    # The main database has a closed table contract. Never open it for receipt storage.
    path = config.database.with_name("workload-receipts.sqlite3")

    def writer(member=Depends(require_member)):
        if member.role not in {"researcher", "maintainer", "admin"} or config.maintenance:
            raise HTTPException(403)
        return member

    attach(router, config, writer)
    from .workload_launch import attach_launch

    attach_launch(router, config, writer)

    @router.get("/records")
    def records(
        before: int = Query(2**63 - 1, gt=0, le=2**63 - 1),
        review: bool = False,
        member=Depends(require_member),
    ):
        if review and member.user_id not in config.feedback_reviewer_ids:
            raise HTTPException(403)
        connection = connect(path)
        if connection is None:
            return {
                "items": [],
                "before": None,
                "reviewer": member.user_id in config.feedback_reviewer_ids,
            }
        with closing(connection) as db:
            if not db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_workload_receipts'"
            ).fetchone():
                return {
                    "items": [],
                    "before": None,
                    "reviewer": member.user_id in config.feedback_reviewer_ids,
                }
            query = "SELECT seq,created_ms,payload,owner FROM wb_workload_receipts WHERE seq < ?"
            args = (before,)
            if not review:
                query += " AND owner=?"
                args += (member.user_id,)
            items = []
            # Old compact summaries with missing completion evidence must not leak
            # through the first page, pagination or the reviewer view.
            for seq, at, payload, owner in db.execute(query + " ORDER BY seq DESC", args):
                try:
                    record = Receipt.model_validate_json(payload)
                except ValueError:
                    continue
                items.append(
                    dict(
                        sequence=seq,
                        saved_ms=at,
                        receipt=normalized(record),
                        mine=owner == member.user_id,
                    )
                )
                if len(items) == 51:
                    break
        return {
            "items": items[:50],
            "before": items[49]["sequence"] if len(items) > 50 else None,
            "reviewer": member.user_id in config.feedback_reviewer_ids,
        }

    @router.post("/records")
    def publish(body: Receipt, member=Depends(writer)):
        return save(path, member.user_id, body)

    @router.delete("/records/{run}")
    def withdraw(run: Key, member=Depends(writer)):
        connection = connect(path)
        if connection is None:
            raise HTTPException(404)
        with closing(connection) as db, db:
            removed = db.execute(
                "DELETE FROM wb_workload_receipts WHERE owner=? AND run=?",
                (member.user_id, run),
            )
            if not removed.rowcount:
                raise HTTPException(404)
        return {"state": "withdrawn"}

    @router.post("/accept")
    def accept(body: Transfer, member=Depends(writer)):
        # Require the signed-in browser and a fresh CSRF check again on the committing poll.
        state, item = transfers.accept(body.challenge, member.user_id)
        if item is not None:
            save(path, member.user_id, item)
            transfers.complete(body.challenge, member.user_id)
        return {"state": "saved" if item is not None else state}

    @router.post("/deposit")
    async def deposit(request: Request):
        # A random, single-use terminal proof is required for this write-only in-memory slot.
        # An authenticated member must first accept its digest; no cookie can substitute for it.
        auth = request.headers.getlist("authorization")
        if (
            config.maintenance
            or "cookie" in request.headers
            or len(auth) != 1
            or request.headers.getlist("origin") != [config.origin]
            or not re.fullmatch(r"Workload [a-f0-9]{64}", auth[0])
        ):
            raise HTTPException(403)
        raw = await request.body()
        if len(raw) > 4096 or request.headers.get("content-type") != "application/json":
            raise HTTPException(400)
        try:
            data = json.loads(raw)
        except (ValueError, RecursionError):
            raise HTTPException(400) from None
        if not isinstance(data, dict):
            raise HTTPException(422)
        return {"state": transfers.offer(auth[0][9:], data)}

    return router
