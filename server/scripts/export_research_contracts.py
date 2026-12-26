"""Generate v1 JSON Schema and TypeScript from the Pydantic source.

Run from the repo root with PYTHONPATH=server/src:
  python server/scripts/export_research_contracts.py [--check]
No npm dependency, network, or hand-maintained second field list is needed.
"""

import argparse
import json
from pathlib import Path
from typing import Any

from research_workbench.research_contracts import export_research_json_schema

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_PATH = ROOT / "server" / "schemas" / "ResearchContracts.v1.schema.json"
TYPES_PATH = ROOT / "src" / "pages" / "workbench-research-contracts.ts"


def ts_type(schema: dict[str, Any]) -> str:
    """Translate the JSON Schema vocabulary emitted by these contracts.

    Numeric/string/list bounds and conditional completeness remain runtime
    schema checks. oneOf is retained as an intersection with a union, so SSE
    event types narrow their data in TypeScript as well as at runtime.
    Unknown structural vocabulary fails loudly rather than becoming `any`.
    """
    if "$ref" in schema:
        return schema["$ref"].rsplit("/", 1)[-1]
    if "const" in schema:
        return json.dumps(schema["const"], ensure_ascii=False)
    if "enum" in schema:
        return " | ".join(json.dumps(value, ensure_ascii=False) for value in schema["enum"])
    if "anyOf" in schema:
        return "(" + " | ".join(ts_type(item) for item in schema["anyOf"]) + ")"
    kind = schema.get("type")
    if kind == "object" or "properties" in schema:
        required = set(schema.get("required", []))
        fields = [
            f"{json.dumps(name)}{'' if name in required else '?'}: {ts_type(value)};"
            for name, value in schema.get("properties", {}).items()
        ]
        if schema.get("additionalProperties") not in (None, False):
            raise ValueError("unbounded object is not a research contract")
        result = "{ " + " ".join(fields) + " }"
        if "oneOf" in schema:
            result += " & (" + " | ".join(ts_type(item) for item in schema["oneOf"]) + ")"
        return result
    if kind == "array":
        return f"Array<{ts_type(schema['items'])}>"
    if kind in {"string", "boolean", "null"}:
        return kind
    if kind in {"integer", "number"}:
        return "number"
    raise ValueError(f"unsupported contract schema: {schema}")


def workspace_openapi():
    """Use registered routes, without startup, credentials, databases or a listener."""
    import asyncio

    from fastapi.openapi.utils import get_openapi

    from research_workbench.agent_runtime.api import build_agent_runtime_router

    router = build_agent_runtime_router(
        control_store=None, kb_store=None, member_dependency=lambda: None
    )
    try:
        # Only explicit, typed operations are SDK endpoints. SSE, uploads, and
        # turn journals retain their dedicated codecs and recovery rules.
        return get_openapi(
            title="Workspace JSON API",
            version="1",
            routes=[route for route in router.routes if route.operation_id],
        )
    finally:
        asyncio.run(router.service.requests.aclose())


def workspace_client(spec):
    """Emit typed operations on the existing account-scoped transport."""
    schemas = {
        name: value
        for name, value in spec["components"]["schemas"].items()
        if name not in {"HTTPValidationError", "ValidationError"}
    }
    methods = []
    for path, operations in sorted(spec["paths"].items()):
        for verb, operation in sorted(operations.items()):
            name = operation["operationId"]
            arguments = []
            options = ["...options", f'method: "{verb.upper()}"']
            if operation.get("x-read-only"):
                options.append("readOnly: true")
            url, query = path, []
            for param in operation.get("parameters", []):
                key = param["name"]
                if param["in"] == "path" and param["schema"]["type"] == "string":
                    arguments.append(f"{key}: string")
                    url = url.replace("{" + key + "}", "${agentPathId(" + key + ")}")
                elif param["in"] == "query" and not param.get("required"):
                    query.append(f"{key}?: {ts_type(param['schema'])} | null")
                else:
                    raise ValueError(f"unsupported parameter for {name}")
            if query:
                arguments.append("query: { " + "; ".join(query) + " }")
                url += "${agentQuery(query)}"
            if body := operation.get("requestBody"):
                definition = body["content"]["application/json"]["schema"]
                model = definition["title"]
                if schemas.setdefault(model, definition) != definition:
                    raise ValueError(f"conflicting schema for {model}")
                arguments.append(f"body: {model}")
                options.append("body")
            replies = {
                ts_type(reply["content"]["application/json"]["schema"])
                for status, reply in operation["responses"].items()
                if status.startswith("2")
            }
            if len(replies) != 1:
                raise ValueError(f"expected one JSON result for {name}")
            reply = replies.pop()
            arguments.append(f"options: Options<{reply}>")
            methods.append(
                f"  protected {name}Request({', '.join(arguments)}) {{\n"
                f"    return this.request<{reply}>(`{url}`, {{ {', '.join(options)} }});\n"
                "  }"
            )
    declarations = [
        f"export type {name} = {ts_type(value)};" for name, value in sorted(schemas.items())
    ]
    return "\n".join(
        [
            "// Generated by server/scripts/export_research_contracts.py from registered FastAPI routes.",
            'import { AgentHttpClient, agentPathId, agentQuery } from "./workbench-agent-http";',
            "",
            *declarations,
            "",
            "type Options<T> = { signal?: AbortSignal; parse?: (value: unknown) => T };",
            "export class WorkspaceClient extends AgentHttpClient {",
            *methods,
            "}",
            "",
        ]
    )


def generated_files() -> dict[Path, str]:
    schema = export_research_json_schema()
    from research_workbench.agent_skills.reader_text import FIELDS

    workspace = workspace_openapi()
    header = (
        "// Generated by server/scripts/export_research_contracts.py. DO NOT EDIT.\n"
        "// Bounds and cross-field checks are enforced by ResearchContracts.v1.schema.json.\n"
    )
    declarations = [
        f"export type {name} = {ts_type(definition)};"
        for name, definition in sorted(schema["$defs"].items())
    ]
    return {
        SCHEMA_PATH.with_name("Workspace.openapi.json"): json.dumps(
            workspace, ensure_ascii=False, sort_keys=True, indent=2
        )
        + "\n",
        TYPES_PATH.with_name("workbench-workspace-client.ts"): workspace_client(workspace),
        SCHEMA_PATH: json.dumps(schema, ensure_ascii=False, sort_keys=True, indent=2) + "\n",
        TYPES_PATH: header
        + "\n\n".join(declarations)
        + "\n\nexport const skillFieldLabels = "
        + json.dumps(FIELDS, ensure_ascii=False, indent=2)
        + " as const;\n",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Fail if generated files drift")
    args = parser.parse_args()
    drift = []
    for path, content in generated_files().items():
        if args.check:
            if not path.exists() or path.read_bytes() != content.encode("utf-8"):
                drift.append(str(path.relative_to(ROOT)))
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content.encode("utf-8"))
    if drift:
        print("Research contract drift: " + ", ".join(drift))
        return 1
    print("Research contracts are current" if args.check else "Generated research contracts")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
