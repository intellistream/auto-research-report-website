"""Declarative, rebuildable SQLite indexes shared by offline and fresh stores."""

import sqlite3
from dataclasses import dataclass, field


@dataclass(frozen=True)
class ReadIndexes:
    # Definitions are release constants, never names or SQL supplied by a DB.
    current: dict[str, str]
    retired: dict[str, str] = field(default_factory=dict)

    def changes(self, db: sqlite3.Connection) -> list[str]:
        definitions = self.current | self.retired
        keys = tuple(definitions)
        installed = dict(
            db.execute(
                "SELECT name,sql FROM main.sqlite_master WHERE type='index' AND name IN ("
                + ",".join("?" for _ in keys)
                + ")",
                keys,
            )
        )
        # SQLite strips IF NOT EXISTS when it records a CREATE INDEX. Never
        # drop an unfamiliar index or treat a same-name collision as success.
        for name, sql in installed.items():
            if sql != f"CREATE INDEX {name} ON {definitions[name]}":
                raise ValueError("unexpected read index definition")
        return [
            f"CREATE INDEX {name} ON {spec}"
            for name, spec in self.current.items()
            if name not in installed
        ] + [f"DROP INDEX main.{name}" for name in self.retired if name in installed]

    def install(self, db: sqlite3.Connection) -> int:
        if not db.in_transaction:
            raise ValueError("read indexes require a transaction")
        statements = self.changes(db)
        for sql in statements:
            db.execute(sql)
        return len(statements)
