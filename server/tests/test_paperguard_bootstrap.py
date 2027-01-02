"""Exercise the deployment helper with in-memory identities, ACLs and service markers only."""

import hashlib
import importlib.util
import os
import stat
import subprocess
from pathlib import Path
from types import SimpleNamespace as Record
from unittest.mock import Mock, patch

import pytest

BUNDLE = Path(__file__).resolve().parents[2] / "deploy" / "phase2d"
HELPER = BUNDLE / "paperguard_accounts.py"
PATCH = BUNDLE / "paperguard-bootstrap.patch"


@pytest.fixture
def tool():
    spec = importlib.util.spec_from_file_location("paperguard_accounts", HELPER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.execute = module.run
    module.run = Mock(side_effect=AssertionError("unexpected system command"))
    return module


def user(name, number):
    return Record(
        pw_name=name,
        pw_uid=number,
        pw_gid=number,
        pw_shell="/usr/sbin/nologin",
        pw_dir="/nonexistent",
    )


def group(name, number):
    return Record(gr_name=name, gr_gid=number, gr_mem=[])


@pytest.fixture
def site(tool):
    users = {"wbpgregistry": user("wbpgregistry", 977)}
    groups = {"wbpgregistry": group("wbpgregistry", 977)}
    tool.pwd = Record(
        getpwnam=users.__getitem__,
        getpwuid=lambda uid: {p.pw_uid: p for p in users.values()}[uid],
        getpwall=users.values,
    )
    tool.grp = Record(
        getgrnam=groups.__getitem__,
        getgrgid=lambda gid: {g.gr_gid: g for g in groups.values()}[gid],
        getgrall=groups.values,
    )
    tool.os = Record(getgrouplist=lambda name, gid: [gid])
    tool.protected = Mock()
    base = {
        "user:": "rwx",
        "user:977": "--x",
        "user:918": "--x",
        "other:": "---",
        "default:user:": "rwx",
        "default:group:": "---",
        "default:other:": "---",
    }
    acls = {
        tool.HOME: {**base, "group:": "r-x", "mask:": "r-x"},
        tool.WB: {**base, "group:": "---", "mask:": "--x"},
    }
    writes = []

    def run(argv):
        path = Path(argv[-1])
        if argv[0] == "/usr/bin/getfacl":
            assert argv[1:3] == ["-cpnE", "--"]
            return "".join(f"{key}:{value}\n" for key, value in acls[path].items())
        writes.append(argv)
        if argv[0] == "/usr/sbin/groupadd":
            groups[argv[-1]] = group(argv[-1], int(argv[-2]))
        elif argv[0] == "/usr/sbin/useradd":
            users[argv[-1]] = user(argv[-1], int(argv[argv.index("--uid") + 1]))
        else:
            assert argv[:3] == ["/usr/bin/setfacl", "--no-mask", "-m"]
            assert argv[4] == "--"
            acls[path].update(entry.rsplit(":", 1) for entry in argv[3].split(","))

    tool.run = run
    return Record(users=users, groups=groups, acls=acls, writes=writes)


def test_dry_run_create_exact_dedicated_identity_and_read_back(tool, site):
    original = {p: acl.copy() for p, acl in site.acls.items()}
    assert tool.restore(["registry"])["ready"]
    plan = tool.restore(["postgres"])
    assert plan["missingUsers"] == ["postgres"] and plan["changedParents"] == 2
    assert not plan["ready"] and not site.writes
    assert tool.restore(["postgres"], apply=True)["ready"]
    assert site.writes == [
        ["/usr/sbin/groupadd", "--system", "--gid", "974", "pgledger"],
        [
            "/usr/sbin/useradd",
            "--system",
            "--no-create-home",
            "--no-user-group",
            "--no-log-init",
            "--gid",
            "974",
            "--uid",
            "974",
            "--home-dir",
            "/nonexistent",
            "--shell",
            "/usr/sbin/nologin",
            "pgledger",
        ],
        ["/usr/bin/setfacl", "--no-mask", "-m", "user:974:--x", "--", "/root"],
        ["/usr/bin/setfacl", "--no-mask", "-m", "user:974:--x", "--", "/root/workbench"],
    ]
    for path, acl in original.items():
        assert site.acls[path] == {**acl, "user:974": "--x"}
    assert not tool.restore(["registry", "postgres"], apply=True)["applied"]
    assert len(site.writes) == 4


def test_recreated_container_restores_only_enabled_registry_and_base_traversal(tool, site):
    site.users.clear()
    site.groups.clear()
    for uid, name in enumerate(tool.STANDARD, 988):
        site.users[name] = user(name, uid)
    for acl in site.acls.values():
        del acl["user:977"]
    assert tool.restore(["registry"], bootstrap=True, apply=True)["applied"]
    assert site.writes[0][-2:] == ["977", "wbpgregistry"]
    assert "pgledger" not in site.users
    for acl in site.acls.values():
        assert all(acl[f"user:{uid}"] == "--x" for uid in (918, 977, *range(988, 994)))
        assert "user:974" not in acl


@pytest.mark.parametrize(
    "conflict",
    [
        "uid",
        "gid",
        "assigned_gid",
        "member",
        "name",
        "home",
        "shell",
        "primary",
        "extra",
        "named",
        "mask",
        "other",
    ],
)
def test_conflict_on_either_role_or_parent_stops_before_writes(tool, site, conflict):
    registry = site.users["wbpgregistry"]
    if conflict == "uid":
        site.users["busy"] = user("busy", 974)
    if conflict == "gid":
        site.groups["busy"] = group("busy", 974)
    if conflict == "assigned_gid":
        site.users["busy"] = user("busy", 941)
        site.users["busy"].pw_gid = 974
    if conflict == "member":
        site.groups["wbpgregistry"].gr_mem = ["pgledger"]
    if conflict == "name":
        site.users["pgledger"] = user("pgledger", 941)
    if conflict == "home":
        registry.pw_dir = "/tmp"
    if conflict == "shell":
        registry.pw_shell = "/bin/bash"
    if conflict == "primary":
        registry.pw_gid = 0
    if conflict == "extra":
        tool.os.getgrouplist = lambda *args: [977, 991]
    if conflict == "named":
        site.acls[tool.WB]["user:977"] = "r-x"
    if conflict == "mask":
        site.acls[tool.WB]["mask:"] = "---"
    if conflict == "other":
        site.acls[tool.WB]["other:"] = "--x"
    with pytest.raises(ValueError):
        tool.restore(["postgres", "registry"], apply=True)
    assert not site.writes


def test_acl_readback_detects_loss_of_unrelated_entry(tool, site):
    del site.acls[tool.WB]["user:977"]
    run = tool.run

    def drop_entry(argv):
        result = run(argv)
        if argv[0] == "/usr/bin/setfacl":
            del site.acls[tool.WB]["user:918"]
        return result

    tool.run = drop_entry
    with pytest.raises(ValueError, match="readback"):
        tool.restore(["registry"], apply=True)


def test_unextended_ancestor_keeps_group_rights(tool):
    acl = {"user:": "rwx", "group:": "---", "other:": "---"}
    assert tool.changes(tool.WB, acl, {974}) == {"user:974": "--x", "mask:": "--x"}
    assert tool.changes(tool.HOME, {**acl, "group:": "r-x"}, {974}) == {
        "user:974": "--x",
        "mask:": "r-x",
    }


def test_enabled_requires_private_root_single_link_file(tool):
    marker = Record(st_uid=0, st_gid=0, st_nlink=1, st_mode=stat.S_IFREG | 0o600)
    config = Mock()
    config.__truediv__ = Mock(return_value=Record(lstat=Mock(return_value=marker)))
    tool.CONFIG = config
    assert tool.enabled("postgres")
    config.__truediv__.assert_called_with("paperguard-postgres.conf")
    for key, value in (
        ("st_uid", 974),
        ("st_gid", 974),
        ("st_nlink", 2),
        ("st_mode", stat.S_IFLNK | 0o600),
        ("st_mode", stat.S_IFREG | 0o644),
    ):
        old = getattr(marker, key)
        setattr(marker, key, value)
        with pytest.raises(ValueError):
            tool.enabled("postgres")
        setattr(marker, key, old)


def test_cli_preparation_requires_explicit_service_and_write_flag(tool, tmp_path):
    tool.CONFIG = tmp_path.resolve()
    tool.protected = lambda path: tool.CONFIG.stat()
    tool.enabled = lambda role: False
    tool.restore = Mock(return_value={"ready": False})
    tool.os = Record(
        **{
            k: getattr(os, k)
            for k in ("open", "O_RDONLY", "O_DIRECTORY", "O_NOFOLLOW", "path", "fstat", "close")
        },
        geteuid=lambda: 0,
    )
    tool.sys = Record(flags=Record(isolated=1, dont_write_bytecode=1, no_site=1))
    with (
        patch("sys.argv", ["tool", "--apply"]),
        pytest.raises(ValueError, match="no enabled service"),
    ):
        tool.main()
    tool.restore.assert_not_called()
    with patch("sys.argv", ["tool", "--prepare", "postgres"]):
        assert tool.main() == 0
    tool.restore.assert_called_with(["postgres"], bootstrap=False, apply=False)
    with patch("sys.argv", ["tool", "--prepare", "postgres", "--require-ready"]):
        assert tool.main() == 1
    tool.enabled = lambda role: role == "registry"
    with patch("sys.argv", ["tool", "--bootstrap", "--apply"]):
        tool.main()
    tool.restore.assert_called_with(["registry"], bootstrap=True, apply=True)


def test_runtime_patch_pins_the_reviewed_helper_and_checks_running_host():
    patch = PATCH.read_text()
    assert f"local digest={hashlib.sha256(HELPER.read_bytes()).hexdigest()}" in patch
    added = "\n".join(
        line[1:]
        for line in patch.splitlines()
        if line.startswith("+") and not line.startswith("+++")
    )
    assert 'if "$pg_services"; then' in added
    assert "if [[ ${already_running:-false} == true ]] || outer_is_up; then" in added
    assert "action=--require-ready" in added and "--prepare" not in added
    assert "== 0:0:500:1" in added
    subprocess.run(["bash", "-n"], input=added, text=True, check=True)


def test_detect_concurrent_acl_update_before_mutating_parent(tool, site):
    del site.acls[tool.HOME]["user:977"]
    observed = tool.access
    count = 0

    def change_after_plan(path):
        nonlocal count
        count += 1
        if count == 3:
            site.acls[tool.HOME]["user:923"] = "--x"
        return observed(path)

    tool.access = change_after_plan
    with pytest.raises(ValueError, match="changed during recovery"):
        tool.restore(["registry"], apply=True)
    assert not site.writes
    assert site.acls[tool.HOME]["user:923"] == "--x"


@pytest.mark.skipif(
    not all(Path("/usr/bin", tool).is_file() for tool in ("setfacl", "getfacl")),
    reason="requires POSIX ACL tools on Linux",
)
def test_native_acl_round_trip_only_on_disposable_ancestors(tool, tmp_path):
    # No real provisioning, existing service paths, or calls to the identity database.
    tool.HOME = tmp_path.resolve() / "home"
    tool.WB = tool.HOME / "workbench"
    tool.WB.mkdir(parents=True, mode=0o700)
    tool.account = lambda *_: []
    paths = {tool.HOME, tool.WB}

    def require_fixture(path):
        assert path in paths and path.resolve() == path

    tool.protected = require_fixture

    def acl_only(argv):
        assert argv[0] in {"/usr/bin/getfacl", "/usr/bin/setfacl"}
        require_fixture(Path(argv[-1]))
        return tool.execute(argv)

    tool.run = acl_only
    for path in paths:
        group, mask = ("r-x", "r-x") if path == tool.HOME else ("---", "--x")
        acl = f"u::rwx,u:918:--x,g::{group},m::{mask},o::---,d:u::rwx,d:g::---,d:o::---"
        acl_only(["/usr/bin/setfacl", "-n", "-m", acl, "--", str(path)])
    before = {path: tool.access(path) for path in paths}
    assert tool.restore(["registry", "postgres"], apply=True)["ready"]
    for path in paths:
        assert tool.access(path) == {**before[path], "user:977": "--x", "user:974": "--x"}
    assert not tool.restore(["registry", "postgres"], apply=True)["applied"]
