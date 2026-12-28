"""Entry-level projections for date, title and PR questions about daily reports."""

import re
import unicodedata
from dataclasses import dataclass

from .daily_report_contract import v2_entry_rows, validate_daily_structure


def _text(value):
    if isinstance(value, list):
        return " ".join(_text(item) for item in value)
    if isinstance(value, dict):
        return value.get("text", "") if isinstance(value.get("text"), str) else ""
    return ""


@dataclass(frozen=True, slots=True)
class DailyEntry:
    number: str
    title: str
    text: str
    work: str
    url: str | None
    searchable: str
    pointer: str
    roles: tuple[str | None, ...] = ()
    original_title: str = ""


def daily_entries(report):
    validate_daily_structure(report)
    for s, section in enumerate(report.get("sections", [])):
        for b, entry in enumerate(section.get("blocks", [])):
            if entry.get("kind") != "entry":
                continue
            title = entry.get("title", "")
            # The sealed projection is the sole search body, including for v2.
            # Never walk all entry values: structured would duplicate the prose.
            text = _text(entry.get("paragraphs", []))
            work = entry.get("workId", "")
            original_title = next(
                (
                    item["text"]
                    for item in entry.get("supplements", [])
                    if isinstance(item, dict)
                    and item.get("kind") == "paper_title"
                    and isinstance(item.get("text"), str)
                ),
                "",
            )
            links = (
                part["url"]
                for paragraph in entry.get("paragraphs", [])
                if isinstance(paragraph, list)
                for part in paragraph
                if isinstance(part, dict)
                and isinstance(part.get("url"), str)
                and part["url"].startswith("https://")
            )
            yield DailyEntry(
                str(entry.get("number", "")),
                title,
                text[:3500],
                work,
                next(links, None),
                (title + " " + text + " " + work).casefold(),
                f"/sections/{s}/blocks/{b}",
                tuple(role for _, role, _ in v2_entry_rows(entry))
                if report.get("schemaVersion") == 2
                else (),
                original_title,
            )


# Match explicit PR numbers, including canonical work IDs, links and the
# repository prefixes printed in the daily reader. Never treat a year as a PR.
PULL = re.compile(
    r"(?:(?:github:|https?://github\.com/)?(?P<repo>[a-z0-9_.-]+/[a-z0-9_.-]+)\s*(?:#|/pull/)"
    r"|(?<![a-z0-9_])pr\s*#?\s*|#)(?P<number>[0-9]+)(?![0-9a-z_])",
    re.IGNORECASE | re.ASCII,
)
DATE = re.compile(r"(?<![0-9])[0-9]{4}-[0-9]{2}-[0-9]{2}(?![0-9])")


@dataclass(frozen=True, slots=True)
class Constraints:
    dates: frozenset[str]
    pulls: tuple[tuple[str, str | None], ...]

    @classmethod
    def parse(cls, query):
        normalized = unicodedata.normalize("NFKC", query).casefold()
        return cls(
            frozenset(DATE.findall(normalized)),
            tuple(dict.fromkeys((m["number"], m["repo"]) for m in PULL.finditer(normalized))),
        )

    def includes(self, work):
        if not self.pulls:
            return True
        repo, separator, number = work.casefold().removeprefix("github:").partition("#")
        return bool(separator and ((number, repo) in self.pulls or (number, None) in self.pulls))
