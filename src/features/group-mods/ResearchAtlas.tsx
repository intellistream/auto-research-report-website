import { Link, useSearchParams } from "react-router-dom";
import { Boxes, Search } from "lucide-react";
import { Badge, Empty, External } from "./components";
import { filterResearchMods, researchAtlas, researchHref, researchTeamLabels } from "./research-atlas";
import type { ResearchMod, ResearchTeam } from "./research-atlas";
import "./research-atlas.css";

export default function ResearchAtlas() {
  const [query, setQuery] = useSearchParams();
  const team: ResearchTeam = query.get("team") === "other" ? "other" : "ours";
  const selectedId = query.get("researchMod");
  const selected = researchAtlas.mods.find(mod => mod.id === selectedId);
  const filtered = filterResearchMods(researchAtlas, query);
  const teamMods = researchAtlas.mods.filter(mod => mod.team === team);
  const category = researchAtlas.categories.find(item => item.id === query.get("category"));
  function update(key: string, value: string) {
    const next = new URLSearchParams(query);
    next.delete("researchMod");
    if (value) next.set(key, value);
    else next.delete(key);
    setQuery(next);
  }
  return <div className="gm-page gm-research-atlas">
    <header className="gm-hero"><div>
      <span className="gm-eyebrow"><Boxes size={16} aria-hidden />GROUP RESEARCH</span>
      <h1>{selected ? selected.displayName : "推理系统 MOD 研究概览"}</h1>
      <p>{selected ? selected.subcategory : "从研究背景、具体问题和核心思想出发，理解各项工作的效果、适用条件与团队贡献。"}</p>
      <div className="gm-hero-meta"><span>资料截至 {researchAtlas.asOf}</span><span>{researchAtlas.mods.length} 项生态组件</span><External href="https://vllm-hust.sage.org.ai/plugins.html">插件页</External></div>
    </div></header>
    <nav className="gm-nav" aria-label="组内 MOD 导航">
      <Link aria-current="page" to="/group-mods">研究概览</Link>
      <Link to="/group-mods?view=community">MOD 与社区 PR</Link>
      <Link to="/group-mods/questions">后续研究问题</Link>
      <Link to="/group-mods/sources">来源与口径</Link>
    </nav>
    {selectedId ? selected ? <ResearchProfile mod={selected} query={query} /> : <Empty>未找到该研究组件。<Link to={researchHref(query, { researchMod: null })}>返回研究概览</Link></Empty> : <>
      <nav className="gm-tabs gm-research-teams" aria-label="团队归属">
        {(["ours", "other"] as const).map(value => <Link key={value} aria-current={team === value ? "page" : undefined} to={researchHref(query, { team: value, researchMod: null })}>
          {researchTeamLabels[value]}<span>{researchAtlas.mods.filter(mod => mod.team === value).length}</span>
        </Link>)}
      </nav>
      <p className="gm-muted">合作项目归入张书豪组，并保留合作老师署名。基础平台、研究工具与运行时 MOD 按各自角色展示。</p>
      <div className="gm-filters">
        <label className="gm-search"><span><Search size={15} aria-hidden />检索研究内容</span><input value={query.get("search") || ""} onChange={event => update("search", event.target.value)} placeholder="名称、问题、机制或人员" /></label>
        <label>研究方向<select value={query.get("category") || ""} onChange={event => update("category", event.target.value)}>
          <option value="">全部研究方向</option>
          {researchAtlas.categories.map(item => <option key={item.id} value={item.id}>{item.name} · {teamMods.filter(mod => mod.classification === item.id).length}</option>)}
        </select></label>
        <button type="button" onClick={() => setQuery(new URLSearchParams({ team }))}>重置筛选</button>
      </div>
      {category && <section className="gm-research-direction"><h2>{category.name}</h2><p className="gm-muted">{category.english}</p><p>{category.description}</p></section>}
      <p className="gm-result" role="status">{researchTeamLabels[team]} · {filtered.length} / {teamMods.length} 项组件</p>
      {filtered.length ? <div className="gm-grid gm-research-grid">{filtered.map(mod => <ResearchCard key={mod.id} mod={mod} query={query} />)}</div> : <Empty>当前筛选没有匹配组件。可调整关键词或研究方向。</Empty>}
      <details className="gm-panel gm-research-method"><summary>分类与资料口径</summary>
        <p>主分类依据工作主要改变的决策或执行步骤，细分方向保留具体机制。KV 量化按缓存管理归类，贪心采样优化按运行时优化归类。</p>
        <p>背景与问题按项目运行条件归纳，核心思想说明具体改动及其作用，效果保留比较对象、量级和代价。每项的原始材料、核查范围和版本差异可在详情中查看。</p>
        <p>平台发行分支、外部系统、配置工具和研究载体均保留组件身份。组件数量与独立研究成果数量分别理解。</p>
      </details>
    </>}
  </div>;
}

function ResearchCard({ mod, query }: { mod: ResearchMod; query: URLSearchParams }) {
  return <article className="gm-card gm-research-card">
    <div className="gm-card-top"><Badge>{mod.classification}</Badge>{!mod.primaryMaterial && <Badge tone="warn">原始材料待补</Badge>}</div>
    <h2><Link to={researchHref(query, { researchMod: mod.id })}>{mod.displayName}</Link></h2>
    <p className="gm-research-subcategory">{mod.subcategory}</p>
    <dl className="gm-research-summary"><dt>问题</dt><dd>{mod.problem}</dd><dt>思想</dt><dd>{mod.idea}</dd></dl>
    <p className="gm-research-effect"><strong>效果</strong>{mod.effectHighlight || mod.effect}</p>
    <div className="gm-card-bottom"><span>{mod.people}</span><Link to={researchHref(query, { researchMod: mod.id })}>阅读研究概述</Link></div>
  </article>;
}

function ResearchProfile({ mod, query }: { mod: ResearchMod; query: URLSearchParams }) {
  return <div className="gm-profile gm-research-profile">
    <div className="gm-actions"><Link to={researchHref(query, { researchMod: null })}>返回研究概览</Link>{mod.legacyAvailable && <Link to={"/group-mods/" + mod.id + "?view=compare"}>查看社区 PR 与论文关联</Link>}</div>
    <p className="gm-research-identity"><Badge>{researchTeamLabels[mod.team]}</Badge><span>{mod.classification}</span><span>{mod.englishName}</span></p>
    <section className="gm-panel"><h2>背景与问题</h2><h3>背景</h3><p>{mod.background}</p><h3>问题</h3><p>{mod.problem}</p></section>
    <section className="gm-panel"><h2>核心思想</h2><p>{mod.idea}</p></section>
    <section className="gm-panel"><h2>效果与适用范围</h2><p>{mod.effect}</p><h3>适用范围</h3><p>{mod.scope}</p>{mod.caveats && <p className="gm-muted">{mod.caveats}</p>}</section>
    <section className="gm-panel"><h2>团队与贡献</h2><p>{mod.people}</p><p>{mod.contribution}</p></section>
    <section className="gm-panel"><h2>材料与核查范围</h2><p>{mod.reviewDepth}</p>{mod.sourceDifference && <p>{mod.sourceDifference}</p>}
      <ul className="gm-research-sources">{mod.sources.map((source, index) => <li key={source.role + index}>{source.url ? <External href={source.url}>{source.role}</External> : <span>{source.role} · 本地研究材料，待公开</span>}</li>)}</ul>
      <p className="gm-muted">研究组件 ID · {mod.id}</p>
    </section>
  </div>;
}
