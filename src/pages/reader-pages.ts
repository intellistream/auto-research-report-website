import { lazyReader } from "./lazy-reader";
import { preloadTopicReader } from "./BrowserTopicPages";

export const OverviewPage = lazyReader(() => import("../views/OverviewPage"));
export const ArchivePage = lazyReader(() => import("../views/ArchivePage"));
export const DailyReportReader = lazyReader(() => import("./DailyReportReader"));
export const TopicDirectoryRoute = lazyReader(() => import("./TopicDirectoryRoute"));
export const TopicLanding = lazyReader(() => import("./TopicLanding"));
export const RsiSupport = lazyReader(() => import("./RsiSupport"));
export const Contributors = lazyReader(() => import("./Contributors"));
export const GroupMods = lazyReader(() => import("./GroupMods"));
export const WorkloadAnalysis = lazyReader(() => import("./WorkloadAnalysis"));

export function prepareHydration(path: string, search = "") {
  if (path === "/") return OverviewPage.preload();
  if (path === "/reports") return ArchivePage.preload();
  if (path.startsWith("/reports/")) return DailyReportReader.preload();
  if (path === "/topics") return TopicDirectoryRoute.preload();
  if (path.startsWith("/topics/")) return Promise.all([TopicLanding.preload(), preloadTopicReader(path, search)]);
  if (path === "/group-mods") {
    const id = new URLSearchParams(search).get("researchMod");
    return GroupMods.preload().then(module => id ? module?.preloadMod(id) : undefined);
  }
  if (path === "/workloads" || path.startsWith("/workloads/")) return WorkloadAnalysis.preload();
  if (path === "/rsi-support") return RsiSupport.preload();
  if (path === "/contributors") return Contributors.preload();
}
