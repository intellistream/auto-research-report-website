import { createElement, lazy, useEffect, useState, type ReactNode, type ComponentProps, type ComponentType } from "react";

// Preload and render share one promise, including any stylesheet failure.
// A rejected import is surfaced by the route error boundary when mounted.
export function lazyReader<M extends { default: ComponentType<any> }>(load: () => Promise<M>, placeholder?: ReactNode) {
  type T = M["default"];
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

  function preload() { return once().catch(() => undefined); }

  // A private view can start while its parent route is still suspending.
  // An explicit placeholder lets it commit as soon as its own import settles,
  // independently of React's throttling of consecutive Suspense reveals.
  function Independent(props: ComponentProps<T>) {
    const [settled, setSettled] = useState(() => !!ready);
    useEffect(() => {
      if (settled) return;
      let current = true;
      void preload().then(() => { if (current) setSettled(true); });
      return () => { current = false; };
    }, [settled]);
    return settled ? createElement(Reader, props) : placeholder;
  }
  return Object.assign(placeholder === undefined ? Reader : Independent, { preload });
}
