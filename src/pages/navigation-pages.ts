import { createElement } from "react";
import LoadingSkeleton, { RoutePending } from "../shell/LoadingSkeleton";
import { lazyReader } from "./lazy-reader";
import { ArchivePage, Contributors, GroupMods, OverviewPage, RsiSupport, TopicDirectoryRoute, WorkloadAnalysis } from "./reader-pages";

export const ResearchQuery = lazyReader(() => import("./ResearchQuery"),
  createElement(RoutePending, { label: "正在打开研究助手…" }));
export const AgentWorkspace = lazyReader(() => import("./WorkbenchAgentWorkspace"),
  createElement(LoadingSkeleton, { layout: "section", label: "正在加载工作台…" }));

const pages = new Map<string, { preload(): void }>([
  ["/", OverviewPage], ["/reports", ArchivePage], ["/topics", TopicDirectoryRoute],
  ["/workloads", WorkloadAnalysis], ["/group-mods", GroupMods],
  ["/rsi-support", RsiSupport], ["/contributors", Contributors], ["/research", ResearchQuery],
]);

export function preloadSection(path: string) {
  pages.get(path.startsWith("/workloads/") ? "/workloads" : path)?.preload();
  if (path === "/research" && import.meta.env.VITE_WORKBENCH_MODE === "enabled") {
    AgentWorkspace.preload();
  }
}
