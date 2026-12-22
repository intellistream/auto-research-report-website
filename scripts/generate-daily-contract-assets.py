"""Explicit, deterministic contract maintenance; never runs during publication.

The legacy registry may only be regenerated from a reviewed checkout. Pass the
expected archive counts when incorporating any reviewed historical revisions.
"""

import argparse
import hashlib
import json
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "server/src/research_workbench"


def ranges(predicate):
    result = []
    for point in range(0x110000):
        if predicate(chr(point)):
            if result and result[-1][1] + 1 == point:
                result[-1][1] = point
            else:
                result.append([point, point])
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=("text", "legacy"))
    parser.add_argument("--expected-days", type=int, default=61)
    parser.add_argument("--expected-versions", type=int, default=88)
    args = parser.parse_args()
    if args.kind == "text":
        if unicodedata.unidata_version != "15.0.0":
            parser.error("Generate with Unicode 15.0.0 (Python 3.12), then review the diff")
        data = {
            "schemaVersion": 1,
            "unicodeVersion": unicodedata.unidata_version,
            "lineSeparators": "\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029",
            "roles": ["问题", "问题与背景", "背景与问题", "优化方法", "优化", "方法", "核心方法", "核心做法", "改动与机制", "效果", "效果与适用边界", "效果与边界", "效果及边界", "效果和边界", "实验与边界", "边界", "适用边界"],
            "pairs": {"【": "】", "〔": "〕", "[": "]", "(": ")", "「": "」", "『": "』", "{": "}", "〈": "〉", "《": "》", "“": "”", "‘": "’"},
            "listDecoration": "#*>_`-•·–—+‣◦▪●",
            "decoration": "#*>_`-•·–—+‣◦▪●【】〔〕[]()「」『』{}<>〈〉《》\"'“”‘’",
            "visibleRanges": ranges(lambda c: not c.isspace() and unicodedata.category(c)[0] in "LNPS" and c not in "\u115f\u1160\u2800\u3164\uffa0"),
            "ignoredRanges": ranges(lambda c: c.isspace() or unicodedata.category(c) in {"Cf", "Cc", "Mn", "Mc", "Me"}),
            "urlForbiddenRanges": ranges(lambda c: c.isspace() or unicodedata.category(c) in {"Cf", "Cc", "Cs"}),
        }
        filename = "daily_text_rules.json"
    else:
        archive = ROOT / "public/word-reports"
        rows = []
        for path in sorted(archive.glob("????-??-??/*/report.json")):
            raw = path.read_bytes()
            report = json.loads(raw)
            if report["schemaVersion"] != 1:
                continue
            day, version = path.parts[-3:-1]
            if (report["day"], report["sha256"]) != (day, version):
                raise ValueError(f"Archive identity mismatch: {path}")
            rows.append({"day": day, "version": version, "reportSha256": hashlib.sha256(raw).hexdigest()})
        if (len({row["day"] for row in rows}), len(rows)) != (args.expected_days, args.expected_versions):
            parser.error("Legacy archive counts differ; review the checkout before updating expected counts")
        data = {"schemaVersion": 1, "policy": "immutable-existing-v1-only", "days": args.expected_days, "versions": args.expected_versions, "reports": rows}
        filename = "legacy_daily_v1.json"
    (TARGET / filename).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    print(filename)


if __name__ == "__main__":
    sys.exit(main())
