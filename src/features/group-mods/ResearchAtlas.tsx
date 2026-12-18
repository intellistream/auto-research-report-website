import { navigationTerm } from "../../navigation-terms";
import { Link, useSearchParams } from "react-router-dom";
import { Fragment, useEffect, useRef } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { Badge, Empty, External, PyramidKvMmluEvidence } from "./components";
import { ResearchDirections } from "./ResearchDirections";
import { matchesSwarmEvolve, SwarmEvolveCard } from "./SwarmEvolveProfile";
import { swarmEvolve } from "./swarmevolve";
import { inferenceStageNames } from "./stages";
import { mappedStages, researchStage, filterResearchMods, researchAtlas, researchHref, researchStatusLabels, researchTeamLabels } from "./research-atlas";
import { comparisonLabels, comparisonReviewedOn, comparisonSearchText, comparisonTypes, countResearchComparisons, researchComparisons } from "./research-comparisons";
import type { ComparisonStatus, ResearchComparison } from "./research-comparisons";
import { ComparisonStatusBadge, ResearchComparisonDetail } from "./ResearchComparisonDetail";
import { researchTopicLinks } from "./research-topics";
import "./research-atlas.css";
import type { ResearchMod } from "./research-atlas";

const compact = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
const pageSize = 10;
const directory = researchAtlas.categories.flatMap(category =>
  researchAtlas.mods.filter(mod => mod.classification === category.id)
);
const hasSubmission = !researchAtlas.mods.some(mod => mod.id === swarmEvolve.componentId);
const mappedCount = directory.filter(mod => mappedStages(mod.id).length > 0).length;

export default function ResearchAtlas() {
  const [query, setQuery] = useSearchParams();
  const communityView = query.get("view") === "research-community";
  const comparisonView = query.get("section") === "compare";
  const requestedId = query.get("researchMod");
  const selected = requestedId ? researchAtlas.mods.find(mod => mod.id === requestedId) : undefined;
  const requestedStatus = query.get("comparison") ?? "";
  const status = requestedStatus === "supported" ? "direct"
    : requestedStatus === "rejected" ? "no"
    : Object.hasOwn(comparisonLabels, requestedStatus) ? requestedStatus as ComparisonStatus : null;
  const stage = researchStage(query);
  const scope = stage ? directory.filter(mod => mappedStages(mod.id).includes(stage)) : directory;
  const teams = Object.entries(researchTeamLabels).map(([id, label]) => ({
    id, label, count: scope.filter(mod => mod.team === id).length
  }));
  const comparisonTotals = countResearchComparisons(scope.map(mod => mod.id));
  const matchingMods = filterResearchMods({ ...researchAtlas, mods: directory }, query, comparisonSearchText);
  const visible = status ? matchingMods.filter(mod => researchComparisons.get(mod.id)?.kind === status) : matchingMods;
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  const rawPage = Number(query.get("page"));
  const page = Number.isInteger(rawPage) ? Math.max(1, Math.min(pages, rawPage)) : 1;
  const start = (page - 1) * pageSize;
  const rows = compact ? visible.slice(start, start + pageSize) : visible;
  const previous = useRef({ requestedId, page: 1 });
  useEffect(() => {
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
  }, [requestedId, page]);
  const showSubmission = hasSubmission && (!compact || page === 1) && matchesSwarmEvolve(query);
  const availableStatuses = countResearchComparisons(matchingMods.map(mod => mod.id));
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
        {requestedId && <Link className="gm-back" aria-label="返回 MOD 目录与筛选" to={returnHref}>组内 MOD ›</Link>}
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
      {selected ? <>
        {selected.id === "pyramidkv-ascend-migration" && <PyramidKvMmluEvidence />}
        <nav className="gm-tabs" aria-label="MOD 详情">
          <Link aria-current={!comparisonView ? "page" : undefined} to={researchHref(query, { section: null, relation: null })}>研究说明</Link>
          <Link aria-current={comparisonView ? "page" : undefined} to={researchHref(query, { section: "compare" })}>社区对照</Link>
        </nav>
        {comparisonView ? <ResearchComparisonDetail mod={selected} comparison={researchComparisons.get(selected.id)} relation={query.get("relation")} /> : <ResearchProfile mod={selected} />}
      </> : <Empty>未找到该研究组件。</Empty>}
    </> : <>
      {stage && <section className="gm-stage-scope" data-selection-ignore="true" aria-label="当前推理环节">
        <label>推理环节
          <select value={stage} onChange={e => update("stage", e.target.value)}>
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
        <p className="gm-muted">{stage ? "本环节 " : ""}{scope.length} 项已复核 · 原文核查日期 {comparisonReviewedOn}</p>
        <div className="gm-atlas-comparison-counts" role="group" aria-label="按社区对照判定筛选">
          {comparisonTypes.map(kind => <button key={kind} type="button" aria-pressed={status === kind}
            onClick={() => update("comparison", status === kind ? "" : kind)}>
            {comparisonLabels[kind]} <strong>{comparisonTotals[kind]}</strong> 项
          </button>)}
        </div>
      </section>}
      {scope.length > 0 && <>
      <div className="gm-filters">
        <label className="gm-search"><span><Search size={15} aria-hidden />检索 MOD</span>
          <input value={query.get("search") ?? ""} onChange={e => update("search", e.target.value)} placeholder="名称、问题、PR 编号或人员" /></label>
        <label>研究方向<select value={query.get("category") ?? ""} onChange={e => update("category", e.target.value)}>
          <option value="">全部方向</option>{researchAtlas.categories.map(c => <option key={c.id} value={c.id}>{navigationTerm(c.name)}</option>)}
        </select></label>
        <details className="gm-extra"><summary>更多筛选</summary>
        <label>团队归属<select value={query.get("team") ?? ""} onChange={e => update("team", e.target.value)}>
          <option value="">全部团队</option>{teams.map(t => <option key={t.id} value={t.id}>{t.label}（{t.count}）</option>)}
        </select></label>
        <label>登记状态<select value={query.get("registryStatus") ?? ""} onChange={e => update("registryStatus", e.target.value)}>
          <option value="">全部状态</option>{Object.entries(researchStatusLabels).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
        <label>对照状态<select value={status ?? ""} onChange={e => update("comparison", e.target.value)}>
          <option value="">全部判定（{matchingMods.length}）</option>
          {comparisonTypes.map(kind => <option key={kind} value={kind}>{comparisonLabels[kind]}（{availableStatuses[kind]}）</option>)}
        </select></label>
        </details>
        {["category", "team", "registryStatus", "comparison", "search", "stage"].some(key => query.get(key)) &&
          <button type="button" onClick={() => setQuery(communityView ? { view: "research-community" } : {})}>重置筛选</button>}
      </div>
      <p id="mod-results" tabIndex={-1} className="gm-result" role="status">{stage && inferenceStageNames[stage] + " · "}{compact && visible.length ? <>第 {start + 1}–{start + rows.length} 项 · 共 {visible.length} 项{visible.length < directory.length && "匹配"}</> : <>{visible.length} / {directory.length} 项 MOD 与支撑组件</>}{showSubmission && " · 另有 1 个组内提交"}</p>
      {showSubmission && <SwarmEvolveCard query={query} />}
      {visible.length ? <div className={compact ? "gm-directory" : "gm-grid"}>{rows.map(mod => <ResearchCard key={mod.id} mod={mod} comparison={researchComparisons.get(mod.id)}
          showComparison={communityView} href={researchHref(query, { researchMod: mod.id })} compareHref={researchHref(query, { researchMod: mod.id, section: "compare" })} />)}</div>
        : !showSubmission && <Empty>当前条件没有匹配的 MOD，可以调整或重置筛选。</Empty>}
      {compact && pages > 1 && <CatalogPages page={page} pages={pages} query={query} />}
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

function ResearchCard({ mod, href, compareHref, comparison, showComparison }: { mod: ResearchMod; href: string; compareHref: string; comparison?: ResearchComparison; showComparison: boolean }) {
  const { summary } = mod;
  const { topics } = researchTopicLinks(mod.id);
  const comparisonTitle = comparison?.sources.find(source => source.decisive)?.label;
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
    {showComparison && comparisonTitle && <p className="gm-card-meta"><Link to={compareHref}>{comparisonTitle}</Link></p>}
    <div className="gm-card-bottom"><Link to={href}>查看完整说明与依据</Link>
      <Link to={compareHref}>社区对照</Link><ComparisonStatusBadge comparison={comparison} />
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
    <h3><Link to={href}>{mod.displayName}</Link></h3>
    {content}
  </article>;
}

function ResearchByline({ mod }: { mod: ResearchMod }) {
  return <div className="gm-card-meta gm-atlas-byline">
    <span className={"gm-atlas-team " + mod.team}>{researchTeamLabels[mod.team]}</span>
    {mod.people.split(" · ").map(part => {
      const match = /^(导师|维护|负责人|协作)\s+(.+)$/.exec(part);
      return match ? <span key={part}>{match[1]} <strong className={match[1] === "导师" ? "gm-atlas-advisor" : "gm-atlas-member"}>{match[2]}</strong></span>
        : <span key={part}>{part}</span>;
    })}
  </div>;
}

function ResearchProfile({ mod }: { mod: ResearchMod }) {
  const { problems } = researchTopicLinks(mod.id);
  return <article className="gm-profile" aria-label={mod.displayName}>
    <div><Badge>{mod.classification}</Badge><ResearchByline mod={mod} /></div>
    <section className="gm-panel"><h2>背景与问题</h2><h3>背景</h3><p>{mod.background}</p><h3>问题</h3><p>{mod.problem}</p></section>
    <section className="gm-panel"><h2>核心思想</h2><p>{mod.idea}</p></section>
    {problems.length > 0 && <section className="gm-panel">
      <h2>专题与对应问题</h2>
      <ul className="gm-atlas-sources">{problems.map(problem => <li className="gm-atlas-source" key={problem.href}>
        <p><Link to={problem.topicHref}>{problem.topicName}</Link></p>
        <h3><Link to={problem.href}>{problem.question}</Link></h3>
        <p>{problem.basis}</p>
      </li>)}</ul>
    </section>}
    <section className="gm-panel"><h2>效果与适用范围</h2><p>{mod.effect}</p><p className="gm-muted">{mod.scope}</p>{mod.caveats && <p className="gm-notice">{mod.caveats}</p>}</section>
    <section className="gm-panel"><h2>团队贡献与项目关系</h2><p>{mod.contribution}</p></section>
    <section className="gm-panel"><h2>材料依据</h2><p className="gm-muted">{mod.reviewDepth}</p>
      <ul>{mod.sources.map((s, i) => <li key={i}>{s.url ? <External href={s.url}>{s.role}</External> : <span>{s.role} · 本地研究材料，待公开</span>}</li>)}</ul>
      {mod.sourceDifference && <p>{mod.sourceDifference}</p>}

    </section>
  </article>;
}
