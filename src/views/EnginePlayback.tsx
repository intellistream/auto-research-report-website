import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { DemoStage } from "../pages/inference-demo-data";

// One 9s clock. The last 350ms of each chapter holds its illustrated result.
export const chapterSeconds = 3;
export const period = 3 * chapterSeconds;
const hold = (step: number) => (step + 1) * chapterSeconds - 0.4;
const motion = "(prefers-reduced-motion: reduce)";
type Surface = SVGSVGElement | null;
const Playback = createContext<ReturnType<typeof useTimeline> | null>(null);
export function useEngine() {
  return useContext(Playback);
}

function useInView(node: Surface, header: boolean) {
  const [shown, setShown] = useState(header);
  useLayoutEffect(() => {
    if (!node || typeof IntersectionObserver === "undefined") return;
    // Switch to the reader before the processor disappears under the site navigation.
    const threshold = header ? 0.55 : 0.25;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setShown(entry.isIntersecting && entry.intersectionRatio >= threshold);
      },
      { threshold, rootMargin: header ? "-56px 0px 0px" : "0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, header]);
  return !!node && shown;
}

function useTimeline(stage: DemoStage | null) {
  const [hero, setHero] = useState<Surface>(null);
  const [reader, setReader] = useState<Surface>(null);
  const heroVisible = useInView(hero, true);
  const readerVisible = useInView(reader, false);
  const [hidden, setHidden] = useState(false);
  const [paused, setPaused] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(motion).matches);
  const position = useRef(0);
  const [step, setStep] = useState(0);
  const active = hidden ? null : heroVisible ? hero : readerVisible && stage ? reader : null;

  useEffect(() => {
    const media = window.matchMedia?.(motion);
    const update = () => setPaused(!!media?.matches);
    const visibility = () => setHidden(document.hidden);
    visibility();
    document.addEventListener("visibilitychange", visibility);
    media?.addEventListener?.("change", update);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      media?.removeEventListener?.("change", update);
    };
  }, []);

  const previous = useRef<DemoStage | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (previous.current !== stage) {
      previous.current = stage;
      position.current = stage ? (paused ? hold(0) : 0.03) : 0.22;
      setStep(0);
    }
    // Move the playhead with the reader. Both renderers are stopped when
    // neither is on screen, including between the masthead and the card.
    const nodes = [hero, reader];
    for (const svg of nodes) {
      if (!svg?.pauseAnimations) continue;
      svg.pauseAnimations();
      svg.setCurrentTime(position.current);
      paintProgress(svg, position.current);
    }
    if (!active?.unpauseAnimations || paused) return;
    active.unpauseAnimations();
    let task = 0;
    let lastStep = Math.floor(position.current / chapterSeconds);
    function track() {
      if (!active) return;
      const t = active.getCurrentTime() % period;
      const index = Math.floor(t / chapterSeconds);
      if (lastStep !== index) {
        setStep(index);
        lastStep = index;
      }
      paintProgress(active, t);
      task = requestAnimationFrame(track);
    }
    if (stage) track();
    return () => {
      cancelAnimationFrame(task);
      active.pauseAnimations();
      position.current = active.getCurrentTime() % period;
    };
  }, [hero, reader, active, paused, stage]);

  function seek(index: number, play = false) {
    const t = play ? 0.03 : hold(index);
    position.current = t;
    for (const svg of [hero, reader]) {
      if (!svg?.setCurrentTime) continue;
      svg.setCurrentTime(t);
      paintProgress(svg, t);
    }
    setStep(index);
    setPaused(!play);
  }
  return {
    stage,
    step,
    paused,
    setHero,
    setReader,
    docked: !!hero && !heroVisible,
    toggle: () => setPaused((p) => !p),
    seek,
    replay: () => seek(0, true),
  };
}

function paintProgress(svg: SVGSVGElement, time: number) {
  svg.parentElement?.style.setProperty("--engine-progress", (time / period).toFixed(4));
}

export function EnginePlayback({ stage, children }: { stage: DemoStage | null; children: ReactNode }) {
  const timeline = useTimeline(stage);
  return <Playback.Provider value={timeline}>{children}</Playback.Provider>;
}
