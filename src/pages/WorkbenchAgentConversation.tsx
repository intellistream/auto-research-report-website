import LoadingSkeleton from "../shell/LoadingSkeleton";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { BookOpen, Menu, PanelRightClose, PanelRightOpen } from "lucide-react";
import { revealLatestMessage, useWorkbenchConversationScroll } from "./useWorkbenchConversationScroll";
import WorkbenchAgentDialog from "./WorkbenchAgentDialog";
import WorkbenchTurnCharge, { type ChargeReader } from "./WorkbenchTurnCharge";
import WorkbenchTurnEvidence from "./WorkbenchTurnEvidence";
import type { TurnEvidence } from "./workbench-agent-contracts";
import WorkbenchContentState from "./WorkbenchContentState";
import { agentTurnErrorMessage, projectAgentDiagnostics, agentTurnRequestCategory, type AgentMessage, type AgentTurn, type MemberRole, type ResearchCard, type WorkbenchMemoryProposalProps } from "./workbench-agent-contracts";
import { canVoidTurnSubmission, compareHistoryTime, isTurnStreaming, liveTurnContentUnavailable, turnAnswerUnavailable, type AgentFailureRecord, type AgentWorkspaceState, type LocalResearchDraft } from "./workbench-agent-state";
import { FeedbackLookupCard } from "./agent-feedback-results";
import { AgentSkillBadge } from "./WorkbenchAgentSkillBadge";
import { deferredPanel, DeferredSection } from "./WorkbenchDeferredPanel";
import { AgentRecoveryActions, AgentFailureCard, NoteLookupCard, ResearchConfirmCard, ResearchProgressCard, RetrievalTraceCard, ThinkingPhaseCard, ToolStepCard } from "./WorkbenchAgentToolCard";
import type { DeepMaterialsClient } from "./workbench-deep-materials";
import { DeepResearchMaterialReceipts } from "./WorkbenchDeepResearchMaterials";

export interface WorkbenchAgentConversationProps {
  privateResearchCards?: ReactNode;
  deepMaterials?: DeepMaterialsClient;
  researchTurns?: ReactNode[];
  state: AgentWorkspaceState; memberRole?: MemberRole; readOnly?: boolean; disabled?: boolean; busy?: boolean; legacyContext?: string;
  hidden?: boolean; onOpenReport: (id: string, sectionId?: string) => void; onToggleReader: () => void;
  onOpenLocalFile?: (anchor: LocalFileAnchor) => void;
  readerOpen?: boolean; floating?: boolean; sidebarId?: string; readerId?: string; examples: ReactNode;
  knowledgeCount: number; onAvailableSources: () => void; onRenameTitle: (title: string) => Promise<void>;
  sourcesDisabled?: boolean;
  onToggleDrawer: () => void; onRefresh: () => void; onResend?: () => void;
  onStartNewSession?: () => void; onRestoreTurnQuestion?: (turnId: string) => void;
  onLoadEarlierTurns?: () => void; onRefreshTurn?: (turnId: string) => void;
  onNextFeedback?: (callId: string) => void;
  onNextNotes?: (callId: string) => void; onReferenceNote?: (callId: string, noteId: string) => void;
  chargeReader?: { read: ChargeReader; scope: string };
  onLoadTurnSources?: (turnId: string, signal: AbortSignal) => Promise<TurnEvidence>;
  onDismissFailure?: (failure: AgentFailureRecord) => void; onRefreshFailure: (failure: AgentFailureRecord) => void;
  onRetrySupersede: (failure: AgentFailureRecord) => void; recoveryBusy?: boolean;
  onRetryUncertainTurn: (sessionId?: string) => void;
  onVoidSubmission?: (sessionId?: string) => void;
  composerTurnId?: string;
  retryUsagePaused?: (input: NonNullable<AgentTurn["retryInput"]>) => boolean;
  retryMaterials?: "syncing" | "blocked" | "ready";
  onRetryTurn?: (turnId: string) => void; onEditTurn?: (turnId: string) => void; onStopTurn?: (turnId: string) => void;
  onPrepareResearch: (draft: LocalResearchDraft, card?: ResearchCard) => void;
  onConfirmResearch: (card: ResearchCard, draft: LocalResearchDraft) => void; onRejectResearch: (card?: ResearchCard) => void;
  onRefreshResearch: (callId: string) => void;
  onStartResearch: (draft: LocalResearchDraft, card?: ResearchCard) => void;
  memoryProposalProps: (proposal: NonNullable<AgentWorkspaceState["activeTurn"]>["memoryProposals"][number]) => WorkbenchMemoryProposalProps;
  renderMemoryProposal?: (props: WorkbenchMemoryProposalProps) => ReactNode;
}
// Start the renderer alongside history or a submitted turn. An empty
// workspace has no need for a Markdown parser.
const WorkbenchAgentMessage = deferredPanel(() => import("./WorkbenchAgentMessage"), "正在读取消息");
// Conversation entry warms its optional recovery controls alongside message rendering.
export const prepareConversation = () => Promise.all([WorkbenchAgentMessage.preload(), AgentRecoveryActions.preload()]);

// Draft edits, streamed deltas and pane widths do not change authoritative history.
const HistoricalMessage = memo(WorkbenchAgentMessage.Content);
function SourceNotices({ turn }: { turn: AgentTurn }) { return <>{turn.sourceNotices?.map(notice => <p role="status" key={`${notice.fileId}:${notice.sourceState}`}>{notice.sourceState === "deleted" ? "来源已删除" : "当前范围不可用"}</p>)}</>; }
function AnswerProgress({ turn, startedAt }: { turn: NonNullable<AgentWorkspaceState["activeTurn"]>; startedAt?: string }) {
  const anchor = useRef({ turnId: turn.turnId, at: Date.now() });
  if (anchor.current.turnId !== turn.turnId) anchor.current = { turnId: turn.turnId, at: Date.now() };
  const [elapsed, setElapsed] = useState(0);
  const visible = isTurnStreaming(turn) && turn.streamState !== "reconnecting" && !turn.failure && !turn.resumeUnavailable;
  useEffect(() => {
    if (!visible) return;
    const recorded = Date.parse(startedAt || "");
    const start = Number.isFinite(recorded) ? Math.min(Date.now(), recorded) : anchor.current.at;
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [turn.turnId, startedAt, visible]);
  if (!visible) return null;
  return <div className="wb-agent-answer-progress">
    {turn.streamingBody || turn.paragraphs?.length
      ? <span className="assistant-thinking" role="status">正在生成回答…</span>
      : turn.thinkingPhase && turn.thinkingStatus !== "completed"
        ? <ThinkingPhaseCard phase={turn.thinkingPhase} status={turn.thinkingStatus} />
        : <span className="assistant-thinking" role="status">{turn.streamState === "connecting" ? "正在连接助手…" : "思考中"}</span>}
    <span className="wb-agent-meta" aria-live="off">已用时 {elapsed}s</span>
  </div>;
}

// Only unsettled or failed turns need live actions. A composer edit or SSE
// delta must not walk every message or detach an open source popover.
const TurnActions = createContext<WorkbenchAgentConversationProps | null>(null);
const OrdinaryQaFailures = createContext<{ turnId: string; count: number } | null>(null);
function ordinaryQaFailures(state: AgentWorkspaceState, liveReceipt?: AgentTurn) {
  const detail = state.sessionDetail;
  if (!detail || detail.sessionId !== state.activeSessionId || state.sessionLoading || state.sessionFailure || state.sessionError) return null;
  const turns = (detail.turns || []).filter(turn => turn.sessionId === detail.sessionId)
    .sort((a, b) => compareHistoryTime(b.createdAt, a.createdAt) || b.turnId.localeCompare(a.turnId));
  if (liveReceipt) turns.unshift(liveReceipt);
  // An unrecorded in-flight turn must not leave an old outage notice visible.
  if (state.activeTurn && !turns.some(turn => turn.turnId === state.activeTurn!.turnId)) return null;
  let count = 0;
  for (const turn of turns) {
    if (turn.state !== "failed" || agentTurnRequestCategory(turn) !== "ordinary") break;
    count++;
  }
  return count >= 2 ? { turnId: turns[0].turnId, count } : null;
}
function Receipt({ turn, showSkill }: { turn: AgentTurn; showSkill?: boolean }) {
  return turn.state === "completed" && turn.settlementState !== "pending" ? <SourceNotices turn={turn} /> : <TurnStatusCard turn={turn} showSkill={showSkill} />;
}


function TurnStatusCard({ turn, showSkill }: { turn: AgentTurn; showSkill?: boolean }) {
  const props = useContext(TurnActions)!;
  const failures = useContext(OrdinaryQaFailures);
  const question = props.state.sessionDetail?.messages.find(message => message.role === "user"
    && (turn.userMessageId ? message.messageId === turn.userMessageId : message.turnId === turn.turnId));
  const active = turn.state === "prepared" || turn.state === "running";
  const cancellation = props.state.cancellation?.turnId === turn.turnId ? props.state.cancellation : undefined;
  const settled = turn.settlementState === "settled";
  const retry = turn.errorCode !== "usage_pending" && !active && settled && turn.retryable && !turn.referencesUnavailable && !question?.sourceRedacted && !!turn.retryInput;
  const blocked = props.disabled || props.busy || props.recoveryBusy || props.readOnly === true || props.memberRole === "viewer";
  const live = props.state.activeTurn?.turnId === turn.turnId ? props.state.activeTurn : null;
  const connected = live && isTurnStreaming(live);
  const refresh = () => props.onRefreshTurn ? props.onRefreshTurn(turn.turnId) : props.onRefresh();
  const paused = retry && turn.retryInput && props.retryUsagePaused?.(turn.retryInput);
  const hasAnswer = !!(live?.streamingBody || live?.paragraphs?.length);
  const cancelled = turn.state === "cancelled";
  const completedPending = turn.state === "completed" && !settled;
  const pendingAnswer = props.floating && turn.state === "failed" && !settled && turn.errorCode === "provider_unavailable";
  const charge = props.chargeReader;
  const showCharge = charge && settled && turn.state === "failed" && !props.hidden && !props.disabled
    && agentTurnRequestCategory(turn) === "ordinary"
    && turn.sessionId === props.state.activeSessionId && !turn.referencesUnavailable && !question?.sourceRedacted
    && !props.state.turnDenials.get(turn.turnId)?.receipt
    && !turn.requestedSkill && !question?.requestedSkill && (!turn.retryInput?.tool
      || (turn.retryInput.tool === "auto_retrieval" && turn.retryInput.arguments?.automatic === true));
  const questionKnown = !question?.sourceRedacted && !!(turn.retryInput?.message || question?.body);
  return <section aria-label="请求状态" className={active ? "wb-agent-progress" : "wb-agent-outcome"} data-turn-id={projectAgentDiagnostics({ turnId: turn.turnId }).turnId} data-state={turn.state}>
    <SourceNotices turn={turn} />
    {showSkill && <AgentSkillBadge skill={turn.requestedSkill} />}
    {active ? <>
      {cancellation ? <span role="status">{cancellation.message}</span>
        : turn.state === "prepared" && !connected ? <span role="status">请求尚未启动，可刷新状态或停止。</span>
        : connected ? <AnswerProgress turn={live} startedAt={turn.createdAt} />
        : !live?.failure && !live?.resumeUnavailable && <span role="status">等待回答</span>}
      {turn.turnId !== props.composerTurnId && <button disabled={blocked} onClick={() => props.onStopTurn?.(turn.turnId)}>停止</button>}
    </> : completedPending ? <>
      <h3>回答已完成</h3>
      <small role="status">前置费用核对中 · 实际消费暂未知。</small>
    </> : pendingAnswer ? <>
      <div className="wb-agent-pending-answer" role="status">
        <h3>回答服务暂不可用</h3>
        <small>费用待核对。请刷新状态，确认结算后再手动重试。</small>
      </div>
      {turn.referencesUnavailable && <span>部分引用已不可用，请重新选择资料。</span>}
    </> : <>
      <h3>{cancelled ? "已取消" : "失败"}</h3>
      {(!cancelled || turn.errorCode && turn.errorCode !== "cancelled") &&
        <span role="status">{agentTurnErrorMessage(turn.errorCode || "internal_error")}</span>}
      {turn.referencesUnavailable && <span>部分引用已不可用，请重新选择资料。</span>}
      <small style={{ minWidth: 0, maxWidth: "100%" }}><span>{settled ? "已结算" : "结算确认中"}</span>
        {showCharge && <WorkbenchTurnCharge key={JSON.stringify([charge.scope, turn.turnId])} turnId={turn.turnId} read={charge.read} />}
        {!settled && " · 费用待结算，实际消费暂未知。确认结算后再手动重试。"}</small>
    </>}
    {failures?.turnId === turn.turnId && <div className="wb-agent-stream-warning wb-agent-qa-failures" role="status" aria-label="连续问答失败">
      <strong>本对话最近 {failures.count} 次问答均失败</strong>
      <p>服务恢复情况尚未确认，暂时无法预计恢复时间。刷新状态不会重新发送问题。</p>
      <a href="https://github.com/intellistream/auto-research-report-website/issues/494" target="_blank" rel="noreferrer">反馈此故障（GitHub）</a>
      <small>可附上下方复制的脱敏诊断，仅含错误码和任务、追踪编号。</small>
    </div>}
    <AgentRecoveryActions code={turn.errorCode} turnId={turn.turnId} traceId={turn.traceId || live?.failure?.traceId}
      fallback={cancelled ? "cancelled" : !settled ? "usage_pending" : "internal_error"} codeLabel={completedPending ? "费用状态码" : "错误码"}
      disabled={blocked} refreshDisabled={props.busy || props.recoveryBusy} showDiagnostics={!active}
      onStartNewSession={!active ? props.onStartNewSession : undefined}
      onRefresh={(!connected || !hasAnswer || cancellation || live.streamState === "reconnecting") ? refresh : undefined}>
      {!active && !completedPending && <>
        {paused && <small role="status">本对话仍有费用待核，请刷新状态后再重试。</small>}
        {retry && (props.retryMaterials === "syncing"
          ? !paused && <small role="status">正在同步本对话的资料，完成后可手动重试。</small>
          : <button disabled={blocked || !!paused || props.retryMaterials === "blocked"} onClick={() => props.onRetryTurn?.(turn.turnId)}>
            {turn.retryInput?.tool === "auto_retrieval" ? "重试上次问题" : "重试"}
          </button>)}
        {settled && !retry && !question?.sourceRedacted && <button disabled={blocked} onClick={() => props.onEditTurn?.(turn.turnId)}>重新编辑</button>}
        {!retry && questionKnown && props.onRestoreTurnQuestion && <button type="button" disabled={blocked} onClick={() => props.onRestoreTurnQuestion?.(turn.turnId)}>恢复问题到输入框</button>}
      </>}
    </AgentRecoveryActions>
  </section>;
}
type HistoryProps = Pick<WorkbenchAgentConversationProps, "onOpenReport" | "onOpenLocalFile" | "onLoadTurnSources"> & {
  messages: AgentMessage[];
  turns: AgentTurn[];
  settingsKey?: string;
};
const HistoricalMessages = memo(function HistoricalMessages({ messages, turns, settingsKey, onOpenReport, onOpenLocalFile, onLoadTurnSources }: HistoryProps) {
  const attached = new Set<string>();
  const byTurn = new Map(turns.map(turn => [turn.turnId, turn]));
  return <div className="wb-agent-messages" ref={revealLatestMessage}>{messages.map(message => {
    const receipt = byTurn.get(message.turnId);
    const unavailable = turnAnswerUnavailable(receipt);
    const status = message.role === "user" && receipt && !attached.has(receipt.turnId) &&
      (!receipt.userMessageId || receipt.userMessageId === message.messageId) ? receipt : undefined;
    if (status) attached.add(status.turnId);
    return <div key={message.messageId} data-history-message={message.messageId}>
      <HistoricalMessage message={unavailable && message.role !== "user" ? { ...message, sourceRedacted: true } : message} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} />
      {!unavailable && message.role === "assistant" && !message.sourceRedacted && message.turnId && onLoadTurnSources && <WorkbenchTurnEvidence
        key={`${message.turnId}:${settingsKey}`}
        turnId={message.turnId} load={onLoadTurnSources} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} />}
      {status && <Receipt turn={status} />}
    </div>;
  })}{turns.filter(turn => !attached.has(turn.turnId)).map(turn => <Receipt key={turn.turnId} turn={turn} showSkill />)}</div>;
});

export default function WorkbenchAgentConversation(props: WorkbenchAgentConversationProps) {
  const { state } = props, turn = state.activeTurn, streaming = isTurnStreaming(turn);
  const writeBlocked = props.readOnly === true || props.memberRole === "viewer";
  const [rename, setRename] = useState<string | null>(null);
  const { historyRef, onHistoryScroll } = useWorkbenchConversationScroll(state, props.hidden);
  useEffect(() => setRename(null), [state.activeSessionId]);
  const project = state.projects.find(item => item.id === state.activeProjectId), standalone = state.sessionDetail ? state.sessionDetail.studyId === null : state.activeProjectId === null;
  const merged = turn && state.sessionDetail?.messages.find(message => message.role === "assistant" && message.turnId === turn.turnId);
  const turns = state.sessionDetail?.turns || [], savedTurn = turns.find(item => item.turnId === turn?.turnId);
  const liveReceipt: AgentTurn | undefined = turn?.terminalStatus && !savedTurn
    && (turn.terminalStatus !== "completed" || turn.settlementState === "pending") ? {
      turnId: turn.turnId, sessionId: turn.sessionId, state: turn.terminalStatus,
      errorCode: turn.failure?.code || null, retryable: false, retryInput: null,
      settlementState: turn.settlementState || "pending", lastEventId: turn.lastEventId,
      eventsUrl: "", createdAt: "", completedAt: null, userMessageId: null,
      references: [], referencesUnavailable: false, replayStartSeq: 1,
    } : undefined;
  const paragraphAnswer = turn?.paragraphs !== undefined || state.sessionDetail?.messages.some(message => message.turnId === turn?.turnId && message.role === "assistant" && message.paragraphs !== undefined);
  const contentUnavailable = !!turn?.bodyIncomplete || !!turn?.replayIncomplete || liveTurnContentUnavailable(savedTurn);
  const awaitingAnswer = turn?.bodyIncomplete || !merged || merged.sourceRedacted || turnAnswerUnavailable(savedTurn);
  const retrievalOnly = merged ? !merged.sourceRedacted && merged.answerKind === "retrieval_only"
    : !contentUnavailable && turn?.answerKind === "retrieval_only";
  return <OrdinaryQaFailures.Provider value={ordinaryQaFailures(state, liveReceipt)}>
    {!props.floating && <header className="wb-agent-heading" hidden={props.hidden}><button className="wb-agent-icon-button wb-agent-drawer-toggle" aria-label="打开项目与对话" title="打开项目与对话" aria-controls={props.sidebarId || "wb-agent-sidebar"} onClick={props.onToggleDrawer}><Menu size={18} aria-hidden="true" /></button><div className="wb-agent-breadcrumb">
      {state.activeProjectId && <><span className="wb-agent-meta">{project?.name || "项目"}</span>
      <span aria-hidden="true" className="wb-agent-meta">/</span></>}
      <h2><button className="wb-agent-title-edit" aria-label="重命名当前对话" title="重命名对话" disabled={!state.sessionDetail || props.disabled || writeBlocked} onClick={() => setRename(state.sessionDetail?.title || "新对话")}>{state.sessionDetail?.title || "新对话"}</button></h2>
      {props.legacyContext && <p className="wb-agent-meta">{props.legacyContext}</p>}
    </div><div className="wb-agent-actions">
      <button className="wb-agent-sources-chip" disabled={props.sourcesDisabled ?? props.disabled} onClick={() => { if (!(props.sourcesDisabled ?? props.disabled)) props.onAvailableSources(); }} title={`使用范围 ${props.knowledgeCount}/4`} aria-haspopup="dialog"><BookOpen size={14} aria-hidden="true" />使用范围</button>
      <button className="wb-agent-icon-button" aria-label={props.readerOpen ? "收起报告栏" : "打开报告栏"} title={props.readerOpen ? "收起报告栏" : "打开报告栏"} aria-controls={props.readerId || "wb-agent-reader"} aria-expanded={props.readerOpen} onClick={props.onToggleReader}>{props.readerOpen ? <PanelRightClose size={18} aria-hidden="true" /> : <PanelRightOpen size={18} aria-hidden="true" />}</button>
    </div></header>}
    {rename !== null && <WorkbenchAgentDialog title="重命名对话" onClose={() => setRename(null)}><form onSubmit={event => { event.preventDefault(); if (rename.trim()) void props.onRenameTitle(rename.trim()).then(() => setRename(null)); }}><label>对话名称<input value={rename} maxLength={120} onChange={event => setRename(event.target.value)} /></label><div className="wb-agent-dialog-actions"><button type="button" onClick={() => setRename(null)}>取消</button><button className="wb-agent-primary" disabled={!rename.trim()}>保存名称</button></div></form></WorkbenchAgentDialog>}
    <div ref={historyRef} className="wb-message-history" onScroll={onHistoryScroll} hidden={props.hidden} tabIndex={0} aria-label="对话记录">
      {state.sessionLoading && (Object.keys(state.pendingFailures).length
        ? <p role="status">正在核对会话和所属项目，确认后可操作。</p>
        : <LoadingSkeleton layout="inline" label="正在读取对话…" />)}
      {state.sessionFailure ? <WorkbenchContentState failure={state.sessionFailure} onRetry={props.onRefresh} retryLabel="重新读取对话" /> : state.sessionError && <p role="alert">{/[\u3400-\u9fff]/.test(state.sessionError) ? state.sessionError : "加载失败，请稍后重试"}<button onClick={props.onRefresh}>重新读取对话</button></p>}
      {state.sessionDetail?.turnsNextCursor && <button disabled={props.disabled || props.busy || props.recoveryBusy || state.turnsPageLoading} onClick={props.onLoadEarlierTurns}>{state.turnsPageLoading ? "正在加载更早请求状态…" : "加载更早请求状态"}</button>}
      {state.turnsPageError && <p role="alert">{state.turnsPageError}</p>}
      {!state.sessionLoading && !state.sessionDetail?.messages.length && !turn && !state.researchCards.length && !state.localDraftResearchCard && !props.researchTurns?.length && <div className="wb-agent-welcome"><h2 className="wb-agent-title">{props.floating && state.composer.references.some(ref => ref.kind === "public_selection") ? "想了解选文的哪一点？" : "今天想研究什么？"}</h2>
        {props.examples}
      </div>}
      {props.researchTurns}
      {state.sessionDetail && <TurnActions.Provider value={props}>
        <DeferredSection key={state.sessionDetail.sessionId} label="正在读取对话">
          <HistoricalMessages messages={state.sessionDetail.messages} turns={turns} onOpenReport={props.onOpenReport}
            onOpenLocalFile={props.onOpenLocalFile} onLoadTurnSources={props.onLoadTurnSources}
            settingsKey={JSON.stringify(state.projectSettingsById[state.activeProjectId || ""])} />
        </DeferredSection>
      </TurnActions.Provider>}
      {turn && <div className="wb-agent-live-turn" aria-label="当前执行" aria-busy={streaming}>
        {streaming && !savedTurn && <AnswerProgress turn={turn} />}
        {turn.streamState === "reconnecting" && <div className="wb-agent-stream-warning" role="status">连接中断，正在按已接收事件恢复当前执行。请勿重复发送。</div>}
        {turn.resumeUnavailable && state.cancellation?.turnId !== turn.turnId && <div className="wb-agent-stream-warning" data-code="resume_unavailable" role="alert">已提交，正在确认状态。连接暂时无法恢复，请刷新查看结果；不会自动重复提交。</div>}
        {turn.replayIncomplete && <p className="wb-agent-stream-warning" role="status">执行状态已恢复，部分过程无法回放</p>}
        {!contentUnavailable && turn.toolCalls.map(call => <div key={call.callId}>
          <ToolStepCard call={call} />
          {call.feedbackPage && (!paragraphAnswer || savedTurn?.requestedSkill === "feedback_lookup") && !turn.failure && !turn.resumeUnavailable && !state.sessionDetail?.messages.some(message => message.turnId === turn.turnId && message.sourceRedacted) && <FeedbackLookupCard page={call.feedbackPage} disabled={props.disabled || props.busy || streaming || writeBlocked || !!state.composer.text.trim() || !!state.composer.references.length}
            onNext={props.onNextFeedback ? () => props.onNextFeedback!(call.callId) : undefined} />}
          {call.notePage && (!paragraphAnswer || savedTurn?.requestedSkill === "note_lookup") && !turn.resumeUnavailable && !state.sessionDetail?.messages.some(message => message.turnId === turn.turnId && message.sourceRedacted) && <NoteLookupCard page={call.notePage} disabled={props.disabled || props.busy || streaming || !!turn.failure || writeBlocked || !!state.composer.text.trim() || !!state.composer.references.length}
            onNext={props.onNextNotes ? () => props.onNextNotes!(call.callId) : undefined} onReference={props.onReferenceNote ? id => props.onReferenceNote!(call.callId, id) : undefined} />}
          {!paragraphAnswer && !merged && (call.hits || call.resultSummary) && <RetrievalTraceCard hits={call.hits} sourceArchived={call.sourceArchived} summary={call.resultSummary} onOpenReport={props.onOpenReport} onOpenLocalFile={props.onOpenLocalFile} />}
          {call.tool === "research_query" && call.status === "pending_confirmation" && !state.researchCards.some(card => card.callId === call.callId) && <div role="status">深度研究等待确认。<button onClick={() => props.onRefreshResearch(call.callId)}>查看研究请求</button></div>}
        </div>)}
        {!contentUnavailable && !merged && !turn.replayIncomplete && (turn.streamingBody || turn.citations.length > 0) && <>
          {turn.terminalStatus === "failed" && <p role="note">未完成草稿（流式中断，不可作为最终结论）</p>}
          <WorkbenchAgentMessage streaming={streaming} onOpenReport={props.onOpenReport} onOpenLocalFile={props.onOpenLocalFile}
            message={{ messageId: turn.messageId || `${turn.turnId}:live`, turnId: turn.turnId, sessionId: turn.sessionId, role: "assistant", answerFormat: turn.answerFormat, answerKind: turn.terminalStatus && turn.terminalStatus !== "completed" ? undefined : turn.answerKind, body: turn.streamingBody, sourceRefs: [], createdAt: "", citations: turn.citations, ...(turn.paragraphs !== undefined ? { paragraphs: turn.paragraphs } : {}) }} />
        </>}
        {turn.terminalStatus && (turn.terminalStatus === "completed" || !savedTurn) && <p className={turn.terminalStatus === "completed" && !awaitingAnswer && !retrievalOnly ? "wb-sr-only" : undefined} role="status">{turn.terminalStatus === "completed" ? (awaitingAnswer ? "执行已结束" : retrievalOnly ? "检索材料已返回" : "回答完成") : turn.terminalStatus === "cancelled" ? "已取消" : "回答失败"}</p>}
        {liveReceipt && <TurnActions.Provider value={props}><TurnStatusCard turn={liveReceipt} /></TurnActions.Provider>}
        {!contentUnavailable && turn.terminalStatus === "completed" && !merged && props.onLoadTurnSources && <WorkbenchTurnEvidence
          turnId={turn.turnId} load={props.onLoadTurnSources} onOpenReport={props.onOpenReport} onOpenLocalFile={props.onOpenLocalFile} />}
        {turn.failure && !liveReceipt && state.cancellation?.turnId !== turn.turnId && (!savedTurn || !turn.terminalStatus) && <AgentFailureCard failure={turn.failure} disabled={props.busy || props.recoveryBusy || writeBlocked} onStartNewSession={turn.failure.code === "usage_pending" ? props.onStartNewSession : undefined}
          turnId={turn.turnId} onRefresh={turn.failure.code === "usage_pending" ? () => props.onRefreshTurn ? props.onRefreshTurn(turn.turnId) : props.onRefresh() : savedTurn ? undefined : props.onRefresh} />}
      </div>}
      {Object.values(state.pendingFailures).map(failure => <AgentFailureCard key={failure.key} failure={failure} onResend={props.onResend}
        onStartNewSession={failure.code === "usage_pending" ? props.onStartNewSession : undefined}
        onRefresh={state.composer.pendingStart?.failure === failure || (!failure.sessionId && !state.activeSessionId) ? undefined : () => props.onRefreshFailure(failure)} disabled={props.busy || props.recoveryBusy || failure.verifying || writeBlocked}
        onRetryUncertainTurn={failure.operationKind === "turn" && failure.category === "status_unknown" && (failure.sessionId || state.composer.pendingStart?.failure === failure) && !failure.inspected && !streaming
          ? () => props.onRetryUncertainTurn(failure.sessionId) : undefined}
        onVoidSubmission={canVoidTurnSubmission(failure) && !streaming && props.onVoidSubmission
          && (failure.sessionId || state.composer.pendingStart?.failure === failure) ? () => props.onVoidSubmission?.(failure.sessionId) : undefined}
        onDismiss={failure.inspected && (failure.operationKind !== "turn" || !streaming) ? () => props.onDismissFailure?.(failure) : undefined}
        onRetrySupersede={failure.operationKind === "research_supersede" ? () => props.onRetrySupersede(failure) : undefined} />)}
      {props.privateResearchCards}
      {state.researchCardsError && <p role="alert">{state.researchCardsError}</p>}
      {state.researchCards.map(card => card.status === "pending_confirmation" || card.status === "expired" && card.manifestId ? <ResearchConfirmCard key={`${card.callId}:${card.draftVersion}`} card={card} projects={state.projects} standalone={standalone} memberRole={props.memberRole} readOnly={props.readOnly}
        materialsClient={props.deepMaterials} materialReferences={state.researchComposerSources[card.callId]?.snapshot.references ?? []} materialsProjectId={state.activeProjectId} sessionId={state.activeSessionId ?? undefined}
        disabled={props.disabled || Object.values(state.pendingFailures).some(failure => failure.operationKind === "research_supersede" || (failure.callId === card.callId && failure.category === "status_unknown"))} busy={props.busy} usage={state.usage} onStart={input => props.onStartResearch(input, card)} onPrepare={input => props.onPrepareResearch(input, card)} onConfirm={input => props.onConfirmResearch(card, input)} onCancel={() => props.onRejectResearch(card)} />
        : <div key={card.callId}><ResearchProgressCard card={card} onOpenReport={props.onOpenReport} onRefresh={() => props.onRefreshResearch(card.callId)} />
          {card.manifestId && props.deepMaterials && <DeepResearchMaterialReceipts client={props.deepMaterials} card={card} />}</div>)}
      {state.localDraftResearchCard && <ResearchConfirmCard key={`${state.localDraftResearchCard.projectId}:${state.localDraftResearchCard.query}:${state.localDraftResearchCard.days}`} card={state.localDraftResearchCard} projects={state.projects} standalone={standalone} memberRole={props.memberRole} readOnly={props.readOnly} disabled={props.disabled} busy={props.busy}
        materialsClient={props.deepMaterials} materialReferences={state.localDraftComposer?.references ?? []} materialsProjectId={state.activeProjectId} sessionId={state.activeSessionId ?? undefined}
        usage={state.usage} onStart={draft => props.onStartResearch(draft)} onPrepare={props.onPrepareResearch} onConfirm={() => undefined} onCancel={() => props.onRejectResearch()} />}
    </div>
  </OrdinaryQaFailures.Provider>;
}
