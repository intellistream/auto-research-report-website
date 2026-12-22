"""One portable projection for the archive writer and sealed index validator."""

import json
import re
from pathlib import Path


def reusable_intro(value):
    unavailable = (
        "本章条目按下列主题展开，具体事实见各条正文。",
        "本章组稿生成待核查，以下按原卡片保留本次已收录条目。",
        "本章条目已收录，导语生成未通过自动核对。",
        "本日未收录",
        "本期未收录",
        "本次交付范围内未收录",
    )
    if (
        not isinstance(value, str)
        or not value.strip()
        or "\n" in value
        or "\r" in value
        or value.strip().startswith(unavailable)
    ):
        return None
    return value


def load_search_titles(path=None):
    data = json.loads(
        (path or Path(__file__).with_name("daily_pr_search_titles.json")).read_text(
            encoding="utf-8"
        )
    )
    if (
        data.get("schemaVersion") != 1
        or not isinstance(data.get("entries"), list)
        or len(data["entries"]) > 4096
    ):
        raise ValueError("Invalid PR search title registry")
    titles = {}
    for row in data["entries"]:
        match = re.fullmatch(
            r"github:([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]*)", row["workId"]
        )
        if (
            not match
            or row["url"] != f"https://github.com/{match[1]}/pull/{match[2]}"
            or not isinstance(row["title"], str)
            or not 1 <= len(row["title"].strip()) <= 512
            or not re.fullmatch(r"[0-9a-f]{40}", row["headSha"])
            or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", row["observedOn"])
            or not isinstance(row["reportVersions"], list)
            or not 1 <= len(row["reportVersions"]) <= 366
        ):
            raise ValueError("Invalid PR search title provenance")
        for version in row["reportVersions"]:
            if not re.fullmatch(r"[0-9a-f]{64}", version) or (version, row["workId"]) in titles:
                raise ValueError("Invalid or duplicate PR search title version")
            titles[version, row["workId"]] = row["title"].strip()
    return titles


def entry_search_text(entry, original_title=None):
    text = " ".join(
        part.get("text", "") for paragraph in entry.get("paragraphs", []) for part in paragraph
    )
    keywords = dict.fromkeys(
        word.lower()
        for word in re.findall(r"[A-Za-z][A-Za-z0-9]*(?:[-_./][A-Za-z0-9]+)*", text[:32768])
        if len(word) <= 80
    )
    return " ".join(filter(None, [original_title, " ".join(list(keywords)[:128])]))


def report_flow_projection(report, search_titles):
    rows, chapters = [], []
    day, version = report["day"], report["sha256"]
    for section in report["sections"]:
        entries = [block for block in section["blocks"] if block["kind"] == "entry"]
        intro = reusable_intro(section.get("intro"))
        if intro is not None:
            work_ids = sorted({entry["workId"] for entry in entries if entry.get("workId")})
            sources = sorted({work.split("#")[0] for work in work_ids})
            if any(not entry.get("workId") for entry in entries):
                sources.append("unknown")
            chapters.append(
                {
                    "day": day,
                    "version": version,
                    "stage": section["key"],
                    "title": section["title"],
                    "intro": intro,
                    "sources": sources,
                    "workIds": work_ids,
                }
            )
        for entry in entries:
            # Enumerate the complete raw entry set; paper alone is excluded.
            if entry["number"].startswith("P") or not entry.get("workId"):
                continue
            original = search_titles.get((version, entry["workId"]))
            search = entry_search_text(entry, original)
            rows.append(
                {
                    "day": day,
                    "version": version,
                    "stage": section["key"],
                    "number": entry["number"],
                    "workId": entry["workId"],
                    "title": entry["title"],
                    **({"originalTitle": original} if original else {}),
                    **({"searchText": search} if search else {}),
                }
            )
    return rows, chapters
