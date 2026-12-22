import { useLayoutEffect, useState } from "react";
import { useInteractive } from "../shell/useInteractive";

const motion = "(prefers-reduced-motion: reduce)";

// Keep the server and the first hydration render identical. Apply preferences
// before the next paint, without resetting a user's subsequent play/pause choice.
export function useMotionPause() {
  const interactive = useInteractive();
  const [paused, setPaused] = useState(() => interactive && !!window.matchMedia?.(motion).matches);
  useLayoutEffect(() => {
    const media = window.matchMedia?.(motion);
    const update = () => setPaused(!!media?.matches);
    update();
    media?.addEventListener?.("change", update);
    return () => media?.removeEventListener?.("change", update);
  }, []);
  return [paused, setPaused] as const;
}
