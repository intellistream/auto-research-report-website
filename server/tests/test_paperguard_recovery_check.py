"""9450 pre-start checks with synthetic metadata and isolated account lookups."""

import hashlib
import importlib.util
import json
import stat
from pathlib import Path
from types import SimpleNamespace as Record
from unittest.mock import Mock

import pytest

BUNDLE = Path(__file__).resolve().parents[2] / "deploy" / "phase2d"
SCRIPT = BUNDLE / "check_paperguard_recovery.py"
IDS = {
    "workbenchsandbox": (993, 990),
    "workbenchapi": (992, 989),
    "workbenchengine": (991, 988),
    "workbenchtunnel": (990, 987),
    "workbenchegress": (989, 986),
    "workbenchsync": (988, 985),
    "wbpgregistry": (977, 977),
    "pgledger": (974, 974),
}


@pytest.fixture
def tool(tmp_path):
    spec = importlib.util.spec_from_file_location("recovery_check", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.ROOT = tmp_path.resolve()
    module.pwd = Mock()
    module.grp = Mock()
    module.subprocess = Record(
        SubprocessError=module.subprocess.SubprocessError,
        run=Mock(side_effect=AssertionError("unexpected child")),
    )
    return module


@pytest.fixture
def active(tool, monkeypatch):
    users = {n: Record(pw_name=n, pw_uid=u, pw_gid=g) for n, (u, g) in IDS.items()}
    groups = {n: Record(gr_name=n, gr_gid=g) for n, (_, g) in IDS.items()}
    tool.pwd.getpwnam.side_effect = users.__getitem__
    tool.pwd.getpwuid.side_effect = {v.pw_uid: v for v in users.values()}.__getitem__
    tool.grp.getgrnam.side_effect = groups.__getitem__
    tool.grp.getgrgid.side_effect = {v.gr_gid: v for v in groups.values()}.__getitem__
    root, entries = tool.ROOT, {}
    release = root / "releases" / tool.RELEASES[1]
    release.mkdir(parents=True)
    (root / "current").symlink_to(release)
    entries[release] = (0, 989, 0o750)
    entries[root / "current"] = (0, 0, 0o777)
    for name, meta in tool.DIRECTORIES.items():
        path = root / name
        path.mkdir(parents=True, exist_ok=True)
        entries[path] = meta

    def file(name, data, uid=0, gid=0, mode=0o600):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        entries[path] = (uid, gid, mode)

    for role in ("postgres", "registry", "origins", "engine-bridge"):
        file(f"config/supervisord.d/paperguard-{role}.conf", b"synthetic")
    file(tool.MARKER, b"opaque", 992, 989)
    boot = b"synthetic bootstrap"
    tool.BOOT = hashlib.sha256(boot).hexdigest()
    file("bin/bootstrap-pod-runtime.sh", boot, mode=0o755)
    code = (BUNDLE / "paperguard_accounts.py").read_bytes()
    assert hashlib.sha256(code).hexdigest() == tool.HELPER
    file("scripts/paperguard_accounts.py", code, mode=0o500)
    for name in ("bin", "scripts"):
        entries[root / name] = (0, 0, 0o755)
    real = Path.lstat

    def metadata(path):
        info = real(path)
        if path not in entries:
            return info
        uid, gid, mode = entries[path]
        return Record(
            st_uid=uid,
            st_gid=gid,
            st_mode=stat.S_IFMT(info.st_mode) | mode,
            st_nlink=info.st_nlink,
            st_size=info.st_size,
            st_dev=info.st_dev,
            st_ino=info.st_ino,
            st_ctime_ns=info.st_ctime_ns,
        )

    monkeypatch.setattr(Path, "lstat", metadata)
    receipt = dict(
        services=["registry", "postgres"],
        ready=True,
        applied=False,
        missingUsers=[],
        changedParents=0,
    )

    def run(args, **kwargs):
        assert args == ["/usr/bin/python3", "-IBS", "-", "--bootstrap", "--require-ready"]
        assert kwargs["input"] == code
        return Record(returncode=0, stdout=json.dumps(receipt), stderr=b"")

    tool.subprocess.run.side_effect = run
    return Record(users=users, entries=entries, receipt=receipt, root=root, release=release)


def test_no_pg_no_effect_and_site_cannot_be_silently_skipped(tool):
    assert tool.check(require_postgres=False) == {"site": "9450", "state": "not_configured"}
    with pytest.raises(tool.Refused, match="postgres_required"):
        tool.check(require_postgres=True)
    tool.pwd.getpwnam.assert_not_called()
    tool.subprocess.run.assert_not_called()


def test_both_application_releases_without_live_socket_or_data_access(tool, active, monkeypatch):
    original = tool.os.open
    allowed = [
        active.root / "bin/bootstrap-pod-runtime.sh",
        active.root / "scripts/paperguard_accounts.py",
    ]

    def open_code(path, flags):
        assert path in allowed and flags & tool.os.O_ACCMODE == tool.os.O_RDONLY
        return original(path, flags)

    monkeypatch.setattr(tool.os, "open", open_code)
    for label in reversed(tool.RELEASES):
        if active.release.name != label:
            target = active.release.with_name(label)
            active.release.rename(target)
            active.entries[target] = active.entries.pop(active.release)
            (active.root / "current").unlink()
            (active.root / "current").symlink_to(target)
        result = tool.check(require_postgres=True)
        assert result == dict(
            site="9450",
            state="identities_verified",
            accounts=8,
            release=label,
            services=["registry", "postgres"],
        )


@pytest.mark.parametrize("name", IDS)
@pytest.mark.parametrize("field", ["pw_uid", "pw_gid"])
def test_drift_in_any_account_fails_before_helper(tool, active, name, field):
    setattr(active.users[name], field, 800)
    with pytest.raises(tool.Refused, match="user_mapping"):
        tool.check(require_postgres=True)
    tool.subprocess.run.assert_not_called()


def test_group_name_reverse_lookup_is_required(tool, active):
    tool.grp.getgrgid.side_effect = lambda gid: Record(gr_name="different", gr_gid=gid)
    with pytest.raises(tool.Refused, match="group_mapping"):
        tool.check(require_postgres=True)


@pytest.mark.parametrize(
    "change",
    [
        {"services": ["registry"]},
        {"ready": False},
        {"applied": True},
        {"missingUsers": ["postgres"]},
        {"changedParents": 1},
    ],
)
def test_incomplete_or_mutating_receipt_is_rejected(tool, active, change):
    active.receipt.update(change)
    with pytest.raises(tool.Refused, match="bootstrap_receipt"):
        tool.check(require_postgres=True)


@pytest.mark.parametrize(
    "case", ["socket", "channel", "ledger", "conf", "alias", "code", "release"]
)
def test_incomplete_or_drifted_site_is_rejected_before_helper(tool, active, case):
    root = active.root
    if case == "socket":
        active.entries[root / "paperguard-services/ledger-postgres/socket"] = (974, 974, 0o2710)
    elif case == "channel":
        active.entries[root / "run/private-channel"] = (991, 988, 0o2750)
    elif case == "ledger":
        (root / "data/paperguard/ledger.sqlite3").touch()
    elif case == "conf":
        (root / tool.POSTGRES).unlink()
    elif case == "alias":
        (root / "alias").hardlink_to(root / tool.MARKER)
    elif case == "code":
        (root / "scripts/paperguard_accounts.py").write_bytes(b"substitute")
    else:
        (root / "current").unlink()
        (root / "current").symlink_to(active.root)
    with pytest.raises((tool.Refused, FileNotFoundError)):
        tool.check(require_postgres=False)
    tool.subprocess.run.assert_not_called()


def test_marker_replaced_during_verification(tool, active):
    original = tool.subprocess.run.side_effect

    def replace_marker(*args, **kwargs):
        result = original(*args, **kwargs)
        tmp = active.root / "new"
        tmp.write_bytes(b"opaque")
        tmp.replace(active.root / tool.MARKER)
        return result

    tool.subprocess.run.side_effect = replace_marker
    with pytest.raises(tool.Refused, match="site_changed"):
        tool.check(require_postgres=True)


@pytest.mark.parametrize("args", [[], ["--site", "other"], ["--site", "9450", "--apply"]])
def test_check_is_opt_in_and_has_no_apply_mode(tool, monkeypatch, args):
    monkeypatch.setattr(tool.sys, "argv", ["check", *args])
    with pytest.raises(SystemExit) as exit_status:
        tool.main()
    assert exit_status.value.code == 2
    tool.pwd.getpwnam.assert_not_called()
    tool.subprocess.run.assert_not_called()


def test_read_only_cli_refuses_unsafe_environment(tool, monkeypatch, capsys):
    monkeypatch.setattr(tool.sys, "argv", ["check", "--site", "9450", "--require-postgres"])
    tool.sys = Record(
        platform="linux",
        flags=Record(isolated=1, dont_write_bytecode=1, no_site=0),
        stderr=tool.sys.stderr,
    )
    tool.os = Record(getuid=lambda: 0, geteuid=lambda: 0, getegid=lambda: 0)
    assert tool.main() == 1
    assert json.loads(capsys.readouterr().err)["reason"] == "isolated_linux_root_required"
    tool.pwd.getpwnam.assert_not_called()
    tool.subprocess.run.assert_not_called()
