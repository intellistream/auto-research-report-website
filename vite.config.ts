import { readerPublication } from "./scripts/reader-publication";
import { readerRenderer } from "./scripts/reader-renderer";
import { compileCommands } from "./src/features/reader/command-builder";
import { getAclGraphAnalysisStats } from "./src/pages/aclgraph-analysis";
import { ACLGRAPH_PROBLEMS } from "./src/pages/aclgraph-problems";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getTopicDirectoryStats } from "./src/pages/topic-directory-stats";
import { topicModLinks } from "./src/features/group-mods/research-topics";
import { researchAtlas } from "./src/features/group-mods/research-atlas";
import { modDirectory, modDetail, modQuestions } from "./src/features/group-mods/research-projection";
import { projectTopicDirectoryIndex } from "./src/pages/topic-directory-model";
import type { TopicIndex } from "./src/pages/TopicPages";
import react from "@vitejs/plugin-react";
import { localFileUploadProxy } from "./scripts/local-file-upload-proxy";
import { workloadModules } from "./scripts/workload-modules";
import Ajv from "ajv";
import standaloneCode from "ajv/dist/standalone/index.js";
import groupSchema from "./schemas/GroupResearch.schema.json";

// Vite 6.4.6 marks a CSS URL as seen before its <link> loads. A second
// dynamic import must await that same request, including pending/failed ones.
// Keep Vite's URL resolution, link creation and preload error handling intact.
const sharedCssPreload: Plugin = {
  name: "shared-css-preload",
  apply: "build",
  transform(code, id) {
    if (id !== "\0vite/preload-helper.js") return;
    const lookup = "if (dep in seen) return;";
    const css = /if \(isCss\) \{\s*return new Promise\(/;
    if (!code.includes(lookup) || !css.test(code)) {
      this.error("Vite preload helper changed. Recheck shared CSS loading and run the topic recovery tests.");
    }
    // The workbench serves the current page's exact styles inline. Subsequent
    // dynamic imports must reuse them as they would a loaded stylesheet.
    return code
      .replace(lookup, `if (dep in seen) return seen[dep];
        if (dep.endsWith(".css") && document.querySelector('style[data-site-href="' + dep + '"]')) return;`)
      .replace(css, "if (isCss) { return seen[dep] = new Promise(");
  },
};

const validatorId = "virtual:group-research-validator";
// Compile on the build/dev server; browsers execute only the generated validator.
const groupValidator = {
  name: "group-research-static-validator",
  resolveId(id: string) { if (id === validatorId) return "\0" + id; },
  load(id: string) {
    if (id !== "\0" + validatorId) return;
    const ajv = new Ajv({ strict: false, allErrors: true, code: { source: true, esm: true } });
    const code = standaloneCode(ajv, ajv.compile(groupSchema))
      .replaceAll('require("ajv/dist/runtime/ucs2length").default', "groupUcs2Length");
    if (/\brequire\s*\(/.test(code)) throw new Error("Unexpected group schema runtime dependency.");
    return 'import groupUcs2Length from "ajv/dist/runtime/ucs2length.js";\n' + code;
  },
};

// Only send the tiles' labels and routes to the homepage, not the complete research dossiers.
const homeModsId = "virtual:home-mods";
const homeMods: Plugin = {
  name: "home-mods",
  resolveId(id) { if (id === homeModsId) return "\0" + id; },
  load(id) {
    if (id !== "\0" + homeModsId) return;
    const path = resolve("data/group-research/research-atlas.v1.json");
    this.addWatchFile(path);
    const atlas: import("./src/features/group-mods/research-atlas").ResearchAtlas = JSON.parse(readFileSync(path, "utf8"));
    const tiles = atlas.mods
      .filter(m => m.team === "ours" && ["implemented", "implemented_restricted"].includes(m.registryStatus))
      .map(({ id, displayName, classification }) => ({ id, displayName, classification }));
    return `export default ${JSON.stringify(tiles)};`;
  },
};

const modModules: Plugin = {
  name: "mod-publication",
  resolveId(id) {
    if (id.startsWith("virtual:mod-")) return "\0" + id;
  },
  load(id) {
    if (id === "\0virtual:mod-catalog") return "export default " + JSON.stringify(modDirectory());
    if (id === "\0virtual:mod-questions") return "export default " + JSON.stringify(modQuestions());
    if (id === "\0virtual:mod-loaders") {
      const rows = researchAtlas.mods.map(({ id }) => {
        const path = JSON.stringify("virtual:mod-detail/" + id);
        return "[" + JSON.stringify(id) + ", () => import(" + path + ")]";
      });
      return "export default new Map([" + rows.join(",") + "]);";
    }
    const prefix = "\0virtual:mod-detail/";
    if (!id.startsWith(prefix)) return;
    const mod = researchAtlas.mods.find(item => item.id === id.slice(prefix.length));
    if (!mod) this.error("Unknown MOD detail " + id);
    return "export default " + JSON.stringify(modDetail(mod));
  },
};

// A static import in each lazy reader lets Rollup inline only that topic's links.
const topicModsPrefix = "virtual:topic-related-mods/";
const topicMods: Plugin = {
  name: "topic-related-mods",
  resolveId(id) {
    if (id.startsWith(topicModsPrefix)) return "\0" + id;
  },
  load(id) {
    if (!id.startsWith("\0" + topicModsPrefix)) return;
    const topicId = id.slice(topicModsPrefix.length + 1);
    return `export default ${JSON.stringify(topicModLinks(topicId))};`;
  },
};

const aclGraphSummaryId = "virtual:aclgraph-summary";
const aclGraphSummary = {
  name: "aclgraph-summary",
  resolveId(id: string) { if (id === aclGraphSummaryId) return "\0" + id; },
  load(id: string) {
    if (id !== "\0" + aclGraphSummaryId) return;
    const { problems, papers, prs } = getAclGraphAnalysisStats(ACLGRAPH_PROBLEMS);
    return `export default ${JSON.stringify({ problems, papers, prs })};`;
  },
};

const spotlightId = "virtual:topic-spotlight";
const topicDirectoryStatsId = "virtual:topic-directory-stats";
const topicDirectoryIndexId = "virtual:topic-directory-index";
const topicIndexBatchId = "virtual:topic-index-batch";
function topicDirectoryData(build: boolean): Plugin {
  let root = process.cwd();
  let source: string | undefined;
  return {
    name: "topic-directory-data",
    configResolved(config) { root = config.root; },
    buildStart() { source = undefined; },
    resolveId(id) {
      if ([topicDirectoryStatsId, topicDirectoryIndexId, topicIndexBatchId, spotlightId].includes(id)) return "\0" + id;
    },
    load(id) {
      if (id === "\0" + topicDirectoryStatsId) return `export default ${JSON.stringify(getTopicDirectoryStats())};`;
      const spotlight = id === "\0" + spotlightId;
      const shards = id === "\0" + topicIndexBatchId;
      if (!spotlight && !shards && id !== "\0" + topicDirectoryIndexId) return;
      if (!build && !spotlight) return "export default undefined;";
      const path = resolve(root, "public/word-reports/topics.json");
      this.addWatchFile(path);
      // Read one snapshot for the directory, spotlight and all deep links.
      const raw = build ? (source ??= readFileSync(path, "utf8")) : readFileSync(path, "utf8");
      const full: TopicIndex = JSON.parse(raw);
      const index = projectTopicDirectoryIndex(full);
      if (shards) {
        // sync_live_reports.py uses the same batch key for independently published reports.
        const batch = createHash("sha256").update(raw).digest("hex");
        const seen = new Set<string>();
        for (const topic of full.topics) {
          if (typeof topic.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(topic.id) || seen.has(topic.id)) {
            this.error("Invalid or duplicate topic ID: " + topic.id);
          }
          seen.add(topic.id);
          this.emitFile({
            type: "asset", fileName: `word-reports/topic-index/${batch}/${topic.id}.json`,
            source: JSON.stringify({ schemaVersion: full.schemaVersion, topics: [topic] }),
          });
        }
        return `export default ${JSON.stringify(batch)};`;
      }
      if (spotlight) {
        const { acl, specDec } = getTopicDirectoryStats();
        const leads = index.topics.find(topic => topic.id === "speculative-decoding")?.entryCount;
        return `export default ${JSON.stringify({ acl, citations: specDec.prs, leads })};`;
      }
      return `export default ${JSON.stringify(index)};`;
    },
  };
}

export default defineConfig(({ mode, command, isPreview }) => {
  const localReports = mode === "docx" && command === "serve" && !isPreview;
  const pipelinePreview = mode === "pipeline" && command === "serve" && !isPreview;
  const env = loadEnv(mode, ".", "");
  const modIndex = resolve("public/group-research/index.json");
  const loadCommands = () => compileCommands(JSON.parse(readFileSync(modIndex, "utf8")).modSearchIndex);
  let commands = loadCommands();
  const commandData: Plugin = {
    name: "command-catalog",
    resolveId(id) {
      if (id === "virtual:command-catalog" || id === "virtual:preview-terms") return "\0" + id;
    },
    handleHotUpdate({ file }) {
      if (file === modIndex) commands = loadCommands();
    },
    load(id) {
      if (id !== "\0virtual:command-catalog" && id !== "\0virtual:preview-terms") return;
      this.addWatchFile(modIndex);
      const projection = id === "\0virtual:command-catalog"
        ? commands.catalog : command === "build" ? undefined : commands.terms;
      return "export default " + JSON.stringify(projection) + ";";
    },
  };
  const researchProxy = env.RESEARCH_API_PROXY
    ? Object.fromEntries(["/api/research", "/api/agent", "/api/feedback", "/api/notes", "/api/admin", "/auth", "/api/session"]
      .map(prefix => [prefix, { target: env.RESEARCH_API_PROXY, changeOrigin: false }]))
    : undefined;
  if (pipelinePreview && !env.VITE_DAILY_REPORTS_DIR) {
    throw new Error("Set VITE_DAILY_REPORTS_DIR to the pipeline import --output directory.");
  }
  return {
    // Project pages serve from /<repo>/; local dev and custom domains use "/".
    base: localReports || pipelinePreview ? "/" : env.VITE_BASE_PATH || "/",
    publicDir: pipelinePreview ? env.VITE_DAILY_REPORTS_DIR : localReports ? "../work/docx-preview" : "public",
    plugins: [react(), commandData, readerPublication(commands.terms, env.VITE_WORKBENCH_MODE === "enabled"
      ? () => readerRenderer([react(), commandData, modModules, aclGraphSummary, homeMods, topicMods, topicDirectoryData(true), workloadModules()])
      : undefined), modModules, workloadModules(), sharedCssPreload, groupValidator, aclGraphSummary, homeMods, topicMods, topicDirectoryData(command === "build"), localFileUploadProxy(env.RESEARCH_API_PROXY)],
    build: { modulePreload: { polyfill: false }, rollupOptions: {
      input: { workbench: "index.html", workloads: "workloads/index.html" },
      onwarn(warning, warn) {
        // A cycle between output chunks can evaluate a derived class before
        // its base, even when the source modules have no circular imports.
        if (warning.code === "CIRCULAR_CHUNK" || warning.code === "CYCLIC_CROSS_CHUNK_REEXPORT") {
          throw new Error(warning.message);
        }
        warn(warning);
      },
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (id.includes("/lucide-react/dist/esm/")) return "icons";
          // The account contracts, codecs and clients are used together.
          // Leave the retention model independent for the archive.
          if (/\/src\/pages\/workbench-(?:agent-(?:api|contracts|http|paragraphs|skills)|workspace-client|local-files-(?:api|types)|notes-api|selection-prompts)\.ts$/.test(id)) {
            return "workspace-client";
          }
        },
      },
    } },
    server: { port: 5173, strictPort: true, proxy: researchProxy },
    preview: { port: 5173, strictPort: true, proxy: researchProxy },
  };
});
