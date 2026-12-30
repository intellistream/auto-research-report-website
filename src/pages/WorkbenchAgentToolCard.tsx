import WorkbenchResearchScope from "./WorkbenchResearchScope";
import { stageLabel } from "./workbench-job-stages";
import WorkbenchAgentUsage from "./WorkbenchAgentUsage";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import { useState, type ReactNode } from "react";
import { deferredPanel } from "./WorkbenchDeferredPanel";
import { AgentSkillBadge } from "./WorkbenchAgentSkillBadge";
import type { NoteLookupPage } from "./agent-note-results";
import type { Study } from "./workbench-api";
import { agentTurnErrorMessage, projectAgentDiagnostics } from "./workbench-agent-contracts";
import { RefreshCw } from "lucide-react";
import type { AgentThinkingPhase, AgentThinkingStatus, AgentUsageSummary, MemberRole, ResearchCard, ResearchDays, RetrievalTraceHit, StructuredReferenceChip, WorkbenchMemoryProposalProps } from "./workbench-agent-contracts";
import WorkbenchDeepResearchMaterials from "./WorkbenchDeepResearchMaterials";
import { isDeepMaterialReference, type DeepMaterialsClient, type DeepMaterialsState } from "./workbench-deep-materials";
import { THINKING_PHASE_LABELS, RESEARCH_DAYS, RECEIPT_LOOKUP_MESSAGES, researchReportAvailability, normalizeResearchQuery, validResearchQuery, type AgentFailureRecord, type AgentToolCallState, type LocalResearchDraft } from "./workbench-agent-state";
import { AGENT_SKILL_LABELS, normalizeRequestedSkill } from "./workbench-agent-skills";
import { dateText } from "./workbench-ui";
import { parseResearchQuality, researchQualityCopy, researchReasonLabel, researchRequirementLabel, researchTitle } from "./workbench-quality";

const WorkbenchMemoryProposal = deferredPanel(() => import("./WorkbenchMemoryProposal"), "正在读取记忆建议");

export function AgentRecoveryActions({ code, turnId, traceId, fallback, codeLabel = "错误码", disabled, refreshDisabled = disabled,
  onStartNewSession, onRefresh, refreshLabel = "刷新状态", showDiagnostics = true, children }: {
  code?: unknown; turnId?: unknown; traceId?: unknown; fallback?: string; codeLabel?: string;
  disabled?: boolean; refreshDisabled?: boolean; onStartNewSession?: () => void; onRefresh?: () => void;
  refreshLabel?: string; showDiagnostics?: boolean; children?: ReactNode;
}) {
  const diagnostics = projectAgentDiagnostics({ code, turnId, traceId }, fallback);
  const [result, setResult] = useState("");
  const [copying, setCopying] = useState(false);
  async function copyFeedback() {
    if (copying || disabled) return;
    setCopying(true);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText([`code=${diagnostics.code}`, ...(diagnostics.turnId ? [`turnId=${diagnostics.turnId}`] : []),
        ...(diagnostics.traceId ? [`traceId=${diagnostics.traceId}`] : [])].join("\n"));
      setResult("反馈信息已复制");
    } catch { setResult("复制失败，请手动选取上方编号。"); }
    finally { setCopying(false); }
  }
  return <>
    <div className="wb-agent-turn-actions">{children}
      {onStartNewSession && <button type="button" disabled={disabled} onClick={onStartNewSession}>新建对话继续提问</button>}
      {onRefresh && <button type="button" className="wb-agent-refresh-answer" aria-label={refreshLabel} title="刷新状态" disabled={refreshDisabled} onClick={onRefresh}>
        <RefreshCw size={14} aria-hidden />刷新状态</button>}
    </div>
    {showDiagnostics && <div className="wb-agent-turn-diagnostics" aria-label="反馈诊断信息">
      <span>{codeLabel}：<code>{diagnostics.code}</code></span>
      {diagnostics.turnId && <span>任务编号：<code>{diagnostics.turnId}</code></span>}
      {diagnostics.traceId && <span>追踪编号：<code>{diagnostics.traceId}</code></span>}
      <button type="button" disabled={copying || disabled} onClick={() => void copyFeedback()}>复制反馈信息</button>
      {result && <span role="status">{result}</span>}
    </div>}
  </>;
}

export function ThinkingPhaseCard({ phase, status }: { phase: AgentThinkingPhase; status?: AgentThinkingStatus }) {
  if (!Object.hasOwn(THINKING_PHASE_LABELS, phase)) return null;
  return <div className="wb-agent-thinking-card assistant-thinking" role="status">{THINKING_PHASE_LABELS[phase]}{status === "completed" ? " · 已完成" : "…"}</div>;
}
export function ToolStepCard({ call }: { call: AgentToolCallState }) {
  const skill = normalizeRequestedSkill(call.tool);
  // Unknown execution tools get fixed copy, not their name, arguments or output.
  const label = skill ? AGENT_SKILL_LABELS[skill] : "读取资料";
  return <p className="wb-agent-meta" role="status" data-state={call.status}>
    {label} · {call.status === "started" ? "进行中" : call.status === "pending_confirmation" ? "等待确认" : "已返回"}
  </p>;
}
export function RetrievalTraceCard({ hits, sourceArchived, summary, onOpenReport, onOpenLocalFile }: {
  hits?: RetrievalTraceHit[]; onOpenLocalFile?: (anchor: LocalFileAnchor) => void; sourceArchived?: boolean; summary?: string; onOpenReport?: (id: string, sectionId?: string) => void;
}) {
  return <details className="wb-agent-retrieval-card" aria-label="检索来源"><summary>{hits?.length === 0 && summary ? "查看检索范围" : hits ? `已检索 ${hits.length} 条资料` : "检索结果待确认"}</summary>
    <p className="wb-agent-meta">检索相关性表示资料与查询的匹配程度，不代表事实准确性。</p>
    {summary && <p>{summary}</p>}
    {sourceArchived && <span className="wb-agent-archived-badge">原文已归档</span>}
    <ul>{hits?.map((hit, index) => <li key={`${hit.resourceId}:${index}`}>
      <strong>{hit.title || "未命名来源"}</strong><p>{hit.sourcePath}</p>
      <p className="wb-agent-meta">模型 {hit.modelId || "未提供"} · 层级 {hit.level}</p>
      <span className="wb-agent-relevance-badge">检索相关性：{typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score.toFixed(3) : "未提供"}</span>
      {hit.sourceArchived && <span className="wb-agent-archived-badge">原文已归档</span>}
      <p>{hit.text}</p>
      {hit.fileId && hit.parseVersion && hit.locationId && onOpenLocalFile && <button onClick={() => onOpenLocalFile(hit as LocalFileAnchor)}>查看文件原文</button>}
      {hit.reportId && onOpenReport && <button onClick={() => onOpenReport(hit.reportId!, hit.sectionId)}>查看来源章节</button>}
    </li>)}</ul>
  </details>;
}
export function NoteLookupCard({ page, disabled, onNext, onReference }: {
  page: NoteLookupPage; disabled?: boolean; onNext?: () => void; onReference?: (id: string) => void;
}) {
  return <section className="wb-agent-retrieval-card" aria-label="本人笔记检索结果">
    <h3>本页匹配 {page.returnedNotes} 条笔记</h3>
    <p className="wb-agent-meta">本页已检查 {page.scannedNotes} 条候选；页数和结果会随笔记更新而变化。</p>
    {!page.notes.length && <p>{page.hasMore ? "本页没有匹配，仍有笔记尚未检索。" : "本次查询未找到更多匹配笔记。"}</p>}
    <ul>{page.notes.map(note => <li key={note.noteId}>
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{note.note_markdown || "（此笔记没有补充文字）"}</p>
      {note.sourceArchived ? <p>原文已归档，仅展示保留的本人笔记。</p> : note.highlight_text && <blockquote style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{note.highlight_text}</blockquote>}
      {note.textTruncated && <p className="wb-agent-meta">内容较长，本次仅展示部分文本。</p>}
      {onReference && <button disabled={disabled} onClick={() => onReference(note.noteId)}>引用这条笔记提问</button>}
    </li>)}</ul>
    {page.hasMore && onNext && <button disabled={disabled} onClick={onNext}>准备检索下一页</button>}
    {page.hasMore && <p className="wb-agent-meta">继续检索会准备新的提问，点击发送后才执行。</p>}
  </section>;
}

export interface ResearchConfirmCardProps {
  materialsClient?: DeepMaterialsClient; materialReferences?: StructuredReferenceChip[]; materialsProjectId?: string | null; sessionId?: string;
  card: ResearchCard | LocalResearchDraft; projects: Study[]; standalone: boolean; memberRole?: MemberRole;
  usage?: AgentUsageSummary | null; busy?: boolean; disabled?: boolean;
  onConfirm: (input: LocalResearchDraft) => void; onPrepare?: (input: LocalResearchDraft) => void; onCancel: () => void;
  onStart?: (input: LocalResearchDraft) => void;
}
export function ResearchConfirmCard({ card, projects, standalone, memberRole, usage, busy, disabled, onConfirm, onPrepare, onCancel, onStart, materialsClient, materialReferences = [], materialsProjectId, sessionId }: ResearchConfirmCardProps) {
  const serverCard = "callId" in card ? card : undefined;
  const localCard = "callId" in card ? undefined : card;
  const needsExplicitProject = standalone || !card.projectId;
  const [projectId, setProjectId] = useState(needsExplicitProject ? "" : card.projectId);
  const [query, setQuery] = useState(card.query), [days, setDays] = useState<ResearchDays>(card.days);
  const [chosen, setChosen] = useState(!needsExplicitProject);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [materialState, setMaterialState] = useState<DeepMaterialsState>({ choices: [], ready: false, dirty: false });
  const [materialMode, setMaterialMode] = useState<"public" | "private">(localCard?.materialMode === "private" ? "private" : "public");
  const [actionId] = useState(() => localCard?.actionId || crypto.randomUUID());
  const [publicTitleChecked, setPublicTitleChecked] = useState(false);
  const parent = localCard?.parent;
  const withMaterials = materialMode === "private" || !!serverCard?.manifestId || materialReferences.some(isDeepMaterialReference) || materialsOpen;
  const materialScopeMatches = projectId === (materialsProjectId === undefined ? standalone ? null : card.projectId : materialsProjectId);
  const queryValid = validResearchQuery(query), projectValid = projects.some(project => project.id === projectId);
  const quota = serverCard?.quota, track1 = usage?.track1;
  const remaining = quota?.remainingDaily ?? (track1 ? Math.max(0, track1.dailyGenerationLimit - track1.charged) : undefined);
  const readonly = memberRole === "viewer", input: LocalResearchDraft = { projectId, query: normalizeResearchQuery(query), days,
    ...(materialMode === "private" ? { materialMode, actionId } : {}), ...(parent ? { parent } : {}),
    ...(withMaterials ? { materialChoices: materialState.choices } : {}) };
  const expired = serverCard && serverCard.confirmationExpiresAt * (serverCard.confirmationExpiresAt < 1e12 ? 1000 : 1) <= Date.now();
  const blocked = disabled || busy || readonly || !chosen || !projectValid || !queryValid || !!parent && !publicTitleChecked;
  const changed = !!serverCard && (projectId !== serverCard.projectId || input.query !== serverCard.query || days !== serverCard.days
    || !!serverCard.rebuildRequired || withMaterials && (!serverCard.manifestId || materialState.dirty));
  const materialsBlocked = withMaterials && (!materialScopeMatches || !materialsClient || !materialState.ready || materialState.projectId !== projectId || materialState.manifestId !== serverCard?.manifestId
    || materialState.sessionId !== (serverCard?.sessionId ?? sessionId) || materialState.manifestRevision !== serverCard?.manifestRevision || materialState.manifestDigest !== serverCard?.manifestDigest
    || materialState.choices.some(item => item.selection.selected !== false && (item.unavailable || item.selection.kind === "author_fact" && !item.fullText)));
  return <section className="wb-agent-research-confirmation" aria-label="深度研究确认" data-call-id={serverCard?.callId}><h3>深度研究</h3>
    {parent && <div aria-label="问题卡转深研预览"><p>父问题卡 {parent.artifactId} · revision {parent.revision}</p>
      <details><summary>可重新选择的来源</summary><ul>{parent.evidenceIds.map(id => <li key={id}>{id}</li>)}</ul></details>
      <p>填写可公开检索的题目并核对时间范围，下方来源需重新选择。问题卡全文和局部技能判断不会自动加入。</p>
      <label><input type="checkbox" checked={publicTitleChecked} onChange={e => setPublicTitleChecked(e.target.checked)} />我已核对题目可以用于公开检索</label></div>}
    {needsExplicitProject && <p>请选择报告归属的目标项目。</p>}
    <label>目标项目<select aria-label="目标项目" value={projectId} disabled={busy || readonly} onChange={event => { setProjectId(event.target.value); setChosen(true); }}>
      <option value="">请选择目标项目</option>{projects.map(project => <option value={project.id} key={project.id}>{project.name}</option>)}
    </select></label>
    <label>研究问题<textarea aria-label="研究问题" value={query} disabled={busy || readonly} onChange={event => { setQuery(event.target.value); setPublicTitleChecked(false); }} /></label>
    {!serverCard && <fieldset disabled={disabled || busy || readonly}><legend>研究材料用途</legend>
      <label><input type="radio" name={`material-mode-${actionId}`} checked={materialMode === "public"} onChange={() => { setMaterialMode("public"); setMaterialsOpen(true); }} />仅公开检索（私有材料未送）</label>
      <label><input type="radio" name={`material-mode-${actionId}`} checked={materialMode === "private"} onChange={() => setMaterialMode("private")} />显式使用私有材料比较</label>
    </fieldset>}
    {!queryValid && <p role="status">请输入 2–120 个字符，且包含文字或数字。</p>}
    <label>时间范围<select aria-label="研究时间范围" value={days} disabled={busy || readonly} onChange={event => setDays(Number(event.target.value) as ResearchDays)}>
      {RESEARCH_DAYS.map(value => <option key={value} value={value}>{value} 天</option>)}</select></label>
    {materialsClient && !withMaterials && <button type="button" disabled={blocked || !materialScopeMatches} onClick={() => setMaterialsOpen(true)}>选择研究材料</button>}
    {materialsClient && projectValid && chosen && !materialScopeMatches && <p role="status">请先将对话归属到目标项目，再核对该项目的材料。</p>}
    {withMaterials && materialScopeMatches && materialsClient && projectValid && chosen && <WorkbenchDeepResearchMaterials key={`${projectId}:${serverCard?.callId ?? "local"}`} client={materialsClient}
      projectId={projectId} sessionId={serverCard?.sessionId ?? sessionId} references={materialReferences}
      card={serverCard?.projectId === projectId ? serverCard : undefined} disabled={disabled || busy || readonly} onChange={setMaterialState} />}
    <p className="wb-agent-confirm-eta">预计需要十几分钟。点击开始研究后会消耗 1 次研究次数。</p>
    <WorkbenchAgentUsage usage={usage ?? null} confirmation={{ remaining, activeFull: !!quota && quota.remainingActive <= 0 }} />
    {readonly && <p className="wb-agent-readonly-banner">当前账号为只读权限，不能发起研究。</p>}
    {expired && <p role="status">确认已过期，开始研究时将重新核对。</p>}
    {serverCard?.lastErrorCode && <p role="status">上次请求未能执行，请核对后重试。</p>}
    {changed && <p role="status">将按修改后的问题与范围开始研究。</p>}
    {withMaterials && <p className="wb-deep-scope" role="note">{materialMode === "private"
      ? "将先生成私有确认卡，核对提供方、摘录和预算后再批准。题目将走公开检索，私有原话只用于最后比较。服务未启用时停留在此，不自动发送。"
      : "本次只检索公开资料，私有材料不会传给当前研究引擎，未传输、未消费。请按此范围确认费用或取消。"}</p>}
    {materialMode === "private" && !materialState.choices.some(c => c.selection.selected !== false && c.selection.expectedUse === "private_context" && !c.unavailable)
      && <p role="status">请至少选择一项有效私有材料。</p>}
    {localCard?.privateError && <p role="alert">{localCard.privateError}</p>}
    <div className="wb-agent-confirm-actions">
      {withMaterials ? <>
        {(!serverCard?.manifestId || changed || expired) && <button disabled={blocked || materialsBlocked || materialMode === "private" && !materialState.choices.some(c => c.selection.selected !== false && c.selection.expectedUse === "private_context" && !c.unavailable)} onClick={() => onPrepare?.(input)}>核对材料并生成确认卡</button>}
        {materialMode === "public" && <button className="wb-agent-primary" disabled={blocked || materialsBlocked || !serverCard?.manifestId || !serverCard.confirmationHash || changed || expired
          || remaining === 0 || !!quota && quota.remainingActive <= 0} onClick={() => onConfirm({ projectId, query: input.query, days })}>开始研究</button>}
      </> : onStart ? <button className="wb-agent-primary" disabled={blocked || remaining === 0 || (quota && quota.remainingActive <= 0)} onClick={() => onStart(input)}>开始研究</button> : <>
        {onPrepare && (!serverCard || changed || expired) && <button disabled={blocked} onClick={() => onPrepare(input)}>准备确认卡</button>}
        <button className="wb-agent-primary" disabled={blocked || !serverCard || changed || expired || remaining === 0 || (quota && quota.remainingActive <= 0)} onClick={() => onConfirm(input)}>开始研究</button></>}
      <button className="wb-agent-cancel" disabled={busy} onClick={onCancel}>取消</button>
    </div>
  </section>;
}
const progressLabels: Record<string, string> = {
  queued: "排队中", ready: "研究文件已生成", archived: "已归档", failed: "执行失败", deleted: "已删除",
  confirming: "正在确认研究状态", confirmed: "已确认，等待调度", rejected: "已取消研究草稿", expired: "确认已过期",
};
function progressLabel(phase: string) {
  return stageLabel(phase) ?? (Object.hasOwn(progressLabels, phase) ? progressLabels[phase] : "等待服务端更新进度");
}
export function ResearchProgressCard({ card, onOpenReport, onRefresh }: { card: ResearchCard; onOpenReport: (id: string) => void; onRefresh?: () => void }) {
  const { phase: reportedPhase, archived, deleted, complete, readableId } = researchReportAvailability(card);
  const phase = /^supplementing(?:_\d+)?$/.test(reportedPhase) ? "supplementing" : reportedPhase;
  const quality = parseResearchQuality(card), copy = researchQualityCopy[quality.qualityStatus];
  // Delivery and review are separate. Never promote a needs_revision receipt
  // just because the file exists or question-coverage metrics say sufficient.
  const disclosure = card.resultState ?? card.job?.resultState;
  const resultCopy = disclosure === "needs_revision" ? { status: "正文待修订", description: "已有正文仍待修订，尚未通过复核。", open: "查看待修订稿" }
    : disclosure === "evidence_only" ? { status: "仅有证据摘录", description: "综合正文未达标，已有材料可供核对。", open: "查看已有材料" }
    : disclosure === "quality_unverified" ? { status: "成品质量尚未确认", description: "请核对正文与证据边界。", open: "查看已有结果" } : copy;
  const title = researchTitle(card.title, card.query);
  const job = card.job;
  const bound = card.reportReady === true && card.jobId && job && job.status === "complete" && job.id === card.jobId && job.reportId === readableId
    && card.reportId === readableId && job.studyId === card.studyId && card.studyId === card.projectId
    && !job.reportExpired && !job.reportArchived && !job.deleteState;
  const [draft, setDraft] = useState<{ query: string; days: ResearchDays; action: string } | null>(null);
  return <section className="wb-agent-research-progress" aria-label="研究进度" data-call-id={card.callId} tabIndex={-1} data-quality={complete ? quality.qualityStatus : undefined}><h3 style={{ overflowWrap: "anywhere" }}>{title}</h3>
    <AgentSkillBadge skill={card.toolName} />
    {title !== card.query && <details><summary>完整原提问</summary><p style={{ overflowWrap: "anywhere" }}>{card.query}</p></details>}
    <p role="status">{archived ? "已归档" : deleted ? "已删除" : complete ? resultCopy.status : progressLabel(phase)}</p>
    {card.jobStatus === "running" && typeof card.job?.updatedAt === "string" && Number.isFinite(Date.parse(card.job.updatedAt)) && <p className="wb-agent-meta">最近更新：{dateText(card.job.updatedAt)}</p>}
    {readableId && <WorkbenchResearchScope scope={bound ? job?.researchScope : undefined} />}
    {complete && <div aria-label="研究质量">
      <p>{resultCopy.description}</p>
      {quality.bodyProduced === false && <p>本次未形成有证据支持的实质正文。</p>}
      {quality.missingRequirements.length > 0 && <div role="note" aria-label="未回答项与缺项"><strong>未回答项与缺项</strong><ul>{quality.missingRequirements.map(code => <li key={code}>{researchRequirementLabel(code)}</li>)}</ul></div>}
      {quality.reasonCodes.length > 0 && <div aria-label="研究限制与停止原因"><strong>研究限制与停止原因</strong><ul>{quality.reasonCodes.map(code => <li key={code}>{researchReasonLabel(code)}</li>)}</ul></div>}
      {Object.keys(quality.evidence).length > 0 && <p className="wb-agent-meta">检索到论文 {quality.evidence.papersRetrieved} 篇 · 已核查阅读 {quality.evidence.papersRead} 篇 · 直接来源 {quality.evidence.directSources} 项 · 间接参考 {quality.evidence.relatedSources} 项</p>}
    </div>}
    <ol className="wb-agent-progress-stages">{["searching", "analyzing", "synthesizing", "reviewing", "rendering", "archiving"].map(stage => <li className="wb-agent-progress-stage" key={stage}
      aria-current={phase === stage ? "step" : undefined} data-state={card.stageHistory?.includes(stage) && phase !== stage ? "visited" : "pending"}>{stageLabel(stage)}{card.stageHistory?.includes(stage) && phase !== stage && <span>曾进入</span>}</li>)}</ol>
    <div className="wb-agent-progress-badges">{(phase === "supplementing" || phase === "revising") && <span className="wb-agent-revision-badge">{stageLabel(phase)}</span>}
      {(card.reportArchived || phase === "archived") && <span className="wb-agent-archived-badge">原文已归档</span>}</div>
    {(card.errorCode || card.lastErrorCode) && <><p role="alert">报告生成暂时失败，请刷新查看任务状态。</p><details><summary>诊断详情</summary>{projectAgentDiagnostics({ code: card.errorCode || card.lastErrorCode }).code}</details></>}
    {card.reason && <p>{/[\u3400-\u9fff]/.test(card.reason) ? card.reason : "任务未能完成，请稍后重试。"}</p>}
    {readableId && <button className="wb-agent-open-report" onClick={() => onOpenReport(readableId)}>{resultCopy.open}</button>}
    {complete && quality.nextActions.length > 0 && <div aria-label="后续研究建议"><p>后续建议（仅准备草稿）</p>{quality.nextActions.map(item => <button key={item.action} onClick={() => setDraft({ query: card.query,
      days: item.action === "expand_days" ? RESEARCH_DAYS.find(days => days > card.days) ?? 365 : card.days, action: item.action })}>{item.label}</button>)}</div>}
    {complete && draft && <section aria-label="新研究草稿"><h4>新研究草稿</h4>
      <p>{draft.action === "expand_days" ? "已为草稿扩大时间范围，请核对。" : draft.action === "retry_later" ? "建议稍后再手动发起新研究。" : "请围绕缺项调整检索词，保留需要回答的问题。"}</p>
      <label>草稿研究问题<textarea aria-label="草稿研究问题" value={draft.query} onChange={event => setDraft({ ...draft, query: event.target.value })} /></label>
      <label>草稿时间范围<select aria-label="草稿时间范围" value={draft.days} onChange={event => setDraft({ ...draft, days: Number(event.target.value) as ResearchDays })}>{RESEARCH_DAYS.map(days => <option key={days} value={days}>{days} 天</option>)}</select></label>
      {!validResearchQuery(draft.query) && <p>请将草稿问题调整为 2–120 个字符。</p>}
      <p>编辑后将草稿复制到研究输入框，再手动开始新研究。此处不会提交或消耗次数。</p>
      <button onClick={() => setDraft(null)}>关闭草稿</button>
    </section>}
    {onRefresh && <button onClick={onRefresh}>刷新研究状态</button>}
  </section>;
}
export function AgentFailureCard({ failure, onResend, onRefresh, onDismiss, onRetrySupersede, onRetryUncertainTurn, onVoidSubmission, onStartNewSession, turnId, disabled }: { onStartNewSession?: () => void; turnId?: string; failure: AgentFailureRecord; onResend?: () => void; onRefresh?: () => void; onDismiss?: () => void; onRetrySupersede?: () => void; onRetryUncertainTurn?: () => void; onVoidSubmission?: () => void; disabled?: boolean }) {
  const titles = { not_sent: "未提交，可重试", status_unknown: "发送结果待确认", execution_failed: "失败", quota_exceeded: "达到使用上限" };
  const guidance = onRefresh ? "请先刷新查看状态。" : onRetryUncertainTurn ? "请点击「核实原请求」确认状态。" : "请稍后查看原请求状态。";
  const message = failure.receiptLookupStatus ? RECEIPT_LOOKUP_MESSAGES[failure.receiptLookupStatus]
    : failure.code === "usage_pending" ? agentTurnErrorMessage("usage_pending") : failure.category === "status_unknown" && failure.code === "rate_limited"
    ? "原请求已提交，回答流连接过于频繁。请稍后恢复这个请求。"
    : failure.category === "status_unknown" ? `暂时无法确认发送结果。${guidance}` : /[\u3400-\u9fff]/.test(failure.message) ? failure.message : "请求未能完成，请稍后重试。";
  return <section role="alert" className="wb-agent-failure-card" data-category={failure.category} data-failure-key={failure.key}><h3>{titles[failure.category]}</h3><p>{message}</p>
    {failure.voidError && <p>{failure.voidError === "turn_already_admitted" ? agentTurnErrorMessage("turn_already_admitted")
      : failure.voidError === "idempotency_conflict" || failure.voidError === "state_conflict" ? "原提交标记或请求范围不一致，暂不能恢复草稿；请继续核实原请求。"
      : "本次作废未能确认，原问题仍保持锁定，费用待核实；请恢复网络后核实或再次确认作废。"}</p>}
    <AgentSkillBadge skill={failure.requestedSkill} />
    {failure.category === "status_unknown" && <><p>费用状态：待核实（暂无法确认是否扣费）</p><p>请求可能已被执行。请勿盲目重新发送，以免重复执行或重复计费。</p></>}
    {failure.category === "not_sent" && failure.code === "offline" && <p>费用状态：未扣费（请求未提交）</p>}
    {failure.category === "not_sent" && <p>请求尚未进入执行，可明确重新发送。</p>}
    {failure.retryAfterSeconds !== undefined && <p>建议等待 {failure.retryAfterSeconds} 秒后再操作。</p>}
    {failure.code !== "usage_pending" && failure.category !== "status_unknown" && failure.canResendDraft && onResend && <button disabled={disabled} onClick={onResend}>{failure.category === "not_sent" ? "重新发送" : "明确重试"}</button>}
    {failure.awaitingVerification && <p>已受理的请求仍在核验，系统不会自动重发。</p>}
    <AgentRecoveryActions code={failure.code} turnId={turnId || failure.turnId} traceId={failure.traceId} disabled={disabled}
      onStartNewSession={onStartNewSession} onRefresh={onRefresh}
      refreshLabel={failure.code === "usage_pending" || failure.category === "status_unknown" ? "刷新状态" : "刷新查看状态"} />
    {onDismiss && <button disabled={disabled} onClick={onDismiss}>{failure.operationKind === "turn" ? "我已核对会话记录，解除锁定" : "我已核对并关闭提示"}</button>}
    {onRetrySupersede && <button disabled={disabled} onClick={onRetrySupersede}>重新核对研究请求</button>}
    {failure.verifying && <p role="status">正在核实原请求…</p>}
    {onRetryUncertainTurn && <button disabled={disabled || failure.verifying || failure.voiding} aria-busy={failure.verifying || undefined} onClick={onRetryUncertainTurn}>核实原请求</button>}
    {onVoidSubmission && <button disabled={disabled || failure.verifying || failure.voiding} aria-busy={failure.voiding || undefined} onClick={onVoidSubmission}>{failure.voiding ? "正在作废原提交…" : "作废原提交并恢复草稿"}</button>}
  </section>;
}
export function AgentMemoryProposalCard({ renderMemoryProposal, ...props }: WorkbenchMemoryProposalProps & { renderMemoryProposal?: (props: WorkbenchMemoryProposalProps) => ReactNode }) {
  return <div className="wb-agent-memory-proposal-slot">{renderMemoryProposal ? renderMemoryProposal(props) : <>
    <WorkbenchMemoryProposal {...props} onEditAndConfirm={props.version === undefined ? undefined : props.onEditAndConfirm} />
    {props.version === undefined && props.state === "proposed" && <span className="wb-agent-meta">编辑前请打开知识库读取最新版本。</span>}
  </>}</div>;
}
