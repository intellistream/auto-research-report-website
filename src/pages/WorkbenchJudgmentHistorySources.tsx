import { judgmentSourceIdentity as identity } from "./workbench-judgment-projection";
import { useEffect, useRef, useState } from "react";
import { AgentApiError } from "./workbench-agent-contracts";
import { judgmentFileAnchor, judgmentSourceHref } from "./WorkbenchJudgmentSourceLink";
import type { JudgmentHistoryEvidence } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem } from "./workbench-research-contracts";
import type { LocalFileAnchor } from "./workbench-local-files-types";

type Snapshot = { card: FalsifiableJudgmentCard; source: JudgmentHistoryEvidence };
const labels = { supports: "支持证据", refutes: "反证", unknown: "未知" };
const depths = { metadata: "仅元数据", abstract: "仅摘要", sections: "已核查分段", full_text: "已读全文", visual_checked: "已核查图表" };
function located(item: ProjectEvidenceItem) {
  return !!(judgmentFileAnchor(item) || judgmentSourceHref(item) && (item.locator.page || item.locator.section?.trim()));
}
export function WorkbenchJudgmentHistorySources({ card, source, refresh, onOriginal, onUnavailable }: {
  card: FalsifiableJudgmentCard; source?: JudgmentHistoryEvidence; refresh?: () => Promise<Snapshot>;
  onOriginal?: (anchor: LocalFileAnchor) => void; onUnavailable: () => void;
}) {
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [pending, setPending] = useState(false), [error, setError] = useState(false);
  async function open(id: string) {
    if (!refresh || pending || !source) return;
    setPending(true); setError(false);
    try {
      const current = await refresh();
      if (!alive.current) return;
      const before = source.evidence.find(item => item.id === id), pin = current.source.evidence.find(item => item.id === id);
      const relation = source.relations.find(item => item.evidenceId === id), next = current.source.relations.find(item => item.evidenceId === id);
      if (current.card.id !== card.id || current.card.projectId !== card.projectId || current.card.revision !== card.revision
        || current.card.needsReview || current.card.unlinkedEvidence?.some(item => item.id === id)
        || !before || !pin || !located(pin) || identity(before) !== identity(pin)
        || !relation || !next || relation.relation !== next.relation || (relation.unknownReason ?? null) !== (next.unknownReason ?? null)) throw new AgentApiError("Historical source changed", "version_conflict", 409);
      const anchor = judgmentFileAnchor(pin), href = judgmentSourceHref(pin);
      if (anchor && onOriginal) onOriginal(anchor);
      else if (href) window.open(href, "_blank", "noopener,noreferrer");
      else setError(true);
    } catch (failure) {
      if (!alive.current) return;
      if (failure instanceof AgentApiError && ([401, 403, 404, 409, 410].includes(failure.status) || failure.code === "invalid_response")) onUnavailable();
      else setError(true);
    } finally { if (alive.current) setPending(false); }
  }
  if (!source) return <p>历史来源详情尚未载入，暂不能回跳。</p>;
  return <div aria-label={`修订 ${card.revision} 的证据关系`}>
    {source.relations.map(relation => {
      const item = source.evidence.find(item => item.id === relation.evidenceId);
      if (!item) return <p key={relation.evidenceId}>来源不可用，待复核。</p>;
      const unlinked = card.needsReview || card.unlinkedEvidence?.some(pin => pin.id === item.id);
      const name = item.displayName || (item.kind === "local_file" ? "本地文件" : item.sourceKey);
      const canOpen = located(item) && !!(judgmentSourceHref(item) || judgmentFileAnchor(item) && onOriginal);
      return <div key={item.id} className="wb-judgment-evidence">
        <strong>{labels[relation.relation]}</strong><p>{name} · 版本 {item.pinnedRevision}</p>
        <p>{item.locator.page ? `第 ${item.locator.page} 页` : "页码未知"} · {item.locator.section || item.locator.locationId || "未记录段落定位"}</p>
        <small>{depths[item.readDepth]} · {item.evidenceLevel || "证据级别未知"}</small>
        {relation.relation === "unknown" && <p>{relation.unknownReason || "原因未提供"}</p>}
        {unlinked ? <p>来源关联待复核，暂不能回跳。</p> : <button type="button" disabled={pending || !refresh || !canOpen} onClick={() => void open(item.id)}>
          打开历史原文 · {labels[relation.relation]}
        </button>}
      </div>;
    })}
    {!source.relations.length && <p>本修订没有关联证据。</p>}
    {error && <p role="status">历史原文权限或定位核对未完成，请重试。</p>}
  </div>;
}
