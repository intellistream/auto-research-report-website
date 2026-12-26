"""Private runtime discovery is tied to the installed website commit."""

import json
from hashlib import sha256

import pytest

from research_workbench import workload_release as release


def test_matching_release_and_no_fallback_on_changed_inputs(tmp_path):
    root = tmp_path / "release"
    bundle = root / "workload-runtime"
    folder = bundle / ".studio-runtime"
    binary = folder / "env/bin/python"
    binary.parent.mkdir(parents=True)
    binary.touch(mode=0o700)
    (folder / "web-deps").mkdir()
    home = folder / "inputs"
    home.mkdir()
    pins = {}
    for key in ("a", "b", "c", "d"):
        (home / key).write_bytes(key.encode())
        pins[key] = sha256(key.encode()).hexdigest()
    direct = json.dumps({"url": (root / "backend.whl").as_uri()})
    assert next(release.locate(tmp_path, None, direct)) == root
    receipt = dict(
        website="a" * 40,
        research=release.RESEARCH,
        sources=release.SOURCES,
        smoke_requests=6,
        registered_requests=32,
        pins=pins,
    )
    (bundle / "release.json").write_text(json.dumps(receipt))
    env = release.verified(root, "a" * 40)
    assert env["STUDIO_WEB_HOME"] == str(home)
    with pytest.raises(ValueError):
        release.verified(root, "b" * 40)
    (home / "b").write_bytes(b"wrong")
    with pytest.raises(ValueError):
        release.verified(root, "a" * 40)
