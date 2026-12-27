import LoadingSkeleton from "../shell/LoadingSkeleton";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import { createContext, memo, useContext, useEffect, useState, type ReactNode } from "react";
import { BookOpen, Menu, PanelRightClose, PanelRightOpen, RefreshCw } from "lucide-react";
import { revealLatestMessage, useWorkbenchConversationScroll } from "./useWorkbenchConversationScroll";
import WorkbenchAgentDialog from "./WorkbenchAgentDialog";
import WorkbenchTurnEvidence from "./WorkbenchTurnEvidence";
import type { TurnEvidence } from "./workbench-agent-contracts";
import WorkbenchContentState from "./WorkbenchContentState";
import { agentTurnErrorMessage, type AgentMessage, type AgentTurn, type MemberRole, type ResearchCard, type WorkbenchMemoryProposalProps } from "./workbench-agent-contracts";
import { isTurnStreaming, liveTurnContentUnavailable, turnSourcesUnavailable, type AgentFailureRecord, type AgentWorkspaceState, type LocalResearchDraft } from "./workbench-agent-state";
import { FeedbackLookupCard } from "./agent-feedback-results";
import { AgentSkillBadge } from "./WorkbenchAgentSkillBadge";
import { deferredPanel, DeferredSection } from "./WorkbenchDeferredPanel";
import { AgentFailureCard, NoteLookupCard, ResearchConfirmCard, ResearchProgressCard, RetrievalTraceCard, ThinkingPhaseCard, ToolStepCard } from "./WorkbenchAgentToolCard";

export interface WorkbenchAgentConversationProps {
  researchTurns?: ReactNode[];
  state: AgentWorkspaceState; memberRole?: MemberRole; disabled?: boolean; busy?: boolean; legacyContext?: string;
  hidden?: boolean; onOpenReport: (id: string, sectionId?: string) => void; onToggleReader: () => void;
  onOpenLocalFile?: (anchor: LocalFileAnchor) => void;
  readerOpen?: boolean; floating?: boolean; sidebarId?: string; readerId?: string; examples: ReactNode;
  knowledgeCount: number; onAvailableSources: () => void; onRenameTitle: (title: string) => Promise<void>;
  sourcesDisabled?: boolean;
  onToggleDrawer: () => void; onRefresh: () => void; onResend?: () => void; onNewSession?: () => void;
  onLoadEarlierTurns?: () => void; onRefreshTurn?: (turnId: string) => void;
  onNextFeedback?: (callId: string) => void;
  onNextNotes?: (callId: string) => void; onReferenceNote?: (callId: string, noteId: string) => void;
  onLoadTurnSources?: (turnId: string, signal: AbortSignal) => Promise<TurnEvidence>;
  onDismissFailure?: (failure: AgentFailureRecord) => void; onRefreshFailure: (failure: AgentFailureRecord) => void;
  onRetrySupersede: (failure: AgentFailureRecord) => void; recoveryBusy?: boolean;
  onRetryUncertainTurn: (sessionId?: string) => void;
  composerTurnId?: string;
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
export const prepareConversation = WorkbenchAgentMessage.preload;

// Draft edits, streamed deltas and pane widths do not change authoritative history.
const HistoricalMessage = memo(WorkbenchAgentMessage.Content);
function SourceNotices({ turn }: { turn: AgentTurn }) { return <>{turn.sourceNotices?.map(notice => <p role="status" key={`${notice.fileId}:${notice.sourceState}`}>{notice.sourceState === "deleted" ? "来源已删除" : "当前范围不可用"}</p>)}</>; }
function AnswerProgress({ turn }: { turn: NonNullable<AgentWorkspaceState["activeTurn"]> }) {
  if (turn.streamState === "reconnecting" || turn.failure || turn.resumeUnavailable || turn.streamingBody || turn.paragraphs?.length) return null;
  if (turn.thinkingPhase && turn.thinkingStatus !== "completed") {
    return <ThinkingPhaseCard phase={turn.thinkingPhase} status={turn.thinkingStatus} />;
  }
  return <span className="assistant-thinking" role="status">{turn.streamState === "connecting" ? "正在连接助手…" : "思考中"}</span>;
}

// Only unsettled or failed turns need live actions. A composer edit or SSE
// delta must not walk every message or detach an open source popover.
const TurnActions = createContext<WorkbenchAgentConversationProps | null>(null);
function Receipt({ turn, showSkill }: { turn: AgentTurn; showSkill?: boolean }) {
  return turn.state === "completed" ? <SourceNotices turn={turn} /> : <TurnStatusCard turn={turn} showSkill={showSkill} />;
}

function TurnStatusCard({ turn, showSkill }: { turn: AgentTurn; showSkill?: boolean }) {
  const props = useContext(TurnActions)!;
  const active = turn.state === "prepared" || turn.state === "running";
  const cancellation = props.state.cancellation?.turnId === turn.turnId ? props.state.cancellation : undefined;
  const settled = turn.settlementState === "settled";
  const retry = !active && settled && turn.retryable && !turn.referencesUnavailable && !!turn.retryInput;
  const blocked = props.disabled || props.busy || props.recoveryBusy || props.memberRole === "viewer";
  const live = props.state.activeTurn?.turnId === turn.turnId ? props.state.activeTurn : null;
  const connected = live && isTurnStreaming(live);
  const refresh = () => props.onRefreshTurn ? props.onRefreshTurn(turn.turnId) : props.onRefresh();
  const hasAnswer = !!(live?.streamingBody || live?.paragraphs?.length);
  const cancelled = turn.state === "cancelled";
  const pendingAnswer = props.floating && turn.state === "failed" && !settled && turn.errorCode === "provider_unavailable";
  return <section aria-label="请求状态" className={active ? "wb-agent-progress" : "wb-agent-outcome"} data-turn-id={turn.turnId} data-state={turn.state}>
    <SourceNotices turn={turn} />
    {showSkill && <AgentSkillBadge skill={turn.requestedSkill} />}
    {active ? <>
      {cancellation ? <span role="status">{cancellation.message}</span>
        : connected ? <AnswerProgress turn={live} />
        : !live?.failure && !live?.resumeUnavailable && <span role="status">等待回答</span>}
      {turn.turnId !== props.composerTurnId && <button disabled={blocked} onClick={() => props.onStopTurn?.(turn.turnId)}>停止</button>}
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
      <small><span>{settled ? "已结算" : "结算确认中"}</span>{!settled && " · 费用待结算，实际消费暂未知。确认结算后再手动重试。"}</small>
      {retry && <button disabled={blocked} onClick={() => props.onRetryTurn?.(turn.turnId)}>{turn.retryInput?.tool === "auto_retrieval" ? "重试上次问题" : "重试"}</button>}
      {settled && !retry && <button disabled={blocked} onClick={() => props.onEditTurn?.(turn.turnId)}>重新编辑</button>}
      {(!settled || turn.errorCode === "usage_pending") && props.onNewSession && <button aria-label="新建对话继续提问" disabled={blocked} onClick={() => props.onNewSession?.()}>新建对话</button>}
    </>}
    {(!connected || !hasAnswer || cancellation || live.streamState === "reconnecting") &&
      <button type="button" className={pendingAnswer ? "wb-agent-refresh-answer" : "wb-agent-icon-button"} aria-label="刷新状态" title="刷新状态"
        disabled={props.busy || props.recoveryBusy} onClick={refresh}><RefreshCw size={14} aria-hidden />{pendingAnswer && "刷新状态"}</button>}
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
    const unavailable = turnSourcesUnavailable(receipt);
    const status = message.role === "user" && receipt && !attached.has(receipt.turnId) &&
      (!receipt.userMessageId || receipt.userMessageId === message.messageId) ? receipt : undefined;
    if (status) attached.add(status.turnId);
    return <div key={message.messageId} data-history-message={message.messageId}>
      <HistoricalMessage message={unavailable ? { ...message, sourceRedacted: true } : message} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} />
      {!unavailable && message.role === "assistant" && !message.sourceRedacted && message.turnId && onLoadTurnSources && <WorkbenchTurnEvidence
        key={`${message.turnId}:${settingsKey}`}
        turnId={message.turnId} load={onLoadTurnSources} onOpenReport={onOpenReport} onOpenLocalFile={onOpenLocalFile} />}
      {status && <Receipt turn={status} />}
    </div>;
  })}{turns.filter(turn => !attached.has(turn.turnId)).map(turn => <Receipt key={turn.turnId} turn={turn} showSkill />)}</div>;
});

export default function WorkbenchAgentConversation(props: WorkbenchAgentConversationProps) {
  const { state } = props, turn = state.activeTurn, streaming = isTurnStreaming(turn);
  const [rename, setRename] = useState<string | null>(null);
  const { historyRef, onHistoryScroll } = useWorkbenchConversationScroll(state, props.hidden);
  useEffect(() => setRename(null), [state.activeSessionId]);
  const project = state.projects.find(item => item.id === state.activeProjectId), standalone = state.sessionDetail ? state.sessionDetail.studyId === null : state.activeProjectId === null;
  const merged = turn && state.sessionDetail?.messages.find(message => message.role === "assistant" && message.turnId === turn.turnId);
  const turns = state.sessionDetail?.turns || [], savedTurn = turns.find(item => item.turnId === turn?.turnId);
  const paragraphAnswer = turn?.paragraphs !== undefined || state.sessionDetail?.messages.some(message => message.turnId === turn?.turnId && message.role === "assistant" && message.paragraphs !== undefined);
  const contentUnavailable = !!turn?.bodyIncomplete || !!turn?.replayIncomplete || liveTurnContentUnavailable(savedTurn);
  const awaitingAnswer = turn?.bodyIncomplete || !merged || merged.sourceRedacted || turnSourcesUnavailable(savedTurn);
  const retrievalOnly = merged ? !merged.sourceRedacted && merged.answerKind === "retrieval_only"
    : !contentUnavailable && turn?.answerKind === "retrieval_only";
  return <>
    {!props.floating && <header className="wb-agent-heading" hidden={props.hidden}><button className="wb-agent-icon-button wb-agent-drawer-toggle" aria-label="打开项目与对话" title="打开项目与对话" aria-controls={props.sidebarId || "wb-agent-sidebar"} onClick={props.onToggleDrawer}><Menu size={18} aria-hidden="true" /></button><div className="wb-agent-breadcrumb">
      {state.activeProjectId && <><span className="wb-agent-meta">{project?.name || "项目"}</span>
      <span aria-hidden="true" className="wb-agent-meta">/</span></>}
      <h2><button className="wb-agent-title-edit" aria-label="重命名当前对话" title="重命名对话" disabled={!state.sessionDetail || props.disabled || props.memberRole === "viewer"} onClick={() => setRename(state.sessionDetail?.title || "新对话")}>{state.sessionDetail?.title || "新对话"}</button></h2>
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
          {call.feedbackPage && (!paragraphAnswer || savedTurn?.requestedSkill === "feedback_lookup") && !turn.failure && !turn.resumeUnavailable && !state.sessionDetail?.messages.some(message => message.turnId === turn.turnId && message.sourceRedacted) && <FeedbackLookupCard page={call.feedbackPage} disabled={props.disabled || props.busy || streaming || props.memberRole === "viewer" || !!state.composer.text.trim() || !!state.composer.references.length}
            onNext={props.onNextFeedback ? () => props.onNextFeedback!(call.callId) : undefined} />}
          {call.notePage && (!paragraphAnswer || savedTurn?.requestedSkill === "note_lookup") && !turn.resumeUnavailable && !state.sessionDetail?.messages.some(message => message.turnId === turn.turnId && message.sourceRedacted) && <NoteLookupCard page={call.notePage} disabled={props.disabled || props.busy || streaming || !!turn.failure || props.memberRole === "viewer" || !!state.composer.text.trim() || !!state.composer.references.length}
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
        {turn.terminalStatus && !savedTurn && turn.settlementState === "pending" && <p role="status">费用待结算，实际消费暂未知。请先刷新状态，系统不会自动重发。</p>}
        {!contentUnavailable && turn.terminalStatus === "completed" && !merged && props.onLoadTurnSources && <WorkbenchTurnEvidence
          turnId={turn.turnId} load={props.onLoadTurnSources} onOpenReport={props.onOpenReport} onOpenLocalFile={props.onOpenLocalFile} />}
        {turn.failure && state.cancellation?.turnId !== turn.turnId && (!savedTurn || !turn.terminalStatus) && <AgentFailureCard failure={turn.failure} disabled={props.recoveryBusy} onRefresh={savedTurn ? undefined : props.onRefresh} />}
      </div>}
      {Object.values(state.pendingFailures).map(failure => <AgentFailureCard key={failure.key} failure={failure} onResend={props.onResend}
        onRefresh={state.composer.pendingStart?.failure === failure ? undefined : () => props.onRefreshFailure(failure)} disabled={props.recoveryBusy}
        onRetryUncertainTurn={failure.operationKind === "turn" && failure.category === "status_unknown" && (failure.sessionId || state.composer.pendingStart?.failure === failure) && !failure.inspected && !streaming
          ? () => props.onRetryUncertainTurn(failure.sessionId) : undefined}
        onDismiss={failure.inspected && (failure.operationKind !== "turn" || !streaming) ? () => props.onDismissFailure?.(failure) : undefined}
        onRetrySupersede={failure.operationKind === "research_supersede" ? () => props.onRetrySupersede(failure) : undefined} />)}
      {state.researchCardsError && <p role="alert">{state.researchCardsError}</p>}
      {state.researchCards.map(card => card.status === "pending_confirmation" ? <ResearchConfirmCard key={`${card.callId}:${card.draftVersion}`} card={card} projects={state.projects} standalone={standalone} memberRole={props.memberRole}
        disabled={props.disabled || Object.values(state.pendingFailures).some(failure => failure.operationKind === "research_supersede" || (failure.callId === card.callId && failure.category === "status_unknown"))} busy={props.busy} usage={state.usage} onStart={input => props.onStartResearch(input, card)} onPrepare={input => props.onPrepareResearch(input, card)} onConfirm={input => props.onConfirmResearch(card, input)} onCancel={() => props.onRejectResearch(card)} />
        : <ResearchProgressCard key={card.callId} card={card} onOpenReport={props.onOpenReport} onRefresh={() => props.onRefreshResearch(card.callId)} />)}
      {state.localDraftResearchCard && <ResearchConfirmCard key={`${state.localDraftResearchCard.projectId}:${state.localDraftResearchCard.query}:${state.localDraftResearchCard.days}`} card={state.localDraftResearchCard} projects={state.projects} standalone={standalone} memberRole={props.memberRole} disabled={props.disabled} busy={props.busy}
        usage={state.usage} onStart={draft => props.onStartResearch(draft)} onPrepare={props.onPrepareResearch} onConfirm={() => undefined} onCancel={() => props.onRejectResearch()} />}
    </div>
  </>;
}
