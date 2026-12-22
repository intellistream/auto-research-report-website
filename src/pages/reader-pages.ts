import { lazyReader } from "./lazy-reader";

export const OverviewPage = lazyReader(() => import("../views/OverviewPage"));
export const ArchivePage = lazyReader(() => import("../views/ArchivePage"));
export const DailyReportReader = lazyReader(() => import("./DailyReportReader"));
export const TopicDirectoryRoute = lazyReader(() => import("./TopicDirectoryRoute"));

export function prepareHydration(path: string) {
  if (path === "/") return OverviewPage.preload();
  if (path === "/reports") return ArchivePage.preload();
  if (path.startsWith("/reports/")) return DailyReportReader.preload();
  if (path === "/topics") return TopicDirectoryRoute.preload();
}
