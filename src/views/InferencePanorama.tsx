import type { Summary } from "../features/reader/snapshot";
import { useEffect, useId, useMemo, useRef, useState, useLayoutEffect, type ReactNode, type CSSProperties } from "react";
import { Link, useLocation, useNavigationType, useSearchParams } from "react-router-dom";
import {
  Box,
  ListOrdered,
  TextCursorInput,
  Cable,
  Repeat2,
  Sparkles,
  Send,
  Recycle,
  GitBranch,
  ChevronRight,
  ChevronLeft,
  ChevronsRight,
  X,
  CalendarDays,
  ArrowDown,
  ArrowUpRight,
  Info,
  List,
  BookOpen,
  type LucideIcon,
} from "lucide-react";
import { useReaderIntent, warmLinkedReport } from "../pages/useReaderIntent";
import OverviewFilters from "./OverviewFilters";
import InferenceEngine from "./InferenceEngine";

import type { DemoStage } from "../pages/inference-demo-data";
import { InferenceDetails, type DetailView } from "./InferenceDetails";
export { InferenceDetails } from "./InferenceDetails";
import "./panorama.css";
import CompleteInferenceFlow from "../pages/CompleteInferenceFlow";
import { labels, type Stage, type IndexedPR } from "../pages/InferenceMap";
import type { ChapterIntros } from "../pages/chapter-intros";
import { uniquePRs } from "../pages/ReportTrends";
import { donutArc } from "../donut";
import { prDirection } from "../pages/direction-distribution";

// Preserve the reading position per history entry, without storing the query or report.
const homePositions = new Map<string, number>();
function useHomePosition(root: React.RefObject<HTMLElement | null>, detail: boolean, unavailable: boolean) {
  const { key } = useLocation();
  const navigation = useNavigationType();
  const first = useRef(true);
  useLayoutEffect(() => {
    if (unavailable) return;
    const board = root.current?.querySelector<HTMLElement>(".analysis-landing");
    const entering = first.current;
    first.current = false;
    if (!board || typeof window === "undefined" || !board.scrollIntoView) return;
    if (entering) {
      const y = navigation === "POP" ? homePositions.get(key) : undefined;
      if (y !== undefined) window.scrollTo({ top: y, behavior: "instant" });
      else if (detail) board.scrollIntoView({ block: "start", behavior: "instant" });
      else if (navigation === "POP") window.scrollTo({ top: 0, behavior: "instant" });
    }
    // A lazy route can start scrolling while the previous UI is still mounted.
    const address = window.location.href;
    const remember = () => {
      if (window.location.href === address) homePositions.set(key, window.scrollY);
    };
    if (homePositions.size >= 40) homePositions.delete(homePositions.keys().next().value!);
    remember();
    window.addEventListener("scroll", remember, { passive: true });
    return () => window.removeEventListener("scroll", remember);
  }, [key, navigation, root, detail, unavailable]);
}

function useDaysPerPage() {
  const [width, setWidth] = useState(14);
  useEffect(() => {
    const media = window.matchMedia?.("(max-width: 760px)");
    if (!media) return;
    const resize = () => setWidth(media.matches ? 7 : 14);
    resize();
    media.addEventListener?.("change", resize);
    return () => media.removeEventListener?.("change", resize);
  }, []);
  return width;
}
const steps: { id: DemoStage; icon: LucideIcon; branch?: boolean }[] = [
  { id: "startup", icon: Box },
  { id: "scheduling", icon: ListOrdered },
  { id: "prefill", icon: TextCursorInput },
  { id: "pd_transfer", icon: Cable, branch: true },
  { id: "decode", icon: Repeat2 },
  { id: "speculative", icon: Sparkles, branch: true },
  { id: "output_return", icon: Send },
  { id: "resource_reclaim", icon: Recycle },
];
// Keep one accessible name and collapse only the long qualifiers in tight columns.
function StageName({ id }: { id: Stage }) {
  const full = labels[id];
  const extra = id === "resource_reclaim" ? "与缓存保留" : id === "pd_transfer" ? "缓存" : "";
  if (!extra || !full.includes(extra)) return full;
  const [before, after] = full.split(extra);
  return <>{before}<span className="mx-qualifier">{extra}</span>{after}</>;
}

const summaryTitles = { stat: "累计去重 PR", trend: "社区 PR 趋势", overall: "累计方向占比" };
const ids: Stage[] = [...steps.map((s) => s.id), "classification_conflict", "unclassified"];
const pct = (x: number, y: number) => (y ? ((100 * x) / y).toFixed(1) + "%" : "—");
const share = (x: number, y: number) => (y ? x / y : 0);
const stamp = (d: string) => d.replaceAll("-", ".");
const when = (d?: string) => d?.slice(5).replace("-", "/") || "—";
const format = (n: number) => n.toLocaleString("en-US");

// Animate a visual copy only. The selected total stays available to readers,
// text selection and the page archive even during rapid filter changes.
function TotalPRs({ count }: { count: number }) {
  const value = useRef<HTMLElement>(null);
  const previous = useRef(0);
  useEffect(() => {
    const el = value.current;
    const start = previous.current;
    previous.current = count;
    if (!el || count === start || !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) return;
    const duration = start ? 350 : 650;
    const begin = performance.now();
    let id: number;
    function frame(now: number) {
      if (!el) return;
      const t = Math.max(0, (now - begin) / duration);
      if (t >= 1) {
        delete el.dataset.frame;
        return;
      }
      el.dataset.frame = format(Math.round(count + (start - count) * (1 - t) ** 3));
      id = requestAnimationFrame(frame);
    }
    frame(begin);
    return () => {
      cancelAnimationFrame(id);
      delete el.dataset.frame;
    };
  }, [count]);
  return <strong ref={value}>{format(count)}</strong>;
}
function counts(data: IndexedPR[]) {
  const total = data.length,
    values = new Map<Stage, number>();
  for (const item of data) {
    const key = prDirection(item);
    values.set(key, (values.get(key) || 0) + 1);
  }
  return { total, n: (id: Stage) => values.get(id) || 0 };
}
const asc = (e: IndexedPR) => e.workId.split("#")[0].endsWith("-ascend");

// Keep the outgoing card only while its grid row collapses. The chart and
// directory are independent siblings and stay mounted throughout.
function DetailSlot({ id, children }: { id: string; children: ReactNode }) {
  const slot = useRef<HTMLDivElement>(null);
  const [last, setLast] = useState(children);
  useLayoutEffect(() => {
    if (children) {
      setLast(children);
      return;
    }
    const transitions = slot.current?.getAnimations?.() ?? [];
    if (!transitions.length) {
      setLast(null);
      return;
    }
    let cancelled = false;
    Promise.allSettled(transitions.map((transition) => transition.finished)).then(() => {
      if (!cancelled) setLast(null);
    });
    return () => {
      cancelled = true;
    };
  }, [children]);
  return (
    <div id={id} className="mx-detail-slot" ref={slot} inert={!children} data-open={!!children}>
      <div className="mx-detail-clip">{children || last}</div>
    </div>
  );
}

function Ring({
  name,
  summary,
  focus,
  onPick,
  onFocus,
  color,
}: {
  name: string;
  summary: ReturnType<typeof counts>;
  focus: Stage | null;
  onPick: (s: Stage) => void;
  onFocus: (s: Stage | null) => void;
  color: string;
}) {
  let start = 0;
  const caption = name + " · " + (focus ? labels[focus] + " " + pct(summary.n(focus), summary.total) : format(summary.total) + " PR");
  return (
    <div className="mx-dial">
      <svg
        viewBox="0 0 88 88"
        className="mx-ring"
        onMouseLeave={() => onFocus(null)}
        role="img"
        aria-label={caption}
      >
        <circle cx="44" cy="44" r="36" fill="none" stroke="var(--bg-subtle)" strokeWidth="9" />
        {ids.map((s, i) => {
          const n = summary.n(s),
            v = share(n, summary.total) * 100;
          if (!n) return null;
          const pos = start;
          start += v;
          const gap = Math.min(0.7, v * 0.17);
          return (
            <path
              key={s}
              d={donutArc(44, 44, 36, pos + gap / 2, v - gap)}
              fill="none"
              stroke={color}
              strokeWidth={focus === s ? 12 : 9}
              opacity={focus === s ? 1 : [0.26, 0.39, 0.21, 0.32, 0.44, 0.33, 0.2, 0.3, 0.38, 0.2][i]}
              onMouseMove={() => onFocus(s)}
              data-stage={s}
              onClick={() => onPick(s)}
            >
              <title>{`${name} · ${labels[s]} · ${n} PR · ${pct(n, summary.total)}`}</title>
            </path>
          );
        })}
        {focus && <text x="44" y="37" fill={color} textAnchor="middle" fontSize={Math.min(9, 52 / labels[focus].length)}>{labels[focus]}</text>}
        <text className="mx-share" x="44" y={focus ? 55 : 49} textAnchor="middle" fill={color} fontSize={focus && pct(summary.n(focus), summary.total).length > 5 ? 14 : 16} fontWeight="700">
          {focus ? pct(summary.n(focus), summary.total) : format(summary.total)}
        </text>
      </svg>
      {focus && <button type="button" className="mx-ring-center"
        aria-label={caption + "，查看该环节 PR"} title={caption + " · 查看 PR"}
        onClick={() => onPick(focus)} />}
    </div>
  );
}

function comparisonGap(up: ReturnType<typeof counts>, down: ReturnType<typeof counts>, stage: Stage) {
  if (!up.total || !down.total) return "单侧暂无数据";
  const delta = 100 * (up.n(stage) / up.total - down.n(stage) / down.total);
  if (Math.abs(delta) < 0.05) return "两社区占比持平";
  return (delta > 0 ? "vLLM" : "Ascend") + " 高 " + Math.abs(delta).toFixed(1) + " 个百分点";
}

export default function InferencePanorama({
  days,
  scopedDays,
  summary,
  entries,
  observations,
  intros,
  papers,
  loading,
  unavailable,
  children,
}: {
  days: string[];
  scopedDays: string[];
  summary?: Summary;
  entries: IndexedPR[];
  observations: IndexedPR[];
  intros: ChapterIntros;
  papers: number;
  loading?: boolean;
  unavailable?: ReactNode;
  children?: ReactNode;
}) {
  const latestIntent = useReaderIntent(warmLinkedReport);
  const [q, setQ] = useSearchParams(),
    panel = useId();
  const root = useRef<HTMLElement>(null),
    dialog = useRef<HTMLDialogElement>(null);
  const [back, setBack] = useState(0);
  const [hover, setHover] = useState<Stage | null>(null),
    [hoverDay, setHoverDay] = useState("");
  const lastTrigger = useRef<HTMLElement | null>(null);
  const source = q.get("source") || "",
    selected = (q.get("stage") || q.get("chartStage")) as Stage,
    stage = ids.includes(selected) ? selected : null;
  const day = scopedDays.find((d) => d === q.get("chartDay")),
    ratio = q.get("heat") === "share",
    compare = q.get("distribution") === "compare" && !source;
  const scope = JSON.stringify([source, q.get("from"), q.get("to"), stage, day]);
  // The selected stage/day is shareable. Opening the reader never changes the page scroll position.
  const open = !!(stage || day || q.get("detail") === "pr");
  useHomePosition(root, open || (!!loading && q.has("chartDay")), !!unavailable);
  function explore() {
    const board = root.current?.querySelector<HTMLElement>(".analysis-landing");
    board?.focus({ preventScroll: true });
    board?.scrollIntoView({ block: "start", behavior: "instant" });
  }
  const view: DetailView =
    stage &&
    stage !== "unclassified" &&
    stage !== "classification_conflict" &&
    (q.get("detail") === "guide" || (!day && q.get("detail") !== "pr"))
      ? "guide"
      : "pr";
  const scene = scopedDays.length ? steps.find(s => s.id === stage) : undefined;
  const focus = stage || hover;
  const daysPerPage = useDaysPerPage();
  const width = Math.min(scopedDays.length, daysPerPage),
    max = Math.max(0, scopedDays.length - width),
    skip = Math.min(back, max);
  const shown = scopedDays.slice(skip, skip + width).reverse();
  // A daily cell uses the classification on that day. The cumulative distribution
  // deduplicates across all selected issues and counts conflicting labels separately.
  const stats = useMemo(() => {
    // A raw index is only present in development previews of unpublished data.
    const { daily, total, up, down } = summary ?? {
      daily: scopedDays.map(date => ({
        date, ...counts(uniquePRs(observations.filter(e => e.day === date))),
      })),
      total: counts(entries),
      up: counts(entries.filter(e => !asc(e))),
      down: counts(entries.filter(asc)),
    };
    const leader = steps.reduce<DemoStage>(
      (best, s) => (total.n(s.id) > total.n(best) ? s.id : best),
      steps[0].id,
    );
    const high = Math.max(1, ...steps.map(({ id }) => total.n(id)));
    const maxCell = Math.max(
      0.001,
      ...daily.flatMap((d) => steps.map(({ id }) => (ratio ? share(d.n(id), d.total) : d.n(id)))),
    );
    const maxShare = Math.max(0.001, ...[up, down].flatMap((g) => ids.map((id) => share(g.n(id), g.total))));
    return { daily, total, up, down, leader, high, maxCell, maxShare };
  }, [entries, observations, ratio, scopedDays, summary]);
  const { total, up, down } = stats;
  const coverage = steps.filter((s) => total.n(s.id) > 0).length;
  const visible = stats.daily.slice(skip, skip + width).reverse();
  const evidence = useMemo(() => {
    const base = day ? uniquePRs(observations.filter(e => e.day === day)) : entries;
    return stage ? base.filter((e) => prDirection(e) === stage) : base;
  }, [stage, day, observations, entries]);
  const active = (day && stats.daily.find(d => d.date === day)) || total;
  const evidenceCount = stage ? active.n(stage) : active.total;
  useLayoutEffect(() => {
    setBack(0);
  }, [scopedDays]);
  useLayoutEffect(() => {
    // An older daily deep link may need another page. Opening a stage never changes the page.
    if (!day) return;
    const index = scopedDays.indexOf(day);
    setBack((prev) =>
      index >= prev && index < prev + daysPerPage
        ? prev
        : Math.min(max, Math.floor(index / daysPerPage) * daysPerPage),
    );
  }, [scopedDays, max, day, daysPerPage]);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (!open && wasOpen.current) {
      const origin = lastTrigger.current;
      const fallback = root.current?.querySelector<HTMLElement>(".mx-guide");
      (origin?.isConnected ? origin : fallback)?.focus({ preventScroll: true });
      lastTrigger.current = null;
    }
    wasOpen.current = open;
  }, [open]);
  function edit(changes: Record<string, string>) {
    const next = new URLSearchParams(q);
    for (const [k, v] of Object.entries(changes)) v ? next.set(k, v) : next.delete(k);
    next.delete("panorama");
    setQ(next, { replace: true, preventScrollReset: true });
  }
  function show(s: Stage | null, date = "", next: DetailView = "pr") {
    setHover(null);
    setHoverDay("");
    // Keep the PR view if changing the period removes a selected day.
    const detail = next === "pr" ? "pr" : date ? "guide" : "";
    edit({ stage: s || "", chartDay: date, chartStage: "", detail });
  }
  function close() {
    setHover(null);
    setHoverDay("");
    edit({ stage: "", chartDay: "", chartStage: "", detail: "" });
  }
  function pick(s: Stage | null, date = "", next: DetailView = "pr") {
    if (open && stage === s && (day || "") === date && view === next) close();
    else show(s, date, next);
  }
  function rememberTrigger(e: import("react").MouseEvent<HTMLElement>) {
    const target = (e.target as Element).closest<HTMLElement>(
      "button[data-stage],.mx-cell,.mx-volume button,.mx-dist,.mx-guide,.mx-all,.mx-ring-center,.mx-ring path",
    );
    if (target)
      lastTrigger.current =
        target instanceof HTMLButtonElement
          ? target
          : (root.current?.querySelector<HTMLElement>('.mx-node[data-stage="' + target.dataset.stage + '"]') ??
            null);
  }
  function paging(n: number) {
    setBack(Math.max(0, Math.min(max, n)));
    setHoverDay("");
  }
  const accent = !source ? "var(--color-total)" : source.endsWith("-ascend") ? "var(--color-ascend)" : "var(--color-vllm)";
  const spot = focus || (coverage ? stats.leader : null);
  const ringProps = { focus: spot, onPick: pick, onFocus: setHover };
  const example = steps.find(({ id }) => id === stage)?.id ?? (coverage ? stats.leader : "scheduling");
  const explain = (id: DemoStage) => (stage === id ? close() : show(id, "", "guide"));
  const dayTotal = day ? stats.daily.find(d => d.date === day)?.total : undefined;
  function readSelection() {
    const reader = document.getElementById(panel + "-details")?.querySelector<HTMLElement>(".mx-inspector");
    reader?.focus({ preventScroll: true });
    reader?.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
  }
  const trendPeak = Math.max(1, ...visible.map((d) => d.total));
  const pin = hoverDay || (!hover ? day : null);
  const keyboardDay = day && shown.includes(day) ? day : shown.at(-1);
  function moveCell(event: import("react").KeyboardEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const cell = event.target;
    const group = cell.closest(".mx-days");
    if (!group || !root.current) return;
    const rows = Array.from(root.current.querySelectorAll<HTMLElement>(".mx-volume,.mx-row .mx-days"));
    let row = rows.indexOf(group as HTMLElement);
    let col = Array.from(group.children).indexOf(cell);
    switch (event.key) {
      case "ArrowRight":
        col++;
        break;
      case "ArrowLeft":
        col--;
        break;
      case "ArrowUp":
        row--;
        break;
      case "ArrowDown":
        row++;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = rows[row]?.querySelectorAll("button")[col];
    target?.focus({ preventScroll: true });
  }
  return (
    <section
      id="lifecycle-explorer"
      ref={root}
      className="overview-lifecycle-anchor panorama mx"
      aria-labelledby={unavailable ? undefined : panel + "-title"}
      tabIndex={-1}
      style={{ "--n": Math.max(width, 1), "--tone": accent } as CSSProperties}
    >
      {unavailable ?? <>
      <div className="engine-runway">
        <header className="engine-head">
          <div className="engine-story">
            <h1 id={panel + "-title"}>推理优化全景</h1>
            <p>vLLM 与 vLLM Ascend{days[0] && <> · {stamp(days[0])}</>}</p>
            <Link {...latestIntent} className="engine-explore" to="/reports/latest">阅读最新一期 →</Link>
            <button type="button" className="engine-map-link" onClick={explore}>优化图 <ArrowDown size={16} aria-hidden /></button>
          </div>
          <InferenceEngine />
          <div className="engine-caption">
            {scopedDays.length > 0 && (
              <div className="mx-range">
                <CalendarDays size={14} />
                <span>
                  统计期 {stamp(scopedDays.at(-1)!)} – {stamp(scopedDays[0])}
                </span>
                <i />
                {scopedDays.length} 期日报
                <i />
                <span title="同期日报论文专章，不限 PR 社区">{papers} 篇论文</span>
              </div>
            )}
          </div>
        </header>
      </div>
      <div className="analysis-landing" tabIndex={-1} role="region" aria-label="数据与分析">
        <OverviewFilters days={days} waiting={loading && !days.length} />
      </div>
      </>}
      {loading ? (
        <div className="mx-main mx-pending" data-selection-ignore="true" role="status" aria-label="正在加载优化图" aria-busy="true">
          <div className="mx-table" aria-hidden="true">
            <div className="mx-grid mx-summary">
              {Object.entries(summaryTitles).map(([key, title]) => (
                <section key={key} className={`mx-${key}`}>
                  <header><h2>{title}</h2></header>
                  <div className="mx-loading-chart" />
                </section>
              ))}
            </div>
          </div>
        </div>
      ) : scopedDays.length === 0 ? (
        <>
          {!unavailable && <p>此范围没有日报，请调整起止日期。</p>}
          {children}
        </>
      ) : (
        <div className="mx-layout">
          {!unavailable && <>
          <div className="mx-main" onClickCapture={rememberTrigger}>
            <div className="mx-table" onKeyDown={moveCell}>
              <div className="mx-grid mx-summary">
                <section className="mx-stat">
                  <header>
                    <h2>{summaryTitles.stat}</h2>
                  </header>
                  <div className="mx-value">
                    <TotalPRs count={total.total} />
                    <div className="mx-repos">
                      <span>
                        <i className="up" />
                        vLLM <b>{format(up.total)}</b>
                      </span>
                      <span>
                        <i className="asc" />
                        Ascend <b>{format(down.total)}</b>
                      </span>
                    </div>
                  </div>
                </section>
                <section className="mx-trend">
                  <header>
                    <h2>{summaryTitles.trend}</h2>
                    <div className="mx-period" role="group" aria-label="图表日期窗口">
                      <button
                        className="mx-prev"
                        aria-label="更早日期"
                        disabled={skip === max}
                        onClick={() => paging(skip + width)}
                      >
                        <ChevronLeft size={16} />
                      </button>
                      <span>
                        图示 {when(shown[0])} – {when(shown.at(-1))}
                      </span>
                      <button
                        className="mx-next"
                        aria-label="更近日期"
                        disabled={!skip}
                        onClick={() => paging(skip - width)}
                      >
                        <ChevronRight size={16} />
                      </button>
                      {skip > 0 && (
                        <button aria-label="最新日期" title="回到最新日期" onClick={() => paging(0)}>
                          <ChevronsRight size={15} />
                        </button>
                      )}
                    </div>
                    <div className="mx-mode" role="group" aria-label="热力图指标">
                      {["数量", "占比"].map((name, i) => (
                        <button
                          key={name}
                          aria-label={name}
                          aria-pressed={ratio === !!i}
                          onClick={() => edit({ heat: i ? "share" : "" })}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                  </header>
                  <div className="mx-days mx-volume" onMouseLeave={() => setHoverDay("")}>
                    {visible.map((d, column) => (
                      <button
                        key={d.date}
                        style={{ "--column": column } as CSSProperties}
                        aria-controls={panel + "-details"}
                        tabIndex={keyboardDay === d.date ? 0 : -1}
                        title={d.date + " · " + d.total + " PR"}
                        aria-label={d.date + " 合计 " + d.total + " PR"}
                        onMouseMove={() => setHoverDay(d.date)}
                        aria-pressed={day === d.date && !stage}
                        className={pin === d.date ? "mx-pin" : ""}
                        onClick={() => pick(null, d.date)}
                      >
                        <b>{d.total}</b>
                        <i style={{ height: `calc((100% - 22px) * ${d.total / trendPeak})` }} />
                      </button>
                    ))}
                  </div>
                </section>
                <section className="mx-overall">
                  <header>
                    <h2>{summaryTitles.overall}</h2>
                    <button
                      className="mx-compare"
                      aria-label="社区对比"
                      title="社区对比 · 按两个社区各自的总数计算占比"
                      aria-pressed={compare}
                      onClick={() => edit({ distribution: compare ? "" : "compare", source: "" })}
                    >
                      <span><span className="mx-compare-prefix">社区</span>对比</span>
                      <i />
                    </button>
                  </header>
                  <span className="mx-ring-description">
                    {spot && <>{stage ? "已选环节" : hover ? "当前环节" : "占比最高"}{labels[spot]}{format(total.n(spot))} 条 PR</>}
                    {compare && spot && "，" + comparisonGap(up, down, spot)}
                  </span>
                  <div className="mx-rings" data-selection-ignore="true">
                    {compare ? (
                      <div className="mx-comparison">
                        <Ring {...ringProps} name="vLLM" color="var(--color-vllm)" summary={up} />
                        <Ring {...ringProps} name="vLLM Ascend" color="var(--color-ascend)" summary={down} />
                      </div>
                    ) : (
                      <Ring {...ringProps} name={source ? source.endsWith("-ascend") ? "vLLM Ascend" : "vLLM" : "全部来源"} color={accent} summary={total} />
                    )}
                  </div>
                </section>
              </div>
              <div className="mx-readout" data-active={open} data-selection-ignore="true">
                <span role="status" aria-live="polite">
                  {open ? <>
                    <strong>{stage ? <StageName id={stage} /> : "全部环节"}</strong>
                    {day && <time dateTime={day}>{when(day)}</time>}
                    <span>{format(evidenceCount)} PR</span>
                    {stage && <span>{pct(evidenceCount, dayTotal ?? total.total)}</span>}
                  </> : <>{when(shown[0])} – {when(shown.at(-1))} · {shown.length} 期</>}
                </span>
                {open ? <button type="button" aria-controls={panel + "-details"} onClick={readSelection}>
                  {view === "guide" ? "查看详解" : "查看 PR"} <ArrowDown size={14} aria-hidden />
                </button> : <span>单位 {ratio ? "%" : "PR"}</span>}
              </div>
              <div className="mx-grid mx-axis">
                <div className="mx-tracktitle">
                  <h2>推理流程</h2>
                  <button
                    className="mx-link"
                    aria-haspopup="dialog"
                    aria-controls={panel + "-flow"}
                    aria-label="完整连线"
                    title="完整连线"
                    onClick={() => dialog.current?.showModal()}
                  >
                    <GitBranch size={14} />
                    <span>流程图</span>
                  </button>
                </div>
                <div className="mx-days">
                  {visible.map((d) => (
                    <time key={d.date} title={d.date} dateTime={d.date} className={pin === d.date ? "mx-pin" : ""}>
                      <span>{when(d.date).slice(0, 3)}</span>
                      {when(d.date).slice(3)}
                    </time>
                  ))}
                </div>
                <div className={"mx-labels" + (compare ? " mx-comp-title" : "")}>
                  {!compare ? (
                    <>
                      <span>社区构成</span>
                      <span>PR 数</span>
                      <span>占比</span>
                    </>
                  ) : (
                    <>
                      <span>
                        <i className="up" />
                        vLLM
                      </span>
                      <span>
                        <i className="asc" />
                        Ascend
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div
                className="mx-rows" data-selected={scene?.id}
                onMouseLeave={() => {
                  setHover(null);
                  setHoverDay("");
                }}
              >
                {steps.map((s) => {
                  const id = s.id,
                    n = total.n(id),
                    u = up.n(id),
                    v = down.n(id),
                    Icon = s.icon;
                  return (
                    <div
                      className={
                        "mx-grid mx-row" +
                        (stage === id ? " chosen" : "") +
                        (hover === id ? " hovering" : "") +
                        (s.branch ? " branch" : "") +
                        (spot === id ? " ring-focus" : "")
                      }
                      key={id}
                      onMouseMove={() => setHover(id)}
                    >
                      <button
                        className="mx-node"
                        aria-label={labels[id]}
                        data-stage={id}
                        aria-controls={panel + "-details"}
                        onClick={() => explain(id)}
                        aria-expanded={stage === id}
                        title={labels[id] + (stage === id ? " · 收起详情" : " · 流程详解")}
                      >
                        <span className="mx-track" aria-hidden>
                          <Icon size={16} strokeWidth={1.7} />
                        </span>
                        <span title={labels[id]}><StageName id={id} /></span>
                        <ChevronRight className="mx-arrow" size={14} aria-hidden />
                      </button>
                      <div className="mx-days" onMouseLeave={() => setHoverDay("")}>
                        {visible.map((d, column) => {
                          const count = d.n(id),
                            value = ratio ? share(count, d.total) : count,
                            level = value / stats.maxCell;
                          return (
                            <button
                              key={d.date}
                              aria-controls={panel + "-details"}
                              aria-label={
                                d.date +
                                " " +
                                labels[id] +
                                " " +
                                count +
                                " PR" +
                                (ratio ? "，占比 " + pct(count, d.total) : "")
                              }
                              onMouseMove={() => setHoverDay(d.date)}
                              tabIndex={keyboardDay === d.date ? 0 : -1}
                              title={d.date + " · " + labels[id] + " · " + count + " PR · " + pct(count, d.total)}
                              className={
                                "mx-cell" +
                                (count === 0 ? " zero" : level > 0.73 ? " deep" : "") +
                                (ratio && count > 0 && value < 0.1 ? " minor" : "") +
                                (pin === d.date ? " mx-pin" : "")
                              }
                              style={
                                {
                                  "--column": column,
                                  "--sh": (count ? 6 + Math.pow(level, 1.18) * 92 : 0) + "%",
                                } as CSSProperties
                              }
                              aria-pressed={day === d.date && stage === id}
                              onClick={() => pick(id, d.date)}
                            >
                              {!count ? (
                                "·"
                              ) : ratio ? (
                                <>
                                  <span className="mx-exact">
                                    {(100 * value).toFixed(1)}
                                    <small>%</small>
                                  </span>
                                  <span className="mx-rounded">
                                    {Math.round(value * 100)}
                                    <small>%</small>
                                  </span>
                                </>
                              ) : (
                                count
                              )}
                            </button>
                          );
                        })}
                      </div>
                      <button
                        aria-controls={panel + "-details"}
                        aria-label={
                          labels[id] +
                          "，累计 " +
                          n +
                          " PR，占比 " +
                          pct(n, total.total) +
                          (compare ? "，vLLM " + pct(u, up.total) + "，Ascend " + pct(v, down.total) + "，" + comparisonGap(up, down, id) : "")
                        }
                        className={"mx-dist" + (compare ? " mx-separate" : "")}
                        onClick={() => pick(id)}
                        aria-pressed={stage === id && !day && view === "pr"}
                        title={
                          labels[id] + " · " + n + " PR · " + pct(n, total.total) + "，vLLM " + u + "，Ascend " + v + (compare ? "，" + comparisonGap(up, down, id) : "")
                        }
                      >
                        {!compare ? (
                          <>
                            <span className="mx-bar">
                              <i className="up" style={{ width: (100 * u) / stats.high + "%" }} />
                              <i className="asc" style={{ width: (100 * v) / stats.high + "%" }} />
                            </span>
                            <span className="mx-n">{n}</span>
                            <b>{pct(n, total.total)}</b>
                          </>
                        ) : (
                          [up, down].map((g, j) => (
                            <span className="mx-group" key={j}>
                              <span className="mx-bar">
                                <i
                                  className={j ? "asc" : "up"}
                                  style={{ width: (100 * share(g.n(id), g.total)) / stats.maxShare + "%" }}
                                />
                              </span>
                              <b>{pct(g.n(id), g.total)}</b>
                            </span>
                          ))
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
          <dialog
            id={panel + "-flow"}
            aria-label="完整推理流程"
            ref={dialog}
            className="mx-dialog"
            onClick={(e) => {
              if (e.target === dialog.current) dialog.current.close();
            }}
          >
            <div>
              <header>
                <b>完整推理流程</b>
                <button aria-label="关闭" onClick={() => dialog.current?.close()}>
                  <X size={18} />
                </button>
              </header>
              <CompleteInferenceFlow
                embedded
                entries={entries}
                summary={summary}
                selection={stage}
                onSelect={(s) => {
                  dialog.current?.close();
                  lastTrigger.current = root.current?.querySelector<HTMLElement>(".mx-link") ?? null;
                  show(s, "", "guide");
                }}
              />
            </div>
          </dialog>
          </>}
          <div className="mx-reading-area">
            {!unavailable && <>
            <div className="mx-foot" onClickCapture={rememberTrigger}>
              <div className="mx-actions">
                <button
                  type="button"
                  className="mx-guide"
                  aria-controls={panel + "-details"}
                  aria-expanded={view === "guide"}
                  onClick={() => pick(example, stage === example ? day : "", "guide")}
                >
                  <BookOpen size={15} aria-hidden />
                  {view === "guide" ? "收起详解" : "流程详解"}
                </button>
                <button
                  type="button"
                  className="mx-all"
                  aria-controls={panel + "-details"}
                  aria-pressed={open && !stage && !day}
                  onClick={() => pick(null)}
                >
                  <List size={16} aria-hidden />
                  全部 PR <b>{format(total.total)}</b>
                </button>
                <Link className="mx-modlink" to="/group-mods">
                  组内 MOD <ArrowUpRight size={14} aria-hidden />
                </Link>
              </div>
              {(["classification_conflict", "unclassified"] as const).map(
                (s) =>
                  total.n(s) > 0 && (
                    <button
                      type="button"
                      key={s}
                      data-stage={s}
                      className="mx-exception"
                      aria-controls={panel + "-details"}
                      aria-pressed={stage === s}
                      onClick={() => pick(s)}
                    >
                      <Info size={13} aria-hidden />
                      {labels[s]} {total.n(s)}
                    </button>
                  ),
              )}
              <span className="mx-legend">
                低 <i />
                <i />
                <i />
                <i />
                <i /> 高
              </span>
            </div>
            <DetailSlot id={panel + "-details"}>
              {open && (
                <InferenceDetails
                  panel={panel}
                  entries={evidence}
                  count={evidenceCount}
                  filter={summary ? { source, day, stage: stage ?? undefined, start: q.get("from") || "", end: q.get("to") || "" } : undefined}
                  intros={intros}
                  scope={scope}
                  selection={stage}
                  day={day}
                  select={(s) => show(s, "", "pr")}
                  onReturn={close}
                  view={view}
                  changeView={(next) => show(stage, day, next)}
                  explain={(id) => show(id, "", "guide")}
                />
              )}
            </DetailSlot>
            </>}
            {children}
          </div>
        </div>
      )}
    </section>
  );
}
