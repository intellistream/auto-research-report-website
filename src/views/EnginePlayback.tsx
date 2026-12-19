import { useEffect, useLayoutEffect, useRef, useState } from "react";

const chapterSeconds = 3;
export const period = 3 * chapterSeconds;
const hold = (step: number) => (step + 1) * chapterSeconds - 0.4;
const motion = "(prefers-reduced-motion: reduce)";

// Each SVG owns its clock. Opening the guide must never seek or restart the cover.
function useSurface(guide: boolean) {
  const surface = useRef<SVGSVGElement>(null);
  const [paused, setPaused] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(motion).matches);
  const [visible, setVisible] = useState(false);
  const start = useRef(guide ? (paused ? hold(0) : 0.03) : 0.22);

  useLayoutEffect(() => {
    const svg = surface.current;
    if (!svg?.pauseAnimations) return;
    svg.pauseAnimations();
    svg.setCurrentTime(start.current);
    let shown = typeof IntersectionObserver === "undefined";
    const sync = () => setVisible(shown && !document.hidden);
    const threshold = guide ? 0.32 : 0;
    const observer = shown
      ? null
      : new IntersectionObserver(
          ([entry]) => {
            shown = entry.isIntersecting && entry.intersectionRatio >= threshold;
            sync();
          },
          { threshold },
        );
    observer?.observe(svg);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [guide]);
  useEffect(() => {
    const media = window.matchMedia?.(motion);
    const update = () => setPaused(!!media?.matches);
    media?.addEventListener?.("change", update);
    return () => media?.removeEventListener?.("change", update);
  }, []);
  const running = visible && !paused;
  useLayoutEffect(() => {
    const svg = surface.current;
    if (!svg?.unpauseAnimations || !running) return;
    svg.unpauseAnimations();
    return () => svg.pauseAnimations();
  }, [running]);

  return { surface, paused, running, setPaused, toggle: () => setPaused((p) => !p) };
}

export function useCoverPlayback() {
  return useSurface(false);
}

function paintProgress(svg: SVGSVGElement, t: number) {
  svg.parentElement?.style.setProperty("--engine-progress", (t / period).toFixed(4));
}

export function useStagePlayback() {
  const { surface, paused, running, setPaused, toggle } = useSurface(true);
  const [step, setStep] = useState(0);
  useLayoutEffect(() => {
    const svg = surface.current;
    if (!svg?.getCurrentTime) return;
    let frame = 0,
      last = -1;
    function track() {
      if (!svg) return;
      const t = svg.getCurrentTime() % period;
      const index = Math.floor(t / chapterSeconds);
      if (last !== index) {
        setStep(index);
        last = index;
      }
      paintProgress(svg, t);
      if (running) frame = requestAnimationFrame(track);
    }
    track();
    return () => cancelAnimationFrame(frame);
  }, [running]);

  function seek(index: number, play = false) {
    const t = play ? 0.03 : hold(index);
    const svg = surface.current;
    svg?.setCurrentTime?.(t);
    if (svg) paintProgress(svg, t);
    setStep(index);
    setPaused(!play);
  }
  return { step, paused, surface, toggle, seek, replay: () => seek(0, true) };
}
