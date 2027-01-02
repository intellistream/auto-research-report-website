"""Read-only identity and directory check for the commissioned 9450 PostgreSQL site."""

import argparse
import grp
import hashlib
import json
import os
import pwd
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path("/root/workbench")
RELEASES = (
    "20270103-pg-paired-d169c3ca1950-4160c7ceeaa7",
    "20270103-pg-paired-d169c3ca1950-ae0416bbee42",
)
BOOT = "04c800fd7d30ae634b9fa5e113fa8ab3db3d1634aaaf34cc0c72f7b8b3f38f75"
HELPER = "4846775a7693fc4d6ea3c35719d5e4c2d68e6432e1e18b1479207a3d382e7d37"
POSTGRES = "config/supervisord.d/paperguard-postgres.conf"
MARKER = "data/paperguard/ledger.postgresql.json"
# Observed primary groups, not inferred from the preferred UID in ensure_account.
ACCOUNTS = {
    "workbenchsandbox": (993, 990),
    "workbenchapi": (992, 989),
    "workbenchengine": (991, 988),
    "workbenchtunnel": (990, 987),
    "workbenchegress": (989, 986),
    "workbenchsync": (988, 985),
    "wbpgregistry": (977, 977),
    "pgledger": (974, 974),
}
DIRECTORIES = {
    "data": (992, 989, 0o700),
    "data/paperguard": (992, 989, 0o700),
    "paperguard-registry": (992, 989, 0o700),
    "paperguard-signer": (992, 989, 0o700),
    "paperguard-runtime": (977, 989, 0o2710),
    "paperguard-services": (0, 0, 0o711),
    "paperguard-services/ledger-postgres": (0, 0, 0o711),
    "paperguard-services/ledger-postgres/data": (974, 974, 0o700),
    "paperguard-services/ledger-postgres/socket": (974, 989, 0o2710),
    "run/private-channel": (991, 989, 0o2750),
}


class Refused(Exception):
    """Only static, non-sensitive reason codes are safe to report."""


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def present(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def identities():
    for name, (uid, gid) in ACCOUNTS.items():
        for user in (pwd.getpwnam(name), pwd.getpwuid(uid)):
            require((user.pw_name, user.pw_uid, user.pw_gid) == (name, uid, gid), "user_mapping")
        for group in (grp.getgrnam(name), grp.getgrgid(gid)):
            require((group.gr_name, group.gr_gid) == (name, gid), "group_mapping")


def metadata(path, owner, mode, *, directory=False):
    st = path.lstat()
    kind = stat.S_IFDIR if directory else stat.S_IFREG
    require(
        st.st_mode == kind | mode
        and (st.st_uid, st.st_gid) == owner
        and (directory or st.st_nlink == 1)
        and path.resolve(strict=True) == path,
        "directory_metadata" if directory else "file_metadata",
    )
    return st


def code(path, mode, expected):
    before = metadata(path, (0, 0), mode)
    require(0 < before.st_size <= 1024 * 1024, "code_size")
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_NOATIME", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        require(os.path.samestat(before, os.fstat(stream.fileno())), "changed_file")
        raw = stream.read(before.st_size + 1)
    require(
        len(raw) == before.st_size and hashlib.sha256(raw).hexdigest() == expected, "code_digest"
    )
    return raw


def snapshot():
    current = ROOT / "current"
    link = current.lstat()
    require(
        stat.S_ISLNK(link.st_mode) and (link.st_uid, link.st_gid, link.st_nlink) == (0, 0, 1),
        "current_link",
    )
    release = current.resolve(strict=True)
    require(
        release.name in RELEASES
        and release.parent == ROOT / "releases"
        and os.readlink(current) == str(release),
        "unsupported_release",
    )
    entries = [link, metadata(release, (0, 989), 0o750, directory=True)]
    for name, (uid, gid, mode) in DIRECTORIES.items():
        entries.append(metadata(ROOT / name, (uid, gid), mode, directory=True))
    for role in ("postgres", "registry", "origins", "engine-bridge"):
        path = ROOT / "config/supervisord.d" / f"paperguard-{role}.conf"
        entries.append(metadata(path, (0, 0), 0o600))
    marker = metadata(ROOT / MARKER, (992, 989), 0o600)
    require(
        0 < marker.st_size <= 1024 and not present(ROOT / "data/paperguard/ledger.sqlite3"),
        "ledger",
    )
    entries.append(marker)
    for name in ("bin", "scripts"):
        parent = ROOT / name
        info = parent.lstat()
        require(
            parent.resolve(strict=True) == parent
            and stat.S_ISDIR(info.st_mode)
            and info.st_uid == 0
            and not info.st_mode & 0o022,
            "code_parent",
        )
    code(ROOT / "bin/bootstrap-pod-runtime.sh", 0o755, BOOT)
    helper = code(ROOT / "scripts/paperguard_accounts.py", 0o500, HELPER)
    identities()
    # Live directory contents can change. Only their identities and protections are relevant.
    stamps = [
        (s.st_dev, s.st_ino, None if stat.S_ISDIR(s.st_mode) else s.st_ctime_ns) for s in entries
    ]
    return release.name, stamps, helper


def check(*, require_postgres):
    if not present(ROOT / POSTGRES) and not present(ROOT / MARKER):
        require(not require_postgres, "postgres_required")
        return {"site": "9450", "state": "not_configured"}
    before = snapshot()
    release, _, helper = before
    # Run exactly the reviewed bytes, with the original helper's read-only mode.
    result = subprocess.run(
        ["/usr/bin/python3", "-IBS", "-", "--bootstrap", "--require-ready"],
        input=helper,
        cwd="/",
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"},
        timeout=30,
        capture_output=True,
    )
    require(result.returncode == 0 and not result.stderr, "bootstrap_check")
    report = json.loads(result.stdout)
    require(
        report["services"] == ["registry", "postgres"]
        and report["ready"] is True
        and report["applied"] is False
        and report["missingUsers"] == []
        and type(report["changedParents"]) is int
        and report["changedParents"] == 0,
        "bootstrap_receipt",
    )
    require(snapshot() == before, "site_changed")
    return {
        "site": "9450",
        "state": "identities_verified",
        "release": release,
        "accounts": len(ACCOUNTS),
        "services": report["services"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--site", required=True, choices=["9450"])
    parser.add_argument("--require-postgres", action="store_true")
    args = parser.parse_args()
    try:
        require(
            sys.platform == "linux"
            and os.getuid() == os.geteuid() == os.getegid() == 0
            and sys.flags.isolated
            and sys.flags.dont_write_bytecode
            and sys.flags.no_site,
            "isolated_linux_root_required",
        )
        print(json.dumps(check(require_postgres=args.require_postgres), sort_keys=True))
    except (Refused, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        reason = str(exc) if isinstance(exc, Refused) else type(exc).__name__
        print(json.dumps({"state": "refused", "reason": reason}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
