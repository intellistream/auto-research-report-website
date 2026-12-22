import { lazyReader } from "./lazy-reader";

export const OverviewPage = lazyReader(() => import("../views/OverviewPage"));
export const ArchivePage = lazyReader(() => import("../views/ArchivePage"));
export const DailyReportReader = lazyReader(() => import("./DailyReportReader"));
export const TopicDirectoryRoute = lazyReader(() => import("./TopicDirectoryRoute"));

export function prepareHydration(path: string) {
  if (path === "/") return OverviewPage.prepareHydration();
  if (path === "/reports") return ArchivePage.prepareHydration();
  if (path.startsWith("/reports/")) return DailyReportReader.prepareHydration();
  if (path === "/topics") return TopicDirectoryRoute.prepareHydration();
}
