"""Prepare the private companion during release. Never run in the HTTP process."""

import json
import os
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

RESEARCH = "https://github.com/intellistream/llm-workload-mod-evidence.git"
PIN = "e92c0574cfeb36d444a9c359e9b3a6efcb8ba683"


def prepare(output, commit):
    directory = output / "workload-runtime"
    # Keep the private checkout and inputs outside the wheel and the static web tree.
    python = shutil.which("python3.12")
    if not python:
        raise RuntimeError("The private build requires Python 3.12")
    env = dict(
        os.environ, GIT_TERMINAL_PROMPT="0", GIT_LFS_SKIP_SMUDGE="1", PYTHONDONTWRITEBYTECODE="1"
    )
    with TemporaryDirectory(dir=output) as temp:
        root = Path(temp)

        def git(*args):
            return subprocess.check_output(["git", "-C", temp, *args], env=env, timeout=360)

        git("init", "-q")
        git("remote", "add", "origin", RESEARCH)
        git("sparse-checkout", "init", "--cone")
        git("sparse-checkout", "set", "workload-preparation")
        git("fetch", "--filter=blob:none", "--no-tags", "--depth=1", "origin", PIN)
        git("checkout", "--detach", "-q", PIN)
        if git("rev-parse", "HEAD").decode().strip() != PIN:
            raise RuntimeError("Research revision mismatch")
        dest = root / "runtime"
        dest.mkdir()
        source = dest / "workload-preparation"
        (root / "workload-preparation").rename(source)
        subprocess.run(
            [python, "-I", str(source / "tools/prepare_server.py"), "--for-site"],
            check=True,
            cwd=dest,
            env=env,
            timeout=1800,
        )
        runtime = dest / ".studio-runtime"
        proof = json.loads((runtime / "verified.json").read_bytes())
        if (proof["smoke_requests"], proof["registered_requests"]) != (6, 32):
            raise RuntimeError("Both private workload probes are required")
        for repo in runtime.glob("bench-*/.git"):
            repo.rename(root / "benchmark-git")
        # Run after relocation: a virtual environment with stale absolute source
        # paths must fail here rather than after promotion.
        dest.rename(directory)
        write_receipt(directory, commit, proof)
    return PIN


def write_receipt(directory, commit, proof):
    runtime = directory / ".studio-runtime"
    inputs = runtime / "inputs"
    env = {
        "HOME": str(inputs),
        "LOCALAPPDATA": str(inputs),
        "HF_HUB_OFFLINE": "1",
        "PATH": os.defpath,
        "STUDIO_WEB_DEPS": str(runtime / "web-deps"),
        "STUDIO_WEB_PUBLIC_SOURCES": ",".join(proof["sources"]),
    }
    python = runtime / "env/bin/python"
    check = """from pathlib import Path
import sys
from llm_serving_workloads.studio import web_plan
from vllm_hust_benchmark import studio_web_export
root=Path(sys.argv[1]).resolve()
for module in (web_plan,studio_web_export):
    if root not in Path(module.__file__).resolve().parents: raise ValueError("Non-portable site runtime")
"""
    subprocess.run(
        [str(python), "-I", "-B", "-c", check, str(directory)], env=env, check=True, timeout=90
    )
    (directory / "release.json").write_text(
        json.dumps(dict(website=commit, research=PIN, **proof), sort_keys=True) + "\n"
    )
