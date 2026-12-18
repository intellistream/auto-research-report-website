"""Reject an async read handoff if a local writer overlapped its validation.

This is a negative guard, never an authorization cache. Callers still validate
live permissions and provenance; the loop only checks this in-memory stamp.
Weak entries retain no database content and disappear after the last observer.
"""

import threading
import weakref
from contextlib import contextmanager
from pathlib import Path

_LOCK = threading.RLock()
_FENCES = {}


class ReadFence:
    def __init__(self):
        self._lock = threading.Lock()
        self._revision = self._writers = 0

    def snapshot(self):
        with self._lock:
            return self._revision if not self._writers else None

    def unchanged(self, revision):
        with self._lock:
            return revision is not None and not self._writers and revision == self._revision

    def changed(self):
        with self._lock:
            self._revision += 1

    @contextmanager
    def writing(self):
        with self._lock:
            self._writers += 1
            self._revision += 1
        try:
            yield
        finally:
            with self._lock:
                self._writers -= 1
                self._revision += 1


def read_fence(data_dir, owner):
    key = (str(Path(data_dir).absolute()), owner)
    with _LOCK:
        previous = _FENCES.get(key)
        fence = previous() if previous is not None else None
        if fence is None:
            fence = ReadFence()

            def remove(reference):
                with _LOCK:
                    if _FENCES.get(key) is reference:
                        del _FENCES[key]

            _FENCES[key] = weakref.ref(fence, remove)
        return fence
