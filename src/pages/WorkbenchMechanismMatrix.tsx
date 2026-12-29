import { DeferredDetails } from "./DeferredDetails";
import { memo } from "react";
import type { MechanismMatrixEntry, ProjectEvidenceItem } from "./workbench-research-contracts";
import "./workbench-project-judgments.css";
import { JudgmentSourceLink } from "./WorkbenchJudgmentSourceLink";
import type { LocalFileAnchor } from "./workbench-local-files-types";

const relationLabels: Record<MechanismMatrixEntry["relation"], string> = { supports: "支持", refutes: "反证", unknown: "未知" };
const conditionLabels = { hardware: "硬件", model: "模型", precision: "精度", parallelism: "并行方式", workload: "负载", memoryBudget: "内存预算", baselineTuning: "基线调优", metric: "对比指标" } as const;
const readDepthLabels: Record<ProjectEvidenceItem["readDepth"], string> = { metadata: "仅元数据", abstract: "仅摘要", sections: "已核查分段", full_text: "已读全文", visual_checked: "已核查图表" };
type Props = {
  entries: readonly MechanismMatrixEntry[];
  sections?: Readonly<Record<string, string | null>>;
  // Resolve source identity/version through project evidence, never a display name.
  evidence?: readonly ProjectEvidenceItem[];
  projectId?: string;
  mechanisms?: readonly string[];
  onOriginal?: (anchor: LocalFileAnchor) => void;
};
const sourceIdentity = (item: ProjectEvidenceItem) => JSON.stringify([item.projectId, item.kind, item.sourceKey, item.pinnedRevision]);

export const WorkbenchMechanismMatrix = memo(function WorkbenchMechanismMatrix({ entries, sections, evidence, projectId, mechanisms = [], onOriginal }: Props) {
  const pins = (evidence ?? []).filter(item => !projectId || item.projectId === projectId);
  const byId = new Map(pins.map(item => [item.id, item]));
  const columns = [...new Map(pins.map(item => [sourceIdentity(item), item])).entries()];
  // Only the newest scientific revision can act as current evidence.
  const latest = new Map<string, number>();
  for (const entry of entries) latest.set(entry.judgmentId, Math.max(latest.get(entry.judgmentId) ?? 0, entry.judgmentRevision));
  const current = entries.filter(entry => latest.get(entry.judgmentId) === entry.judgmentRevision && (!entry.judgmentLifecycle || entry.judgmentLifecycle === "active"));
  // Existing callers pass only the server's relation projection. Preserve that
  // view until the integration layer supplies resolved, fixed-version evidence.
  if (evidence === undefined) return <RelationList entries={current} sections={sections} />;
  const rows = [...new Set([...mechanisms, ...current.map(entry => entry.mechanismKey || "待命名机制")])];
  const unresolved = current.some(entry => !byId.has(entry.evidenceId));
  return <section className="wb-judgments-panel" aria-label="机制对照矩阵">
    <h2>机制对照矩阵</h2>
    {unresolved && <p role="status">部分来源尚未载入或已不可访问，固定版本关系待复核。</p>}
    <div className="wb-mechanism-scroll" role="region" aria-label="矩阵横向滚动区域" tabIndex={0}>
      <table><thead><tr><th scope="col">机制</th>{columns.map(([identity, item]) => <th scope="col" key={identity}>
        <strong>{item.displayName || item.sourceKey}</strong><small>{item.sourceKey} · 版本 {item.pinnedRevision}</small>
      </th>)}{!columns.length && <th scope="col">材料未知</th>}</tr></thead>
        <tbody>{rows.map(mechanism => <tr key={mechanism}><th scope="row">{mechanism}</th>
          {columns.map(([identity]) => {
            const matches = current.filter(entry => (entry.mechanismKey || "待命名机制") === mechanism
              && byId.has(entry.evidenceId) && sourceIdentity(byId.get(entry.evidenceId)!) === identity);
            return <td key={identity}>{matches.length ? matches.map(entry => <MatrixRelation
              key={JSON.stringify([entry.judgmentId, entry.judgmentRevision, entry.evidenceId, entry.needsReview, entry.conditions, entry.evidenceConditions])}
              entry={entry} evidence={byId.get(entry.evidenceId)!} section={sections?.[entry.evidenceId]} onOriginal={onOriginal} />)
              : <p data-relation="unknown">未知 · 未关联该机制的材料</p>}</td>;
          })}{!columns.length && <td data-relation="unknown">未知 · 暂无可访问材料</td>}
        </tr>)}</tbody></table>
    </div>
    {!rows.length && <p>暂无可访问的矩阵证据。</p>}
  </section>;
});

function RelationList({ entries, sections }: Pick<Props, "entries" | "sections">) {
  return <section className="wb-judgments-panel" aria-label="机制对照矩阵"><h2>机制对照矩阵</h2>
    <div className="wb-mechanism-scroll" role="region" aria-label="矩阵横向滚动区域" tabIndex={0}>
      <table><thead><tr><th scope="col">机制与来源</th><th scope="col">关系</th><th scope="col">实验条件</th></tr></thead>
        <tbody>{entries.map(entry => <tr key={JSON.stringify([entry.judgmentId, entry.judgmentRevision, entry.evidenceId, entry.needsReview, entry.conditions, entry.evidenceConditions])}>
          <th scope="row">{entry.mechanismKey || "待命名机制"}
            {!entry.needsReview && <small>{sections?.[entry.evidenceId] || "原文"} · {entry.locatorKey}</small>}
          </th>
          <td><div data-relation={entry.needsReview ? "unknown" : entry.relation}>{entry.needsReview ? "来源关联变化，待复核" : relationLabels[entry.relation]}</div>
            {!entry.needsReview && entry.epistemicStatus === "refuted" && <p>判断已被反证</p>}
          </td>
          <td>{!entry.needsReview && <DeferredDetails title={entry.comparable && !mismatch(entry).length ? "与该判断的条件一致" : "不可直接比较"}>{() => <>
            {entry.relation === "unknown" && <p>{entry.unknownReason || "原因未提供"}</p>}
            <p>{entry.evidenceId} · 修订 {entry.judgmentRevision}</p>
            {(!entry.comparable || !!mismatch(entry).length) && <div role="note">不可直接比较 · {mismatch(entry).join("、") || "条件不完整"}</div>}
            <dl>{(Object.keys(conditionLabels) as (keyof typeof conditionLabels)[]).map(key => <div key={key}><dt>{conditionLabels[key]}</dt>
              <dd>{entry.conditions[key] || "未知"} / {entry.evidenceConditions[key] || "未知"}</dd></div>)}</dl>
          </>}</DeferredDetails>}</td>
        </tr>)}</tbody></table>
    </div>{!entries.length && <p>暂无可访问的矩阵证据。</p>}
  </section>;
}

function mismatch(entry: MechanismMatrixEntry): string[] {
  const keys = Object.keys(conditionLabels) as (keyof typeof conditionLabels)[];
  return [...new Set([...entry.conditionMismatch, ...keys.filter(key => !entry.conditions[key]?.trim()
    || !entry.evidenceConditions[key]?.trim() || entry.conditions[key] !== entry.evidenceConditions[key]),
  ...entry.conditions.unknownFields ?? [], ...entry.evidenceConditions.unknownFields ?? []])];
}

function MatrixRelation({ entry, evidence, section, onOriginal }: { entry: MechanismMatrixEntry; evidence: ProjectEvidenceItem; section?: string | null; onOriginal?: Props["onOriginal"] }) {
  const differences = mismatch(entry);
  // Matching each record to its judgment does not imply pairwise comparability.
  const comparable = entry.comparable && !differences.length;
  return <article className="wb-matrix-relation">
    <strong data-relation={entry.needsReview ? "unknown" : entry.relation}>{entry.needsReview ? "来源关联变化，待复核" : relationLabels[entry.relation]}</strong>
    {!entry.needsReview && <>
      {entry.epistemicStatus === "refuted" && <p>判断已被反证</p>}
      {entry.relation === "unknown" && <p>{entry.unknownReason || "原因未提供"}</p>}
      <p>{section || evidence.locator.section || evidence.locator.locationId || `页 ${evidence.locator.page ?? "未知"}`}</p>
      <JudgmentSourceLink judgmentId={entry.judgmentId} revision={entry.judgmentRevision} item={evidence} onOriginal={onOriginal} />
      <small>{readDepthLabels[evidence.readDepth]} · {evidence.evidenceLevel || "证据级别未知"}</small>
      <p>判断修订 {entry.judgmentRevision}</p>
      <DeferredDetails className="wb-condition" title={comparable ? "与该判断的条件一致" : "不可直接比较"}>{() => <>
        {!comparable && <div role="note"><strong>不可直接比较</strong><p>条件差异或缺失：{differences.map(key => conditionLabels[key as keyof typeof conditionLabels] || key).join("、") || "条件不完整"}</p></div>}
        <dl>{(Object.keys(conditionLabels) as (keyof typeof conditionLabels)[]).map(key => <div key={key}>
          <dt>{conditionLabels[key]}</dt><dd>判断：{entry.conditions[key] || "未知"}；证据：{entry.evidenceConditions[key] || "未知"}</dd>
        </div>)}</dl>
      </>}</DeferredDetails>
    </>}
  </article>;
}
