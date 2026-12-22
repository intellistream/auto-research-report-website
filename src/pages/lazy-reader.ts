import { createElement, lazy, type ComponentProps, type ComponentType } from "react";

// Preload and render share one promise, including any stylesheet failure.
// A rejected import is surfaced by the route error boundary when mounted.
export function lazyReader<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  let initial: T | undefined;
  let pending: ReturnType<typeof load> | undefined;
  const once = () => pending ??= load();
  const Deferred = lazy(once);
  function Reader(props: ComponentProps<T>) {
    return createElement(initial ?? Deferred, props);
  }
  return Object.assign(Reader, {
    preload() { void once().catch(() => {}); },
    // Only run before the first render. Suspending during hydration can
    // replace a complete article with a loading frame. A failed import
    // still reaches the standard lazy boundary on render.
    async prepareHydration() {
      initial = (await once().catch(() => undefined))?.default;
    },
  });
}
