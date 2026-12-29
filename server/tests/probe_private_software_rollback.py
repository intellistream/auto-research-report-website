"""Read this extended owner/control pair with an explicitly supplied old server tree."""

import argparse
import json
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--owner", required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(args.source))
    from research_workbench.agent_storage import ControlPlaneStore, UserKBStore
    from research_workbench.agent_storage.control_schema import WORKBENCH_SCHEMA_VERSION
    from research_workbench.agent_storage.research_schema import RESEARCH_SCHEMA_VERSION

    portable = None
    if sys.platform != "linux":
        from test_turn_loop_unified import portable_file_opening

        portable = portable_file_opening.__wrapped__()
        next(portable)
    assert (WORKBENCH_SCHEMA_VERSION, RESEARCH_SCHEMA_VERSION) == (4, 2)
    control, kb = ControlPlaneStore(args.root / "workbench.sqlite3"), UserKBStore(args.root)
    with control.connection() as db, kb.connection(args.owner) as private:
        assert private.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert not list(private.execute("PRAGMA foreign_key_check"))
        assert not list(db.execute("PRAGMA foreign_key_check"))
        assert private.execute("SELECT count(*) FROM private_query_cards").fetchone()[0] == 1
        assert (
            private.execute(
                "SELECT count(*) FROM private_query_attempts WHERE state='sealed'"
            ).fetchone()[0]
            == 1
        )
        assert (
            db.execute(
                "SELECT count(*) FROM wb_research_usage WHERE outcome='complete' AND charged=1 AND refunded=0"
            ).fetchone()[0]
            == 1
        )
        print(json.dumps(dict(oldSoftwareReadable=True, controlVersion=4, privateVersion=2)))
    kb.pool.close_all()
    if portable is not None:
        try:
            next(portable)
        except StopIteration:
            pass


if __name__ == "__main__":
    main()
