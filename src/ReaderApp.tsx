import { Suspense } from "react";
import DocxPreview from "./pages/DocxPreview";
import type { Publication } from "./features/reader/snapshot";
import type { Report } from "./pages/report-preview-data";
import { WorkbenchSessionProvider } from "./pages/WorkbenchSession";
import { AsyncLoadBoundary, PageLoadError } from "./shell/AsyncLoadBoundary";
import { RoutePending } from "./shell/LoadingSkeleton";

export function ReaderApp({ publication, report }: { publication?: Publication; report?: Report }) {
  return (
    <WorkbenchSessionProvider>
      <AsyncLoadBoundary fallback={<PageLoadError siteUnavailable />}>
        <Suspense fallback={<RoutePending label="正在打开研报…" />}>
          <DocxPreview publication={publication} report={report} />
        </Suspense>
      </AsyncLoadBoundary>
    </WorkbenchSessionProvider>
  );
}
