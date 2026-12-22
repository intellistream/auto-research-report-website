"""Strict v2 prose and its deterministic, read-only paragraph projection.

Legacy v1 text is deliberately outside this contract. No role is recovered from
free prose; the small prefix check only rejects handwritten headings.
"""

import re
import unicodedata
from urllib.parse import urlsplit

ROLES = (
    ("problem", "问题："),
    ("method", "优化方法："),
    ("effect_and_boundary", "效果与边界："),
)
SUPPLEMENT_KINDS = {
    "paper_title",
    "authors",
    "affiliations",
    "attribution_note",
    "beginner_guide",
    "experiment_setup",
}
ROLE_HEADING = re.compile(
    r"(?:^[\s#*>_【\[]*|[。;；!?！？]\s*|\s)(?:问题(?:与背景)?|背景与问题|"
    r"优化方法|优化|方法|核心方法|核心做法|改动与机制|"
    r"效果(?:与适用边界|与边界|及边界)?|效果和边界|实验与边界)\s*:"
)


def require(condition, location, reason):
    if not condition:
        raise ValueError(f"{location}: {reason}")


def exact(value, required, location, optional=()):
    require(type(value) is dict, location, "须为对象")
    require(
        set(required) <= value.keys(),
        location,
        "缺字段 " + ",".join(sorted(set(required) - value.keys())),
    )
    require(
        value.keys() <= set(required) | set(optional),
        location,
        "禁止未知字段 " + ",".join(sorted(value.keys() - set(required) - set(optional))),
    )


def single_paragraph(value, location, *, role=False):
    require(type(value) is str and bool(value.strip()), location, "须为非空字符串")
    require(not any(c in value for c in "\r\n\u2028\u2029"), location, "须为单段，禁止换行")
    if role:
        require(
            not ROLE_HEADING.search(unicodedata.normalize("NFKC", value).strip()),
            location,
            "禁止手写角色前缀，请使用 structured 字段",
        )


def validate_content(value, location="entry"):
    exact(value["structured"], [key for key, _ in ROLES], location + ".structured")
    for key, _ in ROLES:
        single_paragraph(value["structured"][key], location + ".structured." + key, role=True)
    supplements = value["supplements"]
    require(type(supplements) is list, location + ".supplements", "须为数组")
    for i, item in enumerate(supplements):
        at = f"{location}.supplements[{i}]"
        exact(item, ("kind", "text", "position"), at)
        require(item["kind"] in SUPPLEMENT_KINDS, at, "未知 kind")
        require(item["position"] in ("before", "after"), at, "未知 position")
        single_paragraph(item["text"], at + ".text")
    validate_source_links(value["source_links"], location)


def validate_source_links(links, location):
    require(type(links) is list and bool(links), location + ".source_links", "缺少来源")
    for i, link in enumerate(links):
        at = f"{location}.source_links[{i}]"
        exact(link, ("label", "url"), at)
        single_paragraph(link["label"], at + ".label")
        url = link["url"]
        require(
            type(url) is str and not re.search(r"[\\\s\x00-\x1f\x7f]", url), at, "不安全的来源链接"
        )
        parsed = urlsplit(url)
        require(
            parsed.scheme in ("https", "http")
            and bool(parsed.hostname)
            and parsed.username is None
            and parsed.password is None,
            at,
            "不安全的来源链接",
        )


def derived_paragraphs(value, *, link_key="url"):
    """Only called after validation; preserves literal text and array order."""
    rows = [
        [{"text": item["text"]}] for item in value["supplements"] if item["position"] == "before"
    ]
    rows += [[{"text": label + value["structured"][key]}] for key, label in ROLES]
    rows += [
        [{"text": item["text"]}] for item in value["supplements"] if item["position"] == "after"
    ]
    source = [{"text": "来源：（"}]
    for i, link in enumerate(value["source_links"]):
        if i:
            source.append({"text": "；"})
        source.append({"text": link["label"], link_key: link["url"]})
    return rows + [source + [{"text": "）"}]]


ENTRY_REQUIRED = {
    "kind",
    "number",
    "title",
    "workId",
    "structured",
    "supplements",
    "source_links",
    "paragraphs",
}
ENTRY_OPTIONAL = {"needsReview", "provisionalLocation", "titlePending", "brief", "sourceReview"}


def validate_v2_entry(entry, location="entry"):
    exact(entry, ENTRY_REQUIRED, location, ENTRY_OPTIONAL)
    require(entry["kind"] == "entry", location, "kind 无效")
    for key in ("number", "title", "workId"):
        single_paragraph(entry[key], location + "." + key)
    validate_content(entry, location)
    require(
        entry["paragraphs"] == derived_paragraphs(entry),
        location + ".paragraphs",
        "只读派生视图与 structured/supplements/source_links 不一致",
    )


def validate_daily_structure(report):
    """Semantic gate shared by publication, search and pinned evidence readers."""
    version = report.get("schemaVersion", 1)
    require(type(version) is int and version in (1, 2), "schemaVersion", "不支持的日报版本")
    for s, section in enumerate(report.get("sections", [])):
        for b, entry in enumerate(section.get("blocks", [])):
            if entry["kind"] != "entry":
                continue
            at = f"{report.get('day', '')}.sections[{s}].blocks[{b}]({entry.get('number', '?')})"
            if version == 2:
                validate_v2_entry(entry, at)
            else:
                require(
                    not {"structured", "supplements", "source_links"} & entry.keys(),
                    at,
                    "v2 字段不能伪降为 schemaVersion 1",
                )


def v2_entry_rows(entry):
    """(paragraph index, role or None, visible parts); source label is UI chrome."""
    validate_v2_entry(entry)
    rows = []
    before = [item for item in entry["supplements"] if item["position"] == "before"]
    after = [item for item in entry["supplements"] if item["position"] == "after"]
    for item in before:
        rows.append((len(rows), None, [{"text": item["text"]}]))
    for key, _ in ROLES:
        rows.append((len(rows), key, [{"text": entry["structured"][key]}]))
    for item in after:
        rows.append((len(rows), None, [{"text": item["text"]}]))
    source = derived_paragraphs(entry)[-1]
    rows.append((len(rows), "source", [{"text": "（"}, *source[1:]]))
    return rows


def validate_pipeline_v05(report):
    """Independently verify the frozen source, including its editorial binding.

    Do not import the engine renderer or trust its cached paragraphs. The website
    deliberately reconstructs every Part and then compares the frozen view.
    """
    exact(
        report,
        (
            "schema_version",
            "day",
            "synthetic",
            "coverage_notice",
            "summary",
            "chapters",
            "numbers",
            "diagram_numbers",
            "editorial",
        ),
        "report",
        ("reader_notes",),
    )
    require(report["schema_version"] == "daily-report/0.5", "schema_version", "不支持的契约")
    require(type(report["synthetic"]) is bool, "synthetic", "须为布尔值")
    require(type(report["summary"]) is str, "summary", "须为字符串")
    require(
        report["coverage_notice"] is None or type(report["coverage_notice"]) is str,
        "coverage_notice",
        "格式无效",
    )
    notes = report.get("reader_notes", [])
    require(
        type(notes) is list and len(notes) <= 2 and all(type(note) is str for note in notes),
        "reader_notes",
        "须为至多两项字符串数组",
    )
    require(type(report["chapters"]) is list, "chapters", "须为数组")
    cards = {}
    works = set()
    for chapter in report["chapters"]:
        exact(chapter, ("key", "title", "groups", "intro"), "chapter")
        require(
            type(chapter["intro"]) is str and type(chapter["groups"]) is list, "chapter", "格式无效"
        )
        for group in chapter["groups"]:
            exact(group, ("title", "entries"), "group")
            single_paragraph(group["title"], "group.title")
            require(
                type(group["entries"]) is list and bool(group["entries"]),
                "group.entries",
                "须为非空数组",
            )
            for entry in group["entries"]:
                exact(entry, ("number", "card"), "entry")
                card = entry["card"]
                exact(card, ("card_id", "work_id", "source_type", "content"), "card")
                single_paragraph(card["card_id"], "card_id")
                single_paragraph(card["work_id"], "work_id")
                at = f"{entry['number']}({card['card_id']}).content"
                require(
                    card["card_id"] not in cards and card["work_id"] not in works, at, "重复身份"
                )
                cards[card["card_id"]] = card
                works.add(card["work_id"])
                content = card["content"]
                exact(
                    content,
                    (
                        "chapter",
                        "title_zh",
                        "presentation",
                        "structured",
                        "supplements",
                        "source_links",
                        "diagram_nodes",
                        "paragraphs",
                    ),
                    at,
                )
                single_paragraph(content["title_zh"], at + ".title_zh")
                require(content["presentation"] in ("main", "brief"), at, "presentation 无效")
                require(
                    card["source_type"] in ("ascend", "upstream", "paper")
                    and content["chapter"] == chapter["key"]
                    and (card["source_type"] == "paper") == (chapter["key"] == "papers"),
                    at,
                    "章节或来源类型无效",
                )
                validate_content(content, at)
                require(
                    content["paragraphs"] == derived_paragraphs(content, link_key="href"),
                    at + ".paragraphs",
                    "只读派生视图不一致",
                )
    audit = report["editorial"]
    exact(
        audit,
        ("original_sha256", "source_version", "shard_manifest", "review_records", "decisions"),
        "editorial",
    )
    require(
        type(audit["original_sha256"]) is str
        and re.fullmatch(r"[0-9a-f]{64}", audit["original_sha256"]),
        "editorial.original_sha256",
        "摘要无效",
    )
    single_paragraph(audit["source_version"], "editorial.source_version")
    require(
        type(audit["review_records"]) is list and bool(audit["review_records"]),
        "editorial.review_records",
        "缺少审校记录",
    )
    for record in audit["review_records"]:
        exact(record, ("reviewer", "note"), "review_record")
        for key in record:
            single_paragraph(record[key], "review_record." + key)
    require(
        type(audit["shard_manifest"]) is list and bool(audit["shard_manifest"]),
        "shard_manifest",
        "缺少分片清单",
    )
    bindings, binding_works, shards = {}, set(), set()
    for shard in audit["shard_manifest"]:
        exact(shard, ("shard_id", "cards"), "shard")
        single_paragraph(shard["shard_id"], "shard_id")
        require(
            shard["shard_id"] not in shards and type(shard["cards"]) is list,
            "shard",
            "重复分片或 cards 格式无效",
        )
        shards.add(shard["shard_id"])
        for binding in shard["cards"]:
            exact(
                binding, ("card_id", "work_id", "source_type", "chapter", "source_links"), "binding"
            )
            for key in ("card_id", "work_id"):
                single_paragraph(binding[key], "binding." + key)
            require(
                binding["source_type"] in ("ascend", "upstream", "paper")
                and binding["chapter"] in {chapter["key"] for chapter in report["chapters"]}
                and (binding["source_type"] == "paper") == (binding["chapter"] == "papers"),
                "binding",
                "章节或来源类型无效",
            )
            validate_source_links(binding["source_links"], "binding")
            require(
                binding["card_id"] not in bindings and binding["work_id"] not in binding_works,
                "binding",
                "重复身份",
            )
            bindings[binding["card_id"]] = binding
            binding_works.add(binding["work_id"])
    require(type(audit["decisions"]) is list, "editorial.decisions", "须为数组")
    decided, retained = set(), set()
    for decision in audit["decisions"]:
        require(type(decision) is dict, "decision", "须为对象")
        drop = decision.get("decision") == "drop"
        keys = (
            ("decision", "card_id", "work_id", "basis", "reason")
            if drop
            else (
                "decision",
                "card_id",
                "work_id",
                "title_zh",
                "presentation",
                "source_links",
                "structured",
                "basis",
            )
        )
        exact(decision, keys, "decision", () if drop else ("supplements",))
        at = f"editorial.decisions({decision['card_id']})"
        require(decision["decision"] in ("keep", "rescue", "drop"), at, "未知 decision")
        single_paragraph(decision["basis"], at + ".basis")
        require(
            decision["card_id"] in bindings and decision["card_id"] not in decided,
            at,
            "遗漏或重复身份",
        )
        decided.add(decision["card_id"])
        binding = bindings[decision["card_id"]]
        require(decision["work_id"] == binding["work_id"], at, "work_id 与受保护来源不一致")
        if drop:
            single_paragraph(decision["reason"], at + ".reason")
            continue
        retained.add(decision["card_id"])
        require(decision["card_id"] in cards, at, "审校保留条目未进入正文")
        card = cards[decision["card_id"]]
        content = card["content"]
        require(
            all(card[key] == binding[key] for key in ("card_id", "work_id", "source_type"))
            and content["chapter"] == binding["chapter"]
            and content["source_links"] == binding["source_links"],
            at,
            "正文身份或来源与分片清单不一致",
        )
        for key in ("title_zh", "presentation", "structured", "source_links", "supplements"):
            require(content[key] == decision.get(key, []), at + "." + key, "正文与审校快照不一致")
    require(
        decided == bindings.keys() and retained == cards.keys(), "editorial", "去留记录覆盖不完整"
    )
