import { lazy, Suspense, type ReactNode } from "react";
import { AsyncLoadBoundary } from "../shell/AsyncLoadBoundary";

export const PublicNotesMarks = lazy(() => import("./PublicNotesMarks"));
export const WorkbenchTopicSelection = lazy(() => import("./WorkbenchTopicSelection"));

/** A missing editor or mark layer must not replace the article being read. */
export function AnnotationBoundary({ children, pending = null }: { children: ReactNode; pending?: ReactNode }) {
  return <AsyncLoadBoundary fallback={
    <span role="alert" className="site-toast" data-selection-ignore="true">批注工具加载失败，请刷新页面后重试。</span>
  }>
    <Suspense fallback={pending}>{children}</Suspense>
  </AsyncLoadBoundary>;
}
