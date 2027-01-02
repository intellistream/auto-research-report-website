"""Compile a public release once. No user state, model calls, or request-time file reads.

The same compiler emits the offline edition's static assets. The first screen
has no PR identities. Cross-day duplicates are the only corrections needed to
sum arbitrary ranges of already deduplicated daily histograms.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections import defaultdict

from .paper_lookup import daily_paper_records, lookup_papers

CONFLICT = "classification_conflict"
UNKNOWN = "unclassified"
ASCEND = "github:vllm-project/vllm-ascend"
UPSTREAM = "github:vllm-project/vllm"
REPORTS = ("word-reports/catalog.json", "word-reports/flow-index.json", "word-reports/topics.json")
PAGES = "feedback-pages/index.json"


def encode(data):
    return (
        json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        .replace("<", r"\u003c")
        .encode()
    )


def normalize(text):
    value = unicodedata.normalize("NFKC", text).lower()
    value = re.sub(r"投机解码|speculative[\s-]+decoding", "推测解码", value)
    value = re.sub(r"p\s*/?\s*d\s*分离", "p/d 分离", value)
    value = re.sub(r"kv\s*(?:缓存|cache)?\s*(?:复用|reuse)", "kv 复用", value)
    return re.sub(r"kv[\s_-]*(?:缓存|cache)", "kv缓存", value)


def command_text(text):
    return re.sub(r"[-_\u2010-\u2015\s]+", " ", normalize(text)).strip()


def community(entry):
    return entry["workId"].partition("#")[0]


def dedupe(entries):
    result = {}
    for row in entries:
        key = row["workId"]
        if key not in result:
            result[key] = row
        elif result[key]["stage"] != row["stage"] and result[key]["stage"] != CONFLICT:
            result[key] = dict(result[key], stage=CONFLICT)
    return result


def _chapters(flow, catalog, by_day):
    # Quotes refer to an exact revision and a complete set of chapter PRs.
    evidence = defaultdict(set)
    for day, rows in by_day.items():
        for entry in rows:
            evidence[day, entry["stage"]].add(entry["workId"])
    for row in flow.get("chapters") or ():
        if (
            not isinstance(row, dict)
            or not all(
                isinstance(row.get(key), str)
                for key in ("day", "version", "stage", "title", "intro")
            )
            or not all(
                isinstance(row.get(key), list) and all(isinstance(item, str) for item in row[key])
                for key in ("workIds", "sources")
            )
        ):
            continue
        day = row["day"]
        ids = evidence.get((day, row["stage"]))
        if (
            not ids
            or set(row["workIds"]) != ids
            or not row["intro"].strip()
            or catalog["days"][day]["current"] != row["version"]
        ):
            continue
        sources = {key.partition("#")[0] for key in ids}
        declared = set(row["sources"])
        if sources <= declared <= (sources | {"unknown"}):
            yield {
                key: row[key] for key in ("day", "version", "stage", "intro", "title", "sources")
            }


def _visible(entry):
    return {k: entry[k] for k in ("day", "version", "workId", "stage", "title", "number")}


def _searchable(entry):
    return " ".join(entry.get(key, "") for key in ("title", "originalTitle", "searchText"))


class ReaderIndex:
    """An immutable, release-scoped materialized view. Build before activation."""

    def __init__(
        self, read, labels, related, built_topics=None, dedicated=(), terms=None, paper_lookup=False
    ):
        raw = [read(path) for path in (*REPORTS, PAGES)]
        config = [labels, related, built_topics, dedicated, terms]
        if paper_lookup:
            config.append(True)
        self.key = hashlib.sha256(encode(config) + b"\0".join(raw)).hexdigest()
        catalog, flow, topics, self.pages = map(json.loads, raw)
        self.labels = labels
        stages = [*labels, UNKNOWN, CONFLICT]
        days = sorted(catalog["days"], reverse=True)
        self.paper_lookup = paper_lookup
        self.papers = []
        if paper_lookup:
            for day in days:
                record = catalog["days"][day]
                current = next(v for v in record["versions"] if v["sha256"] == record["current"])
                if not current["counts"]["papers"]:
                    continue
                report = json.loads(read("word-reports/" + current["path"]))
                if report["day"] != day or report["sha256"] != record["current"]:
                    raise ValueError("paper_report_version_conflict")
                self.papers.extend(daily_paper_records(report))
        self.entries = [
            e
            for e in flow["entries"]
            if catalog["days"].get(e["day"], {}).get("current") == e["version"]
        ]
        by_day = defaultdict(list)
        by_id = defaultdict(list)
        for entry in self.entries:
            by_day[entry["day"]].append(entry)
            by_id[entry["workId"]].append(entry)

        self.chapters = sorted(
            _chapters(flow, catalog, by_day), key=lambda c: c["day"], reverse=True
        )
        sources = sorted({community(e) for e in self.entries})
        observations = defaultdict(list)
        rows = []
        for i, day in enumerate(days):
            record = catalog["days"][day]
            versions = []
            for v in record["versions"]:
                c = v["counts"]
                values = [v["sha256"], c["upstream"], c["ascend"], c["papers"]]
                if v["path"] != f"{day}/{v['sha256']}/report.json":
                    values.append(v["path"])
                versions.append(values)
            current = next(n for n, v in enumerate(versions) if v[0] == record["current"])
            counts = [[0] * len(stages) for _ in sources]
            for key, e in dedupe(by_day[day]).items():
                repo = sources.index(community(e))
                stage = stages.index(e["stage"] if e["stage"] in stages else UNKNOWN)
                counts[repo][stage] += 1
                observations[key].append([i, stage])
            title = next((e["title"] for e in by_day[day] if e["title"].strip()), "")
            rows.append([day, title, current, versions, counts])

        repeats = [
            [sources.index(key.partition("#")[0]), values]
            for key, values in observations.items()
            if len(values) > 1
        ]
        self.unique = dedupe(self.entries)
        self.paper_days = {row[0] for row in rows if row[3][row[2]][3]}
        self.evidence_text = {
            (e["workId"], e["day"]): normalize(f"{e['title']} {e['workId']}") for e in self.entries
        }
        self.issues = {day: [] for day in days}
        self.command_text = {}
        for row in self.entries:
            key = row["workId"]
            number = key.partition("#")[2]
            label = labels.get(row["stage"], "")
            text = normalize(f"{_searchable(row)} {number} {row['number']} {label}")
            self.issues[row["day"]].append((row, text))
        for key, row in self.unique.items():
            repo = "vllm-ascend ascend 昇腾" if community(row) == ASCEND else "vllm upstream"
            aliases = " ".join(_searchable(e) for e in by_id[key])
            label = labels.get(row["stage"], row["stage"])
            self.command_text[key] = command_text(
                f"{aliases} {key.partition('#')[2]} {row['day']} {repo} {label} {row['number']}"
            )
        self.topic_schema = topics["schemaVersion"]
        self.topic_by_id = {t["id"]: t for t in topics["topics"]}
        if len(self.topic_by_id) != len(topics["topics"]):
            raise ValueError("duplicate_topic")
        self.terms = terms or {}
        self.seed = dict(
            schema=1,
            key=self.key,
            stages=stages,
            sources=sources,
            days=rows,
            repeats=repeats,
            topicBatch=hashlib.sha256(raw[2]).hexdigest(),
            searchCount=len(self.unique.keys() | set(related)),
        )
        if built_topics and built_topics != self.seed["topicBatch"]:
            # An independent report release can advance beyond the website's
            # built-in cards. Send the new summaries with this publication.
            directory = []
            for topic in topics["topics"]:
                card = {
                    k: topic[k]
                    for k in ("id", "title", "description", "labels", "coverage", "counts")
                    if k in topic
                }
                card["entryCount"] = len(topic["entries"])
                if topic["id"] not in dedicated:
                    card.update({k: topic[k] for k in ("report", "academicPaper") if k in topic})
                directory.append(card)
            self.seed["directory"] = dict(schemaVersion=self.topic_schema, topics=directory)

    def command(self, query, limit, category="all"):
        """Return website card IDs and bounded daily PR / paper projections."""
        full = normalize(query.strip())
        papers = (
            dict(papers=lookup_papers(self.papers, query)[:limit])
            if self.paper_lookup and category in {"all", "topic"}
            else {}
        )
        if category == "directory":
            words = full.split()
            return dict(
                matches=[
                    key
                    for key, text in self.terms.get("directory", {}).items()
                    if words and all(word in text for word in words)
                ],
                entries=[],
            )
        query = re.sub(r"^#\s*", "", full)
        matches = []
        for group in ("topic", "pr", "mod"):
            if category not in ("all", group) and not (category == "topic" and group == "pr"):
                continue
            token = full if group == "mod" else query
            if token:
                matches.extend(
                    key for key, text in self.terms.get(group, {}).items() if token in text
                )
        if category not in ("pr", "all"):
            return dict(matches=matches, entries=[], **papers)
        needle = command_text(query)
        entries = []
        for key, row in self.unique.items():
            if not query or (needle and needle in self.command_text[key]):
                entries.append(_visible(row))
                if len(entries) == limit:
                    break
        return dict(entries=entries, matches=matches, **papers)

    def evidence(self, *, start, end, day, source, stage, query, offset, limit):
        def selected(row):
            return (
                (not day or row["day"] == day)
                and (not start or row["day"] >= start)
                and (not end or row["day"] <= end)
            )

        chapter = next(
            (
                c
                for c in self.chapters
                if c["stage"] == stage
                and selected(c)
                and (not source or set(c["sources"]) == {source})
            ),
            None,
        )
        rows = (
            self.unique
            if not (day or start or end)
            else dedupe(e for e in self.entries if selected(e))
        )
        needle = re.sub(r"^#\s*", "", normalize(query))
        matches = []
        for key, row in rows.items():
            if source and community(row) != source:
                continue
            if (
                stage
                and (row["stage"] if row["stage"] in self.seed["stages"] else UNKNOWN) != stage
            ):
                continue
            if not needle or needle in self.evidence_text[key, row["day"]]:
                matches.append(row)
        return dict(
            entries=[_visible(e) for e in matches[offset : offset + limit]],
            total=len(matches),
            chapter=chapter,
        )

    def archive(self, *, month, repo, stage, query, offset, limit):
        needle = re.sub(r"^#\s*", "", normalize(query))
        source = {"vllm": UPSTREAM, "ascend": ASCEND}.get(repo)
        groups = []
        totals = {}
        total = 0
        for day, entries in self.issues.items():
            if (repo == "papers" and day not in self.paper_days) or (
                month and not day.startswith(month)
            ):
                continue
            matched = []
            for row, text in entries:
                if source and community(row) != source:
                    continue
                if stage and row["stage"] != stage:
                    continue
                if needle and needle not in day and needle not in text:
                    continue
                matched.append(row)
            if matched:
                totals[day] = len(matched)
                groups.append((day, matched))
                total += len(matched)
        # Pages keep every date's matches together so a date never repeats on the next page.
        start = 0
        index = 0
        page_days = []
        page_rows = []
        page_offset = total
        while index < len(groups):
            picked_days = []
            picked_rows = []
            count = 0
            while index < len(groups) and (
                not picked_days or count + len(groups[index][1]) <= limit
            ):
                day, rows = groups[index]
                picked_days.append(day)
                picked_rows.extend(rows)
                count += len(rows)
                index += 1
            if offset < start + count:
                page_days = picked_days
                page_rows = picked_rows
                page_offset = start
                break
            start += count
        return dict(
            entries=[_visible(e) for e in page_rows],
            days=page_days,
            totals=totals,
            total=total,
            offset=page_offset,
        )
