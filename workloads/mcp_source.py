# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp==2.3.0"]
# ///
"""Public, local stdio service. No shell, model, file paths or network in any tool."""
import asyncio
import base64
import gzip
import hashlib
import json

from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server

# Embedded by build_public_mcp.py, from the reviewed public snapshot only.
BLOB = None
PIN = None


def catalog():
    data = base64.b64decode(BLOB, validate=True)
    if hashlib.sha256(data).hexdigest() != PIN:
        raise ValueError("Public catalog integrity failure")
    return json.loads(gzip.decompress(data))


DATA = catalog()
KINDS = ("source", "group", "direction", "legacy_direction", "factor", "mod", "workload")
QUERY = {"type": "string", "maxLength": 120}
PAGE = {"offset": {"type": "integer", "minimum": 0, "maximum": 10000},
        "limit": {"type": "integer", "minimum": 1, "maximum": 20}}
CONFIG = {"type": "string", "pattern": "^[a-f0-9]{64}$"}


def browse(kind, query="", offset=0, limit=8):
    if kind not in KINDS or not isinstance(query, str) or len(query) > 120:
        raise ValueError
    keyword = query.casefold().strip()
    if kind == "direction" and any(r["id"].casefold() == keyword for r in DATA["legacy_direction"]):
        kind = "legacy_direction"
    rows = [r for r in DATA[kind] if not keyword or keyword in
            json.dumps(r, ensure_ascii=False, sort_keys=True).casefold()]
    if kind == "workload" and keyword.startswith("r"):
        question = next((q for q in DATA["direction"] if q["id"].casefold() == keyword), None)
        if question:
            rows = [r for r in DATA[kind] if set(question["uses"]).intersection(r["uses"])]
    rows.sort(key=lambda r: str(r["id"]).casefold() != keyword)
    return page(rows, offset, limit)


def page(rows, offset, limit):
    if type(offset) is not int or type(limit) is not int or not 0 <= offset <= 10000 or not 1 <= limit <= 20:
        raise ValueError
    return {"total": len(rows), "items": rows[offset:offset+limit],
            "next": offset + limit if offset + limit < len(rows) else None}


def workload(config_id):
    if not isinstance(config_id, str) or len(config_id) != 64:
        raise ValueError
    match = next((r for r in DATA["workload"] if r["id"] == config_id), None)
    if match is None:
        raise ValueError
    return match


def matches(config_id, offset=0, limit=3, filename=None):
    row = workload(config_id)
    selected = None
    if filename is not None:
        groups = [g for g in row["evidence_groups"] if g["file"] == filename]
        if len(groups) != 1:
            raise ValueError
        selected = groups[0]
    by_id = {r["id"]: r for r in DATA["mod"]}
    linked = []
    for evidence in DATA["links"].get(config_id, []):
        mod = by_id[evidence["id"]]
        if selected:
            identity = {k: selected[k] for k in ("file", "sha256", "rows")}
            if mod.get("match_rule") in ("long", "compression"):
                maximum = selected["maximum"]
                if maximum is None or maximum <= 4096:
                    continue
                evidence = dict(evidence, files=[identity],
                                reason=f"最长输入 {maximum:,} token，超过 4,096 token 的试验分界。")
            elif identity not in evidence["files"]:
                continue
        linked.append({**evidence, "name": mod["name"], "mechanism": mod["mechanism"],
                       "references": mod["references"], "role": mod["role"]})
    return {"workload": row, "selected_file": filename, "candidates": page(linked, offset, limit),
            "scope": "所选组的机制线索，未核实触发或收益。" if selected else "配置层的机制线索。先核对具体实验组和版本，未核实触发或收益。不同文件不能共用同一触发结论。",
            "measured_top": []}


def reverse(component, offset=0, limit=8):
    if not any(x["id"] == component for x in DATA["mod"]):
        raise ValueError
    linked = {k for k, values in DATA["links"].items() if any(v["id"] == component for v in values)}
    return page([r for r in DATA["workload"] if r["id"] in linked], offset, limit)


def commands(config_id):
    row=workload(config_id)
    inspection = {} if row["groups"] else {"inspect_only_after_build":
        'python -I -m vllm_hust_benchmark.studio_registered_plan '+config_id+' "${work:?}/plan" --inspect-groups'}
    return {**inspection, "requires": "使用已安装工作台、benchmark 和读取器的授权环境，核对材料和实验组。",
            "preflight": DATA["commands"]["check"].replace("{config_id}", config_id),
            "build_after_authorization": DATA["commands"]["build_verify"].replace("{config_id}", config_id),
            "executed": False}


def status():
    return {"catalog_sha256": PIN, "mode": "public_read_only",
            "counts": {k: len(DATA[k]) for k in KINDS}, "execution": False}


TOOLS = {
    "studio_status": (status, "检查只读目录版本和数量。", {}, []),
    "browse": (browse, "group 查 15 组，direction 查 89 个问题，legacy_direction 查旧目录。workload 可按 R 编号找关联用途。query 可填名称、用途如 E02/eviction、来源或 ID。",
               {"kind": {"type": "string", "enum": list(KINDS)}, "query": QUERY, **PAGE}, ["kind"]),
    "mod_matches": (matches, "根据配置摘要核对相关 MOD、理由、证据文件与仓库。候选待实测。",
                    {"config_id": CONFIG, "filename": {"type":"string","maxLength":180}, **PAGE}, ["config_id"]),
    "workloads_for_mod": (reverse, "按具体 MOD 标识查关联的负载配置。再用 mod_matches 的 filename 核对所选实验组。",
                          {"component": QUERY, **PAGE}, ["component"]),
    "plan_commands": (commands, "仅返回已登记负载的预检与构造命令文本，绝不启动执行。",
                      {"config_id": CONFIG}, ["config_id"]),
}


async def listing(ctx, params):
    return types.ListToolsResult(tools=[
        types.Tool(name=name, description=desc,
                   input_schema=dict(type="object", properties=props, required=required,
                                     additionalProperties=False),
                   annotations=types.ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                                     open_world_hint=False, idempotent_hint=True))
        for name, (_, desc, props, required) in TOOLS.items()
    ])


async def invoke(ctx, params):
    try:
        func, _, props, required = TOOLS[params.name]
        args = params.arguments if params.arguments is not None else {}
        if not isinstance(args, dict) or set(args)-set(props) or not set(required)<=set(args):
            raise ValueError
        text = json.dumps(func(**args), ensure_ascii=False, allow_nan=False)
        return types.CallToolResult(content=[types.TextContent(type="text", text=text)])
    except (KeyError, TypeError, ValueError, OverflowError):
        return types.CallToolResult(is_error=True, content=[
            types.TextContent(type="text", text="参数或编号无效，请先用 browse 查找目录中的完整 ID。")])


async def main():
    server = Server("workload-studio", version="1.0.0", on_list_tools=listing, on_call_tool=invoke)
    async with stdio_server() as streams:
        await server.run(*streams, server.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(main())
