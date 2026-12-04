import { Link, useSearchParams } from "react-router-dom";
import { Boxes } from "lucide-react";
import { Badge, Empty, External, QuestionCollection } from "./components";
import { comparisonEntries, comparisonLabels, comparisonReviewedOn, researchComparisons } from "./research-comparisons";
import { researchAtlas, researchHref } from "./research-atlas";
import { useGroupData } from "./data";

export function ResearchCompanion({ page }: { page: "questions" | "sources" }) {
  const [query] = useSearchParams();
  const state = new URLSearchParams(query.get("directory") ?? "");
  const directory = new URLSearchParams({view: "research-community"});
  if (query.has("directory") && !state.has("view")) directory.delete("view");
  for (const key of ["category", "team", "search", "registryStatus", "comparison"]) {
    const value = state.get(key);
    if (value) directory.set(key, value);
  }
  const back = researchHref(directory, {});
  const questions = page === "questions";
  const querySuffix = query.has("directory") ? "?" + new URLSearchParams({directory: query.get("directory")!}) : "";
  return <div className="gm-page gm-atlas">
    <header className="gm-hero"><div>
      <span className="gm-eyebrow"><Boxes size={16} aria-hidden />GROUP RESEARCH</span>
      <h1>{questions ? "后续研究问题" : "来源与口径"}</h1>
    </div></header>
    <nav className="gm-nav" aria-label="组内 MOD 导航">
      <Link to="/group-mods">研究概览</Link>
      <Link to={researchHref(directory, {view: "research-community"})}>MOD 与社区对照</Link>
      <Link aria-current={questions ? "page" : undefined} to={"/group-mods/questions" + querySuffix}>后续研究问题</Link>
      <Link aria-current={!questions ? "page" : undefined} to={"/group-mods/sources" + querySuffix}>来源与口径</Link>
    </nav>
    <Link className="gm-back" to={back}>返回 MOD 目录与筛选</Link>
    {questions ? <ResearchQuestions /> : <ResearchSources />}
  </div>;
}

function ResearchQuestions() {
  const [query] = useSearchParams();
  const { bundle, error } = useGroupData(null);
  const selected = query.get("question");
  const modFilter = query.get("mod");
  const proposed = comparisonEntries.filter(entry => !modFilter || entry.modId === modFilter);
  const questions = bundle?.payload.questions.filter(q => !modFilter || q.modIds.includes("mod:vllm-hust:" + modFilter)) ?? [];
  return <div className="gm-profile">
    {!selected && proposed.map(entry => {
      const mod = researchAtlas.mods.find(item => item.id === entry.modId);
      return <section className="gm-panel" key={entry.modId}>
        <Badge tone="warn">待实验验证</Badge>
        <h2><Link to={researchHref(new URLSearchParams(), {researchMod: entry.modId, section: "compare"})}>{mod?.displayName}</Link></h2>
        <p>{entry.next}</p>
      </section>;
    })}
    {error && <p role="status">部分研究问题的原始记录暂不可用。</p>}
    {bundle && (selected || questions.length > 0) && <QuestionCollection questions={questions} bundle={bundle} query={query} selectedQuestion={selected} />}
    {!proposed.length && !questions.length && bundle && <Empty>该 MOD 尚未登记后续研究问题。</Empty>}
  </div>;
}

function ResearchSources() {
  return <div className="gm-profile">
    <section className="gm-panel">
      <h2>目录与归属</h2>
      <p>以插件页登记的 {researchAtlas.mods.length} 项为目录。目录收录 MOD、运行时、服务组件和工程支撑，每项按主要问题归入一个研究方向。</p>
      <p>按张书豪组和其他老师组显示。不从仓库管理、维护或集成协助单独推断项目所有权。导师、负责人或维护者按原始材料中可核实的角色显示。</p>
      <External href="https://vllm-hust.sage.org.ai/plugins.html">vLLM-HUST 插件目录</External>
    </section>
    <section className="gm-panel">
      <h2>社区对照如何判定</h2>
      <dl>
        <dt>{comparisonLabels.direct}</dt><dd>双方原文能定位到同一具体决策点或实现边界，并能说明触发条件、操作对象和动作差异。</dd>
        <dt>{comparisonLabels.provenance}</dt><dd>能追溯采用的算法、父项目或宿主实现，说明继承内容、下游增量和适配验证。</dd>
        <dt>{comparisonLabels.context}</dt><dd>只对得上相邻执行阶段、接口或同类瓶颈，或者缺少可比的本地实现证据。</dd>
        <dt>{comparisonLabels.no}</dt><dd>关键决策规则或实际实现尚无法从现有材料确认，详情列出已查来源和缺项。</dd>
      </dl>
      <p>全部 {researchComparisons.size} 项可在目录查看。PR 状态核查日期为 {comparisonReviewedOn}。源码和官方文档可用于核对机制，性能数字仅适用于各自原文给出的实验条件。本轮材料中暂无可直接比较双方性能的同条件配对实验。</p>
    </section>
  </div>;
}
