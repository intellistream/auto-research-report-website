"""Regression checks for CI collection partitioning and worker manifests."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from ci_backend_shard import fingerprint, partition, verify_manifests


def test_partition_is_deterministic_and_file_affine():
    ids = [
        "tests/test_a.py::test_x",
        "tests/test_a.py::test_y",
        "tests/test_b.py::test_x",
        "tests/test_c.py::test_x",
    ]
    shards = partition(ids, 2)
    assert shards == partition(list(reversed(ids)), 2)
    assert sorted(node for shard in shards for node in shard) == sorted(ids)
    assert any(set(ids[:2]).issubset(shard) for shard in shards)
    with pytest.raises(ValueError):
        partition(ids + ids, 2)
    with pytest.raises(ValueError):
        partition(ids, 4)


def test_expensive_request_corpus_is_not_packed_with_other_slow_modules():
    # Request module sizes from Website run 52489239753, plus a synthetic
    # large parser suite: only the real request corpus needs its measured cost.
    counts = {
        "test_agent_answer_policy.py": 363,
        "test_phase2c_backend_glue.py": 178,
        "test_p0_4_upgrade_rollback.py": 88,
        "test_turn_loop_unified.py": 102,
        "test_long_paper_synthesis.py": 85,
        "test_conversation_materials.py": 23,
        "test_fast_parser.py": 500,
    }
    ids = [
        f"tests/{name}::test_case[{index}]"
        for name, size in counts.items()
        for index in range(size)
    ]
    shards = partition(ids, 4)
    request_shard = next(
        shard for shard in shards if "tests/test_agent_answer_policy.py::test_case[0]" in shard
    )
    assert {node.split("::", 1)[0] for node in request_shard} == {
        "tests/test_agent_answer_policy.py"
    }


def test_request_modes_share_neither_a_shard_nor_a_split_with_unrelated_modules():
    corpus = "tests/test_agent_answer_policy.py::"
    primary = [
        corpus + name for name in ("test_static", "test_a[legacy]", "test_b[legacy-unified]")
    ]
    unified = [corpus + name for name in ("test_a[unified]", "test_b[unified-legacy]")]
    other = [
        f"tests/nested/test_agent_answer_policy.py::test_a[{m}]" for m in ("legacy", "unified")
    ]
    ids = primary + unified + other + ["tests/test_extra.py::test_a"]
    shards = partition(ids, 4)
    assert shards == partition(list(reversed(ids)), 4)
    assert sorted(primary) in shards
    assert sorted(unified) in shards
    assert sorted(other) in shards
    assert sorted(node for shard in shards for node in shard) == sorted(ids)


def test_verify_rejects_invalid_union_and_missing_workers(tmp_path):
    ids = ["tests/test_a.py::test_x", "tests/test_b.py::test_x"]
    for i, selected in enumerate(partition(ids, 2)):
        for w in range(2):
            (tmp_path / f"shard-{i}-gw{w}.json").write_text(
                json.dumps(
                    {
                        "index": i,
                        "count": 2,
                        "worker": f"gw{w}",
                        "fullCount": len(ids),
                        "fullDigest": fingerprint(ids),
                        "selected": selected,
                    }
                ),
                encoding="utf-8",
            )
    assert verify_manifests(tmp_path, 2, 2) == (2, [1, 1])
    path = tmp_path / "shard-0-gw1.json"
    original = path.read_text(encoding="utf-8")
    path.unlink()
    with pytest.raises(ValueError):
        verify_manifests(tmp_path, 2, 2)
    path.write_text(original, encoding="utf-8")
    for w in range(2):
        path = tmp_path / f"shard-0-gw{w}.json"
        row = json.loads(path.read_text(encoding="utf-8"))
        row["selected"] = partition(ids, 2)[1]
        path.write_text(json.dumps(row), encoding="utf-8")
    with pytest.raises(ValueError):
        verify_manifests(tmp_path, 2, 2)


@pytest.mark.parametrize("count", [2, 4])
@pytest.mark.parametrize("with_modes", [False, True])
def test_real_xdist_workers_collect_disjoint_shards(tmp_path, count, with_modes):
    suite = tmp_path / "tests"
    suite.mkdir()
    for i in range(4):
        (suite / f"test_{i}.py").write_text(
            "import pytest\n@pytest.mark.parametrize('x', [0, 1, 2])\n"
            "def test_case(x):\n    assert x >= 0\n",
            encoding="utf-8",
        )
    env = dict(os.environ)
    if with_modes:
        (suite / "test_agent_answer_policy.py").write_text(
            "import pytest\n@pytest.fixture(params=['legacy', 'unified'])\n"
            "def mode(request):\n    return request.param\n"
            "@pytest.mark.parametrize('x', [0, 1, 2, 3])\n"
            "def test_request(mode, x):\n    assert mode and x >= 0\n",
            encoding="utf-8",
        )
    env["PYTHONPATH"] = str(Path(__file__).resolve().parent)
    manifests = tmp_path / "manifests"
    for index in range(count):
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                "-p",
                "ci_backend_shard",
                "-n",
                "2",
                "--dist=loadfile",
                "--max-worker-restart=0",
                "--ci-shard-index",
                str(index),
                "--ci-shard-count",
                str(count),
                "--ci-shard-manifest-dir",
                str(manifests),
                str(suite),
            ],
            cwd=tmp_path,
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert result.returncode == 0, result.stdout + result.stderr
    if not with_modes:
        assert verify_manifests(manifests, count, 2) == (12, [12 // count] * count)
        return
    total, sizes = verify_manifests(manifests, count, 2)
    assert total == sum(sizes) == 20
    selected = [
        json.loads(path.read_text(encoding="utf-8"))["selected"]
        for path in manifests.glob("shard-*-gw0.json")
    ]
    assert sorted(sum("test_request" in node for node in shard) for shard in selected) == [
        *([0] * (count - 2)),
        4,
        4,
    ]
