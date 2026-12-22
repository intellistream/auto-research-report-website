"""Entry-level projections for date, title and PR questions about daily reports."""

from dataclasses import dataclass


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


def daily_entries(report):
    for section in report.get("sections", []):
        for entry in section.get("blocks", []):
            if entry.get("kind") != "entry":
                continue
            title = entry.get("title", "")
            text = _text(entry.get("paragraphs", []))
            work = entry.get("workId", "")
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
            )
