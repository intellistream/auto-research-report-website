"""Restore only the two opt-in PaperGuard system identities and ancestor traversal."""

import argparse
import fcntl
import grp
import json
import os
import pwd
import stat
import subprocess
import sys
from pathlib import Path

HOME = Path("/root")
WB = HOME / "workbench"
CONFIG = WB / "config" / "supervisord.d"
ROLES = {"registry": ("wbpgregistry", 977), "postgres": ("pgledger", 974)}
STANDARD = (
    "workbenchsandbox",
    "workbenchapi",
    "workbenchengine",
    "workbenchtunnel",
    "workbenchegress",
    "workbenchsync",
)
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def protected(path):
    info = path.lstat()
    require(
        path.resolve(strict=True) == path
        and stat.S_ISDIR(info.st_mode)
        and info.st_uid == info.st_gid == 0
        and not info.st_mode & 0o022,
        "unsafe parent",
    )
    return info


def enabled(role):
    marker = CONFIG / ("paperguard-" + role + ".conf")
    try:
        info = marker.lstat()
    except FileNotFoundError:
        return False
    require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == info.st_gid == 0
        and info.st_nlink == 1
        and stat.S_IMODE(info.st_mode) == 0o600,
        "unsafe service marker",
    )
    return True


def optional(lookup, key):
    try:
        return lookup(key)
    except KeyError:
        return None


def account(name, number):
    """Inspect public identity fields only. A conflict is never a request to repair an existing user."""
    user = optional(pwd.getpwnam, name)
    group = optional(grp.getgrnam, name)
    numeric_user = optional(pwd.getpwuid, number)
    numeric_group = optional(grp.getgrgid, number)
    require(
        (user is None) == (numeric_user is None) and (group is None) == (numeric_group is None),
        "identity collision",
    )
    if group:
        require(
            group.gr_name == numeric_group.gr_name == name
            and group.gr_gid == number
            and not group.gr_mem,
            "group conflict",
        )
    if user:
        require(
            group
            and user.pw_name == numeric_user.pw_name == name
            and user.pw_uid == user.pw_gid == number
            and user.pw_dir == "/nonexistent"
            and user.pw_shell == "/usr/sbin/nologin"
            and set(os.getgrouplist(name, number)) == {number},
            "account conflict",
        )
    # A stale entry can silently grant membership even before the user exists.
    require(
        not any(
            name in g.gr_mem or (g.gr_gid == number and g.gr_name != name) for g in grp.getgrall()
        )
        and not any(number in (p.pw_uid, p.pw_gid) and p.pw_name != name for p in pwd.getpwall()),
        "shared identity",
    )
    commands = []
    if group is None:
        commands.append(["/usr/sbin/groupadd", "--system", "--gid", str(number), name])
    if user is None:
        commands.append(
            [
                "/usr/sbin/useradd",
                "--system",
                "--no-create-home",
                "--no-user-group",
                "--no-log-init",
                "--gid",
                str(number),
                "--uid",
                str(number),
                "--home-dir",
                "/nonexistent",
                "--shell",
                "/usr/sbin/nologin",
                name,
            ]
        )
    return commands


def run(argv):
    return subprocess.run(
        argv,
        check=True,
        timeout=30,
        env=ENV,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    ).stdout


def access(path):
    protected(path)
    output = run(["/usr/bin/getfacl", "-cpnE", "--", str(path)])
    result = {}
    for line in output.splitlines():
        if not line:
            continue
        key, permissions = line.rsplit(":", 1)
        require(key not in result and len(permissions) == 3, "invalid ACL")
        result[key] = permissions
    return result


def changes(path, before, numbers):
    """Never widen a mask or undo a deliberate, conflicting named ACL."""
    group = before.get("group:")
    require(
        before.get("user:") == "rwx"
        and before.get("other:") == "---"
        and group in (("r-x", "---") if path == HOME else ("---",)),
        "unexpected base ACL",
    )
    mask = before.get("mask:")
    require(mask in ((None, "r-x", "--x") if path == HOME else (None, "--x")), "unsafe ACL mask")
    missing = {}
    for number in sorted(numbers):
        key = "user:" + str(number)
        if key in before:
            require(before[key] == "--x", "conflicting service ACL")
        else:
            missing[key] = "--x"
    if missing and mask is None:
        require(
            set(k for k in before if not k.startswith("default:")) == {"user:", "group:", "other:"},
            "named ACL without mask",
        )
        missing["mask:"] = "r-x" if group == "r-x" else "--x"
    return missing


def restore(roles, *, bootstrap=False, apply=False):
    commands = {role: account(*ROLES[role]) for role in roles}
    numbers = {ROLES[role][1] for role in roles}
    if bootstrap:
        require(roles, "no enabled service")
        for name in STANDARD:
            uid = pwd.getpwnam(name).pw_uid
            require(uid > 0 and uid not in numbers, "unsafe base identity")
            numbers.add(uid)
    initial = {path: access(path) for path in (HOME, WB)}
    delta = {path: changes(path, current, numbers) for path, current in initial.items()}
    needed = bool(any(commands.values()) or any(delta.values()))
    if apply:
        for role, planned in commands.items():
            for argv in planned:
                run(argv)
            require(not account(*ROLES[role]), "account verification failed")
        for path, extra in delta.items():
            require(access(path) == initial[path], "ACL changed during recovery")
            if extra:
                spec = ",".join(k + ":" + v for k, v in extra.items())
                run(["/usr/bin/setfacl", "--no-mask", "-m", spec, "--", str(path)])
            require(access(path) == {**initial[path], **extra}, "ACL readback differs")
    return dict(
        services=list(roles),
        missingUsers=[k for k, v in commands.items() if v],
        changedParents=sum(bool(v) for v in delta.values()),
        applied=apply and needed,
        ready=apply or not needed,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--prepare", choices=ROLES, help="explicitly prepare one service before first start"
    )
    mode.add_argument(
        "--bootstrap", action="store_true", help="also retain standard bootstrap traversal"
    )
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--apply", action="store_true")
    action.add_argument("--require-ready", action="store_true")
    args = parser.parse_args()
    require(
        os.geteuid() == 0
        and sys.flags.isolated
        and sys.flags.dont_write_bytecode
        and sys.flags.no_site,
        "use root python3 -IBS",
    )
    for path in (HOME, WB, CONFIG.parent, CONFIG):
        protected(path)
    fd = os.open(CONFIG, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(os.path.samestat(os.fstat(fd), protected(CONFIG)), "service directory changed")
        active = [role for role in ROLES if enabled(role)]
        roles = [args.prepare] if args.prepare else active
        require(roles, "no enabled service")
        info = restore(roles, bootstrap=args.bootstrap, apply=args.apply)
        print(json.dumps(info, sort_keys=True))
        return int(args.require_ready and not info["ready"])
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        sys.exit(
            "PaperGuard service metadata conflict. Stop and inspect identity and ACL metadata."
        )
