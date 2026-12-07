import { isImmutableReportOrBundlePath, readReportJson, reportAsset, type Report } from "./report-preview-data";

// Use the same import promise for navigation, prefetch and lazy rendering.
function loadOnce<Module>(load: () => Promise<Module>) {
  let promise: Promise<Module> | undefined;
  return () => (promise ??= load());
}

export const loadArchive = loadOnce(() => import("../views/ArchivePage"));
export const loadDailyReportReader = loadOnce(() => import("./DailyReportReader"));

let prefetched: { path: string; request: Promise<Report> } | undefined;

export function prefetchDailyReport(path: string | undefined) {
  void loadDailyReportReader().catch(() => { /* The reader's error boundary handles import failure. */ });
  if (!path || prefetched?.path === path || !/^\d{4}-\d{2}-\d{2}\/[0-9a-f]{64}\/report\.json$/.test(path)
    || !isImmutableReportOrBundlePath(reportAsset(path))) return;

  const request = readReportJson<Report>(path);
  prefetched = { path, request };
  void request.catch(() => {
    if (prefetched?.request === request) prefetched = undefined;
  });
}

export function prefetchedDailyReport(path: string | undefined) {
  return path && prefetched?.path === path ? prefetched.request : undefined;
}
