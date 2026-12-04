import { Link, useSearchParams } from "react-router-dom";
import { Boxes, Search } from "lucide-react";
import { Badge, Empty, External } from "./components";
import { ResearchDirections } from "./ResearchDirections";
import { filterResearchMods, researchAtlas, researchHref, researchStatusLabels, researchTeamLabels } from "./research-atlas";
import type { ResearchMod } from "./research-atlas";

const directory = researchAtlas.categories.flatMap(category =>
  researchAtlas.mods.filter(mod => mod.classification === category.id)
);
const teams = Object.entries(researchTeamLabels).map(([id, label]) => ({
  id, label, count: directory.filter(mod => mod.team === id).length
}));

export default function ResearchAtlas() {
  const [query, setQuery] = useSearchParams();
  const requestedId = query.get("researchMod");
  const selected = requestedId ? researchAtlas.mods.find(mod => mod.id === requestedId) : undefined;
  const visible = filterResearchMods({ ...researchAtlas, mods: directory }, query);
  const returnHref = researchHref(query, { researchMod: null });
  function update(key: string, value: string) {
    const next = new URLSearchParams(query);
    if (value) next.set(key, value);
    else next.delete(key);
    setQuery(next, { replace: key === "search" });
  }

  return <div className="gm-page">
    <header className="gm-hero"><div>
      <span className="gm-eyebrow"><Boxes size={16} aria-hidden />GROUP RESEARCH</span>
      <h1>{selected?.displayName ?? "组内 MOD"}</h1>
      <p>{selected ? selected.subcategory : "按研究方向和团队查看每项 MOD 解决的问题、采用的方法和已有结果。"}</p>
      <div className="gm-hero-meta"><span>取材截至 {researchAtlas.asOf}</span><External href="https://vllm-hust.sage.org.ai/plugins.html">插件页</External></div>
    </div></header>
    <nav className="gm-nav" aria-label="组内 MOD 导航">
      <Link aria-current="page" to="/group-mods">研究概览</Link>
      <Link to="/group-mods?view=community">MOD 与社区 PR</Link>
      <Link to="/group-mods/questions">后续研究问题</Link>
      <Link to="/group-mods/sources">来源与口径</Link>
    </nav>
    {requestedId ? <>
      <Link className="gm-back" to={returnHref}>返回 MOD 目录与筛选</Link>
      {selected ? <ResearchProfile mod={selected} /> : <Empty>未找到该研究组件。</Empty>}
    </> : <>
      <ResearchDirections selected={query.get("category")} onSelect={id => update("category", id)} />
      <div className="gm-filters">
        <label className="gm-search"><span><Search size={15} aria-hidden />检索 MOD</span>
          <input value={query.get("search") ?? ""} onChange={e => update("search", e.target.value)} placeholder="名称、问题、方法或人员" /></label>
        <label>研究方向<select value={query.get("category") ?? ""} onChange={e => update("category", e.target.value)}>
          <option value="">全部方向</option>{researchAtlas.categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select></label>
        <label>团队归属<select value={query.get("team") ?? ""} onChange={e => update("team", e.target.value)}>
          <option value="">全部团队</option>{teams.map(t => <option key={t.id} value={t.id}>{t.label}（{t.count}）</option>)}
        </select></label>
        <label>登记状态<select value={query.get("registryStatus") ?? ""} onChange={e => update("registryStatus", e.target.value)}>
          <option value="">全部状态</option>{Object.entries(researchStatusLabels).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
        <button type="button" onClick={() => setQuery({})}>重置筛选</button>
      </div>
      <p className="gm-result" role="status">{visible.length} / {directory.length} 项 MOD 与支撑组件</p>
      {visible.length ? <div className="gm-grid">{visible.map(mod => <ResearchCard key={mod.id} mod={mod} href={researchHref(query, { researchMod: mod.id })} />)}</div>
        : <Empty>当前条件没有匹配的 MOD，可以调整或重置筛选。</Empty>}
    </>}
  </div>;
}

function ResearchCard({ mod, href }: { mod: ResearchMod; href: string }) {
  const { summary } = mod;
  return <article className="gm-card" aria-label={mod.displayName}>
    <div className="gm-card-top"><Badge>{mod.classification}</Badge><Badge tone={mod.registryStatus === "implemented" || mod.registryStatus === "supported" ? "" : "warn"}>{researchStatusLabels[mod.registryStatus]}</Badge></div>
    <h3><Link to={href}>{mod.displayName}</Link></h3>
    <div className="gm-card-summary">
      <p><strong>背景与问题</strong>　{summary.problem}</p>
      <p><strong>核心思想</strong>　{summary.idea}</p>
      <p><strong>效果</strong>　{summary.result}　{summary.interpretation}</p>
      <p className="gm-card-meta">{summary.conditions}</p>
    </div>
    <p className="gm-card-meta">{researchTeamLabels[mod.team]} · {mod.people}</p>
    <div className="gm-card-bottom"><Link to={href}>查看完整说明与依据</Link>
      {mod.legacyAvailable && <Link to={"/group-mods/" + mod.id + "?view=compare"}>查看社区对照</Link>}
    </div>
  </article>;
}

function ResearchProfile({ mod }: { mod: ResearchMod }) {
  return <article className="gm-profile" aria-label={mod.displayName}>
    <div className="gm-card-top"><Badge>{mod.classification}</Badge><Badge>{researchTeamLabels[mod.team]}</Badge><span className="gm-muted">{mod.people}</span></div>
    <section className="gm-panel"><h2>背景与问题</h2><h3>背景</h3><p>{mod.background}</p><h3>问题</h3><p>{mod.problem}</p></section>
    <section className="gm-panel"><h2>核心思想</h2><p>{mod.idea}</p></section>
    <section className="gm-panel"><h2>效果与适用范围</h2><p>{mod.effect}</p><p className="gm-muted">{mod.scope}</p>{mod.caveats && <p className="gm-notice">{mod.caveats}</p>}</section>
    <section className="gm-panel"><h2>团队贡献与项目关系</h2><p>{mod.contribution}</p></section>
    <section className="gm-panel"><h2>材料依据</h2><p className="gm-muted">{mod.reviewDepth}</p>
      <ul>{mod.sources.map((s, i) => <li key={i}>{s.url ? <External href={s.url}>{s.role}</External> : <span>{s.role} · 本地研究材料，待公开</span>}</li>)}</ul>
      {mod.sourceDifference && <p>{mod.sourceDifference}</p>}
      {mod.legacyAvailable && <Link to={"/group-mods/" + mod.id + "?view=compare"}>查看社区 PR 与论文关联</Link>}
    </section>
  </article>;
}
