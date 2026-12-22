import { Suspense, type ComponentType } from "react";
import { lazyReader } from "./lazy-reader";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import LoadingSkeleton from "../shell/LoadingSkeleton";

/** A slow or failed optional panel must not replace the composer or its draft. */
export function deferredPanel<Props extends object>(
  loader: () => Promise<{ default: ComponentType<Props> }>, label: string,
) {
  const Panel = lazyReader(loader);
  function DeferredPanel(props: Props) {
    return <AsyncLoadBoundary fallback={<PageLoadError siteUnavailable />}>
      <Suspense fallback={<LoadingSkeleton layout="inline" label={label} />}>
        <Panel {...props} />
      </Suspense>
    </AsyncLoadBoundary>;
  }
  return Object.assign(DeferredPanel, { preload: Panel.preload });
}
