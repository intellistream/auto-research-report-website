import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import type { Plugin } from "vite";
import { configurations, destination, splitWorkloads } from "./workload-data";
import type { parseProgram } from "./workload-compiler";
import pins from "../workloads/assets.json";

export type Recipe = {
  direction: string; use: string; stage: string; label: string; route: string; sources: string[];
  local: { mode: string; pool?: string; filters?: { min_input_tokens: number; max_input_tokens: number }; max_new_tokens?: number };
};
export type Snapshot = {
  sources: { id: string; category: string }[];
  direction_index: { directions: { id: string; title: string; question: string; uses: { id: string; title: string; required: string[]; injectable: string[]; auxiliary: string[]; must_measure: string[] }[] }[] };
  factor_index: { factors: { id: string; name: string; ref: string }[] };
  factor_guide: { cards: Record<string, { rule: string }> };
  mod_routes: {
    config_ids: Record<string, Record<string, string>>;
    mechanisms: { matches: Record<string, { id: string; files: { file: string; rows: number; sha256: string }[] }[]> };
    rows: { id: string; name: string; uses: string[] }[];
  };
  use_coverage: { records: (Recipe & { key: string })[] };
};

type ResearchGroup = {id: string; name: string; questions: {id: string; name: string}[]};
function researchQuestions(source: string) {
  // The same signed-off directory as build_public_mcp.py. Never evaluate the bundle.
  const block = source.split("const domains=", 2)[1]?.split(";", 1)[0];
  if (!block) throw Error("找不到研究方向目录");
  const groups: ResearchGroup[] = JSON.parse(block.replace(/,\s*\]$/, "]"));
  return groups.flatMap(g => g.questions.map(q => ({
    title: q.name, subtitle: g.name, meta: q.id,
    route: "catalog/domain/" + g.id + "/" + q.id,
    terms: q.id === "R61" ? "AF分离 AF 分离 Attention FFN" : q.id === "R60" ? "PD分离 PD 分离 Prefill Decode" : "",
  })));
}

// Match Studio's identity rule: two uses of one configuration share a single entry.
export function projectDirectory(data: Snapshot, source = read("app.js").toString("utf8")) {
  const names: Record<string, string> = {
    eviction: "同一对话集中与交替访问", prefill: "长短请求先后到达", mixed: "图文与纯文本混合请求",
    "locomo-shared": "同一对话共享前缀", "longwriter-budget": "长回复与输出预算", "ultrachat-consecutive": "多轮对话连续访问",
  };
  return {
    questions: researchQuestions(source),
    configurations: configurations(data.use_coverage.records).map(({ entry, uses }) => ({
      candidates: (data.mod_routes.mechanisms.matches[
        data.mod_routes.config_ids[entry.direction + "/" + entry.use]?.[entry.key]
      ] ?? []).map(m => m.id),
      title: names[entry.label] || entry.label, key: destination(entry), sources: entry.sources, uses,
    })),
    sources: data.sources.map(({ id, category }) => ({ id, category })),
    directions: data.direction_index.directions.map(({ id, title, question, uses }) =>
      ({ id, title, question, uses: uses.map(u => ({ id: u.id, title: u.title })) })),
    factors: data.factor_index.factors.map(({ id, name, ref }) =>
      ({ id, name, ref, rule: data.factor_guide.cards[ref]?.rule })),
    mods: data.mod_routes.rows.map(({ id, name, uses }) => ({ id, name, uses })),
  };
}

function read(name: "catalog.json.gz" | "app.js") {
  const bytes = readFileSync(resolve("workloads/assets", name));
  if (createHash("sha256").update(bytes).digest("hex") !== pins[name])
    throw Error("工作台资源与校验清单不一致 " + name);
  return bytes;
}

export function workloadModules(): Plugin {
  const directory = "virtual:workload-directory", manifest = "virtual:workload-manifest";
  const prefix = "virtual:workload-part/", renderers = "virtual:workload-engine/";
  let data: Snapshot | undefined;
  let code: ReturnType<typeof parseProgram> | undefined;
  let pieces: ReturnType<typeof splitWorkloads> | undefined;
  let dev = false;
  return {
    name: "workload-offline-modules",
    resolveId(id) {
      if (id === directory || id === manifest || id.startsWith(prefix) || id.startsWith(renderers))
        return "\0" + id;
    },
    configureServer(server) {
      dev = true;
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split("?")[0].replace(/^\//, "");
        const body = path && pieces?.files.get(path);
        if (!body) return next();
        res.setHeader("Content-Type", "application/json");
        res.end(body);
      });
    },
    watchChange(path) {
      if (path.startsWith(resolve("workloads/assets") + "/")) {
        data = code = pieces = undefined;
      }
    },
    async load(id) {
      if (!id.startsWith("\0virtual:workload-")) return;
      const key = id.slice(1);
      this.addWatchFile(resolve("workloads/assets/catalog.json.gz"));
      this.addWatchFile(resolve("workloads/assets/app.js"));
      data ??= JSON.parse(gunzipSync(read("catalog.json.gz")).toString("utf8")) as Snapshot;
      if (key === directory) return "export default " + JSON.stringify(projectDirectory(data));
      const compiler = await import("./workload-compiler");
      code ??= compiler.parseProgram(read("app.js").toString("utf8"));
      if (key.startsWith(prefix)) return code.blocks.get(key.slice(prefix.length));
      if (key.startsWith(renderers)) return code.renderer(key.slice(renderers.length));
      if (key === manifest) {
        pieces ??= splitWorkloads(data, code.assets);
        if (!dev) for (const [fileName, source] of pieces.files) {
          this.emitFile({ type: "asset", fileName, source });
        }
        return "export default " + JSON.stringify(pieces.manifest);
      }
    },
    closeBundle() { data = code = pieces = undefined; },
  };
}
