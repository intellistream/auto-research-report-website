import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, ArrowUpRight, ChartNoAxesCombined, ChartPie, ChevronDown, List, PlayCircle, Workflow, X } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import InferenceMap, { labels, PRList, type IndexedPR, type Stage } from "../pages/InferenceMap";
import ReportTrends, { uniquePRs } from "../pages/ReportTrends";
import DirectionDistribution from "../pages/DirectionDistribution";
import { prDirection } from "../pages/direction-distribution";
import ChapterIntro from "../pages/ChapterIntro";
import type { ChapterIntros } from "../pages/chapter-intros";
import InferenceStageDemo from "../pages/InferenceStageDemo";
import OverviewFilters from "./OverviewFilters";
import "./panorama.css";

const views = [
  { key: "flow", label: "推理流程", Icon: Workflow },
  { key: "trends", label: "社区 PR 趋势", Icon: ChartNoAxesCombined },
  { key: "distribution", label: "累计方向占比", Icon: ChartPie },
] as const;
type View = typeof views[number]["key"];

function currentView(query: URLSearchParams): View {
  const explicit = views.find(view => query.get("panorama") === view.key);
  // Also support bookmarked chart links created before the tabs existed.
  return explicit?.key ?? (query.has("distribution") ? "distribution"
    : query.has("chartDay") || query.has("heat") ? "trends" : "flow");
}

export default function InferencePanorama({ days, scopedDays, entries, observations, intros }: {
  days: string[]; scopedDays: string[]; entries: IndexedPR[]; observations: IndexedPR[]; intros: ChapterIntros;
}) {
  const [query, setQuery] = useSearchParams();
  const [fullFlow, setFullFlow] = useState(false);
  const panel = useId();
  const root = useRef<HTMLElement>(null);
  const [reveal, setReveal] = useState(false);
  const view = currentView(query);
  const key = query.get("stage") || query.get("chartStage");
  const stage = key && Object.hasOwn(labels, key) ? key as Stage : null;
  const day = scopedDays.find(item => item === query.get("chartDay"));
  const scope = JSON.stringify([query.get("source"), query.get("from"), query.get("to"), day, stage]);
  // A PR may be classified differently across reports. A daily cell uses that
  // report's original classification, while the other views deduplicate across days.
  const evidence = useMemo(() => {
    const items = day ? uniquePRs(observations.filter(entry => entry.day === day)) : entries;
    return stage ? items.filter(item => prDirection(item) === stage) : items;
  }, [entries, observations, stage, day]);

  function switchView(value: View) {
    const next = new URLSearchParams(query);
    next.set("panorama", value);
    setQuery(next, { replace: true, preventScrollReset: true });
  }

  function onArrow(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const size = views.length;
    const dest = { ArrowRight: (index + 1) % size, ArrowLeft: (index + size - 1) % size,
      Home: 0, End: size - 1 }[event.key];
    if (dest === undefined) return;
    event.preventDefault();
    switchView(views[dest].key);
    document.getElementById(panel + "-" + views[dest].key)?.focus({ preventScroll: true });
  }

  function choose(value: Stage | null, selectedDay?: string) {
    const next = new URLSearchParams(query);
    if (value) next.set("stage", value);
    else next.delete("stage");
    next.delete("chartStage");
    if (selectedDay) next.set("chartDay", selectedDay);
    else next.delete("chartDay");
    if (view !== "flow") next.set("panorama", view);
    setQuery(next, { replace: true, preventScrollReset: true });
    setReveal(Boolean(value || selectedDay));
  }

  useLayoutEffect(() => {
    if (!reveal) return;
    const list = root.current?.querySelector<HTMLDetailsElement>(".map-v2-evidence");
    if (list) list.open = true;
    root.current?.querySelector(".map-v2-workbench-heading")?.scrollIntoView?.({ block: "nearest" });
    setReveal(false);
  }, [reveal, scope]);

  function returnToView() {
    const selected = root.current?.querySelector<HTMLElement>(
      '.panorama-view :is([data-stage],.distribution-direction,.report-trends-grid button)[aria-pressed="true"]',
    );
    const target = selected ?? document.getElementById(panel + "-" + view);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  return (
    <section id="lifecycle-explorer" ref={root} aria-labelledby={panel + "-title"}
      className="overview-lifecycle-anchor panorama">
      <header className="panorama-head">
        <h2 id={panel + "-title"}>推理优化全景</h2>
        <OverviewFilters days={days} />
      </header>
      <div className="panorama-switch">
        <div role="tablist" aria-label="推理优化视图" className="panorama-tabs">
          {views.map(({ key, label, Icon }, index) => (
            <button type="button" key={key} id={panel + "-" + key} role="tab"
              aria-controls={panel + "-view"} aria-selected={view === key} tabIndex={view === key ? 0 : -1}
              onClick={() => switchView(key)} onKeyDown={event => onArrow(event, index)}>
              <Icon size={17} aria-hidden />{label}
            </button>
          ))}
        </div>
        <span className="panorama-scope" role="status">{scopedDays.length} 期日报 · {entries.length} 项去重 PR</span>
      </div>
      <div id={panel + "-view"} role="tabpanel" className="panorama-view" aria-labelledby={panel + "-" + view}>
        {view === "flow" && <InferenceMap entries={entries} selection={stage} select={choose}
          panel={panel} fullFlow={fullFlow} setFullFlow={setFullFlow} />}
        {view === "trends" && <ReportTrends days={scopedDays} observations={observations}
          selectedStage={stage} selectedDay={day} select={choose} detailsId={panel + "-details"} />}
        {view === "distribution" && <DirectionDistribution entries={entries}
          shared={{ stage, select: choose, detailsId: panel + "-details" }} />}
      </div>
      <InferenceDetails panel={panel} scope={scope} entries={evidence} intros={intros}
        selection={stage} day={day} select={choose} onReturn={returnToView} />
    </section>
  );
}

export function InferenceDetails({ entries, intros = {}, selection, select, scope, day, panel, onReturn }: {
  entries: IndexedPR[]; intros?: ChapterIntros; selection: Stage | null; select: (stage: Stage | null) => void;
  scope: string; day?: string; panel: string; onReturn: () => void;
}) {
  const stage = selection && selection !== "classification_conflict" && selection !== "unclassified" ? selection : null;
  const chapter = stage && intros[stage];
  const focused = Boolean(selection || day);
  return (
    <section id={panel + "-details"} className="map-v2-workbench" aria-labelledby={panel + "-heading"}>
      <header className="map-v2-workbench-heading">
        <div>
          <h3 id={panel + "-heading"}>{selection ? labels[selection] : "全部环节"}</h3>
          {selection && <button className="panorama-action" type="button" onClick={() => select(null)}>
            <X size={14} aria-hidden />清除选择
          </button>}
          {day && <button type="button" className="panorama-date" aria-label="取消单日筛选" onClick={() => select(selection)}>
            {day} <X size={13} aria-hidden />
          </button>}
        </div>
        <div>
          {day && <Link className="panorama-action" to={"/reports/" + day}>阅读当日日报 <ArrowUpRight size={14} aria-hidden /></Link>}
          <Link className="panorama-action" to={"/group-mods" + (stage ? "?stage=" + stage : "")}>
            {stage ? "查看本环节的组内 MOD 与社区对照" : "组内 MOD 与社区对照"} <ArrowUpRight size={14} aria-hidden />
          </Link>
          {focused && <button type="button" className="map-v2-return" onClick={onReturn}>
            <ArrowUp size={14} aria-hidden />返回所选环节
          </button>}
        </div>
      </header>
      {stage && <>
        {(!day || chapter?.day === day) && <div className="map-v2-report-context">
          <ChapterIntro chapter={chapter || undefined} omitIntroPrefix />
        </div>}
        <details className="panorama-demo">
          <summary><PlayCircle size={16} aria-hidden />流程示意 · 演示{labels[stage]}原理<ChevronDown size={16} aria-hidden /></summary>
          <InferenceStageDemo key={stage} stage={stage} onSelect={select} />
        </details>
      </>}
      <details key={scope} className="map-v2-evidence" open={focused}>
        <summary><List size={16} aria-hidden />查看 {entries.length} 条实际 PR <ChevronDown size={17} aria-hidden /></summary>
        <PRList items={entries} emptyMessage={day ? "当日所选范围没有收录 PR。" : "当前日期与来源范围内没有匹配的 PR。"} />
      </details>
    </section>
  );
}
