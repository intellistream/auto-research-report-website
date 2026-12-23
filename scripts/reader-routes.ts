import type { OutputBundle, OutputChunk } from "rollup";
import { topicGuides } from "../src/pages/topic-directory-model";

const routes: Record<string, string[]> = {
  "/": ["OverviewPage"],
  "/reports": ["ArchivePage"],
  daily: ["DailyReportReader"],
  "/topics": ["TopicDirectoryRoute"],
  ...Object.fromEntries(Object.entries(topicGuides).map(([id, module]) =>
    ["/topics/" + id, ["TopicLanding", module]])),
  "/topics/pipeline-reordering": ["TopicLanding", "PipelineReorderingTopic"],
  "/group-mods": ["GroupMods"],
  "/workloads": ["WorkloadAnalysis"],
  "/workloads/growth": ["WorkloadAnalysis", "studio", "growth"],
  "/workloads/instances/detail": ["WorkloadAnalysis", "studio", "atlas"],
  "/workloads/runs": ["WorkloadAnalysis", "studio", "tools"],
  "/contributors": ["Contributors"],
  "/research": ["ResearchQuery", "WorkbenchAgentWorkspace"],
  conversation: ["WorkbenchAgentMessage"],
  "/research/admin": ["ResearchQuery", "WorkbenchAdmin"],
  "/research/archives": ["ResearchQuery", "WorkbenchArchives"],
  "/login": ["AuthLoginPage"],
  "/register": ["AuthRegisterPage"],
  "/feedback": ["ContentFeedback"],
};

// Only small, first-viewport figures. The container (not the viewport)
// selects a variant once the route styles are available.
const figures: Record<string, string[]> = {
  "/topics/pipeline-reordering": ["flow-landscape.svg", "flow-portrait.svg"],
};

// Follow only static imports. Including a route's dynamic imports here would
// download every optional dialog and every topic on the first visit.
export function readerRoutes(bundle: OutputBundle) {
  const chunks = Object.values(bundle).filter((item): item is OutputChunk => item.type === "chunk");
  const byName = new Map(chunks.map(chunk => [chunk.name, chunk]));
  const assets = (starts: OutputChunk[]) => {
    const out = new Set<string>();
    function visit(chunk: OutputChunk) {
      if (out.has(chunk.fileName)) return;
      out.add(chunk.fileName);
      for (const file of chunk.viteMetadata?.importedCss ?? []) out.add(file);
      for (const name of chunk.imports) {
        const child = bundle[name];
        if (child?.type === "chunk") visit(child);
      }
    }
    starts.forEach(visit);
    return out;
  };
  const common = assets(chunks.filter(chunk => chunk.isEntry && chunk.facadeModuleId?.endsWith("/index.html") && chunk.name === "workbench"));
  return Object.fromEntries(Object.entries(routes).map(([route, names]) => {
    if (route.startsWith("/topics/") && names.some(name => !byName.has(name))) {
      throw new Error("Missing guide module for " + route);
    }
    const files = assets(names.flatMap(name => byName.get(name) ?? []));
    const images = (figures[route] ?? []).map(name => {
      const image = Object.values(bundle).find(item => item.type === "asset" && item.names.includes(name));
      if (!image) throw Error("Missing first viewport image: " + name);
      return image.fileName;
    });
    return [route, [...images, ...[...files].filter(file => !common.has(file))]];
  }));
}
