import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import type { Plugin } from "vite";
import pins from "../workloads/assets.json";

type Recipe = {
  direction: string; use: string; stage: string; label: string; route: string; sources: string[];
  local: { mode: string; pool?: string; filters?: { min_input_tokens: number; max_input_tokens: number }; max_new_tokens?: number };
};
type Snapshot = {
  sources: { id: string; category: string }[];
  direction_index: { directions: { id: string; title: string; question: string; uses: { id: string; title: string }[] }[] };
  factor_index: { factors: { id: string; name: string; ref: string }[] };
  factor_guide: { cards: Record<string, { rule: string }> };
  mod_routes: { rows: { id: string; name: string; uses: string[] }[] };
  use_coverage: { records: Recipe[] };
};

// Match Studio's identity rule: two uses of one configuration share a single entry.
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

export function projectDirectory(data: Snapshot, source: string) {
  const configurations = new Map<string, { title: string; key: string; sources: string[]; uses: string[] }>();
  const names: Record<string, string> = {
    eviction: "同一对话集中与交替访问", prefill: "长短请求先后到达", mixed: "图文与纯文本混合请求",
    "locomo-shared": "同一对话共享前缀", "longwriter-budget": "长回复与输出预算", "ultrachat-consecutive": "多轮对话连续访问",
  };
  for (const { stage, local, direction, use, sources, label, route } of data.use_coverage.records) {
    if (stage !== "verified_generation") continue;
    const identity = JSON.stringify(local, (_, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
    const key = local.mode === "pool_recipe" && local.pool === "LONGALPACA"
      ? "profiles/LONGALPACA/band/" + [local.filters!.min_input_tokens, local.filters!.max_input_tokens, local.max_new_tokens].join("!")
      : route;
    if (!configurations.has(identity)) configurations.set(identity, { title: names[label] || label, key, sources, uses: [] });
    configurations.get(identity)!.uses.push(direction + "/" + use);
  }
  return {
    questions: researchQuestions(source),
    configurations: [...configurations.values()],
    sources: data.sources.map(({ id, category }) => ({ id, category })),
    directions: data.direction_index.directions.map(({ id, title, question, uses }) =>
      ({ id, title, question, uses: uses.map(u => ({ id: u.id, title: u.title })) })),
    factors: data.factor_index.factors.map(({ id, name, ref }) =>
      ({ id, name, ref, rule: data.factor_guide.cards[ref]?.rule })),
    mods: data.mod_routes.rows.map(({ id, name, uses }) => ({ id, name, uses })),
  };
}

// The upstream snapshot is an offline distribution, not an npm package.
// Keep it byte-for-byte on disk. Expose its renderer without global startup,
// history or document listeners. Fail at build time if its interface changes.
export function studioModule(source: string) {
  const boot = source.lastIndexOf("  start().catch(");
  const startup = source.lastIndexOf("(() => {", boot);
  const router = "Studio.router = { go, mount, remember, datasetRoute };";
  if (startup < 0 || !source.slice(startup, boot).includes("    router.mount();") || !source.includes(router) || !source.includes("window.Studio = {"))
    throw Error("负载工作台发行包的入口已变更，请检查适配器");
  return [
    "export default function createStudio(window, document) {",
    "let Studio; const { location, history } = window;",
    source.slice(0, startup)
      .replace("window.Studio = {", "Studio = {")
      .replace(router, "Studio.router = { go, render, remember, datasetRoute };"),
    "return " + source.slice(startup, boot).replace("    router.mount();", ""),
    "return start().then(() => Studio); })();",
    "}",
  ].join("\n");
}

export function workloadModules(): Plugin {
  const directory = "virtual:workload-directory", engine = "virtual:workload-engine";
  return {
    name: "workload-offline-modules",
    resolveId(id) {
      if (id === directory || id === engine) return "\0" + id;
    },
    load(id) {
      if (id !== "\0" + directory && id !== "\0" + engine) return;
      const name = id === "\0" + directory ? "catalog.json.gz" : "app.js";
      const path = resolve("workloads/assets", name);
      this.addWatchFile(path);
      const bytes = readFileSync(path);
      if (createHash("sha256").update(bytes).digest("hex") !== pins[name])
        throw Error("工作台资源与校验清单不一致 " + name);
      if (name === "app.js") return studioModule(bytes.toString("utf8"));
      const renderer = resolve("workloads/assets/app.js");
      this.addWatchFile(renderer);
      const source = readFileSync(renderer);
      if (createHash("sha256").update(source).digest("hex") !== pins["app.js"])
        throw Error("研究方向目录与校验清单不一致");
      const summary = projectDirectory(JSON.parse(gunzipSync(bytes).toString("utf8")), source.toString("utf8"));
      return "export default " + JSON.stringify(summary);
    },
  };
}
