"""Discover the matching, private offline build without user-provided paths."""

import json
import os
import sys
from hashlib import sha256
from importlib.metadata import distribution
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .build_provenance import read_build_commit

RESEARCH = "4f3dbe5071343338e1b1307dbf7719d6ce5c9c51"
SOURCES = ["GSM8K", "MBPP", "BIGCODEBENCH"]


def locate(prefix, web, direct):
    # The installed wheel records the exact file URL used by pip. The other
    # layouts support immutable releases moved as a whole before installation.
    if direct:
        url = urlsplit(json.loads(direct)["url"])
        if url.scheme == "file" and not url.netloc and url.path.endswith(".whl"):
            yield Path(unquote(url.path)).parent
    yield prefix
    yield prefix.parent / "backend-release"
    if web:
        yield web.resolve().parent / "backend-release"


def verified(root, commit):
    bundle = root / "workload-runtime"
    data = json.loads((bundle / "release.json").read_bytes())
    if (
        not commit
        or data.get("website") != commit
        or data.get("research") != RESEARCH
        or data.get("sources") != SOURCES
        or data.get("smoke_requests") != 6
        or data.get("registered_requests") != 32
    ):
        raise ValueError("Workload runtime and website do not match")
    runtime = bundle / ".studio-runtime"
    home = runtime / "inputs"
    deps = runtime / "web-deps"
    python = runtime / "env/bin/python"
    if not (
        os.access(python, os.X_OK) and deps.is_dir() and home.is_dir() and len(data["pins"]) == 4
    ):
        raise ValueError("Incomplete private workload runtime")
    for key, digest in data["pins"].items():
        path = (home / key).resolve()
        if home.resolve() not in path.parents or sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("Invalid workload material")
    return dict(
        STUDIO_WEB_PYTHON=str(python),
        STUDIO_WEB_DEPS=str(deps),
        STUDIO_WEB_PUBLIC_SOURCES=",".join(SOURCES),
        STUDIO_WEB_HOME=str(home),
    )


def activate(config):
    commit = read_build_commit()
    if not commit:
        return
    direct = distribution("research-workbench-website").read_text("direct_url.json")
    for root in locate(Path(sys.prefix), config.web_dir, direct):
        if (root / "workload-runtime").is_dir():
            os.environ.update(verified(root, commit))
            return
    raise ValueError("Private release is missing its matching workload-runtime directory")
