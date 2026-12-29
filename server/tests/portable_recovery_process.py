"""Reuse stable-file test I/O for explicit macOS recovery CLI subprocesses.

This certifies CLI/business behavior only, not Linux inotify or writer probes.
Production and Linux tests never invoke this entry point.
"""

import sys
import tempfile
import warnings
from contextlib import contextmanager
from pathlib import Path

from starlette.exceptions import StarletteDeprecationWarning

from research_workbench.agent_storage import recovery
from research_workbench.operations import main

with warnings.catch_warnings():
    # Fixture-only imports include TestClient; keep its unrelated deprecation
    # warning out of the CLI's canonical stderr. ResourceWarnings remain errors.
    warnings.simplefilter("ignore", DeprecationWarning)
    warnings.simplefilter("ignore", StarletteDeprecationWarning)
    from test_turn_loop_unified import portable_file_opening

if sys.platform == "linux":
    raise RuntimeError("portable test entry point must not run on Linux")

tempfile.tempdir = str(Path(tempfile.gettempdir()).resolve())
with contextmanager(portable_file_opening.__wrapped__)():
    recovery._assert_no_writers = lambda *args, **kwargs: None
    main()
