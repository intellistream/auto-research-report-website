"""Conservative extractive checks. Never infer a denominator or missing cost."""

import json
import re
import unicodedata
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal, localcontext
from graphlib import CycleError, TopologicalSorter

FIELDS = "model task dataset baseline metric percentile SLO hardware parallelism unit value".split()
ROW_ROLES = {k.casefold(): k for k in FIELDS[:-2]}


def amount(value):
    if not re.fullmatch(r"\d{1,12}(?:\.\d{1,12})?", str(value)):
        raise ValueError
    return Decimal(str(value))


def budget(plan):
    unknown = dict(status="unknown", executable=False)
    try:
        with localcontext() as ctx:
            ctx.prec = 110
            total = amount(plan["total"])
            once = amount(plan["once"])
            minutes, caps, reduce = Decimal(0), Decimal(0), []
            for i, row in enumerate(plan["rows"]):
                cards, warm, sample, reps, count, cap = (
                    amount(row[k])
                    for k in ("cards", "warmup", "measurement", "repeats", "configs", "cap")
                )
                if not sample or any(not n or n != int(n) for n in (cards, reps, count)):
                    return unknown
                cost = cards * (warm + sample) * reps * count
                minutes += cost
                caps += cap
                if cost > cap * 60:
                    reduce.append(i + 1)
            if not plan["rows"]:
                return unknown
            over = bool(reduce or minutes + once * 60 > total * 60 or caps + once > total)
            return dict(
                status="budget_exceeded" if over else "within_budget",
                gpuHours=str((minutes + once * 60) / 60),
                caps=str(caps),
                reduceRows=reduce or (list(range(1, len(plan["rows"]) + 1)) if over else []),
                executable=not over,
            )
    except (ValueError, TypeError, KeyError):
        return unknown


def _display_gpu_hours(value, maximum):
    """Fit a fixed decimal without losing a positive value or its budget ordering."""
    value = Decimal(value)
    if not value.is_finite() or value < 0 or (value and value.adjusted() < -30):
        return None
    digits = max(1, value.adjusted() + 1)
    if digits > 32:
        return None
    places = max(0, 32 - digits - 1)
    over = value > maximum
    directions = (ROUND_CEILING, ROUND_FLOOR) if over else (ROUND_FLOOR, ROUND_CEILING)
    with localcontext() as ctx:
        ctx.prec = 110
        for direction in directions:
            shown = value.quantize(Decimal(1).scaleb(-places), rounding=direction)
            text = format(shown, "f")
            if "." in text:
                text = text.rstrip("0").rstrip(".")
            if len(text) <= 32 and (not value or shown > 0) and (shown > maximum) == over:
                return text
    return None


def experiment_budget(plan):
    """Project exact budget checks into bounded, decimal-only drawer details."""
    result = budget(plan)

    try:
        maximum = amount(plan["total"])
    except (ValueError, TypeError, KeyError):
        maximum = None
    hours = (
        _display_gpu_hours(result["gpuHours"], maximum)
        if "gpuHours" in result and maximum is not None
        else None
    )
    status = result["status"]
    if hours is None:
        status = "unknown"
    return dict(
        status="exceeded" if status == "budget_exceeded" else status,
        executable=status == "within_budget",
        gpuHours=hours,
        maxGpuHours=format(maximum, "f") if maximum is not None else None,
        reduceRows=list(dict.fromkeys(result.get("reduceRows", [])))[:64]
        if status != "unknown"
        else [],
    )


_BOUNDARY = re.compile(r"(?<=[。！？；;])|(?<=[.!?])\s+")
_CLAUSE = re.compile(r"[,，]|\b(?:and|while|whereas|vs\.?|versus|compared\s+(?:to|with))\b", re.I)
_MISSING = re.compile(
    r"\b(?:no|not|never|without|omitted|excluded|absent|missing|unavailable|failed|oom|n/a)\b"
    r"|未评估|未测|缺失|缺席|没有|未能|不支持",
    re.I,
)
# An unlabeled extract is evidence only for roles with recognizable syntax.
# Unknown vocabularies stay locators until the schema can distinguish them.
_NUMBER = r"\d+(?:\.\d+)?"
_ROLES = {
    "model": rf"(?:[a-z][\w.-]*-)?{_NUMBER}[bmk]|(?:llama|qwen|opt|yi|mistral|gemma|gpt|bert)(?:[-. ]?{_NUMBER})?",
    "task": r"chat|summari[sz]ation|translation|generation|completion|qa|question answering|classification|reasoning|coding|对话|摘要|翻译|问答",
    "dataset": r"[\w.-]+(?:bench|dataset|corpus)|sharegpt|wikitext(?:-\d+)?|gsm8k|mmlu|squad|cnn/dailymail|c4",
    "baseline": r"vllm|mii|orca|tgi|sglang|deepspeed(?:-mii)?|(?:trt|tensorrt)-llm|(?:huggingface|hf|pytorch|transformers)|baseline(?:[- ]?\w+)?",
    "metric": r"tightening|throughput|goodput|latency|ttft|tpot|itl|accuracy|speedup|attainment|slo attainment|吞吐量|时延|加速比",
    "percentile": r"p(?:100|[1-9]\d?(?:\.\d+)?)|median|mean|avg|tail",
    "SLO": rf"(?:slo\s*[:=]?\s*)?(?:tightening|{_NUMBER}\s*%|(?:<=|>=|[<>≤≥])?\s*{_NUMBER}\s*(?:ms|µs|s))",
    "hardware": r"(?:nvidia\s+)?(?:[ahbl]\d{2,3}[a-z]?|v100|rtx\s?\d{4}|mi\d{3}[a-z]?)(?:[- ]\d+gb)?",
    "parallelism": r"(?:tp|pp|dp|ep)[1-9]\d*",
    "unit": r"×|x|%|ms|µs|us|s|(?:tokens?|requests?|req)/s|qps|rps|gpu·h",
    "value": rf"[+−–-]?{_NUMBER}",
}
_RESULT = rf"{_ROLES['value']}\s*(?:{_ROLES['unit']})"
_SEPARATORS = frozenset(",;:()[]{}\"'，；：（）【】“”‘’")


def _separators(text):
    # A relation, qualifier or unknown punctuation cannot be discarded even
    # when separated from the measurement by whitespace or brackets.
    return all(
        ch.isspace() or (unicodedata.category(ch) != "Sm" and ch in _SEPARATORS) for ch in text
    )


def _bind(text, roles, c, *, result=False):
    """Match distinct intervals on the original text without deleting tokens."""
    intervals = []
    alternatives = {}
    for role in roles:
        pattern = r"(?<![\w.])" + re.escape(c[role]) + r"(?!\w)"
        hits = list(re.finditer(pattern, text, re.I if role in ("model", "baseline") else 0))
        if len(hits) != 1:
            return False
        intervals.append(hits[0].span())
        alternatives[role] = {
            other
            for other in roles
            if other != role and re.fullmatch(_ROLES[other], hits[0].group(), re.I)
        }
        if result and re.fullmatch(_RESULT, hits[0].group(), re.I):
            alternatives[role].add("result")
    if result:
        hits = [
            m.span()
            for m in re.finditer(_point(c), text)
            if not any(a <= m.start() and m.end() <= b for a, b in intervals)
        ]
        if len(hits) != 1:
            return False
        intervals.extend(hits)
        # Prose shares one assignment graph. A table cell is bound separately
        # with no condition roles, so its measurement cannot swap with a header.
        start, stop = hits[0]
        alternatives["result"] = {
            role for role in roles if re.fullmatch(_ROLES[role], text[start:stop], re.I)
        }
    end = 0
    for a, b in sorted(intervals):
        if a < end or not _separators(text[end:a]):
            return False
        end = b
    if not _separators(text[end:].removesuffix(".")):
        return False
    # Each token already has a distinct role. A second complete matching
    # exists exactly when some tokens can rotate roles around a cycle.
    try:
        TopologicalSorter(alternatives).prepare()
    except CycleError:
        return False
    return True


def _point(c):
    return r"(?<![\w.])" + re.escape(c["value"]) + r"\s*" + re.escape(c["unit"]) + r"(?![\w/])"


def _bound_value(sentence, statement, c):
    # A preceding explicitly unmeasured group can be excluded. Parallel
    # groups sharing a single result have no unique denominator.
    # A comma immediately introducing the exact point is a tuple delimiter.
    clauses = _CLAUSE.split(re.sub(r"[,，](?=\s*" + _point(c) + ")", " ", sentence))
    target = clauses[-1].strip()
    if any(not _MISSING.search(x) for x in clauses[:-1]) or _MISSING.search(target):
        return False
    if not _bind(target, FIELDS[:-2], c, result=True):
        return False
    return statement in (sentence, sentence.rstrip(".。;；")) or (
        len(clauses) == 1 and re.fullmatch(_point(c), statement) is not None
    )


def _table_match(span, statement, c):
    headers = span["headers"]
    row = span["row"]
    if any(len(h) != len(span["cells"]) + 1 for h in headers):
        return False
    labels = {h[0].strip().casefold() for h in headers if h[0].strip()}
    if len(labels) != 1 or (role := ROW_ROLES.get(next(iter(labels)))) is None:
        return False
    if row.casefold() != c[role].casefold():
        return False
    matches = 0
    for i, cell in enumerate(span["cells"], 1):
        column = " ".join(h[i] for h in headers)
        if not _bind(column, set(ROW_ROLES.values()) - {role}, c) or not _bind(
            cell, (), c, result=True
        ):
            continue
        # Rendering is used only to compare the quote after structural binding.
        if statement == f"{row} {column} {cell}" or re.fullmatch(_point(c), statement):
            matches += 1
    return matches == 1


def _sentences(lines):
    """Only yield sentences whose exact set of physical lines was cited."""
    parts = [[x.strip() for x in _BOUNDARY.split(s["text"]) if x.strip()] for s in lines]
    if any(not p for p in parts):
        return
    if len(lines) == 1:
        start = int("continuesFrom" in lines[0])
        end = len(parts[0]) - int("continuesTo" in lines[0])
        yield from parts[0][start:end]
        return
    if (
        len(parts[0]) == 1
        and "continuesFrom" in lines[0]
        or len(parts[-1]) == 1
        and "continuesTo" in lines[-1]
        or any(len(p) != 1 for p in parts[1:-1])
    ):
        return
    yield _join_lines([parts[0][-1], *(p[0] for p in parts[1:])])


def _join_lines(lines):
    text = "\n".join(lines)
    return re.sub(r"(?<=[\u3400-\u9fff])\n(?=[\u3400-\u9fff])", "", text).replace("\n", " ")


def _supported(ids, spans, statement, c):
    if not ids or not all(i in spans for i in ids):
        return False
    lines = [spans[i] for i in ids]
    if any(
        s.get("needsCheck")
        or s["kind"] in {"axis", "locator_only", "caption", "table_header", "heading"}
        for s in lines
    ):
        return False
    if any(
        lines[i].get("continuesTo") != ids[i + 1] or lines[i + 1].get("continuesFrom") != ids[i]
        for i in range(len(ids) - 1)
    ):
        return False
    statement = statement.strip()
    if len(lines) > 1:
        statement = _join_lines([line.strip() for line in statement.splitlines()])
    if not statement or re.search(r"单调|monoton", statement, re.I):
        return False
    numeric = bool(re.search(r"\d", statement) or c.get("value"))
    if any(k not in _ROLES or not re.fullmatch(_ROLES[k], v, re.I) for k, v in c.items()):
        return False
    if numeric and set(c) != set(FIELDS):
        return False
    span = lines[0]
    if span["kind"] == "table":
        if not span.get("headers") or not span.get("cells"):
            return False
        return numeric and _table_match(span, statement, c)
    candidates = _sentences(lines)
    if numeric:
        return sum(_bound_value(x, statement, c) for x in candidates) == 1
    return (
        sum(
            statement in (x, x.rstrip(".。;；")) and all(v.strip() and v in x for v in c.values())
            for x in candidates
        )
        == 1
    )


def verified_fact(claim, spans):
    """Revalidate historical support before either projection or reuse."""
    ids = claim["spanIds"]
    return claim["status"] == "supported" and _supported(
        ids, spans, claim["statement"], claim["conditions"]
    )


def check(proposal, spans, revision):
    statement = proposal.get("statement")
    ids = proposal.get("spanIds", [])
    counter = proposal.get("counterSpanIds", [])
    c = proposal.get("conditions", {})
    if not (
        isinstance(statement, str)
        and 0 < len(statement) <= 1000
        and isinstance(c, dict)
        and all(isinstance(v, str) and len(v) <= 160 for v in c.values())
        and set(c) <= set(FIELDS)
        and all(
            isinstance(a, list)
            and len(a) <= 16
            and all(isinstance(i, str) and i in spans for i in a)
            for a in (ids, counter)
        )
    ):
        return None
    role = proposal.get("role")
    if role not in ("fact", "hypothesis", "attack", "mechanism", "limitation"):
        return None
    supported = _supported(ids, spans, statement, c)
    status = "supported" if supported and not counter else "unverified"
    if role == "hypothesis":
        status = "inference"
    if role == "attack":
        # Only exact extracts in the same experimental setting can be paired.
        paired = [
            sid
            for sid in counter
            if c and all(v in spans[sid]["text"] for k, v in c.items() if k != "value")
        ]
        status = "disputed" if not supported or paired or counter else "needs_review"
    if "ci" in proposal and role not in ("hypothesis", "attack"):
        try:
            if not isinstance(proposal["ci"], list):
                return None
            lo, hi = map(Decimal, map(str, proposal["ci"]))
            if not lo.is_finite() or not hi.is_finite() or lo > hi or lo <= 0 <= hi:
                status = "insufficient"
        except (ArithmeticError, ValueError, TypeError):
            status = "unverified"
    return dict(
        pairedCounterSpanIds=paired if role == "attack" else [],
        statement=statement,
        spanIds=ids,
        counterSpanIds=counter,
        conditions=c,
        role=role,
        status=status,
        originRevision=revision,
    )


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate research key")
        result[key] = value
    return result


def _invalid_constant(value):
    raise ValueError("non-JSON constant")


def _research_tail(raw, start):
    """Inspect only root object keys, including a key without its colon/value."""
    opener = re.compile(r"[^\S\r\n]*\{").match(raw, start)
    if not opener:
        return False, start
    pos = opener.end()
    stack, key = ["{"], True
    decoder = json.JSONDecoder()
    fields = {"claims", "budget", "spanids", "counterspanids", "statement", "conditions"}
    while pos < len(raw):
        char = raw[pos]
        if char == '"':
            try:
                value, end = decoder.raw_decode(raw, pos)
            except (ValueError, RecursionError):
                return (
                    len(stack) == 1 and key and raw[pos + 1 :].strip().casefold() in fields
                ), len(raw)
            if len(stack) == 1 and key:
                if value.casefold() in fields:
                    return True, end
                key = False
            pos = end
            continue
        if char in "{[":
            stack.append(char)
        elif char in "}]":
            stack.pop()
            if not stack:
                # A plain object may prefix another root object on this line.
                # Do not search strings/nested values or cross a line boundary.
                opener = re.compile(r"[^\S\r\n]*\{").match(raw, pos + 1)
                if not opener:
                    return False, pos + 1
                stack, key = ["{"], True
                pos = opener.end()
                continue
        elif char == "," and len(stack) == 1:
            key = True
        pos += 1
    return False, pos


def _repair_json_layout(text):
    """Escape literal whitespace inside strings and remove one trailing separator.

    Always use the strict decoder again. Missing values, duplicate keys, unknown
    control characters and incomplete objects must still fail validation.
    """
    pieces, in_string, escaped = [], False, False
    escapes = {"\n": "\\n", "\r": "\\r", "\t": "\\t"}
    previous = ""
    for index, char in enumerate(text):
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            else:
                char = escapes.get(char, char)
        elif char == '"':
            in_string = True
        elif char == "," and previous not in "[{,:":
            look = index + 1
            while look < len(text) and text[look] in " \t\r\n":
                look += 1
            if look < len(text) and text[look] in "}]":
                continue
        pieces.append(char)
        if char not in " \t\r\n":
            previous = char
    return "".join(pieces)


def _reading_claims_json(text, spans):
    """Identify a mislabeled final appendix, without consuming ordinary JSON examples."""
    try:
        obj = json.loads(text, object_pairs_hook=_unique_object, parse_constant=_invalid_constant)
    except (ValueError, RecursionError):
        return False
    if not isinstance(obj, dict) or set(obj) != {"claims"} or not isinstance(obj["claims"], list):
        return False
    known = False
    for item in obj["claims"]:
        if (
            not isinstance(item, dict)
            or item.keys() - {"statement", "role", "spanIds", "conditions", "counterSpanIds"}
            or not isinstance(item.get("statement"), str)
            or item.get("role") not in ("fact", "hypothesis", "attack", "mechanism", "limitation")
            or not isinstance(item.get("spanIds"), list)
            or not item["spanIds"]
        ):
            return False
        for sid in item["spanIds"]:
            if not isinstance(sid, str) or not re.fullmatch(r"[0-9a-f]{16}", sid):
                return False
            known |= sid in spans
    return known


def research_block(raw, *, reading_spans=None):
    """Quarantine every research fence, including unfinished provider drafts.

    Decode exactly one closed object. Repair layout only, never keys or values.
    Ordinary prose after the closing fence is preserved. Offsets refer to raw.
    """
    fence = None
    start = content = offset = 0
    blocks = []
    pollution = None
    object_end = 0
    abnormal = False
    relabeled = False
    end_of_text = len(raw.rstrip())
    for line in raw.splitlines(keepends=True):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n)?$", line)
        if fence:
            if (
                marker
                and marker[1][0] == fence[0]
                and len(marker[1]) >= fence[1]
                and not marker[2].strip()
            ):
                if (
                    reading_spans
                    and fence[3] == "json"
                    and not blocks
                    and offset + len(line) >= end_of_text
                    and raw[:start].strip()
                    and _reading_claims_json(raw[content:offset], reading_spans)
                ):
                    relabeled = True
                if fence[2] or relabeled:
                    blocks.append((start, offset + len(line), raw[content:offset], True))
                fence = None
        elif marker and (marker[1][0] != "`" or "`" not in marker[2]):
            info = marker[2].strip().casefold()
            research = bool(re.match(r"research\b", info))
            if research and blocks:
                pollution = offset
                break
            abnormal |= research and info != "research"
            fence = (marker[1][0], len(marker[1]), research, info)
            start, content = offset, offset + len(line)
        elif blocks and offset >= object_end:
            # A second raw research object is not ordinary trailing prose.
            # Strip the contaminated suffix in full; never salvage its facts.
            polluted, object_end = _research_tail(raw, offset)
            if polluted:
                pollution = offset
                break
        offset += len(line)
    if pollution is None and fence and fence[2]:
        blocks.append((start, len(raw), raw[content:], False))
    if not blocks:
        return raw, {}, [], None
    ranges = [(a, b) for a, b, _, _ in blocks]
    if pollution is not None:
        ranges.append((pollution, len(raw)))
    pieces, cursor = [], 0
    for a, b in ranges:
        pieces.append(raw[cursor:a])
        cursor = b
    pieces.append(raw[cursor:])
    body = "".join(pieces).rstrip()
    recovery = dict(appendixStart=blocks[0][0], quarantinedChars=sum(b - a for a, b in ranges))
    codes, data = [], {}
    if pollution is not None:
        codes.append("research_json_ambiguous")
    elif abnormal:
        codes.append("research_json_invalid")
    elif not blocks[0][3]:
        codes.append("research_json_incomplete")
    else:
        try:
            text = blocks[0][2].strip()
            decoder = json.JSONDecoder(
                parse_float=str, parse_constant=_invalid_constant, object_pairs_hook=_unique_object
            )
            repaired = False
            try:
                data, end = decoder.raw_decode(text)
            except json.JSONDecodeError:
                text = _repair_json_layout(text)
                data, end = decoder.raw_decode(text)
                repaired = True
            remainder = text[end:].strip()
            if not isinstance(data, dict) or remainder not in ("", "}"):
                raise ValueError("invalid research object")
            if repaired or remainder or relabeled:
                codes.append("research_json_repaired")
        except (ValueError, RecursionError):
            data = {}
            codes.append("research_json_invalid")
    recovery["retryRequired"] = any(c != "research_json_repaired" for c in codes)
    return body, data, codes, recovery


# Both Markdown and the workbench read the same plain text. The locator
# scanner also accepts full-width brackets and parentheses, so use distinct
# quotation marks for all of its opening/closing pairs.
_EVIDENCE_PUNCTUATION = str.maketrans(
    r"[]［］【】()（）\&<>`*_~|#$!", "〔〕〔〕〔〕❨❩❨❩＼＆＜＞｀＊＿～｜＃＄！"
)


def _evidence_text(value):
    return " ".join(value.split()).translate(_EVIDENCE_PUNCTUATION)


def _supplement(claims, spans):
    lines = []
    for claim in claims:
        ids = claim["spanIds"]
        if (
            claim["role"] != "fact"
            or not all(re.fullmatch(r"[0-9a-f]{16}", sid) for sid in ids)
            or not verified_fact(claim, spans)
        ):
            continue
        text = _evidence_text(claim["statement"])
        conditions = claim["conditions"]
        if conditions:
            text += (
                "（"
                + "，".join(
                    f"{key}={_evidence_text(conditions[key])}"
                    for key in FIELDS
                    if key in conditions
                )
                + "）"
            )
        lines.append("- " + text + " " + " ".join(f"[{sid}]" for sid in ids))
        if len(lines) == 2:
            break
    return "本轮新增证据（由已核附录提取）：\n\n" + "\n".join(lines) if lines else ""


def extract(
    raw,
    spans,
    skill,
    revision,
    single,
    warnings=None,
    *,
    allow_supplement=False,
    verification=None,
    require_budget=True,
    parsed_block=None,
):
    """Only strictly decoded, individually rechecked proposals enter the dossier."""
    body, data, codes, recovery = parsed_block or research_block(raw)
    if warnings is None:
        warnings = []
    warnings.extend(codes)
    claims = []
    items = data.get("claims")
    for p in items[:100] if isinstance(items, list) else []:
        claim = check(p, spans, revision) if isinstance(p, dict) else None
        if claim:
            claims.append(dict(id=f"{revision}-{len(claims) + 1}", **claim))
    # Diagnostics never rewrite prose, including generated opinions and quotes.
    excerpt = ""
    if not body.strip():
        if allow_supplement and recovery and not recovery["retryRequired"] and not codes:
            excerpt = _supplement(claims, spans)
        if not excerpt:
            return "", []
    if any(c["status"] == "unverified" for c in claims):
        warnings.append("condition_mismatch")
    if any(c["status"] == "insufficient" for c in claims):
        warnings.append("interval_insufficient")
    if skill == "method_design" and (require_budget or data.get("budget") is not None):
        result = experiment_budget(data.get("budget"))
        if verification is not None:
            verification["experimentBudget"] = result
        if not result["executable"]:
            warnings.append(
                "budget_exceeded" if result["status"] == "exceeded" else "budget_unknown"
            )
    if skill == "problem_definition" and single:
        warnings.append("single_source_scope")
    if skill == "review_diagnosis":
        warnings.append("review_requires_confirmation")
    return excerpt + body, claims
