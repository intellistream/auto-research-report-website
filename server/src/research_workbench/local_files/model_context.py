"""Compact complete model input; durable source identities remain server-side."""

import json
from collections import OrderedDict

PDF_FIELDS = ("page", "bbox", "charStart", "charEnd")
TEXT_FIELDS = ("lineStart", "lineEnd", "paragraph", "charStart", "charEnd", "heading")
PAGE_FIELDS = ("pageWidth", "pageHeight", "rotation")
DIAGNOSTIC_FIELDS = {"code", "category", "message", "retryable", "regionBBox"}


def _trim(values):
    while values and values[-1] is None:
        values.pop()
    return values


class PositionTable:
    def __init__(self, kind):
        self.kind = kind
        self.pages = OrderedDict()

    def pack(self, location):
        if not location:
            return None
        kind = location.get("kind")
        if kind != self.kind or kind not in {"pdf", "text"}:
            return dict(location)
        fields = PDF_FIELDS if kind == "pdf" else TEXT_FIELDS
        promoted = {"kind", *fields}
        if kind == "pdf" and "page" in location:
            page = location["page"]
            dimensions = [location.get(key) for key in PAGE_FIELDS]
            if page not in self.pages:
                self.pages[page] = dimensions
            if self.pages[page] == dimensions:
                promoted.update(PAGE_FIELDS)
        extra = {key: value for key, value in location.items() if key not in promoted}
        values = [location.get(key) for key in fields]
        if extra:
            values.append(extra)
        return _trim(values)


def compact_coverage(coverage, positions):
    """Group reasons/regions once, retaining every precise unavailable position."""
    reasons, reason_ids, groups = [], {}, OrderedDict()

    def reason(item):
        key = (item.get("code", "unknown"), item.get("category", "unknown"))
        if key not in reason_ids:
            reason_ids[key] = len(reasons)
            reasons.append(list(key))
        return reason_ids[key]

    def location(item):
        return {key: value for key, value in item.items() if key not in DIAGNOSTIC_FIELDS}

    for item in coverage.get("missing", []):
        loc = location(item)
        region = None
        if item.get("regionBBox") is not None:
            region = positions.pack(dict(loc, bbox=item["regionBBox"]))
        code = reason(item)
        key = (code, json.dumps(region, sort_keys=True, separators=(",", ":")))
        if key not in groups:
            groups[key] = [code, region, []]
        groups[key][2].append(positions.pack(loc))
    issues = [[reason(item), positions.pack(location(item))] for item in coverage.get("issues", [])]
    regions = [positions.pack(item) for item in coverage.get("regions", [])]
    result = {key: coverage[key] for key in ("totalPages", "usablePages") if key in coverage}
    if reasons:
        result["reasons"] = reasons
    if groups:
        result["gaps"] = list(groups.values())
    if issues:
        result["issues"] = issues
    if regions:
        result["regions"] = regions
    other = {
        key: value
        for key, value in coverage.items()
        if key
        not in {
            "totalPages",
            "usablePages",
            "missing",
            "issues",
            "regions",
            "parserVersion",
            "metrics",
        }
    }
    if other:
        result["other"] = other
    return result


def readable_position(location):
    """The model needs pages/lines; exact geometry and character offsets stay in storage."""
    if location.get("kind") == "pdf":
        return [location.get("page")]
    return [location.get("lineStart"), location.get("lineEnd")]


def readable_coverage(coverage):
    """Summarize recognition gaps by reason and physical range, without diagnostics."""
    result = {k: coverage[k] for k in ("totalPages", "usablePages") if k in coverage}
    grouped = OrderedDict()
    for field in ("missing", "issues", "regions"):
        for item in coverage.get(field, []):
            key = (
                field,
                item.get("code", "unreviewed_region"),
                item.get("category", "recognition"),
            )
            group = grouped.setdefault(
                key,
                dict(kind=field, reason=key[1], category=key[2], count=0, pages=set(), lines=set()),
            )
            group["count"] += 1
            if item.get("page") is not None:
                group["pages"].add(item["page"])
            if item.get("lineStart") is not None:
                group["lines"].add((item["lineStart"], item.get("lineEnd", item["lineStart"])))
    if grouped:
        result["gaps"] = [
            dict(g, pages=sorted(g["pages"]), lines=sorted(g["lines"])) for g in grouped.values()
        ]
        result["notice"] = (
            "Gaps identify unreadable or unreviewed regions, not evidence of absence. Recognition is not verification."
        )
    return result


def compact_files(files):
    """Rows are [source, [page] or [startLine,endLine], exact text]."""
    from collections import Counter

    result = []
    for index, file in enumerate(files):
        segments = file["segments"]
        kind = next((s["location"].get("kind") for s in segments if s.get("location")), "text")
        qualities = [
            (s.get("representation", "native"), s.get("aiReviewed", False)) for s in segments
        ]
        common = Counter(qualities).most_common(1)[0][0] if qualities else ("native", False)
        item = dict(
            file=f"F{index + 1}",
            name=file.get("filename", ""),
            version=file.get("parseVersion"),
            positionKind=kind,
            segmentFields=["source", "page" if kind == "pdf" else "lineRange", "text"],
            quality=dict(representation=common[0], aiReviewed=common[1]),
            segments=[
                [s["citationSourceId"], readable_position(s["location"]), s["text"]]
                for s in segments
            ],
        )
        exceptions = [
            [s["citationSourceId"], *q] for s, q in zip(segments, qualities) if q != common
        ]
        if exceptions:
            item["qualityOverrides"] = exceptions
        coverage = readable_coverage(file.get("coverage", {}))
        if coverage:
            item["coverage"] = coverage
        if file.get("selection"):
            item["selection"] = file["selection"]
        result.append(item)
    return result


def without_duplicate_coverage(value, selected_ids):
    """Selected versions already carry their precise coverage once in selectedFiles."""
    if isinstance(value, list):
        return [without_duplicate_coverage(item, selected_ids) for item in value]
    if not isinstance(value, dict):
        return value
    result = {key: without_duplicate_coverage(item, selected_ids) for key, item in value.items()}
    coverage = value.get("fileCoverage")
    if isinstance(coverage, list):
        remaining = [item for item in coverage if item.get("fileId") not in selected_ids]
        if remaining:
            result["fileCoverage"] = remaining
        else:
            result.pop("fileCoverage", None)
            result.pop("coverageNotice", None)
    return result


def compact_retrieved_files(data):
    """Share file metadata across retrieved leaves, with no durable IDs on the wire."""
    from ..agent_runtime.sse import fail

    identities = {
        (f["fileId"], f["parseVersion"]): f"F{i + 1}"
        for i, f in enumerate(data.get("selectedFiles", []))
    }
    catalog, by_source, seen = {}, {}, set()

    def file_key(item):
        key = (item["fileId"], item["parseVersion"])
        if key not in identities:
            identities[key] = f"F{len(identities) + 1}"
            catalog[key] = dict(
                file=identities[key],
                name=item.get("filename", item.get("title", "")),
                version=item["parseVersion"],
                positionKind=item.get("location", {}).get("kind", "text"),
                quality=dict(
                    representation=item.get("representation", "native"),
                    aiReviewed=item.get("aiReviewed", False),
                ),
            )
        if key in catalog:
            if item.get("filename"):
                catalog[key]["name"] = item["filename"]
            if item.get("location"):
                catalog[key]["positionKind"] = item["location"].get("kind", "text")
        return identities[key]

    def is_leaf(item):
        return isinstance(item, dict) and all(
            k in item
            for k in ("fileId", "parseVersion", "locationId", "location", "text", "resourceId")
        )

    def visit(item):
        if isinstance(item, list):
            result = []
            for child in item:
                if is_leaf(child):
                    identity = (child["fileId"], child["parseVersion"], child["locationId"])
                    if identity in seen:
                        continue
                    seen.add(identity)
                result.append(visit(child))
            return result
        if not isinstance(item, dict):
            return item
        if is_leaf(item):
            if not item.get("citationSourceId"):
                # A failed final authorization must never leave stale raw text
                # in the packet merely because its source number was removed.
                raise fail("not_found")
            code = file_key(item)
            source = item["citationSourceId"]
            by_source[source] = code
            result = dict(
                citationSourceId=source,
                file=code,
                position=readable_position(item["location"]),
                text=item["text"],
                sourceType="local_file",
            )
            quality = dict(
                representation=item.get("representation", "native"),
                aiReviewed=item.get("aiReviewed", False),
            )
            default = catalog.get((item["fileId"], item["parseVersion"]), {}).get("quality")
            if quality != default:
                result["quality"] = quality
            return result
        result = {}
        for key, child in item.items():
            if key == "selectedFiles":
                result[key] = child
            elif key == "fileCoverage" and isinstance(child, list):
                result[key] = [
                    dict(file=file_key(row), coverage=readable_coverage(row)) for row in child
                ]
            else:
                result[key] = visit(child)
        return result

    result = visit(data)
    if catalog:
        result["fileCatalog"] = list(catalog.values())
    return result, by_source
