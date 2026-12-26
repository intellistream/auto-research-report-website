import { useEffect, useRef } from "react";
import { canPrefetch } from "./report-preview-data";

// Avoid downloading readers while the pointer just passes over a list.
export function useReaderIntent(load: (target: HTMLElement) => void) {
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, [load]);
  const preload = (event: React.SyntheticEvent<HTMLElement>) => {
    cancel();
    if (canPrefetch()) load(event.currentTarget);
  };
  return {
    onFocus: preload,
    onPointerDown: preload,
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse" || !canPrefetch()) return;
      cancel();
      const target = event.currentTarget;
      timer.current = window.setTimeout(() => load(target), 85);
    },
    onPointerLeave: cancel,
    onBlur: cancel,
  };
}
