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


def matches(span, statement, c):
    if span["kind"] == "table" and (not span.get("headers") or not span.get("cells")):
        return False
    if span["kind"] in {"axis", "locator_only", "caption", "table_header", "heading"} or span.get(
        "needsCheck"
    ):
        return False
    text = span["text"]
    if span["kind"] == "table":
        candidates = [
            " ".join([span["row"], *(h[i] for h in span["headers"]), cell])
            for i, cell in enumerate(span["cells"], 1)
        ]
    else:
        candidates = re.split(r"(?<=[。！？；;])|(?<=[.!?])\s+", text)
    if not statement.strip() or re.search(r"单调|monoton", statement, re.I):
        return False
    numeric = bool(re.search(r"\d", statement) or c.get("value"))
    if numeric and (
        set(c) != set(FIELDS)
        or any(v.strip().lower() in ("", "unknown", "n/a", "未知", "-") for v in c.values())
    ):
        return False

    def hit(sentence, cell):
        sentence = sentence.strip()
        # A punctuation-free transcription is fine; no words may be omitted.
        complete = statement.strip() in (sentence, sentence.rstrip(".。;；"))
        if not numeric:
            return complete and all(v.strip() and v in sentence for v in c.values())
        # Never combine two candidate groups into a single condition tuple.
        if re.search(
            r"\b(?:vs|versus|compared (?:to|with)|against|whereas|respectively|absent|missing|unavailable|or)\b|相比|对比|分别|缺席|未测",
            sentence,
            re.I,
        ):
            return False
        unit = re.escape(c["unit"])
        atom = rf"(?<![\w.+−–-])([+−–-]?\d+(?:\.\d+)?)\s*{unit}(?![\w/])"
        # Never detach a sign separated by layout whitespace. A header alone
        # cannot supply a result when its table cell is blank or carries another value.
        if re.search(r"[+−–-]\s+\d", sentence):
            return False
        values = re.findall(atom, sentence)
        if (
            values != [c["value"]]
            or re.findall(atom, statement) != values
            or re.findall(atom, cell) != values
        ):
            return False
        # A bare value is safe only in a unique cell or an explicit tuple,
        # never as a fragment of qualified or negative prose.
        rest = sentence
        for k in sorted(FIELDS[:-2], key=lambda k: -len(c[k])):
            term = r"(?<![A-Za-z0-9.])" + re.escape(c[k]) + r"(?![A-Za-z0-9])"
            rest, n = re.subn(term, " ", rest)
            if n != 1:
                return False
        residual = re.sub(atom, " ", rest)
        if re.search(r"\d+\s*[BMK]\b|\b[A-Z][A-Z0-9]{1,}\b|\b\w*[a-z][A-Z]\w*\b", residual):
            return False
        return complete or (
            re.fullmatch(atom, statement) is not None and not re.search(r"\w", residual)
        )

    cells = span["cells"] if span["kind"] == "table" else candidates
    return sum(hit(x, cell) for x, cell in zip(candidates, cells, strict=True)) == 1


def verified_fact(claim, spans):
    """Revalidate historical support before either projection or reuse."""
    ids = claim["spanIds"]
    return (
        claim["status"] == "supported"
        and len(ids) == 1
        and ids[0] in spans
        and matches(spans[ids[0]], claim["statement"], claim["conditions"])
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
    supported = len(ids) == 1 and matches(spans[ids[0]], statement, c)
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
