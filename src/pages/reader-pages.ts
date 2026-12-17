import { lazyReader } from "./lazy-reader";

export const OverviewPage = lazyReader(() => import("../views/OverviewPage"));
export const ArchivePage = lazyReader(() => import("../views/ArchivePage"));
export const DailyReportReader = lazyReader(() => import("./DailyReportReader"));
export const TopicDirectoryRoute = lazyReader(() => import("./TopicDirectoryRoute"));
