import { useEffect } from "react";
import { Badge, External } from "./components";
import { comparisonLabels } from "./research-comparisons";
import type { ResearchComparison } from "./research-comparisons";
import type { ResearchMod } from "./research-atlas";

export function ComparisonStatusBadge({ comparison }: { comparison?: ResearchComparison }) {
  if (!comparison) return <Badge tone="warn">待核查</Badge>;
  return <Badge tone={comparison.kind === "direct" ? "" : "warn"}>{comparisonLabels[comparison.kind]}</Badge>;
}

export function ResearchComparisonDetail({ mod, comparison, relation }: {
  mod: ResearchMod; comparison?: ResearchComparison; relation?: string | null;
}) {
  useEffect(() => {
    if (relation) document.getElementById(relation)?.scrollIntoView?.({ block: "start" });
  }, [relation, mod.id]);

  const entry = comparison?.entry;
  return <article className="gm-profile" aria-label={mod.displayName + "社区对照"}>
    <section className="gm-panel">
      <div className="gm-card-top"><Badge>{mod.classification}</Badge><ComparisonStatusBadge comparison={comparison} /></div>
      <h2>{entry?.title ?? comparison?.axis ?? "社区对照"}</h2>
      <p>{entry?.question ?? mod.summary.problem}</p>
      {entry && <p className="gm-muted">{entry.versions}</p>}
    </section>
    {comparison?.axis && <section className="gm-panel">
      <h2>{comparison.kind === "no" ? "已查材料与缺项" : "机制与验证结果"}</h2>
      <div className="gm-progress-comparison">
        <section><h3>本项目</h3><p>{mod.summary.idea}</p><p><strong className="gm-atlas-result">{mod.summary.result}</strong>　{mod.summary.interpretation}</p><p className="gm-muted">{mod.summary.conditions}</p></section>
        <section><h3>社区工作</h3><p>{comparison.mechanism}</p><p>{comparison.evidence}</p></section>
      </div>
      <h3>{comparison.kind === "no" ? "为什么暂未建立对照" : "可以比较的部分"}</h3>
      <p>{comparison.conclusion}</p>
      <ul>{comparison.sources?.map(source => <li key={source.url}><External href={source.url}>{source.label}</External></li>)}</ul>
    </section>}
    {entry?.comparisons.map(item => <section className="gm-panel" key={item.title}>
      <h2>{item.title}</h2><p>{item.conclusion}</p>
      <table className="gm-method-table">
        <thead><tr><th scope="col">比较维度</th><th scope="col">本项目</th><th scope="col">社区实现或论文</th></tr></thead>
        <tbody>{item.rows.map(([dimension, local, community]) => <tr key={dimension}>
          <th scope="row">{dimension}</th><td>{local}</td><td>{community}</td>
        </tr>)}</tbody>
      </table>
      <ul>{item.sources.map(source => <li key={source.url}><External href={source.url}>{source.label}</External></li>)}</ul>
    </section>)}
    {!!comparison?.rechecked?.length && <section className="gm-panel">
      <h2>原 PR 与论文复核</h2>
      {comparison.rechecked.map(item => <details className="gm-source" key={item.id} id={item.id} open={relation === item.id || undefined}>
        <summary>{item.source.label}</summary>
        <p><Badge>{item.judgement}</Badge> <span className="gm-muted">{item.version}</span></p>
        <p>{item.mechanism}</p><p><strong>原文验证</strong>　{item.evidence}</p><p>{item.conclusion}</p>
        <External href={item.source.url}>阅读原文</External>
      </details>)}
    </section>}
    {entry && <section className="gm-panel"><h2>后续研究问题</h2><p>{entry.next}</p><Badge tone="warn">待实验验证</Badge></section>}
    {comparison && <section className="gm-panel">
      <h2>本项目材料</h2>
      <ul>{comparison.localSources.map(source => <li key={source.url}><External href={source.url}>{source.label}</External></li>)}</ul>
    </section>}
  </article>;
}
