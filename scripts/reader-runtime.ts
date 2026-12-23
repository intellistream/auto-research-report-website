import { resolve } from "node:path";
import type { GetManualChunk } from "rollup";
import { normalizePath } from "vite";

type Lookup = Parameters<GetManualChunk>[1]["getModuleInfo"];

// Dynamic imports embed their targets' content hashes. If a route imports
// shared helpers back from the entry chunk, changing one panel can invalidate
// every other route. Keep the static part of the entry graph independent.
function sharedRuntime(get: Lookup) {
  const initial = new Set<string>();
  const dispatchers = new Set<string>();
  function visit(id: string) {
    if (initial.has(id)) return;
    initial.add(id);
    const module = get(id);
    // The self-contained offline search adapter never dispatches to a page.
    if (module?.dynamicallyImportedIds.some(child => !child.endsWith("/reader/static-query.ts"))) {
      dispatchers.add(id);
    }
    module?.importedIds.forEach(visit);
  }
  visit(normalizePath(resolve("src/main.tsx")));
  // Set iteration also visits newly discovered parents, including cycles.
  for (const id of dispatchers) {
    for (const parent of get(id)?.importers ?? []) {
      if (initial.has(parent)) dispatchers.add(parent);
    }
  }
  for (const id of dispatchers) initial.delete(id);
  return initial;
}

// These small modules are used in the same interaction. Keep them in a few
// independent groups so an article never needs to fetch the workspace client.
const groups: Record<string, string[]> = {
  "reader-views": ["reader-pages", "BrowserTopicPages"],
  "content-links": ["public-selection-dom", "public-content-source", "workbench-text-anchors", "workbench-json-pointer"],
  "workspace-layout": ["WorkbenchContentState", "WorkbenchWorkspaceResize", "workbench-report-presentation", "workbench-retention"],
  "workspace-client": [
    "workbench-agent-api", "workbench-agent-contracts", "workbench-agent-http",
    "workbench-agent-paragraphs", "workbench-agent-skills", "workbench-workspace-client",
    "workbench-local-files-api", "workbench-local-files-types", "workbench-notes-api", "workbench-selection-prompts",
  ],
};
const group = new Map(Object.entries(groups).flatMap(([name, modules]) => modules.map(id => [id, name] as const)));

export function runtimeChunks(): GetManualChunk {
  const graphs = new WeakMap<Lookup, Set<string>>();
  return (id, { getModuleInfo }) => {
    if (id === "\0commonjsHelpers.js" || /\/node_modules\/(?:react|react-dom|scheduler|react-router|react-router-dom)\//.test(id)) return "framework";
    if (id.includes("/lucide-react/dist/esm/")) return "runtime";
    if (!id.includes("/src/") || !/\.(?:tsx?|webp)$/.test(id)) return;
    let common = graphs.get(getModuleInfo);
    if (!common) {
      common = sharedRuntime(getModuleInfo);
      graphs.set(getModuleInfo, common);
    }
    if (common.has(id)) return "runtime";
    const page = id.match(/\/src\/pages\/([^/]+)\.tsx?$/);
    if (page) return group.get(page[1]);
  };
}
