import { ArrowRight, ChevronLeft, ChevronRight, Database, Search, X } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import data from "virtual:workload-directory";
import { sections, workspacePath as path, sourceName } from "./navigation";

const bySource = new Map<string, number>();
for (const config of data.configurations) for (const id of config.sources) {
  bySource.set(id, (bySource.get(id) ?? 0) + 1);
}
const byUse = new Map(data.directions.flatMap(d => d.uses.map(u => [d.id + "/" + u.id, u.title] as const)));
const byMod = new Map<string, string[]>();
for (const m of data.mods) for (const use of m.uses) {
  byMod.set(use, [...(byMod.get(use) ?? []), m.id, m.name]);
}

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[._\s‐‑–—-]+/g, "");
function resolveComponent(query: string) {
  const q = normalize(query);
  if (!q) return;
  const exact = data.mods.find(m => [m.id, m.name].some(x => normalize(x) === q));
  if (exact) return exact;
  const short = data.mods.filter(m => normalize(m.name.split(/\s/)[0]) === q || normalize(m.id.split("-")[0]) === q);
  if (short.length === 1) return short[0];
}

const index = {
  instances: data.configurations.map(r => ({
    title: r.title, subtitle: r.uses.map(u => byUse.get(u)).join(" · "),
    meta: r.sources.every(s => r.title.toUpperCase().includes(s)) ? "" : r.sources.map(sourceName).join(" × "),
    route: "instances/detail/" + encodeURIComponent(r.key), sources: r.sources, uses: r.uses,
    candidates: r.candidates,
    terms: [...r.sources, ...r.uses, ...r.candidates, ...r.uses.flatMap(u => byMod.get(u) ?? [])].join(" "),
  })),
  library: data.sources.map(s => ({
    title: sourceName(s.id), subtitle: s.category, meta: bySource.get(s.id) ? bySource.get(s.id) + " 份配置" : "数据档案",
    route: "profiles/" + s.id, terms: s.id,
  })),
  catalog: data.directions.flatMap(d => d.uses.map(u => ({
    title: u.title, subtitle: d.question, meta: d.id, route: "catalog/" + d.id + "/" + u.id,
    terms: [d.title, ...(byMod.get(d.id + "/" + u.id) ?? [])].join(" "),
  }))),
  factors: data.factors.map(f => ({
    title: f.name, subtitle: f.rule, meta: f.id, route: "factors/" + f.ref, terms: f.ref,
  })),
};

export type DirectoryKey = keyof typeof index;
const advanced = { instances: "分组浏览", catalog: "浏览 15 个技术方向", library: "数据集比较", factors: "按层级浏览" };
const hints = { instances: "搜索负载、数据集或 MOD", catalog: "搜索优化方向、编号或 MOD", library: "搜索数据集或任务类型", factors: "搜索因素、定义或编号" };

export function Directory({ section }: { section: DirectoryKey }) {
  const { pathname, search, key } = useLocation();
  const [params, setParams] = useSearchParams();
  const q = params.get("q") || "", source = params.get("source") || "", direction = params.get("direction") || "";
  const words = q.toLowerCase().trim().split(/\s+/);
  // LongBench is available for sampling but does not have a fixed recipe.
  const supplemental = section === "instances" && (!direction || direction === "D03") &&
    (!source || source === "LONGBENCH") && (source === "LONGBENCH" || !!q.trim()) &&
    words.every(word => "longbench qasper 长文档问答 论文长输入 分块预填充".includes(word));
  const name = normalize(q);
  const dataset = section === "instances" && name
    ? data.sources.find(s => normalize(s.id) === name || normalize(sourceName(s.id)) === name) : undefined;
  const component = section === "instances" && !dataset ? resolveComponent(q) : undefined;
  const eligible = section === "instances" ? index.instances.filter(item =>
    (!source || item.sources.includes(source)) && (!direction || item.uses.some(u => u.startsWith(direction + "/")))
  ) : [];
  const matched = component ? eligible.filter(item => item.candidates.includes(component.id)) : [];
  const related = component ? eligible.filter(item => !item.candidates.includes(component.id) &&
    item.uses.some(use => component.uses.includes(use))) : [];
  const showRelated = !!component && related.length > 0 && params.get("scope") === "related";
  const entries = section === "instances" ? eligible :
    section === "catalog" && q.trim() ? [...data.questions, ...index.catalog] : index[section];
  const filtered = dataset ? eligible.filter(item => item.sources.includes(dataset.id)) :
    component ? (showRelated ? related : matched) : entries.filter(item => {
      const text = [item.title, item.subtitle, item.meta, item.terms].join(" ").toLowerCase();
      const compact = normalize(text);
      return words.every(word => text.includes(word) || (!!normalize(word) && compact.includes(normalize(word))));
    });
  const pageSize = 24, pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const count = filtered.length + Number(supplemental);
  const unit = section === "instances" && !supplemental ? "份配置" : section === "catalog" && !q.trim() ? "个优化用途" : "项";
  const page = Math.max(1, Math.min(pages, Math.floor(Number(params.get("page"))) || 1));
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.delete("page");
    if (key === "q") next.delete("scope");
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
    if (key === "page") window.scrollTo({ top: 0, behavior: "instant" });
  }
  const back = { directory: pathname + search, directoryKey: key };
  return <>
    <div className="wk-title">
      <h1>{sections.find(s => s.key === section)?.title}</h1>
      <div className="wk-actions">
        {section === "catalog" && <Link className="wk-link" to={path("catalog/mods")} state={back}>按 MOD 找负载</Link>}
        <Link className="wk-secondary" to={path(section + "/explore")} state={back}>{advanced[section]}<ArrowRight size={15} /></Link>
      </div>
    </div>
    <div className="wk-filters">
      <label className="wk-query"><Search size={17} />
        <input type="search" maxLength={160} value={q} placeholder={hints[section]} aria-label={hints[section]}
          onChange={event => update("q", event.target.value)} />
        {q && <button type="button" aria-label="清除关键词" onClick={() => update("q", "")}><X size={16} /></button>}
      </label>
      {section === "instances" && <>
        <select className="site-field" aria-label="数据来源" value={source} onChange={e => update("source", e.target.value)}>
          <option value="">全部来源</option>
          {data.sources.filter(s => bySource.has(s.id) || s.id === "LONGBENCH").map(s => <option key={s.id} value={s.id}>{sourceName(s.id)}</option>)}
        </select>
        <select className="site-field" aria-label="优化方向" value={direction} onChange={e => update("direction", e.target.value)}>
          <option value="">全部方向</option>
          {data.directions.map(d => <option key={d.id} value={d.id}>{d.id} · {d.title}</option>)}
        </select>
      </>}
    </div>
    <div className="wk-summary">
      <span role="status">{component && (showRelated ? "仅用途相关 · " : "配置匹配 · ")}{count.toLocaleString("zh-CN")} {unit}</span>
      {component && related.length > 0 && <button className="wk-link" onClick={() => update("scope", showRelated ? "" : "related")}>
        {showRelated ? "返回配置匹配（" + matched.length + "）" : "另看仅用途相关（" + related.length + "）"}
      </button>}
      {component && <Link className="wk-link" state={back} to={path("catalog/mods/" + component.id)}>{component.name} · 查看匹配依据</Link>}
      {(q || source || direction) && <button className="wk-link" onClick={() => setParams({}, { replace: true })}>清空筛选</button>}
      {section === "instances" && <Link className="wk-link" state={back} to={path("instances/all")}>高级筛选与导出<ArrowRight size={15} /></Link>}
    </div>
    {component && <p className="wk-note">{showRelated
      ? "这些配置研究同一用途，尚无该 MOD 的触发依据。"
      : "至少一组负载满足候选条件。请在详情中核对当前实验组，实际效果需对照验证。"}</p>}
    <div className={"wk-list wk-directory wk-" + section}>
      {supplemental && page === 1 && <Link to={path("profiles/LONGBENCH/lengths")} state={back} data-directory-item="longbench">
        <span><b>LongBench · Qasper 长文档问答</b><small>自定义选样 · 输入长度与输出预算</small></span>
        <ChevronRight size={16} />
      </Link>}
      {filtered.slice((page - 1) * pageSize, page * pageSize).map(r =>
        <Link key={r.route} to={path(r.route)} state={back} data-directory-item={r.route}>
          {section === "library" && <i className="wk-badge blue"><Database size={18} /></i>}
          <span><b>{r.title}</b>{r.subtitle && <small>{r.subtitle}</small>}</span>
          {r.meta && <span className="wk-meta">{r.meta}</span>}<ChevronRight size={16} />
        </Link>)}
      {!filtered.length && !supplemental && <p className="wk-empty">{dataset && !bySource.has(dataset.id)
        ? <Link className="wk-link" to={path("profiles/" + dataset.id)} state={back}>暂无固定负载，查看 {sourceName(dataset.id)} 的数据档案</Link>
        : "未找到匹配项，试试其他关键词或筛选条件。"}</p>}
    </div>
    {pages > 1 && <nav className="wk-pages" aria-label="目录分页">
      <button className="wk-secondary" disabled={page === 1} onClick={() => update("page", String(page - 1))}><ChevronLeft size={15} />上一页</button>
      <span>{page} / {pages}</span>
      <button className="wk-secondary" disabled={page === pages} onClick={() => update("page", String(page + 1))}>下一页<ChevronRight size={15} /></button>
    </nav>}
  </>;
}
