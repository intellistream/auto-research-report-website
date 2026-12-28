"""Project the same public data for static hosting and the live service."""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server/src"))
from research_workbench.reader_index import PAGES, ReaderIndex, encode  # noqa: E402

if __name__ == "__main__":
    config = json.load(sys.stdin)
    root = ROOT / "public"

    def read(name):
        # On the first anonymous capture there is no previous feedback map.
        # The main service always requires and verifies the sealed map.
        path = root / name
        if name == PAGES and not path.exists():
            return b"{}"
        return path.read_bytes()

    reader = ReaderIndex(read, **config)
    sys.stdout.buffer.write(
        encode(
            {
                "seed": reader.seed,
                "recent": reader.command("", 40)["entries"],
                "observations": reader.entries,
                "chapters": reader.chapters,
                "papers": reader.papers,
            }
        )
    )
