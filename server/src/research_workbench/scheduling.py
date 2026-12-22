"""Optional placement for GIL-bound HTTP workers on a dedicated server loop.

Short SQL, file and Python operations repeatedly hand off the interpreter
lock. Keeping the two offload pools on one logical CPU can substantially
reduce that cost. The event loop, native processes and other services retain
the scheduler's full choice. No machine-specific CPU number is configured.
"""

import asyncio
import logging
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import partial
from threading import local

MODES = ("default", "compact")
_worker = local()
_log = logging.getLogger(__name__)


def _candidate():
    if sys.platform != "linux" or not hasattr(os, "sched_setaffinity"):
        return None
    import ctypes

    try:
        granted = os.sched_getaffinity(0)
        # Follow the kernel's own placement even in a sparse cpuset.
        current = ctypes.CDLL(None).sched_getcpu()
        if len(granted) > 1 and current in granted:
            return current
    except (AttributeError, OSError):
        pass
    return None


def _place(cpu):
    # pid=0 targets just this thread. A CPU can disappear between pool
    # creation and first use. Never poison the executor in that case.
    try:
        original = os.sched_getaffinity(0)
        if cpu not in original or len(original) == 1:
            return
        os.sched_setaffinity(0, {cpu})
        _worker.original = original
    except OSError:
        _log.warning("HTTP worker using system CPU placement")


def configure_http_workers(mode):
    """Called during startup, before submitting any work to the server loop."""
    if mode not in MODES:
        raise ValueError("unsupported HTTP scheduling mode")
    if mode == "default":
        return None
    cpu = _candidate()
    if cpu is None:
        _log.warning("Compact HTTP scheduling unavailable")
        return None
    initializer = partial(_place, cpu)
    # The single-process runner owns the loop. asyncio shuts this pool down
    # after lifespan has drained the application and its dedicated HTTP pool.
    asyncio.get_running_loop().set_default_executor(
        ThreadPoolExecutor(
            max_workers=12, thread_name_prefix="workbench-io", initializer=initializer
        )
    )
    return initializer


@contextmanager
def native_capacity():
    """Do not pass a worker's narrow mask down to CPU-intensive children."""
    original = getattr(_worker, "original", None)
    restore = None
    if original:
        try:
            current = os.sched_getaffinity(0)
            if current < original:
                os.sched_setaffinity(0, original)
                restore = current
        except OSError:
            _log.warning("Native worker using inherited CPU placement")
    try:
        yield
    finally:
        if restore:
            try:
                os.sched_setaffinity(0, restore)
            except OSError:
                # The allowed set may have changed. Let Linux reschedule.
                _worker.original = None
                _log.warning("HTTP worker CPU placement changed")
