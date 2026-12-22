import { Link, useSearchParams } from "react-router-dom";
import { Badge, External, ResearchByline } from "./ModElements";
import { ResearchComparisonDetail } from "./ResearchComparisonDetail";
import type { DirectoryMod, ModDetail, ModProfile } from "./research-projection";

export default function ResearchModDetails({ entry, detail }: { entry: DirectoryMod; detail: ModDetail }) {
  const [query] = useSearchParams();
  const mod = { ...entry, ...detail.profile };
  return query.get("section") === "compare"
    ? <ResearchComparisonDetail mod={mod} comparison={detail.comparison} relation={query.get("relation")} />
    : <ResearchProfile mod={mod} problems={detail.problems} />;
}

function ResearchProfile({ mod, problems }: { mod: ModProfile; problems: ModDetail["problems"] }) {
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
