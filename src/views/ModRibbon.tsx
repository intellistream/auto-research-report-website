import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigationType } from "react-router-dom";
import { ArrowUpRight, ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import mods from "virtual:home-mods";
import { ModSymbols, type ModSymbol } from "./TopicArt";
import "./mod-ribbon.css";

type Tile = typeof mods[number];
const featured = new Map<string, ModSymbol>([
  ["bidkv", "cache"], ["traceloom", "profiler"], ["pegaflow-vllm-connectors", "transfer"],
  ["latchmoe", "experts"], ["betterscale", "parallel"], ["superload", "reload"],
  ["prefix-router-migration", "routing"], ["vllm-hust-opset", "chip"], ["dla", "scheduling"],
  ["stateaxis-automatic-prefix-cache", "memory"],
]);
const byCategory: Record<string, ModSymbol> = {
  "分布式推理与并行执行": "parallel", "可扩展系统架构": "transfer", "算子与运行时优化": "chip",
  "请求路由与调度": "scheduling", "性能分析与评测": "profiler", "KV 缓存与推理状态管理": "memory",
  "服务编排与资源管理": "routing",
};
const tiles = [
  ...Array.from(featured.keys()).flatMap(id => mods.filter(m => m.id === id)),
  ...mods.filter(m => !featured.has(m.id)),
];
// Only repeat enough to fill the right edge across the seam.
const row = [...tiles, ...tiles.slice(0, 12)];

const TileLink = memo(function TileLink({ mod, index, prefix, current }: {
  mod: Tile; index: number; prefix: string; current: boolean;
}) {
  const icon = featured.get(mod.id) ?? byCategory[mod.classification] ?? "cache";
  const parts = mod.displayName.match(/^([A-Za-z][\w-]{2,}(?: Router)?)(?: |(?=（))(.+)$/);
  const title = parts?.[1] ?? mod.displayName;
  const detail = parts?.[2] ?? mod.classification;
  return (
    <Link className="mod-tile" to={"/group-mods?researchMod=" + encodeURIComponent(mod.id)}
      aria-label={mod.displayName} aria-hidden={index >= tiles.length || undefined} tabIndex={current ? 0 : -1}
      data-compact={title.length >= 9 && !/^[a-z]/i.test(title)} data-art={icon}>
      <svg className="mod-emblem" viewBox="0 0 100 82" aria-hidden="true">
        <use href={"#" + prefix + "-" + icon} />
      </svg>
      <strong>{title}</strong>
      <span>{detail}</span>
      <ArrowUpRight className="mod-open" size={15} aria-hidden />
    </Link>
  );
});

function usePlayback() {
  const [paused, setPaused] = useState(() => typeof window !== "undefined" &&
    !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const change = () => setPaused(!!media?.matches);
    media?.addEventListener?.("change", change);
    return () => media?.removeEventListener?.("change", change);
  }, []);
  return [paused, setPaused] as const;
}

// Keep the last plugin in view on Back, including after a breakpoint change.
let lastVisit: { key: string; offset: number; paused: boolean } | undefined;
export default memo(function ModRibbon() {
  const { key } = useLocation();
  const navigation = useNavigationType();
  const prefix = "mod" + useId().replace(/[^a-z0-9]/gi, "");
  const rail = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = usePlayback();
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const [current, setCurrent] = useState(0);
  const running = !paused && !hover && !focused;
  useLayoutEffect(() => {
    const el = rail.current;
    if (el && navigation === "POP" && lastVisit?.key === key && tiles.length) {
      el.scrollLeft = lastVisit.offset * (el.children[tiles.length] as HTMLElement).offsetLeft;
      if (lastVisit.paused) setPaused(true);
    }
  }, [navigation, key, setPaused]);

  useEffect(() => {
    const el = rail.current;
    if (!el || !running || tiles.length < 2) return;
    const seam = el.children[tiles.length] as HTMLElement;
    let frame = 0, last = 0, fraction = 0;
    const tick = (now: number) => {
      // Use real scroll positions so wheel, touch and focus use the same viewport.
      if (last) fraction += Math.min(64, now - last) * 0.025;
      last = now;
      if (fraction >= 1 && seam.offsetLeft > el.clientWidth) {
        const x = el.scrollLeft + Math.floor(fraction);
        el.scrollLeft = x % seam.offsetLeft;
        fraction %= 1;
      }
      frame = requestAnimationFrame(tick);
    };
    const stop = () => { cancelAnimationFrame(frame); last = 0; };
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      stop();
      if (entry.isIntersecting) frame = requestAnimationFrame(tick);
    });
    observer.observe(el);
    return () => { observer.disconnect(); stop(); };
  }, [running]);

  if (!tiles.length) return null;
  const label = paused ? "播放插件滚动" : "暂停插件滚动";
  function step(delta: number, keyboard = false) {
    const el = rail.current!;
    const i = (current + delta + tiles.length) % tiles.length;
    const target = el.children[i] as HTMLElement;
    setCurrent(i);
    if (keyboard) {
      target.focus({ preventScroll: true });
      el.scrollLeft = target.offsetLeft - (el.clientWidth - target.offsetWidth) / 2;
    } else {
      setPaused(true);
      el.scrollTo({ left: target.offsetLeft, behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        || Math.abs(i - current) > 1 ? "instant" : "smooth" });
    }
  }
  return (
    <div className="mod-ribbon" role="group" aria-label="组内插件">
      <ModSymbols id={prefix} />
      <div ref={rail} className="mod-scroll" aria-live="off"
        onClickCapture={e => {
          const el = e.currentTarget;
          const cycle = (el.children[tiles.length] as HTMLElement).offsetLeft;
          if (cycle) lastVisit = { key, offset: (el.scrollLeft % cycle) / cycle, paused };
        }}
        onPointerEnter={e => { if (e.pointerType === "mouse") setHover(true); }}
        onPointerLeave={() => setHover(false)}
        onTouchMove={() => setPaused(true)}
        onWheel={e => { if (e.deltaX) setPaused(true); }}
        onFocus={e => {
          setFocused(true);
          const index = Array.prototype.indexOf.call(e.currentTarget.children, e.target);
          if (index >= 0) setCurrent(index % tiles.length);
        }}
        onBlur={() => setFocused(false)}
        onScroll={e => {
          const el = e.currentTarget;
          if (focused || tiles.length < 2) return;
          const stride = (el.children[tiles.length] as HTMLElement).offsetLeft / tiles.length;
          if (stride) setCurrent(Math.round(el.scrollLeft / stride) % tiles.length);
        }}
        onKeyDown={e => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          step(e.key === "ArrowLeft" ? -1 : 1, true);
        }}>
        {row.map((mod, i) => <TileLink key={i} mod={mod} prefix={prefix} index={i} current={current === i} />)}
      </div>
      <div className="mod-playback">
        <span>组内插件 <b>{tiles.length}</b></span>
        <i aria-hidden="true" />
        <button type="button" aria-label="上一个插件" onClick={() => step(-1)}><ChevronLeft size={17} /></button>
        <button type="button" aria-label={label} title={label} onClick={() => setPaused(p => !p)}>
          {paused ? <Play size={14} /> : <Pause size={14} />}
        </button>
        <button type="button" aria-label="下一个插件" onClick={() => step(1)}><ChevronRight size={17} /></button>
      </div>
    </div>
  );
});
