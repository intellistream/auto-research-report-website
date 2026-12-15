import { useId, useMemo, useRef, useState, useLayoutEffect, type CSSProperties } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  Box,
  Cable,
  Sparkles,
  Recycle,
  GitBranch,
  ChevronRight,
  ChevronLeft,
  ChevronsRight,
  X,
  CalendarDays,
  MoveUpRight,
  Info,
  List,
  ChevronDown,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  ArrowDown,
} from "lucide-react";
import OverviewFilters from "./OverviewFilters";
import ChapterIntro from "../pages/ChapterIntro";
import InferenceStageDemo from "../pages/InferenceStageDemo";
import { inferenceDemos, type DemoStage } from "../pages/inference-demo-data";
import "./panorama.css";
import CompleteInferenceFlow from "../pages/CompleteInferenceFlow";
import { PRList, labels, type Stage, type IndexedPR } from "../pages/InferenceMap";
import type { ChapterIntros } from "../pages/chapter-intros";
import { uniquePRs } from "../pages/ReportTrends";
import { prDirection } from "../pages/direction-distribution";
import { donutArc } from "../donut";

const steps = [
  { id: "startup", name: "模型准备", icon: Box, note: "加载权重，准备运行环境" },
  { id: "scheduling", name: "请求调度", num: "01", note: "接收请求，组成执行批次" },
  { id: "prefill", name: "输入处理", num: "02", term: "Prefill", note: "处理输入，建立 KV 缓存" },
  { id: "pd_transfer", name: "P/D 缓存交接", icon: Cable, branch: true, note: "分离部署下，向生成端传递 KV 缓存" },
  { id: "decode", name: "循环生成", num: "03", term: "Decode", note: "逐个生成 token，复用已有 KV 缓存" },
  { id: "speculative", name: "推测解码", icon: Sparkles, branch: true, note: "先生成草稿，再由主模型验证" },
  { id: "output_return", name: "输出返回", num: "04", note: "向客户端返回新生成的内容" },
  { id: "resource_reclaim", name: "资源回收", icon: Recycle, note: "释放引用，按策略保留缓存" },
] as const;
const actions: Record<DemoStage, string> = {
  startup: "加载权重并预热",
  scheduling: "按预算分配计算和缓存",
  prefill: "写入 KV，生成首个 token",
  pd_transfer: "跨实例传输 KV 缓存",
  decode: "复用 KV，逐个生成 token",
  speculative: "生成草稿，再批量验证",
  output_return: "边生成边返回文本",
  resource_reclaim: "释放占用，保留可复用缓存",
};
const ids: Stage[] = [...steps.map((s) => s.id), "classification_conflict", "unclassified"];
const pct = (x: number, y: number) => (y ? ((100 * x) / y).toFixed(1) + "%" : "—");
const share = (x: number, y: number) => (y ? x / y : 0);
const stamp = (d: string) => d.replaceAll("-", ".");
const when = (d?: string) => d?.slice(5).replace("-", "/") || "—";
const format = (n: number) => n.toLocaleString("en-US");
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
function Ring({
  summary,
  focus,
  onPick,
  onFocus,
  color,
}: {
  summary: ReturnType<typeof counts>;
  focus: Stage | null;
  onPick: (s: Stage) => void;
  onFocus: (s: Stage | null) => void;
  color: string;
}) {
  let start = 0;
  return (
    <svg
      viewBox="0 0 88 88"
      className="mx-ring"
      onMouseLeave={() => onFocus(null)}
      aria-label="按环节查看方向占比"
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
            <title>
              {labels[s]} · {n} PR · {pct(n, summary.total)}
            </title>
          </path>
        );
      })}
      <text x="44" y="47.5" textAnchor="middle" fill="currentColor" fontSize={focus ? 13 : 14} fontWeight="700">
        {focus ? pct(summary.n(focus), summary.total) : format(summary.total)}
      </text>
    </svg>
  );
}

export default function InferencePanorama({
  days,
  scopedDays,
  entries,
  observations,
  intros,
  papers,
}: {
  days: string[];
  scopedDays: string[];
  entries: IndexedPR[];
  observations: IndexedPR[];
  intros: ChapterIntros;
  papers: number;
}) {
  const [q, setQ] = useSearchParams(),
    panel = useId();
  const root = useRef<HTMLElement>(null),
    dialog = useRef<HTMLDialogElement>(null);
  const [columns, setColumns] = useState(14),
    [back, setBack] = useState(0);
  const [hover, setHover] = useState<Stage | null>(null),
    [hoverDay, setHoverDay] = useState("");
  const [reveal, setReveal] = useState<{
    section: "guide" | "evidence";
    stage: Stage | null;
    day?: string;
  } | null>(null);
  const source = q.get("source") || "",
    selected = (q.get("stage") || q.get("chartStage")) as Stage,
    stage = ids.includes(selected) ? selected : null;
  const day = scopedDays.find((d) => d === q.get("chartDay")),
    ratio = q.get("heat") === "share",
    compare = q.get("distribution") === "compare" && !source;
  const scope = JSON.stringify([source, q.get("from"), q.get("to"), stage, day]);
  const focus = hover || (hoverDay ? null : stage);
  const width = Math.min(scopedDays.length, columns),
    max = Math.max(0, scopedDays.length - width),
    skip = Math.min(back, max);
  const shown = scopedDays.slice(skip, skip + width).reverse();
  // A daily cell uses the classification on that day. The cumulative distribution
  // deduplicates across all selected issues and counts conflicting labels separately.
  const stats = useMemo(() => {
    const byDay = new Map<string, IndexedPR[]>();
    for (const e of observations) {
      if (!byDay.has(e.day)) byDay.set(e.day, []);
      byDay.get(e.day)!.push(e);
    }
    const daily = scopedDays.map((date) => {
      const items = uniquePRs(byDay.get(date) || []);
      return { date, items, ...counts(items) };
    });
    const total = counts(entries),
      up = counts(entries.filter((e) => !asc(e))),
      down = counts(entries.filter(asc));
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
  }, [entries, observations, ratio, scopedDays]);
  const { total, up, down } = stats;
  const coverage = steps.filter((s) => total.n(s.id) > 0).length;
  const visible = stats.daily.slice(skip, skip + width).reverse();
  const evidence = useMemo(() => {
    const base = day ? stats.daily.find((d) => d.date === day)?.items || [] : entries;
    return stage ? base.filter((e) => prDirection(e) === stage) : base;
  }, [stage, day, stats, entries]);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(([e]) => {
      const w = e.contentRect.width;
      setColumns(
        w >= 1080
          ? 14
          : w >= 945
            ? 12
            : w >= 830
              ? 10
              : w >= 725
                ? 8
                : w >= 630
                  ? 7
                  : w >= 505
                    ? 6
                    : w >= 410
                      ? 5
                      : w >= 322
                        ? 4
                        : 3,
      );
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  useLayoutEffect(() => {
    setBack(0);
  }, [scopedDays]);
  useLayoutEffect(() => {
    // Restore the visible window for links into an older cell, including after a resize.
    if (!day) return;
    const index = scopedDays.indexOf(day);
    setBack((prev) => (index >= prev && index < prev + columns ? prev : Math.floor(index / columns) * columns));
  }, [scopedDays, columns, day]);
  useLayoutEffect(() => {
    // The router may commit the search parameters after this component updates.
    // Wait for the new panel before measuring the scroll destination.
    if (!reveal || reveal.stage !== stage || reveal.day !== day) return;
    const list = root.current?.querySelector<HTMLDetailsElement>(".map-v2-evidence");
    const guide = root.current?.querySelector<HTMLElement>(".stage-guide");
    const showGuide = reveal.section === "guide" && guide;
    if (!showGuide && list) list.open = true;
    const target = showGuide || root.current?.querySelector<HTMLElement>(".guide-evidence") || list;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({
      block: "start",
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
    setReveal(null);
  }, [reveal, stage, day]);
  function edit(changes: Record<string, string>) {
    const next = new URLSearchParams(q);
    for (const [k, v] of Object.entries(changes)) v ? next.set(k, v) : next.delete(k);
    next.delete("panorama");
    setQ(next, { replace: true, preventScrollReset: true });
  }
  function pick(s: Stage | null, date = "", explain = false) {
    // Scrolling to evidence should not activate another row under a stationary pointer.
    setHover(null);
    setHoverDay("");
    edit({ stage: s || "", chartDay: date, chartStage: "" });
    setReveal(s || date ? { section: explain ? "guide" : "evidence", stage: s, day: date || undefined } : null);
  }
  function jump() {
    const target =
      root.current?.querySelector<HTMLElement>(
        '.mx-cell[aria-pressed="true"],.mx-volume button[aria-pressed="true"]',
      ) ??
      root.current?.querySelector<HTMLElement>(
        '.mx-node[aria-pressed="true"],.mx-exception[aria-pressed="true"]',
      ) ??
      root.current;
    target?.focus({ preventScroll: true });
    root.current?.scrollIntoView?.({ block: "start" });
  }
  function paging(n: number) {
    setBack(Math.max(0, Math.min(max, n)));
    setHoverDay("");
  }
  const read = stats.daily.find((d) => d.date === hoverDay);
  const active = focus && total.n(focus);
  const accent = source.endsWith("-ascend") ? "var(--color-ascend)" : "var(--color-vllm)";
  const spot = focus || (!compare && coverage ? stats.leader : null);
  const spotName = spot ? steps.find((s) => s.id === spot)?.name || labels[spot] : "暂无数据";
  const example = coverage ? stats.leader : "scheduling";
  const explain = (id: DemoStage) => pick(id, "", true);
  function openGuide() {
    if (root.current?.querySelector(".stage-guide")) setReveal({ section: "guide", stage, day });
    else explain(example);
  }
  const ringProps = { focus: spot, onPick: pick, onFocus: setHover };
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
    target?.focus();
  }
  return (
    <section
      id="lifecycle-explorer"
      ref={root}
      className="overview-lifecycle-anchor panorama mx"
      aria-labelledby={panel + "-title"}
      tabIndex={-1}
      style={{ "--n": Math.max(width, 1), "--tone": accent } as CSSProperties}
    >
      <header className="panorama-head">
        <div className="mx-title">
          <div className="mx-title-line">
            <h1 id={panel + "-title"}>推理优化全景</h1>
            <button type="button" onClick={openGuide} className="guide-shortcut">
              <BookOpen size={15} aria-hidden />
              流程详解
              <ArrowDown size={13} aria-hidden />
            </button>
          </div>
          {scopedDays.length > 0 && (
            <div className="mx-range">
              <CalendarDays size={14} />
              <span>
                {stamp(scopedDays.at(-1)!)} – {stamp(scopedDays[0])}
              </span>
              <i />
              {scopedDays.length} 期日报
              <i />
              <span title="同期日报论文专章，不限 PR 社区">{papers} 篇论文</span>
            </div>
          )}
        </div>
        <OverviewFilters days={days} />
      </header>
      {scopedDays.length === 0 ? (
        <p>此范围没有日报，请调整起止日期。</p>
      ) : (
        <>
          <div className="mx-table" onKeyDown={moveCell}>
            <div className="mx-grid mx-summary">
              <section className="mx-stat">
                <header>
                  <h3>累计去重 PR</h3>
                </header>
                <div className="mx-value">
                  <strong>{format(total.total)}</strong>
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
                  <h3>社区 PR 趋势</h3>
                  <div className="mx-period">
                    <button
                      className="mx-prev"
                      aria-label="更早日期"
                      disabled={skip === max}
                      onClick={() => paging(skip + width)}
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <span>
                      {when(shown[0])} – {when(shown.at(-1))}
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
                        aria-pressed={ratio === !!i}
                        onClick={() => edit({ heat: i ? "share" : "" })}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                </header>
                <div className="mx-days mx-volume" onMouseLeave={() => setHoverDay("")}>
                  {visible.map((d) => (
                    <button
                      key={d.date}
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
                      <i style={{ height: (100 * d.total) / trendPeak + "%" }} />
                    </button>
                  ))}
                </div>
              </section>
              <section className="mx-overall">
                <header>
                  <h3>累计方向占比</h3>
                  <button
                    className="mx-compare"
                    title="按两个社区各自的总数计算占比"
                    aria-pressed={compare}
                    onClick={() => edit({ distribution: compare ? "" : "compare", source: "" })}
                  >
                    <span>社区对比</span>
                    <i />
                  </button>
                </header>
                <div className="mx-rings">
                  {!compare ? (
                    <>
                      <Ring {...ringProps} color={accent} summary={total} />
                      <div className="mx-key">
                        <small>
                          {hover ? "当前环节" : stage ? "所选环节" : total.total ? "占比最高" : "当前范围"}
                        </small>
                        <strong>{spotName}</strong>
                        <span>{spot ? format(total.n(spot)) : 0} 条 PR</span>
                      </div>
                    </>
                  ) : (
                    [up, down].map((g, i) => (
                      <div className="mx-pair" key={i}>
                        <Ring {...ringProps} color={i ? "var(--color-ascend)" : "var(--color-vllm)"} summary={g} />
                        <span>{i ? "Ascend" : "vLLM"}</span>
                      </div>
                    ))
                  )}
                </div>
              </section>
            </div>
            <div className="mx-grid mx-axis">
              <div className="mx-tracktitle">
                <h3>
                  推理流程{" "}
                  <small className="mx-covered" title="当前范围有 PR 的推理环节">
                    {coverage}/{steps.length}
                  </small>
                </h3>
                <button
                  className="mx-link"
                  aria-haspopup="dialog"
                  aria-controls={panel + "-flow"}
                  aria-label="完整连线"
                  title="完整连线"
                  onClick={() => dialog.current?.showModal()}
                >
                  <GitBranch size={14} />
                  <span>完整连线</span>
                </button>
              </div>
              <div className="mx-days">
                {visible.map((d) => (
                  <time key={d.date} dateTime={d.date} className={pin === d.date ? "mx-pin" : ""}>
                    {when(d.date)}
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
              className="mx-rows"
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
                  Icon = "icon" in s ? s.icon : null;
                return (
                  <div
                    className={
                      "mx-grid mx-row" +
                      (stage === id ? " chosen" : "") +
                      (hover === id ? " hovering" : "") +
                      ("branch" in s ? " branch" : "")
                    }
                    key={id}
                    onMouseMove={() => setHover(id)}
                  >
                    <button
                      className="mx-node"
                      data-stage={id}
                      aria-controls={panel + "-details"}
                      onClick={() => explain(id)}
                      aria-pressed={stage === id}
                      title={s.note + " · 查看原理与演示"}
                    >
                      <span className="mx-track">
                        <span>{Icon ? <Icon size={15} /> : "num" in s && s.num}</span>
                      </span>
                      <span className="mx-stage-copy">
                        <span className="mx-stage-line">
                          <span className="mx-step-text">
                            {id === "pd_transfer" ? (
                              <>
                                P/D <span>缓存交接</span>
                              </>
                            ) : (
                              s.name
                            )}
                          </span>
                          {"term" in s && <small>{s.term}</small>}
                          {"branch" in s && <small>可选</small>}
                        </span>
                        <span className="mx-action-note">{actions[id]}</span>
                      </span>
                    </button>
                    <div className="mx-days" onMouseLeave={() => setHoverDay("")}>
                      {visible.map((d) => {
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
                              s.name +
                              " " +
                              count +
                              " PR" +
                              (ratio ? "，占比 " + pct(count, d.total) : "")
                            }
                            onMouseMove={() => setHoverDay(d.date)}
                            tabIndex={keyboardDay === d.date ? 0 : -1}
                            title={d.date + " · " + s.name + " · " + count + " PR · " + pct(count, d.total)}
                            className={
                              "mx-cell" +
                              (count === 0 ? " zero" : level > 0.73 ? " deep" : "") +
                              (pin === d.date ? " mx-pin" : "")
                            }
                            style={{ "--sh": (count ? 6 + Math.pow(level, 1.18) * 92 : 0) + "%" } as CSSProperties}
                            aria-pressed={day === d.date && stage === id}
                            onClick={() => pick(id, d.date)}
                          >
                            {!count ? (
                              "·"
                            ) : ratio ? (
                              <>
                                {(100 * value).toFixed(1)}
                                <small>%</small>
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
                        s.name +
                        "，累计 " +
                        n +
                        " PR，占比 " +
                        pct(n, total.total) +
                        (compare ? "，vLLM " + pct(u, up.total) + "，Ascend " + pct(v, down.total) : "")
                      }
                      className={"mx-dist" + (compare ? " mx-separate" : "")}
                      onClick={() => pick(id)}
                      aria-pressed={stage === id}
                      title={s.name + " · " + n + " PR · " + pct(n, total.total) + "，vLLM " + u + "，Ascend " + v}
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
          <div className="mx-foot mx-grid">
            <div className="mx-issues">
              {(["classification_conflict", "unclassified"] as const).map(
                (s) =>
                  total.n(s) > 0 && (
                    <button
                      key={s}
                      data-stage={s}
                      className="mx-exception"
                      aria-pressed={stage === s}
                      onClick={() => pick(s)}
                    >
                      <Info size={13} />
                      {labels[s]} <b>{total.n(s)} PR</b>
                    </button>
                  ),
              )}
            </div>
            <div className="mx-read">
              {read ? (
                <>
                  {when(read.date)} · {focus ? labels[focus] : "全部环节"}　{focus ? read.n(focus) : read.total} PR
                  {focus ? " · 当日占比 " + pct(read.n(focus), read.total) : ""}
                </>
              ) : focus ? (
                <>
                  {labels[focus]}　{active} PR · 累计占比 {pct(active || 0, total.total)}
                </>
              ) : (
                <>点环节看原理与演示，点热力格看当日 PR</>
              )}
            </div>
            <span className="mx-legend">
              低 <i />
              <i />
              <i />
              <i />
              <i /> 高
            </span>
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
                selection={stage}
                onSelect={(s) => {
                  dialog.current?.close();
                  pick(s, "", true);
                }}
              />
            </div>
          </dialog>
        </>
      )}
      {stage || day ? (
        <InferenceDetails
          panel={panel}
          entries={evidence}
          intros={intros}
          scope={scope}
          selection={stage}
          day={day}
          select={pick}
          onReturn={jump}
          explain={explain}
          onEvidence={() => setReveal({ section: "evidence", stage, day })}
        />
      ) : (
        <>
          <section id={panel + "-details"} className="mx-evidence" aria-label="关联 PR">
            <details key={scope} className="map-v2-evidence">
              <summary>
                <List size={17} />
                <span>查看全部 PR</span>
                <b>{format(entries.length)}</b>
                <ChevronDown size={15} />
              </summary>
              <PRList items={entries} />
            </details>
            <Link className="mx-modlink" to="/group-mods">
              组内 MOD 与社区对照 <MoveUpRight size={14} />
            </Link>
          </section>
          <StageGuide stage={example} onSelect={explain} onReturn={jump} />
        </>
      )}
    </section>
  );
}

function StageGuide({
  stage,
  onSelect,
  onReturn,
  onEvidence,
}: {
  stage: DemoStage;
  onSelect: (id: DemoStage) => void;
  onReturn: () => void;
  onEvidence?: () => void;
}) {
  const scenario = inferenceDemos[stage];
  const heading = useId();
  return (
    <section className="stage-guide" aria-labelledby={heading} tabIndex={-1}>
      <header className="guide-heading">
        <h3 id={heading}>
          <span>流程详解</span>
          <span className="guide-picker">
            {labels[stage]}
            <ChevronDown size={15} aria-hidden />
            <select
              aria-label="选择讲解环节"
              value={stage}
              onChange={(e) => onSelect(e.target.value as DemoStage)}
            >
              {steps.map((s) => (
                <option key={s.id} value={s.id}>
                  {labels[s.id]}
                </option>
              ))}
            </select>
          </span>
        </h3>
        <div className="guide-actions">
          {onEvidence && (
            <button type="button" onClick={onEvidence}>
              查看 PR <ArrowDown size={14} aria-hidden />
            </button>
          )}
          <button type="button" onClick={onReturn}>
            返回全景 <ArrowUp size={14} aria-hidden />
          </button>
        </div>
      </header>
      <p className="guide-purpose">{scenario.purpose}</p>
      <InferenceStageDemo key={stage} stage={stage} guided onSelect={onSelect} />
    </section>
  );
}

export function InferenceDetails({
  entries,
  intros = {},
  selection,
  select,
  scope,
  day,
  panel,
  onReturn,
  explain,
  onEvidence,
}: {
  entries: IndexedPR[];
  intros?: ChapterIntros;
  selection: Stage | null;
  select: (stage: Stage | null) => void;
  scope: string;
  day?: string;
  panel: string;
  onReturn: () => void;
  explain?: (id: DemoStage) => void;
  onEvidence?: () => void;
}) {
  const stage =
    selection && selection !== "classification_conflict" && selection !== "unclassified" ? selection : null;
  const chapter = stage && intros[stage];
  const focused = Boolean(selection || day);
  return (
    <section id={panel + "-details"} className="map-v2-workbench" aria-labelledby={panel + "-heading"}>
      {stage && (
        <StageGuide stage={stage} onSelect={explain ?? select} onReturn={onReturn} onEvidence={onEvidence} />
      )}
      <div className="guide-evidence" tabIndex={-1}>
        <header className="map-v2-workbench-heading">
          <div>
            <h4 id={panel + "-heading"}>{selection ? labels[selection] : "全部环节"} · PR 明细</h4>
            {selection && (
              <button className="panorama-action" type="button" onClick={() => select(null)}>
                <X size={14} aria-hidden />
                清除选择
              </button>
            )}
            {day && (
              <button
                type="button"
                className="panorama-date"
                aria-label="取消单日筛选"
                onClick={() => select(selection)}
              >
                {day} <X size={13} aria-hidden />
              </button>
            )}
          </div>
          <div>
            {day && (
              <Link className="panorama-action" to={"/reports/" + day}>
                阅读当日日报 <ArrowUpRight size={14} aria-hidden />
              </Link>
            )}
            <Link className="panorama-action" to={"/group-mods" + (stage ? "?stage=" + stage : "")}>
              {stage ? "查看本环节的组内 MOD 与社区对照" : "组内 MOD 与社区对照"}{" "}
              <ArrowUpRight size={14} aria-hidden />
            </Link>
            {focused && (
              <button type="button" className="map-v2-return" onClick={onReturn}>
                <ArrowUp size={14} aria-hidden />
                返回所选环节
              </button>
            )}
          </div>
        </header>
        {stage && (!day || chapter?.day === day) && (
          <div className="map-v2-report-context">
            <ChapterIntro chapter={chapter || undefined} omitIntroPrefix />
          </div>
        )}
        <details key={scope} className="map-v2-evidence" open={focused}>
          <summary>
            <List size={16} aria-hidden />
            查看 {entries.length} 条实际 PR <ChevronDown size={17} aria-hidden />
          </summary>
          <PRList
            items={entries}
            emptyMessage={day ? "当日所选范围没有收录 PR。" : "当前日期与来源范围内没有匹配的 PR。"}
          />
        </details>
      </div>
    </section>
  );
}
