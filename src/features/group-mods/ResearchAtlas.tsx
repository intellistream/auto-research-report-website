import { BackLink } from "../../shell/Controls";
import { ModFilters } from "./ModFilters";
import { navigationTerm } from "../../navigation-terms";
import { Link, useSearchParams } from "react-router-dom";
import { Fragment, Suspense, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Badge, ComparisonStatusBadge, Empty, External, PyramidKvMmluEvidence, ResearchByline } from "./ModElements";
import { ResearchDirections } from "./ResearchDirections";
import inferenceStageNames from "../../inference-stages.json";
import {
  comparisonLabels, comparisonTypes, countResearchComparisons, type ComparisonStatus,
  filterResearchMods, researchStage, researchHref, researchStatusLabels, researchTeamLabels,
} from "./research-directory";
import { useReaderIntent } from "../../pages/useReaderIntent";
import { lazyReader } from "../../pages/lazy-reader";
import { useReaderQuery } from "../reader/query";
import { matchTerms } from "../reader/command-terms";
import type { DirectoryMod } from "./research-projection";
import researchAtlas from "virtual:mod-catalog";
import loaders from "virtual:mod-loaders";
import previewTerms from "virtual:preview-terms";
import "./research-atlas.css";

// Fetch a single file of evidence in parallel with the shared detail view.
// The page shell and return link remain usable while the reader is loading.
const details = new Map([...loaders].map(([id, load]) => [id, lazyReader(async () => {
  const [{ default: View }, { default: detail }] = await Promise.all([import("./ResearchModDetails"), load()]);
  return { default: ({ entry }: { entry: DirectoryMod }) => <View entry={entry} detail={detail} /> };
})]));

export function preloadMod(id: string) {
  return details.get(id)?.preload();
}

const compact = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
const pageSize = 10;
const directory = researchAtlas.categories.flatMap(category =>
  researchAtlas.mods.filter(mod => mod.classification === category.id)
);
const mappedCount = directory.filter(mod => mod.stages.length > 0).length;

export default function ResearchAtlas() {
  const [query, setQuery] = useSearchParams();
  const communityView = query.get("view") === "research-community";
  const comparisonView = query.get("section") === "compare";
  const requestedId = query.get("researchMod");
  const selected = requestedId ? researchAtlas.mods.find(mod => mod.id === requestedId) : undefined;
  const Detail = selected && details.get(selected.id);
  const requestedStatus = query.get("comparison") ?? "";
  const status = requestedStatus === "supported" ? "direct"
    : requestedStatus === "rejected" ? "no"
    : Object.hasOwn(comparisonLabels, requestedStatus) ? requestedStatus as ComparisonStatus : null;
  const stage = researchStage(query);
  const scope = stage ? directory.filter(mod => mod.stages.includes(stage)) : directory;
  const teams = Object.entries(researchTeamLabels).map(([id, label]) => ({
    id, label, count: scope.filter(mod => mod.team === id).length
  }));
  const comparisonTotals = countResearchComparisons(scope);
  const search = !requestedId && query.get("search")?.trim();
  const [attempt, retry] = useState(0);
  const result = useReaderQuery(search && !previewTerms
    ? { kind: "command", query: search, category: "directory", limit: 1 } : undefined, attempt);
  const matches = !search ? undefined : previewTerms
    ? matchTerms(previewTerms, search, "directory") : result?.data?.matches;
  const pending = !!search && !matches && !result?.error;
  const matchingMods = filterResearchMods(directory, query, search ? new Set(matches) : undefined);
  const visible = status ? matchingMods.filter(mod => mod.comparison?.kind === status) : matchingMods;
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  const rawPage = Number(query.get("page"));
  const page = Number.isInteger(rawPage) ? Math.max(1, Math.min(pages, rawPage)) : 1;
  const start = (page - 1) * pageSize;
  const rows = compact ? visible.slice(start, start + pageSize) : visible;
  const previous = useRef({ requestedId, page: 1 });
  useEffect(() => {
    if (pending || result?.error) return;
    const last = previous.current;
    previous.current = { requestedId, page };
    if (!compact) return;
    if (requestedId && requestedId !== last.requestedId) {
      window.scrollTo({ top: 0, behavior: "instant" });
    } else if (!requestedId && (last.requestedId || last.page !== page)) {
      const item = last.requestedId && document.getElementById("entry-" + last.requestedId);
      if (item && item.parentElement instanceof HTMLDetailsElement) item.parentElement.open = true;
      const target = item || document.getElementById("mod-catalog");
      if (last.requestedId || !document.activeElement?.closest(".gm-filters")) {
        target?.focus({ preventScroll: true });
        target?.scrollIntoView?.({ block: "start", behavior: "instant" });
      }
    }
  }, [requestedId, page, pending, result?.error]);
  const availableStatuses = countResearchComparisons(matchingMods);
  const returnHref = researchHref(query, { researchMod: null, section: null, relation: null });
  const companionQuery = new URLSearchParams({ directory: returnHref.split("?")[1] ?? "" });
  function update(key: string, value: string) {
    const next = new URLSearchParams(query);
    if (compact) next.delete("page");
    if (value) next.set(key, value);
    else next.delete(key);
    setQuery(next, { replace: key === "search" });
  }

  return <div className="gm-page gm-atlas">
    <header className="gm-hero">
      <div>
        {requestedId && <BackLink className="gm-back" to={returnHref}>返回 MOD 目录与筛选</BackLink>}
        <h1>{selected?.displayName ?? (communityView ? "MOD 与社区对照" : "组内 MOD")}</h1>
        {selected && <p>{selected.subcategory}</p>}
        <div className="gm-hero-meta"><span>取材截至 {researchAtlas.asOf}</span><External href="https://vllm-hust.sage.org.ai/plugins.html">插件页</External></div>
      </div>
      {compact && !requestedId && <div className="directory-summary" data-selection-ignore="true">
        <div><strong>{directory.length}</strong><span>全部条目</span></div>
        <div><strong>{researchAtlas.categories.length}</strong><span>目录分类</span></div>
      </div>}
    </header>
    {!requestedId && <nav className="gm-nav" aria-label="组内 MOD 导航">
      <Link aria-current={!communityView ? "page" : undefined} to={stage ? researchHref(new URLSearchParams(returnHref.split("?")[1]), { view: "research" }) : "/group-mods"}>研究概览</Link>
      <Link aria-current={communityView ? "page" : undefined} to={researchHref(new URLSearchParams(returnHref.split("?")[1]), {view:"research-community"})}>MOD 与社区对照</Link>
      <Link to={"/group-mods/questions?" + companionQuery}>后续研究问题</Link>
      <Link to={"/group-mods/sources?" + companionQuery}>来源与口径</Link>
    </nav>}
    {requestedId ? <>
      {selected && Detail ? <>
        {selected.id === "pyramidkv-ascend-migration" && <PyramidKvMmluEvidence />}
        <nav className="gm-tabs" aria-label="MOD 详情">
          <Link aria-current={!comparisonView ? "page" : undefined} to={researchHref(query, { section: null, relation: null })}>研究说明</Link>
          <Link aria-current={comparisonView ? "page" : undefined} to={researchHref(query, { section: "compare" })}>社区对照</Link>
        </nav>
        <Suspense fallback={<p role="status">正在载入材料…</p>}><Detail entry={selected} /></Suspense>
      </> : <Empty>未找到该研究组件。</Empty>}
    </> : <>
      {stage && <section className="gm-stage-scope" data-selection-ignore="true" aria-label="当前推理环节">
        <label>推理环节
          <select className="site-field" value={stage} onChange={e => update("stage", e.target.value)}>
            {Object.entries(inferenceStageNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <div>
          <strong>{scope.length ? inferenceStageNames[stage] + " · 已关联 " + scope.length + " 项" : "本环节暂无已标注的关联"}</strong>
          <p>目录共 {directory.length} 项，已有 {mappedCount} 项标注推理环节。未标注的条目仍可在完整目录查看。</p>
        </div>
        <button type="button" onClick={() => setQuery(communityView ? { view: "research-community" } : {})}>查看全部 MOD</button>
      </section>}
      {communityView && scope.length > 0 && <section className="gm-panel">
        <h2>社区对照</h2>
        <p className="gm-muted">{stage ? "本环节 " : ""}{scope.length} 项已复核 · 原文核查日期 {researchAtlas.comparisonReviewedOn}</p>
        <div className="gm-atlas-comparison-counts" role="group" aria-label="按社区对照判定筛选">
          {comparisonTypes.map(kind => <button key={kind} type="button" aria-pressed={status === kind}
            onClick={() => update("comparison", status === kind ? "" : kind)}>
            {comparisonLabels[kind]} <strong>{comparisonTotals[kind]}</strong> 项
          </button>)}
        </div>
      </section>}
      {scope.length > 0 && <>
      <ModFilters searchKey="search" reset={new URLSearchParams(communityView ? { view: "research-community" } : {})}
        context={stage ? ["stage", inferenceStageNames[stage]] : undefined}
        primary={{ key: "category", label: "研究方向", all: "全部方向",
          options: researchAtlas.categories.map(c => [c.id, navigationTerm(c.name)]) }}
        extra={[
          { key: "team", label: "团队归属", all: "全部团队", options: teams.map(t => [t.id, t.label + "（" + t.count + "）"]) },
          { key: "registryStatus", label: "登记状态", all: "全部状态", options: Object.entries(researchStatusLabels) },
          { key: "comparison", label: "对照状态", all: "全部判定（" + matchingMods.length + "）", value: status ?? "",
            options: comparisonTypes.map(kind => [kind, comparisonLabels[kind] + "（" + availableStatuses[kind] + "）"]) },
        ]} />
      {result?.error
        ? <div role="alert">{result.error} <button type="button" onClick={() => retry(n => n + 1)}>重试</button></div>
        : pending ? <p className="gm-result" role="status">正在检索…</p> : <>
      <p id="mod-results" tabIndex={-1} className="gm-result" role="status">{stage && inferenceStageNames[stage] + " · "}{compact && visible.length ? <>第 {start + 1}–{start + rows.length} 项 · 共 {visible.length} 项{visible.length < directory.length && "匹配"}</> : <>{visible.length} / {directory.length} 项 MOD 与支撑组件</>}</p>
      {visible.length ? <div className={compact ? "gm-directory" : "gm-grid"}>{rows.map(mod => <ResearchCard key={mod.id} mod={mod}
          showComparison={communityView} href={researchHref(query, { researchMod: mod.id })} compareHref={researchHref(query, { researchMod: mod.id, section: "compare" })} />)}</div>
        : <Empty>当前条件没有匹配的 MOD，可以调整或重置筛选。</Empty>}
      {compact && pages > 1 && <CatalogPages page={page} pages={pages} query={query} />}
      </>}
      {!stage && <ResearchDirections count={visible.length} showComparisons={communityView} selected={query.get("category")} onSelect={id => {
        update("category", id);
        requestAnimationFrame(() => {
          const results = document.getElementById("mod-results");
          results?.focus({ preventScroll: true });
          results?.scrollIntoView?.({ block: "center" });
        });
      }} />}
      </>}
    </>}
  </div>;
}

function CatalogPages({ page, pages, query }: { page: number; pages: number; query: URLSearchParams }) {
  const href = (n: number) => researchHref(query, { page: n === 1 ? null : String(n) });
  return <nav className="gm-pages" aria-label="目录分页">
    {page > 1 && <Link to={href(page - 1)} aria-label="上一页"><ChevronLeft size={16} /></Link>}
    {Array.from({ length: pages }, (_, index) => {
      const n = index + 1;
      const distant = Math.abs(n - page) > 1 && n !== pages && n !== 1;
      return <Fragment key={n}>
        {distant && Math.abs(n - page) === 2 && <span className="gm-gap" aria-hidden>…</span>}
        <Link className={distant ? "gm-distant" : undefined} to={href(n)}
          aria-current={n === page ? "page" : undefined} aria-label={"第 " + n + " 页"}>{n}</Link>
      </Fragment>;
    })}
    {page < pages && <Link to={href(page + 1)} aria-label="下一页"><ChevronRight size={16} /></Link>}
  </nav>;
}

function ResearchCard({ mod, href, compareHref, showComparison }: {
  mod: DirectoryMod; href: string; compareHref: string; showComparison: boolean;
}) {
  const { summary, topics, comparison } = mod;
  const comparisonTitle = comparison?.title;
  const intent = useReaderIntent(() => { void preloadMod(mod.id); });
  const content = <>
    {topics.length > 0 && <p className="gm-card-meta gm-atlas-topics">
      <strong>关联专题</strong>{topics.map(topic => <Link className="gm-badge" key={topic.id} to={topic.href}>{compact ? navigationTerm(topic.name) : topic.name}</Link>)}
    </p>}
    <div className="gm-card-summary">
      {!compact && <p><strong>背景与问题</strong>　{summary.problem}</p>}
      <p><strong>核心思想</strong>　{summary.idea}</p>
      <p><strong>效果</strong>　<strong className="gm-atlas-result">{summary.result}</strong>　{summary.interpretation}</p>
      <p className="gm-card-meta">{summary.conditions}</p>
    </div>
    <ResearchByline mod={mod} />
    {showComparison && comparisonTitle && <p className="gm-card-meta"><Link to={compareHref} {...intent}>{comparisonTitle}</Link></p>}
    <div className="gm-card-bottom"><Link to={href} {...intent}>查看完整说明与依据</Link>
      <Link to={compareHref} {...intent}>社区对照</Link><ComparisonStatusBadge comparison={comparison} />
    </div>
  </>;
  const status = <Badge tone={mod.registryStatus === "implemented" || mod.registryStatus === "supported" ? "" : "warn"}>{researchStatusLabels[mod.registryStatus]}</Badge>;
  if (compact) return <article aria-label={mod.displayName}>
    <details>
      <summary id={"entry-" + mod.id}>
        <span className="gm-brief"><strong>{mod.displayName}</strong><span>{summary.problem}</span></span>
        <span className="gm-kind">{navigationTerm(mod.classification)}</span>
        {showComparison ? <ComparisonStatusBadge comparison={comparison} /> : status}
        <ChevronDown aria-hidden size={17} />
      </summary>
      <div className="gm-expanded">
        {showComparison && status}
        {content}
      </div>
    </details>
  </article>;
  return <article className="gm-card" aria-label={mod.displayName}>
    <div className="gm-card-top"><Badge>{mod.classification}</Badge>{status}</div>
    <h3><Link to={href} {...intent}>{mod.displayName}</Link></h3>
    {content}
  </article>;
}
