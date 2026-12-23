"""Prepare v4 read indexes during a fenced release, without opening user sessions."""

import argparse
import json
import os
from pathlib import Path

from .agent_storage import recovery
from .agent_storage.control_schema import (
    CONTROL_INDEXES,
    ControlSchemaError,
    _open_control,
    _verify,
)
from .agent_storage.user_kb_store import PRIVATE_INDEXES, PROJECT_INDEXES, _check_owner
from .agent_storage.writer_metrics import writer_transaction
from .archive_contract import ARCHIVE_MIGRATION_PENDING
from .feedback_store import FEEDBACK_INDEXES

_FEEDBACK = object()


def _validate(db, owner):
    if owner is None:
        try:
            _verify(db)
        except ControlSchemaError:
            raise recovery.OperationError("control_schema_invalid", 4) from None
        return CONTROL_INDEXES
    if owner is _FEEDBACK:
        if db.execute("PRAGMA user_version").fetchone() != (8,) or db.execute(
            "PRAGMA journal_mode"
        ).fetchone() != ("delete",):
            raise recovery.OperationError("feedback_schema_invalid", 4)
        return FEEDBACK_INDEXES
    try:
        _check_owner(db, owner)
    except ValueError:
        raise recovery.OperationError("private_schema_invalid", 4) from None
    return PRIVATE_INDEXES


def _check(db):
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise recovery.OperationError("sqlite_integrity", 4)
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise recovery.OperationError("foreign_keys", 4)


def _changes(db, owner):
    try:
        commands = _validate(db, owner).changes(db)
        if (
            isinstance(owner, str)
            and db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_research_schema'"
            ).fetchone()
        ):
            commands.extend(PROJECT_INDEXES.changes(db))
        return commands
    except recovery.OperationError:
        raise
    except ValueError:
        raise recovery.OperationError("index_collision", 4) from None


@recovery.operation_boundary
def prepare(data_dir: Path, *, apply=False):
    """Inspect every DB first. Reruns converge after any interrupted DB commit."""
    data = recovery.safe_path(data_dir)
    feedback = data / "quality-feedback" / "feedback.sqlite3"
    extra = (feedback,) if os.path.lexists(feedback) else ()
    with recovery.offline_fence(data, extra_databases=extra):
        if any(
            os.path.lexists(data / marker)
            for marker in (
                "restore-pending.json",
                ARCHIVE_MIGRATION_PENDING,
            )
        ):
            raise recovery.OperationError("recovery_pending", 7)
        databases = recovery.databases(data)
        marker = data / ".quality-feedback-initialized"
        if extra or os.path.lexists(feedback.parent) or os.path.lexists(marker):
            with recovery.directory(feedback.parent):
                pass
            if not (extra and feedback.is_file() and marker.is_file() and not marker.is_symlink()):
                raise recovery.OperationError("feedback_schema_invalid", 4)
            databases.append((_FEEDBACK, feedback))
        plans = []
        for owner, path in databases:
            with _open_control(path, readonly=True) as db:
                commands = _changes(db, owner)
                if owner is not None:  # control verification includes both checks
                    _check(db)
                for sql in commands:
                    # Resolve every expression against the original schema,
                    # including owners who have not opened the current UI.
                    db.execute("EXPLAIN " + sql).fetchall()
                if commands:
                    plans.append((owner, path, commands))
        if apply:
            for owner, path, expected in plans:
                with _open_control(path) as db:
                    db.execute("PRAGMA busy_timeout=0")
                    db.execute("PRAGMA synchronous=EXTRA")
                    with writer_transaction(db):
                        if _changes(db, owner) != expected:
                            raise recovery.OperationError("schema_changed", 6)
                        for sql in expected:
                            db.execute(sql)
                        if owner is not None:
                            _check(db)
                        if _changes(db, owner) or db.total_changes:
                            raise recovery.OperationError("index_verification", 4)
        return dict(
            databases=len(databases),
            pending=0 if apply else len(plans),
            changed=len(plans) if apply else 0,
            creates=sum(sql.startswith("CREATE") for _, _, plan in plans for sql in plan),
            drops=sum(sql.startswith("DROP") for _, _, plan in plans for sql in plan),
        )


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--apply", action="store_true", help="Apply verified index changes offline")
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        result = prepare(args.data_dir, apply=args.apply)
    except recovery.OperationError as exc:
        print(json.dumps({"ok": False, "code": exc.code}))
        return exc.exit_code
    print(json.dumps({"ok": True, **result}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
