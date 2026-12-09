import type { LocalFileAnchor } from "./workbench-local-files-types";
import type { AgentCitation, AgentMessage, StructuredReferenceChip } from "./workbench-agent-contracts";
import { Link } from "react-router-dom";
import { publicSelectionPath } from "./public-content-source";
import { AGENT_SKILL_LABELS, normalizeRequestedSkill } from "./workbench-agent-skills";

export function AgentSkillBadge({ skill }: { skill: unknown }) {
  const name = normalizeRequestedSkill(skill);
  return name ? <span className="wb-agent-message-skill" data-kind="skill" data-skill={name} aria-label={`技能：${AGENT_SKILL_LABELS[name]}`}>@{AGENT_SKILL_LABELS[name]}</span> : null;
}

function publicReferencePath(reference: StructuredReferenceChip): string | undefined {
  if (reference.kind !== "public_selection" || !reference.dailyReportId || !reference.anchor) return;
  try { return publicSelectionPath({ dailyReportId: reference.dailyReportId, anchor: reference.anchor }); }
  catch { return; }
}

export function isSafeHttpUrl(url: string): boolean {
  if (typeof url !== "string" || url !== url.trim() || !/^https?:\/\//i.test(url) || /[\\\u0000-\u0020\u007f-\u009f]/.test(url)) return false;
  try { const parsed = new URL(url); return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname; }
  catch { return false; }
}
export function AgentCitations({ citations, onOpenReport, onOpenLocalFile }: { citations: AgentCitation[]; onOpenLocalFile?: (anchor: LocalFileAnchor) => void; onOpenReport?: (id: string, sectionId?: string) => void }) {
  return <ul className="wb-agent-citations" aria-label="回答引用">{citations.map((citation: AgentCitation & { jobId?: string }, index) => {
    const id = citation.jobId || citation.reportId, title = citation.title || citation.sourcePath || `来源 ${index + 1}`;
    let publicPath: string | undefined;
    try { if (citation.publicTarget) publicPath = publicSelectionPath(citation.publicTarget); } catch { /* Invalid targets cannot become links. */ }
    return <li key={citation.citationId || citation.resourceId || citation.url || `${id}:${index}`}>
      {citation.sourceDeleted ? <span>来源已删除</span> : citation.fileId && citation.parseVersion && citation.locationId && onOpenLocalFile ? <button type="button" onClick={() => onOpenLocalFile(citation as LocalFileAnchor)}>{title}</button> : publicPath ? <Link to={publicPath}>{title} · 定位原文</Link> : id && onOpenReport ? <button type="button" onClick={() => onOpenReport(id, citation.sectionId)}>{title}</button>
        : citation.url && isSafeHttpUrl(citation.url) ? <a href={citation.url} rel="noopener noreferrer" target="_blank">{title}</a> : <span>{title}</span>}
    </li>;
  })}</ul>;
}
export function AgentReferenceBadges({ references, onOpenReport }: { references: StructuredReferenceChip[]; onOpenReport?: (id: string, sectionId?: string) => void }) {
  return <div className="wb-agent-reference-bar">{references.map(reference => <span key={reference.id} data-ref-id={reference.id} data-kind={reference.kind} className="wb-agent-reference-chip">
    {publicReferencePath(reference) ? <Link to={publicReferencePath(reference)!}>{reference.label} · 定位原文</Link> : reference.reportId && onOpenReport ? <button type="button" onClick={() => onOpenReport(reference.reportId!, reference.sectionId)}>{reference.label}</button> : <span>{reference.label}</span>}
  </span>)}</div>;
}
export default function WorkbenchAgentMessage({ message, onOpenReport, onOpenLocalFile, streaming = false }: {
  message: AgentMessage; onOpenLocalFile?: (anchor: LocalFileAnchor) => void; onOpenReport?: (id: string, sectionId?: string) => void; streaming?: boolean;
}) {
  return <article className={`wb-agent-message wb-agent-message-${message.role}`} data-message-id={message.messageId} aria-label={message.role === "user" ? "你的消息" : "助手消息"}>
    <div className="wb-agent-message-label">{message.role === "user" ? "你" : message.role === "system" ? "系统" : "助手"}{streaming && " · 正在回答"}
      {message.role === "user" && !message.sourceRedacted && <AgentSkillBadge skill={message.requestedSkill} />}
    </div>
    {message.sourceRedacted ? <><p>该消息引用的原始来源已过期或删除，正文已隐藏。</p>{message.citations?.some(citation => citation.sourceDeleted) && <p>来源已删除</p>}</> : <>
      <div className="wb-agent-message-body" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{message.body}</div>
      {!!message.references?.length && <AgentReferenceBadges references={message.references} onOpenReport={onOpenReport} />}
      {message.citationNotice && <p className="wb-agent-meta">{message.citationNotice}</p>}
      {!!message.citations?.length && <AgentCitations citations={message.citations} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} />}
    </>}
  </article>;
}
