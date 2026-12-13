"""Offline interleavings driven by explicit gates, with timeouts only as deadlock guards."""

import asyncio
import sqlite3
import threading
from collections import Counter
from contextlib import closing
from dataclasses import replace

import pytest

from research_workbench.retrieval.decision_rag import LocalFTS5Index, SourceAccessPolicy
from research_workbench.retrieval.interactive_cache import (
    InteractiveTreeCacheCoordinator,
    InteractiveTreeKey,
    StaleTreeError,
)
from research_workbench.retrieval.tree_builder import build_report_tree
from research_workbench.retrieval.tree_cache import KBTreeCache

KEY = InteractiveTreeKey("alice", "project", "p", 1, "source-v1", "visible-v1")


def tree(text="needle"):
    return build_report_tree({"sections": [{"title": "Notes", "body": text}]}, report_id="r")


def unexpected():
    pytest.fail("unexpected build")


async def read(cache, key=KEY, builder=tree):
    async with cache.acquire(key, builder) as entry:
        return entry


async def until(predicate):
    async with asyncio.timeout(10):
        while not predicate():
            await asyncio.sleep(0.001)


@pytest.fixture
def sqlite_probe(monkeypatch):
    """Track real sqlite handles and every statement, including implicit transactions."""
    main = threading.get_ident()
    calls = Counter()
    on_loop = Counter()
    handles = set()
    lock = threading.Lock()
    connect = sqlite3.connect

    def record(operation):
        with lock:
            calls[operation] += 1
            if threading.get_ident() == main:
                on_loop[operation] += 1

    class Connection(sqlite3.Connection):
        def close(self):
            record("close")
            super().close()
            with lock:
                handles.discard(self)

    def tracked(*args, **kwargs):
        record("connect")
        conn = connect(*args, factory=Connection, **kwargs)
        conn.set_trace_callback(lambda sql: record("execute"))
        with lock:
            handles.add(conn)
        return conn

    monkeypatch.setattr(sqlite3, "connect", tracked)
    yield handles
    assert not handles
    assert all(calls[name] for name in ("connect", "execute", "close"))
    assert not on_loop


def test_hot_acquire_and_release_bypass_two_blocked_workers(sqlite_probe):
    class GatedCache(KBTreeCache):
        def __init__(self):
            super().__init__()
            self.started = [threading.Event(), threading.Event()]
            self.resume = threading.Event()

        def acquire_guarded_lease(self, key, *args, **kwargs):
            if key[0] != KEY.owner_id:
                self.started[int(key[0])].set()
                assert self.resume.wait(10)
            return super().acquire_guarded_lease(key, *args, **kwargs)

    async def scenario():
        native = GatedCache()
        cache = InteractiveTreeCacheCoordinator(native)
        warm = await read(cache)
        tasks = [asyncio.create_task(read(cache, replace(KEY, owner_id=str(i)))) for i in range(2)]
        try:
            await until(lambda: all(event.is_set() for event in native.started))
            async with asyncio.timeout(1):
                assert await read(cache, builder=unexpected) is warm
                assert cache.snapshot_metrics().hits == 1
        finally:
            native.resume.set()
            await asyncio.gather(*tasks)
            await cache.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("budget", [8_000_000, 400_000])
def test_eight_waiters_share_one_build_including_disk_fallback(budget, sqlite_probe):
    async def scenario():
        native = KBTreeCache(max_bytes=budget)
        cache = InteractiveTreeCacheCoordinator(native)
        for group in range(1, 6):
            entered = asyncio.Event()
            resume = threading.Event()
            builds = 0
            holders = 0

            def build():
                nonlocal builds
                builds += 1
                assert resume.wait(10)
                return tree()

            async def reader():
                nonlocal holders
                async with cache.acquire(replace(KEY, generation=group), build) as entry:
                    holders += 1
                    if holders == 8:
                        entered.set()
                    await entered.wait()
                    return entry

            tasks = [asyncio.create_task(reader()) for _ in range(8)]
            await until(lambda: cache.snapshot_metrics().coalesced == 7 * group)
            resume.set()
            entries = await asyncio.wait_for(asyncio.gather(*tasks), 10)
            assert builds == 1
            assert all(entry is entries[0] for entry in entries)
            assert entries[0].users == cache.snapshot_metrics().active_leases == 0
            assert native.stats()["transient_bytes"] == 0
        assert cache.snapshot_metrics().misses == 40
        assert native.stats()["disk_fallbacks"] == (5 if budget == 400_000 else 0)
        await cache.aclose()

    asyncio.run(scenario())


def test_twenty_cancellations_do_not_cancel_invalidation(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        invalidate = native.invalidate_owner
        cache = InteractiveTreeCacheCoordinator(native)
        attempts = 0

        def flaky(owner):
            nonlocal attempts
            attempts += 1
            if attempts % 2:
                raise sqlite3.OperationalError("busy")
            invalidate(owner)

        monkeypatch.setattr(native, "invalidate_owner", flaky)
        for iteration in range(20):
            ready = asyncio.Event()

            async def reader():
                async with cache.acquire(KEY, tree):
                    ready.set()
                    await asyncio.Future()

            task = asyncio.create_task(reader())
            await asyncio.wait_for(ready.wait(), 10)
            assert cache.request_invalidation("alice", reason="logout") == iteration + 1
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            await until(lambda: not cache.snapshot_metrics().pending_invalidations)
            assert not native.has_owner_entries("alice")
            assert not sqlite_probe
        assert attempts == 40
        assert cache.snapshot_metrics().invalidation_retries == 20
        await cache.aclose()

    asyncio.run(scenario())


def test_ten_revocations_during_indexing_never_publish(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        cache = InteractiveTreeCacheCoordinator(native)
        index_tree = LocalFTS5Index.index_tree
        started = threading.Event()
        resume = threading.Event()

        def gated(index, *args, **kwargs):
            index_tree(index, *args, **kwargs)
            started.set()
            assert resume.wait(10)

        monkeypatch.setattr(LocalFTS5Index, "index_tree", gated)
        for group in range(10):
            key = replace(KEY, generation=group + 1)
            started.clear()
            resume.clear()
            tasks = [asyncio.create_task(read(cache, key)) for _ in range(2)]
            await until(started.is_set)
            assert len(sqlite_probe) == 1
            await asyncio.to_thread(cache.request_invalidation, "alice", reason="source changed")
            resume.set()
            for task in tasks:
                with pytest.raises(StaleTreeError):
                    await task
            assert not sqlite_probe
            assert native.stats()["entry_count"] == native.stats()["reserved_bytes"] == 0
            await until(lambda: not cache.snapshot_metrics().pending_invalidations)
            assert (await read(cache, key)).valid
            cache.request_invalidation("alice")
            await until(lambda: not cache.snapshot_metrics().pending_invalidations)
        assert cache.snapshot_metrics().stale_discards == 10
        await cache.aclose()

    asyncio.run(scenario())


def test_revoke_after_publication_before_delivery_and_retry_incomplete_purge(sqlite_probe):
    class GatedDelivery(KBTreeCache):
        attempts = 0

        def acquire_guarded_lease(self, *args, **kwargs):
            seed = super().acquire_guarded_lease(*args, **kwargs)
            published.set()
            assert resume.wait(10)
            return seed

        def invalidate_owner(self, owner):
            self.attempts += 1
            if self.attempts > 1:
                super().invalidate_owner(owner)

    published = threading.Event()
    resume = threading.Event()

    async def scenario():
        native = GatedDelivery()
        cache = InteractiveTreeCacheCoordinator(native)
        task = asyncio.create_task(read(cache))
        await until(published.is_set)
        assert native.has_owner_entries("alice", valid_only=True)
        cache.request_invalidation("alice")
        await until(lambda: not native.has_owner_entries("alice", valid_only=True))
        assert cache.snapshot_metrics().pending_invalidations == 1
        resume.set()
        with pytest.raises(StaleTreeError):
            await task
        await cache.aclose()
        assert cache.snapshot_metrics().invalidation_retries == 1
        assert native.attempts == 2

    asyncio.run(scenario())


def test_cancel_first_waiter_and_fence_queued_owner_before_factory_runs(sqlite_probe):
    started = threading.Event()
    resume = threading.Event()

    def build():
        started.set()
        assert resume.wait(10)
        return tree()

    async def scenario():
        cache = InteractiveTreeCacheCoordinator(max_build_workers=1)
        leader = asyncio.create_task(read(cache, builder=build))
        await until(started.is_set)
        follower = asyncio.create_task(read(cache, builder=unexpected))
        queued = asyncio.create_task(read(cache, replace(KEY, owner_id="bob"), unexpected))
        await until(lambda: cache.snapshot_metrics().in_flight == 2)
        leader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await leader
        cache.request_invalidation("bob")
        resume.set()
        assert (await follower).valid
        with pytest.raises(StaleTreeError):
            await queued
        await cache.aclose()

    asyncio.run(scenario())


def test_four_private_wal_databases_and_per_read_policy(tmp_path, sqlite_probe):
    def update(owner, delete=False):
        with closing(sqlite3.connect(tmp_path / f"agent_kb_{owner}.sqlite3")) as db:
            assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
            if delete:
                db.execute("DELETE FROM docs")
            else:
                db.execute("CREATE TABLE docs(body TEXT)")
                db.execute("INSERT INTO docs VALUES (?)", (owner,))
            db.commit()

    def build(owner):
        with closing(sqlite3.connect(tmp_path / f"agent_kb_{owner}.sqlite3")) as db:
            return tree(" ".join(row[0] for row in db.execute("SELECT body FROM docs")))

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        owners = ("alice", "bob", "carol", "dave")
        entries = {}
        for owner in owners:
            await asyncio.to_thread(update, owner)
            key = replace(KEY, owner_id=owner)
            entries[owner] = await read(cache, key, lambda: build(owner))
        await asyncio.to_thread(update, "alice", True)
        cache.request_invalidation("alice", reason="delete")
        await until(lambda: not cache.snapshot_metrics().pending_invalidations)
        assert cache.snapshot_metrics().entry_count == 3
        for owner in owners:
            key = replace(KEY, owner_id=owner)
            async with cache.acquire(key, lambda: build(owner)) as entry:
                assert (entry is entries[owner]) == (owner != "alice")
                for query in owners:
                    assert bool(await asyncio.to_thread(entry.index.search, query)) == (
                        query == owner and owner != "alice"
                    )
                denied = SourceAccessPolicy(authorized_source_keys=frozenset())
                assert not await asyncio.to_thread(entry.index.search, owner, policy=denied)
        await cache.aclose()

    asyncio.run(scenario())


def test_all_partition_fields_isolate_and_failures_allow_retry(sqlite_probe):
    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        with pytest.raises(ValueError):
            await read(cache, builder=lambda: int("bad"))
        for key in (
            KEY,
            replace(KEY, scope="private"),
            replace(KEY, project_id=None),
            replace(KEY, generation=2),
            replace(KEY, source_version="v2"),
            replace(KEY, visibility_fingerprint="v2"),
        ):
            await read(cache, key)
        assert cache.snapshot_metrics().entry_count == 6
        await cache.aclose()

    asyncio.run(scenario())


def test_cancelled_waiters_and_close_leave_no_tasks_threads_or_pins(sqlite_probe):
    async def scenario():
        before = asyncio.all_tasks()
        for _ in range(5):
            cache = InteractiveTreeCacheCoordinator()
            gate = threading.Event()
            started = threading.Event()

            def build():
                started.set()
                assert gate.wait(10)
                return tree()

            async with cache.acquire(KEY, tree):
                task = asyncio.create_task(read(cache, replace(KEY, owner_id="bob"), build))
                await until(started.is_set)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                cache.request_invalidation("alice")
                assert cache.request_invalidation("alice") == 2
                with pytest.raises(StaleTreeError):
                    await read(cache)
                close = asyncio.create_task(cache.aclose())
                await asyncio.sleep(0)
                close.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await close
                gate.set()
            await asyncio.wait_for(cache.aclose(), 10)
            stats = cache.snapshot_metrics()
            assert (
                stats.active_leases
                == stats.entry_count
                == stats.in_flight
                == stats.pending_invalidations
                == 0
            )
            assert not sqlite_probe
            assert asyncio.all_tasks() == before
            assert not any(
                t.name.startswith(("tree-build", "tree-maintenance")) for t in threading.enumerate()
            )

    asyncio.run(scenario())
