import { useContext } from "react";
import { ArrowUpRight } from "lucide-react";
import { SelectionExcerpts, selectionKey } from "./AgentSelectionContext";
import Markdown from "react-markdown";
import type { ReactNode } from "react";
import remarkGfm from "remark-gfm";
import { citationMatches, inlineCitationPlugin, prepareCitationMarkdown, visibleCitationText, MARKDOWN_CITATIONS } from "./workbench-inline-citations";
import { WorkbenchAnswerMarkdown, hasAnswerMarkdown, markdownGroups } from "./WorkbenchAnswerMarkdown";
import { isSafeHttpUrl } from "../shell/safe-http-url";
import { agentCitationIdentity } from "./workbench-agent-paragraphs";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import type { AgentCitation, AgentMessage, AgentParagraph, StructuredReferenceChip } from "./workbench-agent-contracts";
import { Link } from "react-router-dom";
import { publicSelectionPath } from "./public-content-source";
import { AgentSkillBadge } from "./WorkbenchAgentSkillBadge";
import { CardCitationDetails, CardCitationDetailsList } from "./CardCitationDetails";

function publicReferencePath(reference: StructuredReferenceChip): string | undefined {
  if (reference.kind !== "public_selection" || !reference.dailyReportId || !reference.anchor) return;
  try { return publicSelectionPath({ dailyReportId: reference.dailyReportId, anchor: reference.anchor }); }
  catch { return; }
}

function SelectionQuote({ reference }: { reference: StructuredReferenceChip }) {
  const excerpts = useContext(SelectionExcerpts);
  const path = publicReferencePath(reference);
  if (!path) return <span className="wb-message-quote"><span>{reference.label}</span></span>;
  const day = /^daily:(\d{4}-\d{2}-\d{2})@/.exec(reference.dailyReportId || "")?.[1];
  const text = excerpts?.get(selectionKey(reference)) || (day ? `日报 · ${day.replaceAll("-", ".")}` : reference.label);
  // A navigation in the floating reader would discard the conversation and its draft.
  const action = excerpts ? "在新标签页定位原文" : "定位原文";
  return <Link className="wb-message-quote" to={path} title={action} aria-label={`${text}，${action}`}
    target={excerpts ? "_blank" : undefined} rel={excerpts ? "noopener noreferrer" : undefined}>
    <span>{text}</span><ArrowUpRight size={15} aria-hidden />
  </Link>;
}

export function AgentCitations({ citations, onOpenReport, onOpenLocalFile }: { citations: AgentCitation[]; onOpenLocalFile?: (anchor: LocalFileAnchor) => void; onOpenReport?: (id: string, sectionId?: string) => void }) {
  return <ul className="wb-agent-citations" aria-label="回答引用">{citations.map((citation: AgentCitation & { jobId?: string }, index) => {
    const id = citation.jobId || citation.reportId, title = citation.title || citation.sourcePath || `来源 ${index + 1}`;
    let publicPath: string | undefined;
    try { if (citation.publicTarget) publicPath = publicSelectionPath(citation.publicTarget); } catch { /* Invalid targets cannot become links. */ }
    return <li key={citation.citationId || citation.resourceId || citation.url || `${id}:${index}`}>
      {citation.sourceDeleted ? <span>来源已删除</span> : citation.fileId && citation.parseVersion && citation.locationId && onOpenLocalFile ? <button type="button" onClick={() => onOpenLocalFile(citation as LocalFileAnchor)}>{title}</button> : publicPath ? <Link to={publicPath} title="定位原文" aria-label={`${title} · 定位原文`}>{title}<ArrowUpRight size={14} aria-hidden /></Link> : id && onOpenReport ? <button type="button" onClick={() => onOpenReport(id, citation.sectionId)}>{title}</button>
        : citation.url && isSafeHttpUrl(citation.url) ? <a href={citation.url} rel="noopener noreferrer" target="_blank">{title}</a> : <span>{title}</span>}
      <CardCitationDetails citation={citation} />
    </li>;
  })}</ul>;
}
export function AgentReferenceBadges({ references, onOpenReport }: { references: StructuredReferenceChip[]; onOpenReport?: (id: string, sectionId?: string) => void }) {
  return <div className="wb-agent-reference-bar">{references.map(reference => <span key={reference.id} data-ref-id={reference.id} data-kind={reference.kind} className="wb-agent-reference-chip">
    {reference.reportId && onOpenReport ? <button type="button" onClick={() => onOpenReport(reference.reportId!, reference.sectionId)}>{reference.label}</button> : <span>{reference.label}</span>}
  </span>)}</div>;
}
type CitationCallbacks = { onOpenLocalFile?: (anchor: LocalFileAnchor) => void; onOpenReport?: (id: string, sectionId?: string) => void };
type CitationTarget = { kind: "deleted" } | { kind: "local" } | { kind: "public"; href: string } | { kind: "external"; href: string } | { kind: "report"; id: string };
function paragraphCitationTarget(citation: AgentCitation & { jobId?: string }, callbacks: CitationCallbacks): CitationTarget | undefined {
  if (citation.sourceDeleted) return { kind: "deleted" };
  if ([citation.fileId, citation.parseVersion, citation.locationId].every(value => typeof value === "string" && value.length > 0) && callbacks.onOpenLocalFile) return { kind: "local" };
  if (citation.publicTarget) {
    try { return { kind: "public", href: publicSelectionPath(citation.publicTarget) }; } catch { /* An invalid target is not an entry. */ }
  }
  const id = citation.jobId || citation.reportId;
  if (typeof id === "string" && id && callbacks.onOpenReport) return { kind: "report", id };
  if (typeof citation.url === "string" && isSafeHttpUrl(citation.url)) return { kind: "external", href: citation.url };
}
function ParagraphAnswer({ paragraphs, ...callbacks }: { paragraphs: AgentParagraph[] } & CitationCallbacks) {
  const numbers = new Map<string, number>(), unavailable = new Set<string>();
  for (const paragraph of paragraphs) for (const citation of paragraph.citations) {
    const identity = agentCitationIdentity(citation);
    if (identity && citation.sourceDeleted) unavailable.add(identity);
  }
  return <div className="wb-agent-paragraphs">{markdownGroups(paragraphs).map(({ text, parts }) =>
    <div className="wb-agent-paragraph" key={parts[0].key} data-paragraph-index={parts[0].key}>
      <WorkbenchAnswerMarkdown text={text} />
      {parts.map(({ paragraph, index, key }) => {
        const seen = new Set<string>();
        const sources = paragraph.citations.flatMap(citation => {
          const identity = agentCitationIdentity(citation), target = paragraphCitationTarget(citation, callbacks);
          if (!identity || !target || seen.has(identity)) return [];
          seen.add(identity);
          if (!numbers.has(identity)) numbers.set(identity, numbers.size + 1);
          return [{ citation, identity, target: unavailable.has(identity) ? { kind: "deleted" as const } : target, number: numbers.get(identity)! }];
        });
        return <div key={key} data-paragraph-index={key === parts[0].key ? undefined : key}>
          {sources.length > 0 && <ul className="wb-agent-citations wb-agent-paragraph-citations" aria-label={`第 ${index + 1} 段来源`}>{sources.map(({ citation, identity, target, number }) => {
            const label = `来源 ${number}`, title = citation.title || citation.sourcePath || undefined;
            return <li key={identity}>{target.kind === "deleted" ? <span className="wb-agent-citation-unavailable">来源已删除</span>
              : target.kind === "local" ? <button className="wb-agent-citation-chip" type="button" title={title} onClick={() => callbacks.onOpenLocalFile!(citation as LocalFileAnchor)}>{label}</button>
              : target.kind === "report" ? <button className="wb-agent-citation-chip" type="button" title={title} onClick={() => callbacks.onOpenReport!(target.id, citation.sectionId)}>{label}</button>
              : target.kind === "public" ? <Link className="wb-agent-citation-chip" to={target.href} title={title}>{label}</Link>
              : <a className="wb-agent-citation-chip" href={target.href} title={title} rel="noopener noreferrer" target="_blank">{label}</a>}</li>;
          })}</ul>}
        </div>;
      })}
    </div>
  )}</div>;
}
function InlineAnswer({ message, streaming, ...callbacks }: { message: AgentMessage; streaming: boolean } & CitationCallbacks) {
  // The bindings belong only to this answer. Never resolve IDs from session/current retrieval state.
  const bindings = new Map<string, AgentCitation>(), numbers = new Map<string, number>();
  for (const citation of [...(message.citations || []), ...(message.paragraphs || []).flatMap(p => p.citations)]) {
    if (citation.citationSourceId) bindings.set(citation.citationSourceId, citation);
  }
  const text = visibleCitationText(message.body, streaming);
  const prepared = prepareCitationMarkdown(text, streaming);
  if (!text.includes("{{cite:") && prepared.text === text) return <WorkbenchAnswerMarkdown text={text} />;
  const numberFor = (source: string) => {
    const citation = bindings.get(source), target = citation && paragraphCitationTarget(citation, callbacks);
    if (!citation || !target || target.kind === "deleted") return;
    const key = agentCitationIdentity(citation);
    if (!key) return;
    if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
    return numbers.get(key);
  };
  function renderCitation(source: string, number: unknown, children: ReactNode) {
    const citation = bindings.get(source), target = citation && paragraphCitationTarget(citation, callbacks);
    if (!citation || !target || target.kind === "deleted" || number === undefined) return <span className="wb-agent-citation-unavailable">引用不可用</span>;
    const props = { className: "wb-agent-citation-chip", title: citation.title || citation.sourcePath || undefined, "aria-label": `来源 ${number}` };
    return target.kind === "local" ? <button {...props} type="button" onClick={() => callbacks.onOpenLocalFile!(citation as LocalFileAnchor)}>{children}</button>
      : target.kind === "report" ? <button {...props} type="button" onClick={() => callbacks.onOpenReport!(target.id, citation.sectionId)}>{children}</button>
      : target.kind === "public" ? <Link {...props} to={target.href}>{children}</Link>
      : <a {...props} href={target.href} rel="noopener noreferrer" target="_blank">{children}</a>;
  }
  if (!hasAnswerMarkdown(text) && prepared.text === text) {
    const parts: ReactNode[] = []; let previous = 0;
    for (const match of citationMatches(text)) {
      parts.push(text.slice(previous, match.index));
      const number = numberFor(match[1]);
      parts.push(<span key={match.index}>{renderCitation(match[1],number,number === undefined ? "引用不可用" : `〔${number}〕`)}</span>);
      previous = match.index + match[0].length;
    }
    parts.push(text.slice(previous));
    return <div className="wb-agent-message-body wb-agent-inline-answer" style={{whiteSpace:"pre-wrap"}}>{parts}</div>;
  }
  const plugin = inlineCitationPlugin(prepared.text, numberFor);
  return <div className="wb-agent-message-body wb-agent-inline-answer"><Markdown skipHtml={false} remarkPlugins={[remarkGfm, plugin, prepared.restore]} components={{
    img: ({ alt }) => <>{alt}</>,
    table: ({ children }) => <div className="research-assistant-table" role="region" aria-label="回答表格" tabIndex={0}><table>{children}</table></div>,
    a: ({ href, children, node }) => {
      const source = node?.properties["data-citation-source"];
      if (typeof source !== "string") return href && isSafeHttpUrl(href) ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>;
      return renderCitation(source, node?.properties["data-citation-number"], children);
    },
  }}>{prepared.text}</Markdown></div>;
}
export default function WorkbenchAgentMessage({ message, onOpenReport, onOpenLocalFile, streaming = false }: {
  message: AgentMessage; onOpenLocalFile?: (anchor: LocalFileAnchor) => void; onOpenReport?: (id: string, sectionId?: string) => void; streaming?: boolean;
}) {
  const paragraphAnswer = message.role === "assistant" && message.paragraphs !== undefined;
  const selections = message.references?.filter(ref => ref.kind === "public_selection")
    .map(reference => <SelectionQuote key={reference.id} reference={reference} />);
  const attachments = message.references?.filter(ref => ref.kind !== "public_selection");
  return <article className={`wb-agent-message wb-agent-message-${message.role}`} data-message-id={message.messageId} aria-busy={streaming || undefined} aria-label={message.role === "user" ? "你的消息" : "助手消息"}>
    {message.role === "system" && <div className="wb-agent-message-label">系统</div>}
    {message.role === "user" && !message.sourceRedacted && message.requestedSkill &&
      <div className="wb-agent-message-label"><AgentSkillBadge skill={message.requestedSkill} /></div>}
    {message.sourceRedacted ? <><p>该消息引用的原始来源已过期或删除，正文已隐藏。</p>{(message.citations?.some(citation => citation.sourceDeleted) || message.paragraphs?.some(paragraph => paragraph.citations.some(citation => citation.sourceDeleted))) && <p>来源已删除</p>}</> : <>
      {message.role === "assistant" && message.answerKind === "retrieval_only" && <aside className="wb-agent-stream-warning">
        <strong>未生成综合回答，以下仅为检索材料。</strong>
        <p>可查看原始来源，核对本次用量后，稍后重新提问或修改问题再发送。</p>
      </aside>}
      {message.role === "assistant" && message.answerFormat === MARKDOWN_CITATIONS ?
      <InlineAnswer message={message} streaming={streaming} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} /> : paragraphAnswer ?
      <ParagraphAnswer paragraphs={message.paragraphs!} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} /> : <>
      {message.role === "assistant" ? <><WorkbenchAnswerMarkdown text={message.body} />{selections}</>
        : <div className="wb-agent-message-body">
          {selections}
          <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{message.body}</div>
        </div>}
      {!!attachments?.length && <AgentReferenceBadges references={attachments} onOpenReport={onOpenReport} />}
      {message.citationNotice && <p className="wb-agent-meta">{message.citationNotice}</p>}
      {!!message.citations?.length && <AgentCitations citations={message.citations} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} />}
      </>}
      {message.role === "assistant" && (paragraphAnswer || message.answerFormat === MARKDOWN_CITATIONS) &&
        <CardCitationDetailsList citations={[...(message.citations || []), ...(message.paragraphs || []).flatMap(p => p.citations)]} />}
    </>}
  </article>;
}
