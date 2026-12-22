import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const ready = () => true;
const staticPage = () => false;

// Browser preferences and account controls become available after hydration.
// A client-only navigation is interactive on its very first render.
export function useInteractive() {
  return useSyncExternalStore(subscribe, ready, staticPage);
}
