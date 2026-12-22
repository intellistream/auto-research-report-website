import { lazyReader } from "./lazy-reader";
import { ArchivePage, OverviewPage, TopicDirectoryRoute } from "./reader-pages";

export const Contributors = lazyReader(() => import("./Contributors"));
export const ResearchQuery = lazyReader(() => import("./ResearchQuery"));
export const AgentWorkspace = lazyReader(() => import("./WorkbenchAgentWorkspace"));
export const GroupMods = lazyReader(() => import("./GroupMods"));
export const WorkloadAnalysis = lazyReader(() => import("./WorkloadAnalysis"));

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
