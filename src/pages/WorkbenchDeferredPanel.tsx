import { lazy, Suspense, type ComponentType } from "react";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import LoadingSkeleton from "../shell/LoadingSkeleton";

/** A slow or failed optional panel must not replace the composer or its draft. */
export function deferredPanel<Props extends object>(
  loader: () => Promise<{ default: ComponentType<Props> }>, label: string,
) {
  const Panel = lazy(loader);
  return function DeferredPanel(props: Props) {
    return <AsyncLoadBoundary fallback={<PageLoadError siteUnavailable />}>
      <Suspense fallback={<LoadingSkeleton layout="inline" label={label} />}>
        <Panel {...props} />
      </Suspense>
    </AsyncLoadBoundary>;
  };
}
