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
    mods = [fields(r, "id", "name", "match_rule", "role", "mechanism", "hypothesis", "scope", "limits", "references", "uses")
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
    links = {key: [dict(id=m["id"], reason=m["reason"], files=[fields(f, "file", "rows", "sha256")
                   for f in m.get("files", [])]) for m in vals]
             for key, vals in routes["mechanisms"]["matches"].items() if vals}
    app = (ROOT / "assets/app.js").read_bytes()
    if sha256(app).hexdigest() != json.loads((ROOT / "assets.json").read_text())["app.js"]:
        raise ValueError("Web direction bundle mismatch")
    script = app.decode()
    decoder = json.JSONDecoder()
    domains, _ = decoder.raw_decode(re.sub(r",\s*]$", "]", script.split("const domains=", 1)[1].split(";", 1)[0].strip()))
    groups = [fields(g, "code", "id", "name") for g in domains]
    questions = [{**q, "group": g["code"], "group_name": g["name"]}
                 for g in domains for q in g["questions"]]
    if len(groups) != 15 or len(questions) != 89 or {q["id"] for q in questions} != {f"R{i:02d}" for i in range(1, 90)}:
        raise ValueError("Review the direction mapping before release")
    index, _ = decoder.raw_decode(script.split("Studio.experimentIndex=", 1)[1])
    plots, _ = decoder.raw_decode(script.split("Studio.workloadData=", 1)[1])
    manifests = {cid: data["default_packages"]["lookup"][use][alias][0]
                 for use, entries in routes["config_ids"].items() for alias, cid in entries.items()}
    for key, entry in configs.items():
        entry["evidence_groups"] = []
        for position in plots["lookup"][manifests[key]]:
            g = plots["groups"][position]
            metric = g["metrics"].get("输入长度|token")
            maximum = plots["samples"][metric].get("max") if metric is not None else None
            entry["evidence_groups"].append(dict(file=g["file"], sha256=g["sha"], rows=g["n"], maximum=maximum))
        entry["groups"] = [f[0] for f in index.get(key, [])]
    return dict(source=sources, direction=questions, group=groups, legacy_direction=directions, factor=factors, mod=mods,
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
