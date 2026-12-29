"""Run the actual FD parser on macOS without unsupported RLIMIT_AS.

Only explicit test subprocesses invoke this entry point; Linux never does.
CPU, file size, open-file limits, original FD/hash checks and parser remain real.
"""

import resource
import runpy
import sys

if sys.platform == "linux":
    raise RuntimeError("portable test entry point must not run on Linux")

original = resource.setrlimit


def limits(kind, value):
    if kind != resource.RLIMIT_AS:
        original(kind, value)


resource.setrlimit = limits
runpy.run_module("research_workbench.local_files.parse_process", run_name="__main__")
