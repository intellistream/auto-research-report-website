import { createElement, lazy, useState, type ComponentProps, type ComponentType } from "react";

// Preload and render share one promise, including any stylesheet failure.
// A rejected import is surfaced by the route error boundary when mounted.
export function lazyReader<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  let ready: T | undefined;
  let pending: ReturnType<typeof load> | undefined;
  const once = () => pending ??= load().then(module => {
    ready = module.default;
    return module;
  });
  const Deferred = lazy(once);
  function Reader(props: ComponentProps<T>) {
    // A warmed module need not suspend. Never change component identity
    // during a mount, even if preloading finishes during a draft edit.
    const [Page] = useState(() => ready ?? Deferred);
    return createElement(Page, props);
  }
  return Object.assign(Reader, {
    // Rendering will surface a rejection to the nearest error boundary.
    async preload() { await once().catch(() => undefined); },
  });
}
