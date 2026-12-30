import { useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { abortError } from "../abort";
import { AgentApiError, agentTurnErrorMessage, isTurnVoidDecision, projectAgentDiagnostics } from "./workbench-agent-contracts";
import type { WorkbenchAgentApi } from "./workbench-agent-api";
import { canVoidTurnSubmission, isTurnStreaming, type AgentWorkspaceAction, type AgentWorkspaceState, type PendingFirstTurn } from "./workbench-agent-state";
import type { PendingTurnOperation } from "./workbench-composer-drafts";
import type { AgentFailureCardProps, NoteLookupCardProps } from "./WorkbenchAgentToolCard";

export type RecoveryActionProps = {
  code?: unknown; turnId?: unknown; traceId?: unknown; fallback?: string; codeLabel?: string;
  disabled?: boolean; refreshDisabled?: boolean; onStartNewSession?: () => void; onRefresh?: () => void;
  refreshLabel?: string; showDiagnostics?: boolean; children?: ReactNode;
};
function AgentRecoveryActions({ code, turnId, traceId, fallback, codeLabel = "错误码", disabled, refreshDisabled = disabled,
  onStartNewSession, onRefresh, refreshLabel = "刷新状态", showDiagnostics = true, children }: RecoveryActionProps) {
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

/** The surrounding failure and fee warning remain synchronous and locked. */
export default function SubmissionRecoveryControls(props: AgentFailureCardProps | RecoveryActionProps | NoteLookupCardProps) {
  if ("page" in props) return <NoteLookupCard {...props} />;
  if (!("failure" in props)) return <AgentRecoveryActions {...props} />;
  const { failure, onResend, onRefresh, onDismiss, onRetrySupersede, onRetryUncertainTurn, onVoidSubmission, onStartNewSession, turnId, disabled } = props;
  return <>
    {failure.retryAfterSeconds !== undefined && <p>建议等待 {failure.retryAfterSeconds} 秒后再操作。</p>}
    {failure.voidError && <p>{failure.voidError === "turn_already_admitted" ? agentTurnErrorMessage("turn_already_admitted")
      : failure.voidError === "idempotency_conflict" || failure.voidError === "state_conflict" ? "原提交标记或请求范围不一致，暂不能恢复草稿；请继续核实原请求。"
      : "本次作废未能确认，原问题仍保持锁定，费用待核实；请恢复网络后核实或再次确认作废。"}</p>}
    {failure.code !== "usage_pending" && failure.category !== "status_unknown" && failure.canResendDraft && onResend && <button disabled={disabled} onClick={onResend}>{failure.category === "not_sent" ? "重新发送" : "明确重试"}</button>}
    <AgentRecoveryActions code={failure.code} turnId={turnId || failure.turnId} traceId={failure.traceId} disabled={disabled}
      onStartNewSession={onStartNewSession} onRefresh={onRefresh}
      refreshLabel={failure.code === "usage_pending" || failure.category === "status_unknown" ? "刷新状态" : "刷新查看状态"} />
    {onDismiss && <button disabled={disabled} onClick={onDismiss}>{failure.operationKind === "turn" ? "我已核对会话记录，解除锁定" : "我已核对并关闭提示"}</button>}
    {onRetrySupersede && <button disabled={disabled} onClick={onRetrySupersede}>重新核对研究请求</button>}
    {failure.verifying && <p role="status">正在核实原请求…</p>}
    {onRetryUncertainTurn && <button disabled={disabled || failure.verifying || failure.voiding} aria-busy={failure.verifying || undefined} onClick={onRetryUncertainTurn}>核实原请求</button>}
    {onVoidSubmission && <button disabled={disabled || failure.verifying || failure.voiding} aria-busy={failure.voiding || undefined} onClick={onVoidSubmission}>{failure.voiding ? "正在作废原提交…" : "作废原提交并恢复草稿"}</button>}
  </>;
}

function NoteLookupCard({ page, disabled, onNext, onReference }: NoteLookupCardProps) {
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

type TurnOperation = PendingFirstTurn | PendingTurnOperation;
type ScopedRequest = <T>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) => Promise<T>;

/** The caller holds the write lock across both module loading and transport. */
export async function voidSubmission(
  selected: AgentWorkspaceState, operation: TurnOperation, sessionId: string | undefined,
  current: () => AgentWorkspaceState, alive: () => boolean, pendingTurns: Map<string, PendingTurnOperation>,
  sessionConfirmed: (state: AgentWorkspaceState) => boolean, request: ScopedRequest,
  agentApi: Pick<WorkbenchAgentApi, "voidTurnSubmission">, dispatch: (action: AgentWorkspaceAction) => void,
  setComposerNotice: (notice: string) => void, focusComposer: () => void, signal: AbortSignal, canWrite: () => boolean,
) {
  const { composerPage, draftId, activeProjectId, activeSessionId } = selected;
  const stillCurrent = () => {
    const next = current();
    return !signal.aborted && alive() && next.activeProjectId === activeProjectId
      && next.activeSessionId === activeSessionId && next.composerPage === composerPage && next.draftId === draftId
      && (sessionId ? pendingTurns.get(sessionId) === operation : next.composer.pendingStart === operation);
  };
  // This includes the import's delay: an old page cannot even start transport.
  if (signal.aborted || !canWrite() || !stillCurrent() || !sessionConfirmed(current()) || !canVoidTurnSubmission(operation.failure)
    || operation.failure.verifying || operation.failure.voiding
    || activeSessionId !== (sessionId ?? null) || operation.projectId !== activeProjectId
    || JSON.stringify(operation.input) !== operation.requestFingerprint || isTurnStreaming(current().activeTurn)) return;
  operation.failure = { ...operation.failure, voiding: true, voidError: undefined };
  dispatch({ type: "SET_FAILURE", failure: operation.failure });
  try {
    const scope = { ...(sessionId ? { sessionId } : {}), studyId: operation.projectId };
    const decision = await request(next => {
      if (next.aborted || !canWrite()) throw abortError();
      return agentApi.voidTurnSubmission(scope, operation.input, { idempotencyKey: operation.idempotencyKey, signal: next });
    }, signal);
    // Injected SDKs must satisfy the same exact four-field contract as HTTP.
    if (!isTurnVoidDecision(decision)) throw new AgentApiError("作废结果无效。", "invalid_response", 200);
    if (!stillCurrent()) throw abortError();
    if (sessionId) pendingTurns.delete(sessionId);
    dispatch({ type: "CLEAR_FAILURE", key: operation.failure.key });
    dispatch({ type: "PATCH", patch: { composer: { ...current().composer, text: operation.input.message, pendingStart: undefined } } });
    setComposerNotice("原提交已作废，未受理且未产生模型预算扣费；原问题已恢复，可确认后重新点击发送。");
    focusComposer();
  } finally {
    if (operation.failure.voiding) {
      operation.failure.voiding = false;
      if (stillCurrent()) dispatch({ type: "SET_FAILURE", failure: operation.failure });
    }
  }
}
