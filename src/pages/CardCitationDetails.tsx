import type { AgentCitation } from "./workbench-agent-contracts";
import { agentCitationIdentity } from "./workbench-agent-paragraphs";
import { isSafeHttpUrl } from "../shell/safe-http-url";

const depths: Record<string, string> = { metadata: "仅元数据", abstract: "摘要", sections: "部分章节", full_text: "全文", visual_checked: "图表已核查" };
const labels = { hardware: "硬件", model: "模型", precision: "精度", parallelism: "并行方式", workload: "负载", memoryBudget: "内存预算", baselineTuning: "基线调优", metric: "指标" };
const text = (value: unknown) => typeof value === "string" && value.trim() ? value : "未提供";

export function CardCitationDetails({ citation }: { citation: AgentCitation }) {
  const scope = citation.cardEvidence;
  if (citation.sourceDeleted || !citation.url || !isSafeHttpUrl(citation.url) || !scope || typeof scope !== "object") return null;
  const conditions = scope.conditions && typeof scope.conditions === "object" ? scope.conditions : {};
  const limits = Array.isArray(scope.limitations) ? scope.limitations.filter((item): item is string => typeof item === "string") : [];
  const unknown = Array.isArray(conditions.unknownFields) ? Object.entries(labels).filter(([key]) => conditions.unknownFields!.includes(key)).map(([, label]) => label) : [];
  return <details className="wb-agent-card-scope">
    <summary>{citation.title || "来源"} · 阅读范围与条件</summary>
    <p>原来源核读：{Object.hasOwn(depths, scope.readDepth) ? depths[scope.readDepth] : "未提供"}；证据等级：{text(scope.evidenceLevel)}</p>
    <dl>{Object.entries(labels).map(([key, label]) => {
      const value = conditions[key as keyof typeof labels];
      return <div key={key}><dt>{label}</dt><dd>{value === null ? "未知" : text(value)}</dd></div>;
    })}</dl>
    {unknown.length > 0 && <p>待核查：{unknown.join("、")}</p>}
    {limits.length > 0 && <ul aria-label="适用限制">{limits.map((limit, index) => <li key={index}>{limit}</li>)}</ul>}
    <a href={citation.url} target="_blank" rel="noopener noreferrer">定位原文</a>
  </details>;
}

export function CardCitationDetailsList({ citations }: { citations: AgentCitation[] }) {
  // Different fixed selections can share a URL while having different scope.
  const identity = (citation: AgentCitation) => citation.resourceId || agentCitationIdentity(citation);
  const revoked = new Set(citations.filter(c => c.sourceDeleted).map(identity));
  const unique = new Map(citations.map(c => [identity(c), c]));
  return <>{[...unique].filter(([id]) => id && !revoked.has(id)).map(([id, citation]) =>
    <CardCitationDetails key={id} citation={citation} />)}</>;
}
