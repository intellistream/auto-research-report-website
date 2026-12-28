"""Bounded, explainable intent routing. This module never grants data access."""

import json
import re
import unicodedata
from collections import Counter

from ..retrieval.tree_builder import build_search_text

LABELS = {
    "kb_decision_search": "本人知识库",
    "public_daily_search": "公开资料",
    "note_lookup": "本人笔记",
    "feedback_lookup": "本人反馈",
}


def _zh(*names):
    """Allow horizontal spacing only inside a known source name."""
    return "(?:" + "|".join(r"[ \t]*".join(name) for name in names) + ")"


_OWNER = _zh("我的", "本人的", "本人")
ALIASES = {
    "public_daily_search": _zh("公开资料", "网站资料", "日报", "专题", "论文") + r"|public|papers?",
    "note_lookup": _zh("笔记", "评论", "批注")
    + rf"|{_OWNER}[ \t]*"
    + _zh("划线摘录", "划线", "高亮标注", "高亮")
    + r"|notes?|comments?",
    "feedback_lookup": _zh("反馈", "评价") + r"|feedback",
    "kb_decision_search": _zh("我的报告", "本人报告", "研究报告", "知识库")
    + r"|my reports?|knowledge base",
}


# Ordinary answers never enter the legacy intent/command parser below. Keep
# its independent, explicitly requested retrieval API and filters unchanged.
def ordinary_plan(query):
    """Build the same read-only plan for factual and mixed composer turns.

    Keep a bounded search term or the user's quoted literal. Neither the wording
    nor the presence of a selection decides which readers may run. Readers
    enforce their live settings, ownership, exclusions and version checks.
    """
    quoted = re.findall(r'[“「"]([^”」"]{1,160})[”」"]', query)
    term = " ".join(quoted).strip() or query.strip()
    return dict(
        mode="answer_policy",
        sources=[
            dict(tool="kb_decision_search", arguments=dict(query=term[:512])),
            dict(tool="public_daily_search", arguments=dict(query=term[:512])),
            dict(tool="note_lookup", arguments=dict(query=term[:512], limit=3)),
        ],
        explicit_notes=True,
        excluded=[],
        warnings=[],
        clarification="",
    )


def keywords(query):
    quoted = re.findall(r'[“「"]([^”」"]{1,160})[”」"]', query)
    if quoted:
        return " ".join(quoted)[:512]
    technical = re.findall(r"[A-Za-z][A-Za-z0-9_.+/-]*(?: [A-Za-z][A-Za-z0-9_.+/-]*)*", query)
    technical = [
        word
        for word in technical
        if not re.fullmatch(
            r"(?i)(?:my |find |search |show |and |the |about |in |all |accepted |withdrawn |pending |please |notes?|comments?|feedback|public|papers?|reports?|knowledge base|only|not|do not|explain|compare|with|this|selection|selected text| )+",
            word,
        )
    ]
    if technical:
        # Remove English request scaffolding, preserving topic words.
        words = " ".join(technical)
        words = re.sub(
            r"(?i)\b(my|find|search|show|and|the|about|in|all|accepted|withdrawn|pending|please|notes?|comments?|feedback|public|papers?|reports?|only|not|do|explain|compare|with|this)\b",
            " ",
            words,
        )
        return " ".join(words.split())[:512]
    text = re.sub(
        r"最近[一二三四五六七八九十0-9]*[天周月年]?|今天|昨天|本周|上周|本月|上月|\d{4}-\d{2}-\d{2}",
        " ",
        query,
    )
    for pattern in (
        "|".join(ALIASES.values()),
        r"待补充证据|需要补充证据|未采纳|已采纳|被采纳|待审核|未审核|已撤回|未撤回|有帮助|存在问题|负面|正面|有效",
        r"请帮我|帮我|请问|请|查看|查找|查询|检索|寻找|搜索|结合|总结|解释|比较|对比|看看|关于|有关|相关|中的|我的|本人|哪些|有什么|有哪些|是否|现在|目前|已经|全部|所有|内容|情况|状态|处理|提交过|提出过|提出|提交|只查|只看|仅查|仅看|不要|排除|不查|不看|同时|以及|和|与|的|了|吗|呢|这段|这一段|上述|这句话|这条|这一条|怎么样|如何|是不是|有没有|已发布|已修改",
    ):
        text = re.sub(pattern, " ", text, flags=re.I)
    return " ".join(re.findall(r"[\w]+", text))[:512]


# Match a list of source names, not arbitrary text after a negative verb.
_SPACE = r"[ \t]*"
_VERB = r"查看|查找|查询|看|查|搜索|参考|使用|结合|翻阅|翻|阅读|读|检索|引用|用"
# Exclude lexical compounds on either side, independently of preceding adverbs.
_STANDALONE_BIE = r"(?<![分特个区识鉴判辨告离辞久临类级性国派组系科门宗职种型差有无相话道惜送赠阔永诀])别(?![致样人处的])"
_NEGATION = rf"(?:不要|无需|不用|禁止|勿|{_STANDALONE_BIE}|不)"
_BEFORE_SOURCE = re.compile(
    rf"(?:(?:排除|{_NEGATION}){_SPACE}(?:再{_SPACE})?(?:{_VERB})?{_SPACE}"
    r"|(?:exclude|without|do not search)[ \t]+)\Z",
    re.I,
)
_AFTER_SOURCE = re.compile(
    rf"{_SPACE}(?:(?:也|都|均|一律|先|暂时){_SPACE})*{_NEGATION}{_SPACE}"
    rf"(?:再{_SPACE})?(?:{_VERB}|$)"
)
_SOURCE = re.compile(
    rf"(?:(?:{_OWNER}|my\b){_SPACE})?"
    + "(?:"
    + "|".join(f"(?P<{tool}>{pattern})" for tool, pattern in ALIASES.items())
    + ")",
    re.I,
)
_JOIN = re.compile(rf"{_SPACE}(?:、|以及|或者|和|与|及|或|and|or){_SPACE}|[ \t]+", re.I)
_SENTENCE = re.compile(r"(?<=[\r\n。；;！!？?])")
# A new imperative can start without a comma, e.g. “别看日报，笔记只看知识库”.
_CLAUSE = re.compile(r"[,，]|(?=但要|只要|仅查|只看|改查|而看)")


def _source_groups(clause):
    """Collect complete coordinated subjects before inspecting their predicates."""
    group = set()
    start = end = 0
    for source in _SOURCE.finditer(clause):
        if group and not _JOIN.fullmatch(clause, end, source.start()):
            yield start, end, group
            group = set()
        if not group:
            start = source.start()
        group.add(source.lastgroup)
        end = source.end()
    if group:
        yield start, end, group


def _source_commands(clause):
    """Bind negatives to their objects before interpreting subject predicates."""
    groups = list(_source_groups(clause))
    prefixes = []
    previous = 0
    for start, end, _ in groups:
        prefixes.append(_BEFORE_SOURCE.search(clause, previous, start))
        previous = end

    for i, (start, end, tools) in enumerate(groups):
        # In “公开资料别查笔记”, 别查 belongs to 笔记. A separate earlier
        # predicate (“公开资料也别查 不要看笔记”) still negates its subject.
        following = prefixes[i + 1] if i + 1 < len(groups) else None
        suffix = _AFTER_SOURCE.match(clause, end)
        postposed = suffix is not None and (following is None or suffix.end() <= following.start())
        yield tools, start == 0 and end == len(clause), prefixes[i] is not None or postposed


def _source_intent(intent):
    requested, excluded = set(), set()
    for sentence in _SENTENCE.split(intent):
        inherit = False
        # Keep a question mark as a predicate, so “我的笔记？” is not a bare item.
        for part in _CLAUSE.split(sentence.rstrip("\r\n。；;！!")):
            clause = part.strip(" \t")
            negative = False
            for tools, bare, denied in _source_commands(clause):
                negative = denied or (bare and inherit)
                (excluded if negative else requested).update(tools)
            inherit = negative
    # Exclusions win over repeated mentions and zero-hit fallback.
    return (
        [tool for tool in ALIASES if tool in requested and tool not in excluded],
        [tool for tool in ALIASES if tool in excluded],
    )


def plan_retrieval(query, selected_text=""):
    if not isinstance(query, str) or not query.strip() or len(query) > 32000:
        raise ValueError("invalid query")
    warnings = []
    intent = re.sub(r'[“「"]([^”」"]*)[”」"]', " ", query)
    planned, excluded = _source_intent(intent)
    if re.search(
        r"^(?:请帮我|帮我|请|现在|立即|please\s+)?(?:删除|撤回|修改|发布|提交反馈|新增笔记|创建|生成.{0,8}报告|(?:delete|withdraw|edit|publish|create)\b)",
        intent,
        re.I,
    ) and not re.search(r"是否|有没有|哪些|已经|已被|状态", query):
        return dict(
            mode="rules_v1",
            sources=[],
            excluded=excluded,
            warnings=[],
            clarification="自动检索只读取资料，不执行修改、删除、撤回或发布。请在对应功能页面操作，或说明需要查询的信息。",
        )
    if (
        not planned
        and not selected_text
        and re.search(r"它们|这些结果|上面那些|那一条|that one|those results", intent, re.I)
    ):
        return dict(
            mode="rules_v1",
            sources=[],
            excluded=excluded,
            warnings=[],
            clarification="请说明要继续查询的主题或来源，或把对应结果作为引用加入问题。",
        )
    explicit_notes = "note_lookup" in planned
    if not planned:
        planned = ["kb_decision_search", "public_daily_search", "note_lookup"]
    planned = [tool for tool in planned if tool not in excluded]
    keyword = keywords(query)
    from_selection = not keyword and bool(selected_text)
    if from_selection:
        keyword = keywords(selected_text[:512]) or selected_text[:160]
    filters = {}
    for name, choices in {
        "status": {
            "accepted": r"(?<!未)已采纳|(?<!未)被采纳|\baccepted\b",
            "declined": r"未采纳|不采纳|\bdeclined\b",
            "pending": r"待审核|未审核|\bpending\b",
            "needs_evidence": r"待补充证据|需要补充证据",
        },
        "state": {"withdrawn": r"已撤回|\bwithdrawn\b", "active": r"有效反馈|未撤回|\bactive\b"},
        "rating": {
            "helpful": r"有帮助|正面|\bhelpful\b",
            "problem": r"存在问题|负面|倒赞|\bnegative\b",
        },
    }.items():
        found = [value for value, pattern in choices.items() if re.search(pattern, intent, re.I)]
        if len(found) > 1 and "feedback_lookup" in planned:
            warnings.append("同类反馈条件包含多个值，本次保留全部状态，不将其中一个条件当成全部。")
        elif found and not re.search(r"是否|有没有|是不是|\bis\b|\bare\b", intent, re.I):
            filters[name] = found[0]
    if re.search(r"最近|今天|昨天|本周|上周|本月|上月|\d{4}-\d{2}-\d{2}", query):
        warnings.append("本次未应用时间范围过滤；请结合结果日期核对，不代表该时间段的完整统计。")
    sources = []
    for tool in planned:
        arguments = {
            "query": selected_text[:160]
            if from_selection and tool in {"note_lookup", "feedback_lookup"}
            else keyword
        }
        if tool in {"note_lookup", "feedback_lookup"}:
            arguments["limit"] = 3
        if tool == "feedback_lookup":
            arguments.update(filters)
        if tool in {"public_daily_search", "kb_decision_search"} and not keyword:
            continue
        sources.append(dict(tool=tool, arguments=arguments))
    return dict(
        mode="rules_v1",
        sources=sources,
        explicit_notes=explicit_notes,
        excluded=excluded,
        warnings=warnings,
        clarification=""
        if sources
        else "请补充要查找的主题或选取一段原文，也可以通过 @ 指定检索功能。",
    )


def compact_result(data, budget=5500):
    """Keep identifiers intact and bound model evidence separately from result cards."""

    def size(value):
        return len(json.dumps(value, ensure_ascii=False).encode())

    result = dict(data)
    key = next(
        (key for key in ("hits", "results", "notes", "items") if isinstance(data.get(key), list)),
        None,
    )
    if key is None:
        return (
            result
            if size(result) <= budget
            else {"truncated": True, "summary": "结果过大，请使用单项检索查看。"}
        )
    source = data[key]
    result[key] = []
    result["truncated"] = bool(data.get("truncated"))
    # Echoed filters are not needed to synthesize an answer; cards retain pagination.
    result.pop("lookup", None)
    result.pop("nextOffset", None)
    # Page diagnostics have a full copy on the tool card. Reserve answer space for evidence first.
    coverage = result.pop("fileCoverage", None)
    for original in source[:3]:
        item = dict(original)
        for field in (
            "text",
            "excerpt",
            "note_markdown",
            "highlight_text",
            "note",
            "highlightText",
            "result",
        ):
            if isinstance(item.get(field), str) and len(item[field]) > 600:
                item[field] = item[field][:600]
                item["textTruncated"] = True
        result[key].append(item)
        if size(result) > budget - 200:
            if len(result[key]) > 1:
                result[key].pop()
                break
            fields = {
                field: item[field]
                for field in (
                    "text",
                    "excerpt",
                    "note_markdown",
                    "highlight_text",
                    "note",
                    "highlightText",
                    "result",
                )
                if isinstance(item.get(field), str)
            }
            item["textTruncated"] = True
            low, high = 0, max((len(value) for value in fields.values()), default=0)
            while low < high:
                mid = (low + high + 1) // 2
                item.update({field: value[:mid] for field, value in fields.items()})
                if size(result) <= budget - 200:
                    low = mid
                else:
                    high = mid - 1
            item.update({field: value[:low] for field, value in fields.items()})
            if size(result) > budget - 200:
                result[key].pop()
            break
    result["truncated"] |= len(result[key]) < len(source) or any(
        item.get("textTruncated") for item in result[key]
    )
    for count in ("returnedItems", "returnedNotes", "returnedSections"):
        if count in result:
            result[count] = len(result[key])
    result["returnedForAnswer"] = len(result[key])
    if coverage is not None:
        result["fileCoverage"] = coverage
        if size(result) > budget:
            result["fileCoverageTruncated"] = True
            summaries = []
            result["fileCoverage"] = summaries
            for entry in coverage:
                summary = {
                    field: entry[field]
                    for field in ("fileId", "parseVersion", "totalPages")
                    if field in entry
                }
                missing = entry.get("missing", [])
                summary.update(
                    usablePageCount=len(entry.get("usablePages", [])),
                    hasReportedGaps=bool(missing or entry.get("missingTruncated")),
                    hasReportedIssues=bool(entry.get("issues")),
                    pagesWithReportedGaps=sorted(
                        {gap["page"] for gap in missing if isinstance(gap.get("page"), int)}
                    ),
                )
                summaries.append(summary)
                if size(result) > budget:
                    summaries.pop()
                    break
    if size(result) > budget:
        return {key: [], "truncated": True, "returnedForAnswer": 0}
    return result


def model_queries(raw):
    """The model can supply text search terms, never executable arguments or owners."""
    if not isinstance(raw, str) or len(raw) > 8000:
        raise ValueError("invalid plan")
    value = json.loads(raw)
    if not isinstance(value, dict) or set(value) != {"queries"}:
        raise ValueError("invalid plan")
    queries = value["queries"]
    if not isinstance(queries, list) or not 1 <= len(queries) <= 2:
        raise ValueError("invalid plan")
    result = []
    for query in queries:
        if (
            not isinstance(query, str)
            or not query.strip()
            or len(query) > 160
            or any(ord(c) < 32 for c in query)
        ):
            raise ValueError("invalid plan")
        if query.strip().casefold() not in {q.casefold() for q in result}:
            result.append(query.strip())
    # The final variant is a broad recall alias. Mixed-language phrases such as
    # "KV cache 量化" cannot match the existing literal-substring stores. Extract
    # their contiguous technical alias; the original query and specific variant
    # remain in the search, and the answer must still be supported by results.
    last = result[-1]
    if re.search(r"[\u4e00-\u9fff]", last):
        aliases = re.findall(r"[A-Za-z][A-Za-z0-9_.+/-]*(?: [A-Za-z][A-Za-z0-9_.+/-]*)*", last)
        if aliases:
            result[-1] = max(aliases, key=len).strip()
    return list(dict.fromkeys(result))


def search_variants(step, queries):
    # Keep the literal rule query first; at most two expansions, three searches/source.
    # An empty query means an intentional status/list request, never expand it.
    original = step["arguments"]["query"]
    values = [original]
    if original:
        for query in queries:
            if query.casefold() not in {q.casefold() for q in values}:
                values.append(query)
    return [dict(step, arguments=dict(step["arguments"], query=q)) for q in values[:3]]


def _public_evidence(rows, queries):
    """Choose complete sealed excerpts, leaving cards and coordinates untouched."""

    def normalize(text):
        return unicodedata.normalize("NFKC", text).casefold().strip()

    literal, *aliases = map(normalize, queries)
    terms = set(build_search_text(literal).split())
    terms = {t for t in terms if len(t) > 1} or terms
    identifiers = {q for q in (literal, *aliases) if build_search_text(q).split() == [q]}
    candidates = {}
    for row in rows:
        body = normalize(row["text"])
        if body in candidates:
            continue
        tokens = set(build_search_text(body).split())

        # A standalone identifier must not match a longer identifier by prefix.
        def matches(phrase):
            return phrase in tokens if phrase in identifiers else phrase in body

        candidates[body] = (
            row,
            row["target"]["dailyReportId"],
            terms & tokens,
            {a for a in aliases if matches(a)},
            matches(literal),
        )

    selected, documents, covered, expanded = [], set(), set(), Counter()
    while candidates and len(selected) < 3:

        def score(body):
            _, document, hits, phrases, exact = candidates[body]
            # Preserve a literal hit, then cover distinct technical terms and
            # planner phrases before spending another slot on the same topic.
            fresh = hits - covered
            new_phrases = phrases - expanded.keys()
            # Long identifiers are more selective than common bigrams. Give
            # repeat matches half weight, so a specific corroborating passage
            # can still beat an unrelated match on a short, generic term.
            specificity = max(
                (len(t) * (1 if t in covered else 2) for t in hits | new_phrases if len(t) >= 2),
                default=0,
            )
            return (
                exact and not selected,
                specificity,
                len(new_phrases),
                sum(len(t) > 2 for t in fresh),
                bool(phrases) or exact,
                document not in documents,
                -min((expanded[a] for a in phrases), default=0),
                len(fresh),
                len(hits),
            )

        row, document, hits, phrases, _ = candidates.pop(max(candidates, key=score))
        selected.append(row)
        documents.add(document)
        covered.update(hits)
        expanded.update(phrases)
    return selected


def merge_search_results(pages, *, public_queries=()):
    """Union for answer evidence only; original child cards retain exact pagination."""

    def compact(data):
        if public_queries and data.get("mode") == "sealed_keyword":
            rows = data["results"]
            chosen = _public_evidence(rows, public_queries)
            data = dict(
                data,
                results=chosen,
                truncated=bool(data.get("truncated") or len(chosen) < len(rows)),
            )
        return compact_result(data)

    if len(pages) == 1:
        return compact(pages[0])
    first = pages[0]
    key = next(
        (k for k in ("hits", "results", "notes", "items") if isinstance(first.get(k), list)), None
    )
    if key is None:
        return compact_result(first)
    rows, seen = [], set()
    for page in pages:
        for row in page.get(key, []):
            identity = (
                row.get("id") or row.get("note_id") or row.get("noteId") or row.get("resourceId")
            )
            if identity is None:
                identity = json.dumps(row.get("target", row), sort_keys=True, ensure_ascii=False)
            if identity not in seen:
                seen.add(identity)
                rows.append(row)
    result = {
        "mode": first.get("mode", "query_union"),
        key: rows,
        "queryCount": len(pages),
        "countScope": "retrieved_unique_items",
        "truncated": any(p.get("truncated") or p.get("hasMore") for p in pages),
    }
    for count in ("returnedItems", "returnedNotes", "returnedSections"):
        if count in first:
            result[count] = len(rows)
    return compact(result)
