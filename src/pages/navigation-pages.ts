import { lazyReader } from "./lazy-reader";
import { ArchivePage, Contributors, GroupMods, OverviewPage, TopicDirectoryRoute, WorkloadAnalysis } from "./reader-pages";

export const ResearchQuery = lazyReader(() => import("./ResearchQuery"));
export const AgentWorkspace = lazyReader(() => import("./WorkbenchAgentWorkspace"));

const pages = new Map<string, { preload(): void }>([
  ["/", OverviewPage], ["/reports", ArchivePage], ["/topics", TopicDirectoryRoute],
  ["/workloads", WorkloadAnalysis], ["/group-mods", GroupMods],
  ["/contributors", Contributors], ["/research", ResearchQuery],
]);

export function preloadSection(path: string) {
  pages.get(path)?.preload();
  if (path === "/research" && import.meta.env.VITE_WORKBENCH_MODE === "enabled") {
    AgentWorkspace.preload();
  }
}
