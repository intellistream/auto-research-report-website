import { useEffect, type RefObject } from "react";
import { planes } from "./EngineParts";

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (a: number, b: number, t: number) => {
  const x = clamp((t - a) / (b - a));
  return x * x * (3 - 2 * x);
};
const tau = 2 * Math.PI;

// Reuse the processor's orthographic projection and layer heights. Sampling
// the exposed faces rather than a bounding box keeps all four planes legible.
function scatterPoints() {
  let seed = 8231;
  const random = () => {
    seed = Math.imul(seed, 1664525) + 1013904223;
    return (seed >>> 0) / 4294967296;
  };
  return planes.flatMap(({ y }, layer) => {
    const dots = [];
    for (let u = -50; u <= 50; u += 3) {
      for (let v = -50; v <= 50; v += 3) {
        const x = u - v;
        const rim = Math.max(u, v) >= 47;
        const top = layer === 3;
        const py = y + (u + v) * 0.43;
        if (!top && py < planes[layer + 1].y + (100 - Math.abs(x)) * 0.43 + 11) continue;
        const core = top && Math.abs(u) < 31 && Math.abs(v) < 31;
        const side = x > 0 ? 1 : -1;
        const lift = random();
        dots.push({
          x,
          y: py - 110 + (rim ? 9 * random() : 0),
          layer,
          side,
          phase: random(),
          fuzz: (random() - 0.5) * random(),
          scatter: 2 * random() - 1,
          lag: 0.012 + (100 - Math.abs(x)) * 0.001 + 0.14 * random() + (3 - layer) * 0.017,
          weight: 0.72 + 1.6 * lift * lift,
          shade: core ? 1 : rim ? 3 : top ? 2 : layer % 2,
          alpha: 0.48 + random() * 0.52,
          star: random() < 0.032,
        });
      }
    }
    return dots;
  });
}

const daylight = ["#586de0", "#134ece", "#6caff8", "#3e83ee"];
const night = ["#adaaff", "#6ba1ff", "#bcf1ff", "#6ee3ff"];
export function useEngineDust(
  cover: RefObject<SVGSVGElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  paused: boolean,
) {
  useEffect(() => {
    const svg = cover.current;
    const canvas = canvasRef.current;
    if (!svg || !canvas || !svg.pauseAnimations || paused) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let points: ReturnType<typeof scatterPoints> | undefined;
    let ctx: CanvasRenderingContext2D | null = null;
    let request = 0,
      previous = 0;
    let x = 0,
      origin = 0,
      height = 0,
      scale = 1,
      width = 0,
      depth = 0,
      dpr = 1;
    let progress = 0,
      target = 0,
      offset = 0;
    let theme = daylight;

    function clear() {
      canvas!.style.visibility = "hidden";
      svg!.style.removeProperty("opacity");
    }

    function draw(t: number) {
      const opacity = smooth(0, 0.17, t) * (1 - smooth(0.66, 1, t));
      const fade = 1 - smooth(0.015, 0.235, t);
      svg!.style.opacity = String(fade);
      if (opacity <= 0) {
        canvas!.style.visibility = "hidden";
        if (t === 0) clear();
        return;
      }
      ctx ??= canvas!.getContext("2d", { alpha: true });
      if (!ctx) {
        clear();
        return;
      }
      points ??= scatterPoints();
      canvas!.style.visibility = "visible";
      if (canvas!.width !== Math.round(width * dpr) || canvas!.height !== Math.round(depth * dpr)) {
        canvas!.width = Math.round(width * dpr);
        canvas!.height = Math.round(depth * dpr);
        canvas!.style.height = depth + "px";
      }
      const c = ctx;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, width, depth);
      // Let the cloud lift off the cover plane, then open out on a spiral.
      // The reading area below the header attenuates the trails.
      const release = smooth(0.1, 0.3, t);
      const center = origin - offset + height / 2;
      const anchor = Math.max(101, (origin - offset + height + 65) * 0.5);
      const cy = center + release * (anchor - center);
      const cx = x - Math.min(170, width * 0.11) * smooth(0.22, 0.96, t);
      const size = Math.max(0.66, scale);
      const arc = Math.min(1.18, Math.max(0.64, width / 1150));
      const panel = origin - offset + height + 8;
      const dim = theme === night ? 0.11 : 0.065;
      for (const point of points) {
        const p = smooth(point.lag, 1, t);
        const peel = smooth(point.lag, point.lag + 0.34, t);
        // A pair of spiral arms keeps neighbours on the same drifting
        // filaments as they lose their original isometric alignment.
        const fan = smooth(point.lag * 0.64, point.lag * 0.64 + 0.205, t);
        const phase = point.phase;
        const a = (phase * 0.64 + t * 0.72) * tau + point.layer * 0.36;
        const curl = a + point.fuzz * 0.7 + p * p * point.scatter;
        const r = (38 + 239 * phase) * (0.36 + 1.26 * t + 0.6 * p);
        const trail = point.side * fan * r * arc;
        const drift = point.side * smooth(0.4, 0.93, t) * width * 0.5;
        const px = cx + point.x * scale * (1 - fan) + drift + trail * Math.cos(curl);
        if (px < 0 || px > width) continue;
        const py =
          cy +
          point.y * scale * (1 - fan) +
          trail * (0.23 + 0.16 * t) * Math.sin(curl) +
          fan * (point.layer - 1.5) * 5 +
          peel * point.scatter * (6 + 55 * p * p);
        if (py < 0 || py > depth) continue;
        const edge = 1 - smooth(0, 76, Math.min(px, width - px));
        const strength = 1 - (1 - dim - edge * 0.56) * smooth(panel - 16, panel + 33, py);
        const w = point.weight * size * (1 + 0.54 * peel) * (1 - 0.41 * p);
        c.globalAlpha = strength * opacity * point.alpha * (1 - 0.42 * p);
        c.fillStyle = theme[point.shade];
        c.fillRect(px - w / 2, py - w / 2, w, w);
        if (point.star && peel > 0.15) {
          c.globalAlpha *= 0.65;
          c.fillRect(px - w * 2, py - 0.38, 4 * w, 0.76);
          c.fillRect(px - 0.38, py - w * 2, 0.76, w * 4);
        }
      }
    }

    function tick(time: number) {
      request = 0;
      const dt = Math.min(50, previous ? time - previous : 16);
      previous = time;
      progress +=
        Math.sign(target - progress) * Math.min(dt / 540, Math.abs(target - progress) * (1 - Math.exp(-dt / 72)));
      if (Math.abs(target - progress) < 0.0015) progress = target;
      draw(progress);
      if (progress !== target) request = requestAnimationFrame(tick);
      else previous = 0;
    }
    function position() {
      return clamp((offset - Math.max(0, origin - 95)) / Math.max(285, height * 1.85));
    }
    function onScroll() {
      if (reduce.matches || document.hidden) return;
      offset = Math.max(0, window.scrollY);
      const next = position();
      if (target === next && !request) return;
      target = next;
      if (!request) request = requestAnimationFrame(tick);
    }
    function measure() {
      const box = svg!.getBoundingClientRect();
      width = document.documentElement.clientWidth;
      depth = Math.min(window.innerHeight, 640);
      dpr = Math.min(2, window.devicePixelRatio || 1);
      x = box.left + box.width / 2;
      height = box.height;
      scale = Math.min(box.width / 620, height / 220);
      offset = Math.max(0, window.scrollY);
      origin = box.top + offset;
      theme =
        document.documentElement.dataset.theme === "dark" || svg!.closest('[data-theme="dark"]') ? night : daylight;
      if (reduce.matches || document.hidden) {
        cancelAnimationFrame(request);
        request = 0;
        progress = target = 0;
        clear();
        return;
      }
      progress = target = position();
      draw(progress);
    }
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(svg);
    const themeChange = new MutationObserver(measure);
    themeChange.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", measure);
    document.addEventListener("visibilitychange", measure);
    reduce.addEventListener("change", measure);
    measure();
    return () => {
      cancelAnimationFrame(request);
      resize?.disconnect();
      themeChange.disconnect();
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", measure);
      document.removeEventListener("visibilitychange", measure);
      reduce.removeEventListener("change", measure);
      clear();
    };
  }, [cover, canvasRef, paused]);
}
