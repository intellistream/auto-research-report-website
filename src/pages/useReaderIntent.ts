import { useEffect, useRef } from "react";
import { canPrefetch } from "./report-preview-data";

// Avoid downloading readers while the pointer just passes over a list.
export function useReaderIntent(load: () => void) {
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, [load]);
  const preload = () => { cancel(); load(); };
  return {
    onFocus: preload,
    onPointerDown: preload,
    onPointerEnter: (event: React.PointerEvent) => {
      if (event.pointerType !== "mouse" || !canPrefetch()) return;
      cancel();
      timer.current = window.setTimeout(preload, 100);
    },
    onPointerLeave: cancel,
  };
}
