"""Optional per-event-loop coordination for an exclusively owned KBTreeCache.

Construct on the serving loop. Invalidation and metrics may also be called from
control threads. Authorization stays with the caller, including on cache hits.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import AsyncIterator, Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from functools import partial

from .tree_builder import KBTree
from .tree_cache import CacheIdentity, KBTreeCache, TreeCacheEntry, TreeLease


class StaleTreeError(RuntimeError):
    """Discard this read. Reauthorize and resolve a fresh key before retrying."""


@dataclass(frozen=True, slots=True)
class InteractiveTreeKey:
    """Immutable source and visibility identity. Never store authorization decisions."""

    owner_id: str
    scope: str
    project_id: str | None
    generation: int
    source_version: str
    visibility_fingerprint: str

    def identity(self) -> CacheIdentity:
        """Map the complete partition to the bounded native fingerprint field."""
        fields = (self.scope, self.project_id, self.source_version, self.visibility_fingerprint)
        required = (self.scope, self.source_version, self.visibility_fingerprint)
        if any(not isinstance(v, str) or not v for v in required) or (
            self.project_id is not None
            and (not isinstance(self.project_id, str) or not self.project_id)
        ):
            raise ValueError("invalid interactive tree partition")
        digest = hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode()).hexdigest()
        return self.owner_id, self.generation, digest


@dataclass(frozen=True, slots=True)
class CacheMetrics:
    """Point-in-time counters. Misses include followers. Active leases count readers."""

    entry_count: int
    active_leases: int
    in_flight: int
    pending_invalidations: int
    hits: int
    misses: int
    coalesced: int
    stale_discards: int
    invalidation_retries: int


@dataclass
class _Flight:
    result: asyncio.Future[TreeLease] = field(init=False)
    waiters: int = 0


class InteractiveTreeCacheCoordinator:
    """Single-flight builds with a dedicated worker for release and invalidation.

    One coordinator owns its native cache. Do not share it with direct callers.
    Exit reader contexts before awaiting aclose(). All async APIs use the creating loop.
    """

    def __init__(
        self, tree_cache: KBTreeCache | None = None, *, max_build_workers: int = 2
    ) -> None:
        self._loop = asyncio.get_running_loop()
        self._cache = tree_cache if tree_cache is not None else KBTreeCache()
        self._builders = ThreadPoolExecutor(max_build_workers, thread_name_prefix="tree-build")
        self._maintenance = ThreadPoolExecutor(1, thread_name_prefix="tree-maintenance")
        self._epochs: dict[str, int] = {}
        self._pending: set[str] = set()
        self._invalidators: set[asyncio.Task[None]] = set()
        self._flights: dict[tuple[CacheIdentity, int], _Flight] = {}
        self._active = self._hits = self._misses = self._coalesced = 0
        self._stale = self._retries = 0
        self._closing: asyncio.Task[None] | None = None
        self._changed = asyncio.Event()

    def snapshot_metrics(self) -> CacheMetrics:
        """Read process-local counters without filesystem or database access."""
        with self._cache.metadata():
            return CacheMetrics(
                self._cache.stats()["entry_count"],
                self._active,
                len(self._flights),
                len(self._pending),
                self._hits,
                self._misses,
                self._coalesced,
                self._stale,
                self._retries,
            )

    def request_invalidation(self, owner_id: str, *, reason: str = "") -> int:
        """Fence immediately from any thread. Coalesce cleanup, never retain reason text."""
        if not isinstance(owner_id, str) or not 1 <= len(owner_id) <= 128:
            raise ValueError("invalid owner")
        with self._cache.metadata():
            if self._closing is not None:
                raise RuntimeError("coordinator closing")
            epoch = self._epochs.get(owner_id, 0) + 1
            self._epochs[owner_id] = epoch
            if owner_id not in self._pending:
                self._pending.add(owner_id)
                self._loop.call_soon_threadsafe(self._schedule, owner_id)
            return epoch

    def _schedule(self, owner: str) -> None:
        task = self._loop.create_task(self._invalidate(owner))
        self._invalidators.add(task)
        task.add_done_callback(self._invalidators.discard)

    def _purge(self, owner: str) -> None:
        self._cache.invalidate_owner(owner)
        if self._cache.has_owner_entries(owner, valid_only=True):
            raise RuntimeError("owner invalidation incomplete")

    def _owner_busy(self, owner: str) -> bool:
        # The pending fence prevents new checkouts. A stale builder may still
        # own an unpublished connection until it reaches the publication guard.
        with self._cache.metadata():
            return self._cache.has_owner_entries(owner) or any(
                identity[0] == owner for identity, _ in self._flights
            )

    async def _invalidate(self, owner: str) -> None:
        delay = 0.005
        while True:
            with self._cache.metadata():
                epoch = self._epochs[owner]
            try:
                await self._loop.run_in_executor(self._maintenance, self._purge, owner)
                # Invalid pins stay charged until the last reader exits. Do not
                # repeatedly invalidate the whole cache while waiting for them.
                while await self._loop.run_in_executor(self._maintenance, self._owner_busy, owner):
                    await asyncio.sleep(delay)
                    delay = min(0.1, delay * 2)
                    with self._cache.metadata():
                        if self._epochs[owner] != epoch:
                            break
                with self._cache.metadata():
                    if self._epochs[owner] == epoch:
                        self._pending.remove(owner)
                        self._changed.set()
                        return
            except Exception:
                with self._cache.metadata():
                    self._retries += 1
                await asyncio.sleep(delay)
                delay = min(0.5, delay * 2)

    def _guard(self, owner: str, epoch: int) -> None:
        # Caller holds the native metadata lock, also at the publication point.
        if self._epochs.get(owner, 0) != epoch or self._closing is not None:
            self._stale += 1
            raise StaleTreeError("tree epoch expired")

    def _retire(self, token: tuple[CacheIdentity, int], flight: _Flight) -> None:
        # Keep a seed pin until every waiter has cloned it or cancelled. If all
        # cancel early the done callback still consumes errors and releases it.
        with self._cache.metadata():
            if flight.waiters or not flight.result.done() or self._flights.get(token) is not flight:
                return
            del self._flights[token]
            if not flight.result.cancelled() and flight.result.exception() is None:
                self._loop.run_in_executor(self._maintenance, flight.result.result().release)
            self._changed.set()

    async def _checkout(
        self, key: InteractiveTreeKey, builder: Callable[[], KBTree], builder_bytes: int | None
    ) -> TreeLease:
        identity = key.identity()
        owner = key.owner_id
        with self._cache.metadata():
            if self._closing is not None:
                raise RuntimeError("coordinator closing")
            if owner in self._pending:
                raise StaleTreeError("owner invalidation pending")
            epoch = self._epochs.get(owner, 0)
            lease = self._cache.acquire_hot_lease(*identity)
            if lease is not None:
                self._hits += 1
                self._active += 1
                return lease
            self._misses += 1
            token = (identity, epoch)
            flight = self._flights.get(token)
            if flight is None:
                build = partial(
                    self._cache.acquire_guarded_lease,
                    identity,
                    builder,
                    builder_bytes=builder_bytes,
                    check_epoch=partial(self._guard, owner, epoch),
                )
                flight = self._flights[token] = _Flight()
                try:
                    flight.result = self._loop.run_in_executor(self._builders, build)
                except BaseException:
                    del self._flights[token]
                    raise
                flight.result.add_done_callback(lambda _: self._retire(token, flight))
            else:
                self._coalesced += 1
            flight.waiters += 1
        try:
            seed = await asyncio.shield(flight.result)
            with self._cache.metadata():
                self._guard(owner, epoch)
                lease = seed.retain()
                self._active += 1
                return lease
        finally:
            with self._cache.metadata():
                flight.waiters -= 1
                self._retire(token, flight)

    def _released(self, _: asyncio.Future[None]) -> None:
        with self._cache.metadata():
            self._active -= 1
            self._changed.set()

    @asynccontextmanager
    async def acquire(
        self,
        key: InteractiveTreeKey,
        builder: Callable[[], KBTree],
        *,
        builder_bytes: int | None = None,
    ) -> AsyncIterator[TreeCacheEntry]:
        """Lease a tree. Run index searches on workers and recheck access before delivery."""
        if asyncio.get_running_loop() is not self._loop:
            raise RuntimeError("wrong event loop")
        lease = await self._checkout(key, builder, builder_bytes)
        try:
            yield lease.entry
        finally:
            released = self._loop.run_in_executor(self._maintenance, lease.release)
            released.add_done_callback(self._released)
            await asyncio.shield(released)

    async def _drain(self) -> None:
        while True:
            self._changed.clear()
            with self._cache.metadata():
                if not (self._active or self._flights or self._pending):
                    break
            await self._changed.wait()
        await asyncio.gather(*self._invalidators)
        try:
            # FIFO behind every seed release, including abandoned builds.
            await self._loop.run_in_executor(self._maintenance, self._cache.close)
        finally:
            await asyncio.to_thread(self._builders.shutdown)
            await asyncio.to_thread(self._maintenance.shutdown)

    async def aclose(self) -> None:
        """Reject new work, drain pins and invalidations, and join both pools once."""
        if asyncio.get_running_loop() is not self._loop:
            raise RuntimeError("wrong event loop")
        with self._cache.metadata():
            if self._closing is None:
                self._closing = self._loop.create_task(self._drain())
        await asyncio.shield(self._closing)
