import { readerPublication } from "./scripts/reader-publication";
import { publicCardEvidenceAssets } from "./scripts/public-card-evidence";
import { readerRenderer } from "./scripts/reader-renderer";
import { compileCommands } from "./src/features/reader/command-builder";
import { dailyPaperRecords } from "./src/features/reader/paper-lookup";
import type { Catalog, Report } from "./src/pages/report-preview-data";
import { getAclGraphAnalysisStats } from "./src/pages/aclgraph-analysis";
import { ACLGRAPH_PROBLEMS } from "./src/pages/aclgraph-problems";
import { defineConfig, loadEnv, type Plugin } from "vite";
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

import { runtimeChunks } from "./scripts/reader-runtime";
import { readerImports } from "./scripts/reader-imports";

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
function topicDirectoryData(build: boolean): Plugin {
  let root = process.cwd();
  let source: string | undefined;
  return {
    name: "topic-directory-data",
    configResolved(config) { root = config.root; },
    buildStart() { source = undefined; },
    resolveId(id) {
      if ([topicDirectoryStatsId, topicDirectoryIndexId, spotlightId].includes(id)) return "\0" + id;
    },
    load(id) {
      if (id === "\0" + topicDirectoryStatsId) return `export default ${JSON.stringify(getTopicDirectoryStats())};`;
      const spotlight = id === "\0" + spotlightId;
      if (!spotlight && id !== "\0" + topicDirectoryIndexId) return;
      if (!build && !spotlight) return "export default undefined;";
      const path = resolve(root, "public/word-reports/topics.json");
      this.addWatchFile(path);
      // Read one snapshot for the directory, spotlight and all deep links.
      const raw = build ? (source ??= readFileSync(path, "utf8")) : readFileSync(path, "utf8");
      const full: TopicIndex = JSON.parse(raw);
      const index = projectTopicDirectoryIndex(full);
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
      if (["virtual:command-catalog", "virtual:preview-terms", "virtual:preview-papers"].includes(id)) return "\0" + id;
    },
    handleHotUpdate({ file }) {
      if (file === modIndex) commands = loadCommands();
    },
    load(id) {
      if (id === "\0virtual:preview-papers") {
        if (command === "build") return "export default undefined;";
        const path = resolve("public/word-reports/catalog.json");
        this.addWatchFile(path);
        const catalog = JSON.parse(readFileSync(path, "utf8")) as Catalog;
        const papers = Object.keys(catalog.days).sort().reverse().flatMap(day => {
          const record = catalog.days[day];
          const current = record.versions.find(version => version.sha256 === record.current)!;
          if (!current.counts.papers) return [];
          const reportPath = resolve("public/word-reports", current.path);
          this.addWatchFile(reportPath);
          return dailyPaperRecords(JSON.parse(readFileSync(reportPath, "utf8")) as Report);
        });
        return "export default " + JSON.stringify(papers) + ";";
      }
      if (id !== "\0virtual:command-catalog" && id !== "\0virtual:preview-terms") return;
      this.addWatchFile(modIndex);
      const projection = id === "\0virtual:command-catalog"
        ? commands.catalog : command === "build" ? undefined : commands.terms;
      return "export default " + JSON.stringify(projection) + ";";
    },
  };
  const researchProxy = env.RESEARCH_API_PROXY
    ? Object.fromEntries(["/api/workloads", "/api/research", "/api/agent", "/api/feedback", "/api/notes", "/api/admin", "/auth", "/api/session"]
      .map(prefix => [prefix, { target: env.RESEARCH_API_PROXY, changeOrigin: false }]))
    : undefined;
  if (pipelinePreview && !env.VITE_DAILY_REPORTS_DIR) {
    throw new Error("Set VITE_DAILY_REPORTS_DIR to the pipeline import --output directory.");
  }
  return {
    // Project pages serve from /<repo>/; local dev and custom domains use "/".
    base: localReports || pipelinePreview ? "/" : env.VITE_BASE_PATH || "/",
    publicDir: pipelinePreview ? env.VITE_DAILY_REPORTS_DIR : localReports ? "../work/docx-preview" : "public",
    plugins: [react(), publicCardEvidenceAssets(), commandData, readerPublication(commands.terms, env.VITE_WORKBENCH_MODE === "enabled"
      ? () => readerRenderer([react(), commandData, modModules, aclGraphSummary, homeMods, topicMods, topicDirectoryData(true), workloadModules()])
      : undefined), modModules, workloadModules(), readerImports, groupValidator, aclGraphSummary, homeMods, topicMods, topicDirectoryData(command === "build"), localFileUploadProxy(env.RESEARCH_API_PROXY)],
    build: { modulePreload: { polyfill: false }, rollupOptions: {
      input: {
        workbench: "index.html", workloads: "workloads/index.html",
        ...(env.VITE_WORKBENCH_MODE === "enabled" ? { workloadStart: "src/features/workloads/start.ts" } : {}),
      },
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
        manualChunks: runtimeChunks(),
      },
    } },
    server: { port: 5173, strictPort: true, proxy: researchProxy },
    preview: { port: 5173, strictPort: true, proxy: researchProxy },
  };
});
