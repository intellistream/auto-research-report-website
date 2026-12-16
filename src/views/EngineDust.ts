import { useEffect, type RefObject } from "react";
import { planeLift, planes } from "./EngineParts";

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
    const level = y + planeLift(layer);
    for (let u = -50; u <= 50; u += 2.15) {
      for (let v = -50; v <= 50; v += 2.15) {
        const x = u - v;
        const rim = Math.max(u, v) >= 47;
        const top = layer === 3;
        const py = level + (u + v) * 0.43;
        if (!top) {
          const above = planes[layer + 1].y + planeLift(layer + 1);
          if (py < above + (100 - Math.abs(x)) * 0.43 + 11) continue;
        }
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
          lag: 0.018 + (100 - Math.abs(x)) * 0.00067 + 0.092 * random() + (3 - layer) * 0.008,
          weight: 0.85 + 1.81 * lift ** 3,
          shade: core ? 1 : rim ? 3 : top ? 2 : layer % 2,
          alpha: 0.48 + random() * 0.52,
          star: random() < 0.015,
          streak: random() < 0.137,
          flight: random(),
        });
      }
    }
    return dots;
  });
}

const daylight = ["#7656ee", "#1640d7", "#159def", "#426aff"];
const night = ["#b39aff", "#638bff", "#78efff", "#c4dbff"];
export function useEngineDust(
  cover: RefObject<SVGSVGElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  paused: boolean,
) {
  useEffect(() => {
    const svg = cover.current;
    const canvas = canvasRef.current;
    const header = svg?.closest<HTMLElement>(".engine-head");
    const track = header?.closest<HTMLElement>(".overview-v3");
    if (!svg || !canvas || !header || !track || !svg.pauseAnimations || paused) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)");
    const lead = 12;
    const unfoldEnd = 0.23;
    const chip = svg.querySelector<SVGGElement>(".engine-chip");
    let lastScroll = -Infinity, energy = 0;
    let points: ReturnType<typeof scatterPoints> | undefined;
    let ctx: CanvasRenderingContext2D | null = null;
    let request = 0,
      previous = 0;
    let x = 0,
      center = 0,
      gutter = 0,
      origin = 0,
      hold = 0,
      separation = 0,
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
      header!.style.removeProperty("--unfold");
      header!.style.removeProperty("--story-exit");
    }

    function draw(phase: number, energy: number) {
      // The stack reaches its exploded view before any surface is replaced by dust.
      const unfold = smooth(0, unfoldEnd, phase);
      const t = clamp((phase - unfoldEnd) / (1 - unfoldEnd));
      header!.style.setProperty("--unfold", String(unfold));
      const release = smooth(0.57, 1, t);
      const opacity = smooth(0.009, 0.14, t) * (1 - release * (1 - energy * 0.5));
      svg!.style.opacity = String(1 - smooth(0.025, 0.194, t));
      header!.style.setProperty("--story-exit", String(smooth(0.11, 0.215, t)));
      if (opacity <= 0) {
        canvas!.style.visibility = "hidden";
        if (phase === 0) clear();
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
      }
      const c = ctx;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, width, depth);

      // Four layers peel away at different rates. The focal point slides
      // into the space vacated by the title, then the wave runs off the edges.
      const open = smooth(0.06, 0.355, t);
      const leave = smooth(0.55, 1, t);
      const cx = x + (width / 2 - x) * open;
      const pageShift = Math.min(offset, lead) + Math.max(0, offset - lead - hold);
      const headerTop = origin - pageShift;
      // Keep the launch in view on a fast swipe, without slowing page scroll.
      const launchTop = Math.max(headerTop, origin - lead - depth * release);
      const cy = launchTop + center + (height / 2 - center) * open;
      const horizon = Math.max(0, headerTop + height);
      const bottom = Math.max(depth - cy, 1);
      const reach = 0.68 + 1.29 * t;
      const spread = smooth(0.055, 0.35, t);
      const drift = Math.max(0, pageShift - height) / depth;
      const radius = (0.18 + 0.37 * open + 0.36 * leave) * width;
      const amplitude = height * (0.29 + 0.085 * open + 0.28 * leave);
      const size = Math.max(0.63, Math.min(1.06, scale));
      const beam = smooth(0.045, 0.22, t) * (1 - smooth(0.49, 0.89, t));
      const dark = theme === night;
      const flash = smooth(0.075, 0.205, t) * (1 - smooth(0.225, 0.52, t));
      // An elongated core gives the flash a soft falloff without a blur
      // filter per particle, even on high pixel density displays.
      if (beam > 0 && horizon > 0) {
        c.save();
        c.translate(cx, cy);
        c.scale(radius, amplitude * 1.65);
        const light = c.createRadialGradient(0, 0, 0, 0, 0, 1);
        light.addColorStop(0, dark ? "#387cff9f" : "#79afff87");
        light.addColorStop(0.42, dark ? "#4841da4d" : "#89bcff30");
        light.addColorStop(1, "#84b6ff00");
        c.fillStyle = light;
        c.globalAlpha = beam;
        c.fillRect(-1, -1, 2, 2);
        if (flash > 0) {
          c.scale(0.6, 0.21);
          const pulse = c.createRadialGradient(0, 0, 0, 0, 0, 1);
          pulse.addColorStop(0, "#ffffff");
          pulse.addColorStop(0.32, dark ? "#70edffb0" : "#f9ffffbb");
          pulse.addColorStop(1, "#58bcff00");
          c.fillStyle = pulse;
          c.globalAlpha = flash;
          c.fillRect(-1, -1, 2, 2);
        }
        c.restore();
      }

      for (const point of points) {
        const arm = point.flight >= 0.43 && point.flight < 0.75;
        if (release === 1 && !arm) continue;
        const peel = smooth(point.lag, point.lag + 0.188, t);
        const p = point.phase;
        const direction = point.side;
        const depthFactor = 1 + 0.18 * point.fuzz;
        const distance = (p + leave * (0.27 + 0.15 * point.scatter)) * depthFactor;
        const angle = (p * 0.965 - t * 1.15) * tau + point.layer * 0.72 + 1.45 * point.fuzz;
        const z = Math.cos(angle);
        // Both arms meet at the central axis. The thin leading front
        // races ahead of the four denser strands while the core opens.
        const bend = Math.sin(Math.PI * p);
        const jet = point.streak ? flash : 0;
        const stream = distance + 0.068 * bend * z + point.fuzz * 0.07;
        const rise = (0.034 + bend) * Math.sin(angle) + point.scatter * (0.029 + 0.64 * leave);
        const dx = direction * radius * stream * (1 + 0.48 * jet);
        const dy = direction * amplitude * (rise + 0.55 * point.fuzz + jet * point.scatter);
        let px = cx + point.x * scale * (1 - peel) + dx * peel;
        let py = cy + point.y * scale * (1 - peel) + dy * peel;
        // Keep the heart of the wave in the cover. The other fragments
        // peel off in two twisting streams and a faster, wider spray.
        const fly = point.flight < 0.43 ? 0 : smooth(0.046 + point.lag * 0.54, 0.255 + point.lag * 0.45, t);
        if (fly > 0) {
          let endX: number, endY: number;
          if (arm) {
            const path = p * (0.95 + 0.28 * spread) + point.scatter * 0.03 + 0.17 * (t - 0.36);
            const twist = (path * 1.38 - t * 0.7 - drift * 0.52) * tau + point.layer * 0.75 + point.fuzz;
            const sweep = 1 - (1 - clamp(path * 1.42)) ** 5;
            const margin = 0.465 + 0.033 * Math.sin(twist) + 0.066 * point.fuzz;
            const rim = 0.496 - (gutter / width) * (0.54 + 0.43 * Math.sin(twist) + point.fuzz);
            const span = sweep * margin * (1 - release) + rim * release;
            endX = width * (0.5 + direction * span);
            endY = (cy + path * bottom) * (1 - release) + depth * (path - 0.215) * release;
          } else {
            endX = cx + direction * width * (p * 0.52 * reach + 0.22 * leave);
            endY = cy + bottom * ((0.46 + 0.68 * point.scatter) * reach + 0.25 * leave);
          }
          px += fly * (endX - px);
          py += fly * (endY - py);
        }
        if (px < 0 || px > width || py < 0 || py > depth) continue;
        const edge = smooth(0, 18, Math.min(py, depth - py));
        // Once scrolling settles, clear the chart entirely. Only the margins
        // retain a dim trace, and the next wheel stroke sets it moving again.
        const margin = 1 - smooth(gutter * 0.62, gutter, Math.min(px, width - px));
        const data = smooth(horizon - 24, horizon + 5, py);
        const ink = energy * (arm ? 0.37 : 0.55) * (1 - release);
        const peripheral = 0.45 + 0.55 * energy;
        const clarity = 1 - data + data * (ink + margin * (peripheral - ink));
        if (clarity < 0.008) continue;
        const w = point.weight * size * (1 + peel * (0.49 + 0.27 * z) + 0.36 * fly);
        const alpha = opacity * edge * point.alpha * clarity * (1 - 0.22 * leave) * (0.87 + 0.13 * z);
        c.globalAlpha = alpha;
        c.fillStyle = theme[point.shade];
        if (w > 2) {
          c.beginPath();
          c.arc(px, py, w / 2, 0, tau);
          c.fill();
        } else c.fillRect(px - w / 2, py - w / 2, w, w);
        if (peel > 0.05 && release < 1 && (point.streak || point.flight > 0.945)) {
          const length = (0.042 + 0.16 * p) * (0.16 + flash + leave * 0.55);
          const tail = length * (1 - fly * (arm ? 0.85 : 0.33)) * (1 - release) * (1 - data + data * energy);
          c.strokeStyle = theme[point.shade];
          c.globalAlpha = alpha * (0.24 + 0.29 * flash + 0.21 * fly);
          c.lineWidth = Math.max(0.55, w * (0.38 - data * 0.1));
          c.beginPath();
          c.moveTo(px, py);
          c.lineTo(px - (px - cx) * tail, py - (py - cy) * tail);
          c.stroke();
        }
        if (point.star && peel > 0.15) {
          c.globalAlpha = alpha * 0.78;
          c.fillRect(px - w * 2.2, py - 0.46, 4.4 * w, 0.92);
          c.fillRect(px - 0.46, py - w * 2.2, 0.92, w * 4.4);
        }
      }
    }
    function tick(time: number) {
      request = 0;
      const dt = Math.min(50, previous ? time - previous : 16);
      previous = time;
      // Rapid wheel inputs still pass through the separation and flash.
      const delta = target - progress;
      const limit = dt / (delta > 0 ? 1710 : 1030);
      progress += Math.sign(delta) * Math.min(limit, Math.abs(delta) * (1 - Math.exp(-dt / 95)));
      if (Math.abs(target - progress) < 0.0015) progress = target;
      energy = Math.min(energy + dt / 125, 1 - smooth(320, 1280, time - lastScroll));
      draw(progress, energy);
      if (progress !== target || (energy > 0 && progress > unfoldEnd)) request = requestAnimationFrame(tick);
      else previous = 0;
    }
    function position() {
      if (offset <= separation) return unfoldEnd * offset / separation;
      const travel = clamp((offset - separation) / (lead + hold - separation + height * 0.82));
      const burst = 0.048 * smooth(0.05, 0.22, travel) * (1 - smooth(0.23, 0.55, travel));
      return unfoldEnd + (1 - unfoldEnd) * (travel + burst);
    }
    function onScroll() {
      if (reduce.matches || document.hidden) return;
      offset = Math.max(0, window.scrollY);
      lastScroll = performance.now();
      target = position();
      if (!request) request = requestAnimationFrame(tick);
    }
    function measure() {
      const box = svg!.getBoundingClientRect();
      const frame = header!.getBoundingClientRect();
      width = Math.max(1, Math.min(document.documentElement.clientWidth, document.body.clientWidth));
      depth = Math.max(1, window.innerHeight);
      // Bound the fill cost on large and high-density displays.
      dpr = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(3_000_000 / (width * depth)));
      x = box.left + box.width / 2;
      height = frame.height;
      gutter = Math.max(13, (width - frame.width) / 2);
      // Account for both the viewBox fit and the responsive scale of the processor.
      scale = chip?.getScreenCTM()?.a ?? Math.min(box.width / 620, box.height / 344);
      offset = Math.max(0, window.scrollY);
      // Keep the origin in document coordinates even while the cover is pinned.
      const start = track!.getBoundingClientRect().top + offset;
      origin = start + frame.top - header!.parentElement!.getBoundingClientRect().top;
      canvas!.style.width = width + "px";
      center = box.top + box.height / 2 - frame.top;
      const stacked = window.matchMedia("(max-width: 720px)").matches;
      separation = stacked ? 68 : Math.round(Math.max(86, Math.min(116, height * 0.32)));
      hold = stacked ? 228 : Math.round(Math.max(290, Math.min(400, height * 1.1)));
      canvas!.style.height = depth + "px";
      theme =
        document.documentElement.dataset.theme === "dark" || svg!.closest('[data-theme="dark"]') ? night : daylight;
      if (reduce.matches || document.hidden) {
        cancelAnimationFrame(request);
        request = 0;
        previous = energy = progress = target = 0;
        clear();
        return;
      }
      track!.style.setProperty("--engine-stop", start - lead + "px");
      track!.style.setProperty("--engine-hold", hold + "px");
      track!.setAttribute("data-engine-motion", "");
      progress = target = position();
      draw(progress, energy);
    }
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(svg);
    resize?.observe(header);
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
      // If the reader pauses mid-burst, retire just the consumed sticky
      // distance so the pause button and every data row stay under the cursor.
      const pinned = track.isConnected ? header.getBoundingClientRect().top : 0;
      for (const name of ["width", "height"]) canvas.style.removeProperty(name);
      track.removeAttribute("data-engine-motion");
      track.style.removeProperty("--engine-stop");
      track.style.removeProperty("--engine-hold");
      if (track.isConnected) {
        const shift = header.getBoundingClientRect().top - pinned;
        if (shift < -0.5) window.scrollBy({ top: shift, behavior: "instant" });
      }
    };
  }, [cover, canvasRef, paused]);
}
