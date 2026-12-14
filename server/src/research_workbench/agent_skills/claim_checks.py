"""Conservative extractive checks. Never infer a denominator or missing cost."""

import json
import re
from decimal import Decimal, localcontext

FIELDS = "model task dataset baseline metric percentile SLO hardware parallelism unit value".split()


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


_BOUNDARY = re.compile(r"(?<=[。！？；;])|(?<=[.!?])\s+")
_CLAUSE = re.compile(r"[,，]|\b(?:and|while|whereas|vs\.?|versus|compared\s+(?:to|with))\b", re.I)
_MISSING = re.compile(
    r"\b(?:no|not|never|without|omitted|excluded|absent|missing|unavailable|failed|oom|n/a)\b"
    r"|未评估|未测|缺失|缺席|没有|未能|不支持",
    re.I,
)
_MODIFIER = r"(?:\+\s*/\s*-|<=|>=|[±∓≤≥<>≈~])"


def _bound_value(sentence, statement, c, cell):
    # The schema has no comparator/error field. Never turn a bound into a point.
    unit = re.escape(c["unit"])
    atom = rf"(?<![\w.+−–-])((?:{_MODIFIER}\s*)?[+−–-]?\d+(?:\.\d+)?)\s*{unit}(?![\w/])"
    if not re.fullmatch(r"[+−–-]?\d+(?:\.\d+)?", c["value"]):
        return False
    if re.search(rf"(?:{_MODIFIER}\s*|[+−–-]\s+)[+−–-]?\d", sentence):
        return False
    if cell != sentence and [v.strip() for v in re.findall(atom, cell)] != [c["value"]]:
        return False

    # A preceding explicitly unmeasured group can be excluded. Parallel
    # groups sharing a single result have no unique denominator.
    clauses = _CLAUSE.split(sentence)
    target = clauses[-1].strip()
    if any(not _MISSING.search(x) for x in clauses[:-1]) or _MISSING.search(target):
        return False
    rest = target
    for k in sorted(FIELDS[:-2], key=lambda k: -len(c[k])):
        term = r"(?<![A-Za-z0-9.])" + re.escape(c[k]) + r"(?![A-Za-z0-9])"
        rest, n = re.subn(term, " ", rest, flags=re.I if k in ("model", "baseline") else 0)
        if n != 1:
            return False
    # Require a closed tuple even for a verbatim quote. Unknown residual names
    # (including lowercase systems and scales) cannot be safely classified.
    # A condition can share the result unit (e.g. SLO 90% and change 1.8%).
    if [v.strip() for v in re.findall(atom, rest)] != [c["value"]]:
        return False
    if re.search(r"\w", re.sub(atom, " ", rest)):
        return False
    if statement in (sentence, sentence.rstrip(".。;；")):
        return True
    point = re.fullmatch(atom, statement)
    return len(clauses) == 1 and point is not None and point[1] == c["value"]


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
    if numeric and (
        set(c) != set(FIELDS)
        or any(v.strip().lower() in ("", "unknown", "n/a", "未知", "-") for v in c.values())
    ):
        return False
    span = lines[0]
    if span["kind"] == "table":
        if not span.get("headers") or not span.get("cells"):
            return False
        candidates = (
            (" ".join([span["row"], *(h[i] for h in span["headers"]), cell]), cell)
            for i, cell in enumerate(span["cells"], 1)
        )
    else:
        candidates = ((x, x) for x in _sentences(lines))
    if numeric:
        return sum(_bound_value(x, statement, c, cell) for x, cell in candidates) == 1
    return (
        sum(
            statement in (x, x.rstrip(".。;；")) and all(v.strip() and v in x for v in c.values())
            for x, _ in candidates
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


def extract(raw, spans, skill, revision, single, warnings=None):
    """Only proposals in the final fenced block can enter the dossier."""
    body, sep, tail = raw.rpartition("\n```research\n")
    data = {}
    if sep and tail.rstrip().endswith("```"):
        try:
            data = json.loads(tail.rstrip()[:-3], parse_float=str)
        except (ValueError, RecursionError):
            body = raw
    else:
        body = raw
    if warnings is None:
        warnings = []
    if not isinstance(data, dict):
        data = {}
    claims = []
    items = data.get("claims")
    for p in items[:100] if isinstance(items, list) else []:
        claim = check(p, spans, revision) if isinstance(p, dict) else None
        if claim:
            claims.append(dict(id=f"{revision}-{len(claims) + 1}", **claim))
    if not body.strip():
        return "", []
    if any(c["status"] == "unverified" for c in claims):
        warnings.append("condition_mismatch")
        body += "\n\n待核对：有提议无法与同一段原文及实验条件唯一匹配。"
    if any(c["status"] == "insufficient" for c in claims):
        body += "\n\n置信区间不足以支持方向性结论。"
    if skill == "method_design":
        result = budget(data.get("budget"))
        if not result["executable"]:
            warnings.append(
                "budget_exceeded" if result["status"] == "budget_exceeded" else "budget_unknown"
            )
            body = re.sub(r"可执行|executable", "待复核", body, flags=re.I)
        body += "\n\n预算核对 " + json.dumps(result, ensure_ascii=False)
    if skill == "problem_definition" and single:
        body += "\n\n仅与文中工作比较，未做外部查新"
    if skill == "review_diagnosis":
        body = "争议与待澄清（指控须人工确认）\n\n" + re.sub(
            r"major|重大缺陷", "待澄清", body, flags=re.I
        )
    return body, claims
