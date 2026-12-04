import { Link } from "react-router-dom";
import { Badge, External } from "./components";
import { comparisonLabels, screeningEntries } from "./research-comparisons";
import type { ResearchComparison } from "./research-comparisons";
import type { ResearchMod } from "./research-atlas";

export function ComparisonStatusBadge({ comparison }: { comparison?: ResearchComparison }) {
  if (!comparison) return <span className="gm-muted">读取对照状态中</span>;
  return <Badge tone={comparison.status === "supported" ? "" : "warn"}>{comparisonLabels[comparison.status]}</Badge>;
}

export function ResearchComparisonDetail({ mod, comparison, error }: {
  mod: ResearchMod; comparison?: ResearchComparison; error?: string;
}) {
  const entry = comparison?.entry;
  return <article className="gm-profile" aria-label={mod.displayName + "社区对照"}>
    <section className="gm-panel">
      <div className="gm-card-top"><Badge>{mod.classification}</Badge><ComparisonStatusBadge comparison={comparison} /></div>
      <h2>{entry?.title ?? "社区对照"}</h2>
      <p>{entry?.question ?? mod.summary.problem}</p>
      {entry && <p className="gm-muted">{entry.versions}</p>}
      {error && <p role="status" className="gm-muted">历史快照暂不可用：{error}</p>}
      {!entry && comparison?.legacy && <Link to={"/group-mods/" + mod.id + "?view=compare"}>阅读已核查的对照与依据</Link>}
      {!entry && comparison?.status === "unassessed" && <p>本项尚未形成经原文核对的社区对照。</p>}
    </section>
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
    {entry && <section className="gm-panel"><h2>后续研究问题</h2><p>{entry.next}</p><Badge tone="warn">待实验验证</Badge></section>}
    {comparison?.screen && !entry && <section className="gm-panel">
      <h2>站内 PR 初筛</h2>
      <p>从 {screeningEntries.totalPRs} 个站内 PR 召回 {comparison.screen.count} 条线索。初筛按研究对象和处理机制匹配，仍需核对 PR 原文及适用条件。</p>
      {comparison.screen.candidates.length > 0 && <details><summary>查看初筛线索节选（{comparison.screen.candidates.length} 条）</summary><ul>{comparison.screen.candidates.map(source =>
        <li key={source.url}><External href={source.url}>{source.label}</External></li>
      )}</ul></details>}
    </section>}
  </article>;
}
