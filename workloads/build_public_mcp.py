"""Create a self-contained public index; never take a local database or a user file."""
import base64
import gzip
import json
import re
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def fields(row, *keys):
    return {k: row[k] for k in keys if k in row}


def compact(data):
    sources = [fields(s, "id", "name", "category", "status") for s in data["sources"]
               if s.get("scope") == "public"]
    if len(sources) != len(data["sources"]) or not sources:
        raise ValueError("Unexpected non-public source")
    ids = {s["id"] for s in sources}
    directions = []
    for r in data["direction_index"]["directions"]:
        uses = [fields(x, "id", "title", "required", "injectable", "must_measure") for x in r["uses"]]
        directions.append(dict(fields(r, "id", "title", "question", "control", "readout_and_counterexample"),
                               uses=uses))
    factors = [fields(r, "id", "ref", "layer", "name", "formula", "unit", "denominator", "missing")
               for r in data["factor_index"]["factors"]]
    routes = data["mod_routes"]
    mods = [fields(r, "id", "name", "role", "mechanism", "hypothesis", "scope", "limits", "references", "uses")
            for r in routes["rows"]]
    book = {}
    for r in data["use_coverage"]["records"]:
        book[(r["direction"]+"/"+r["use"], r["key"])] = r
    configs = {}
    for use, entries in routes["config_ids"].items():
        for key, cid in entries.items():
            if not re.fullmatch("[0-9a-f]{64}", cid):
                raise ValueError("Invalid ID")
            row = book.get((use, key), {})
            source = sorted(set(row.get("sources", ())).intersection(ids))
            configs.setdefault(cid, dict(id=cid, key=key, uses=routes["config_uses"][cid],
                                         sources=source, **fields(row, "label", "route", "denominator", "unit")))
    if set(configs) != set(routes["config_uses"]):
        raise ValueError("Incomplete configuration inventory")
    links = {key: [dict(id=m["id"], reason=m["reason"], files=[fields(f, "file", "rows")
                   for f in m.get("files", [])]) for m in vals]
             for key, vals in routes["mechanisms"]["matches"].items() if vals}
    return dict(source=sources, direction=directions, factor=factors, mod=mods,
                workload=list(configs.values()), links=links,
                commands=fields(routes["mechanisms"]["command_templates"], "check", "build_verify"))


def main():
    blob = (ROOT / "assets/catalog.json.gz").read_bytes()
    if sha256(blob).hexdigest() != json.loads((ROOT / "assets.json").read_text())["catalog.json.gz"]:
        raise ValueError("Review the release pins before packaging")
    raw = json.dumps(compact(json.loads(gzip.decompress(blob))), ensure_ascii=False,
                     sort_keys=True, separators=(",", ":")).encode()
    if re.search(rb'paio|enterprise_private|enterprise_metadata_only|/root/|[a-z]:[\\/]+Users[\\/]|github_pat_|ghp_[a-z0-9]{25}|PRIVATE KEY', raw, re.I):
        raise ValueError("Refuse restricted content")
    packed = gzip.compress(raw, compresslevel=9, mtime=0)
    code = (ROOT/"mcp_source.py").read_text(encoding="utf-8")
    code = code.replace("BLOB = None", "BLOB = " + repr(base64.b64encode(packed)))
    code = code.replace("PIN = None", "PIN = " + repr(sha256(packed).hexdigest()))
    (ROOT/"workload_mcp.py").write_bytes(code.encode())
    print("MCP script SHA-256", sha256(code.encode()).hexdigest())


if __name__ == "__main__":
    main()
