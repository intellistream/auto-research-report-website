import type { AgentSession } from "./workbench-workspace-client";
export type { AgentSession, AgentSessionListPage, ProjectKnowledgeSettings } from "./workbench-workspace-client";
import type { LocalFileAnchor, LocalFileNoteTarget } from "./workbench-local-files-types";
import type { RefObject } from "react";
import { WorkbenchError, type WorkbenchApi, type MemberRole } from "./workbench-api";
import type { ResearchQuality } from "./workbench-quality";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";

export type { MemberRole } from "./workbench-api";
export type AgentRole = MemberRole;
export type AgentFailureCategory = "not_sent" | "status_unknown" | "execution_failed" | "quota_exceeded";

export function classifyAgentFailure(status: number, code: string, options: { dispatched?: boolean; write?: boolean } = {}): AgentFailureCategory {
  if (["site_budget_exhausted", "quota_exceeded", "daily_limit", "daily_limit_exceeded", "daily_limit_reached", "active_job_limit", "active_limit", "active_limit_reached"].includes(code)) return "quota_exceeded";
  if (code === "stream_resume_unavailable") return "status_unknown";
  if (options.dispatched === false) return "not_sent";
  if (["tool_failed", "provider_unavailable", "usage_pending", "execution_failed"].includes(code)) return "execution_failed";
  if (code === "not_ready") return "not_sent";
  if (options.write && (status === 0 || status >= 500 || (status >= 200 && status < 300))) return "status_unknown";
  return status >= 500 ? "execution_failed" : "not_sent";
}
export function isAgentAuthLoss(status: number, code: string): boolean {
  return status === 401 || ["unauthenticated", "authz_stale", "authentication_required", "auth_required"].includes(code)
    || (status === 403 && /^(member_disabled|member_not_allowed|membership_revoked|membership_required|not_admitted|not_approved|not_allowed|member_inactive)$/.test(code));
}
export function isAgentAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}
export type AgentApiErrorOptions = {
  failureCategory?: AgentFailureCategory; retryable?: boolean; authLost?: boolean;
  requestId?: string; traceId?: string; turnId?: string; retryAfterSeconds?: number; details?: Record<string, unknown>;
  dispatched?: boolean; write?: boolean;
};
export class AgentApiError extends Error {
  readonly failureCategory: AgentFailureCategory;
  readonly retryable: boolean;
  readonly authLost: boolean;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly turnId?: string;
  readonly retryAfterSeconds?: number;
  readonly details?: Record<string, unknown>;
  constructor(message: string, readonly code: string, readonly status: number, options: AgentApiErrorOptions = {}) {
    super(message);
    this.name = "AgentApiError";
    this.failureCategory = options.failureCategory ?? classifyAgentFailure(status, code, options);
    this.authLost = options.authLost ?? isAgentAuthLoss(status, code);
    this.retryable = !this.authLost && code !== "stream_resume_unavailable" && code !== "usage_pending" && (options.retryable
      ?? (this.failureCategory !== "status_unknown" && (status === 0 || status === 429 || status >= 500)));
    this.requestId = options.requestId;
    this.traceId = options.traceId;
    this.turnId = options.turnId;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.details = options.details;
  }
}
export interface AgentClientAuthProvider {
  requestVersion?: WorkbenchApi["requestVersion"];
  pendingSessionCheck?: () => Promise<boolean> | undefined;
  getCsrfToken(): string;
  getReadBinding?(): string;
  currentAuthEpoch?: () => number;
  onAuthLost?: (error: AgentApiError) => void;
}
export function createAgentAuthProvider(api: WorkbenchApi, onAuthLost?: (error: AgentApiError) => void): AgentClientAuthProvider {
  // WorkbenchApi.clear/adoptSession need not change its login-attempt epoch.
  // Include owner and credentials in our in-memory generation as well.
  let epoch = 0, previous: [number, number, string, string] | undefined;
  return {
    requestVersion: api.requestVersion,
    pendingSessionCheck: api.pendingSessionCheck,
    getCsrfToken: () => api.getCsrfToken(),
    getReadBinding: () => api.getReadBinding?.() ?? "",
    currentAuthEpoch: () => {
      const current: [number, number, string, string] = [api.currentAuthEpoch(), api.sessionRevision?.() ?? 0, api.getSessionOwner(), api.getCsrfToken()];
      if (previous && current.some((value, index) => value !== previous![index])) epoch++;
      previous = current;
      return epoch;
    },
    onAuthLost: error => {
      try { api.notifySessionRejected(new WorkbenchError(error.message, error.code, error.status, error.failureCategory === "status_unknown")); }
      finally { onAuthLost?.(error); }
    },
  };
}

export type MemoryMode = AgentSession["memoryMode"];
export type AnswerKind = "synthesized" | "retrieval_only";
export function isAnswerKind(value: unknown): value is AnswerKind {
  return value === "synthesized" || value === "retrieval_only";
}
export interface AgentParagraph { text: string; citations: AgentCitation[]; }
export type AnswerFormat = "markdown-citations-v1";
export interface AgentMessage {
  answerFormat?: AnswerFormat;
  answerKind?: AnswerKind;
  messageId: string; turnId: string; sessionId: string; role: "user" | "assistant" | "system";
  body: string; sourceRefs: string[]; createdAt: string; sourceRedacted?: boolean;
  paragraphs?: AgentParagraph[];
  citations?: AgentCitation[]; citationNotice?: string | null; references?: StructuredReferenceChip[];
  requestedSkill?: AgentSkillName | null;
}
// Older injected clients may omit recovery fields; HTTP responses normalize them.
export type AgentSessionDetail = AgentSession & { usageBlocked?: boolean; composerFiles?: import("./workbench-local-files-types").ComposerFile[]; messages: AgentMessage[]; turns?: AgentTurn[]; turnsNextCursor?: string | null };
export type AgentTurnState = "prepared" | "running" | "completed" | "cancelled" | "failed";
export type AgentSettlementState = "pending" | "settled";
export type AgentRequestCategory = "ordinary" | "skill" | "unknown";
export const agentRequestCategory = Symbol("agentRequestCategory");
// Local provenance only: capture a category before redaction, never preserve a
// revoked skill name or infer ordinary QA from a name that has been erased.
export function agentTurnRequestCategory(turn: { requestedSkill?: unknown; referencesUnavailable?: boolean; errorCode?: string | null; [agentRequestCategory]?: AgentRequestCategory }): AgentRequestCategory {
  if (turn[agentRequestCategory] !== undefined) return turn[agentRequestCategory];
  if (typeof turn.requestedSkill === "string" && turn.requestedSkill) return "skill";
  return turn.requestedSkill === null && !turn.referencesUnavailable
    && !["unauthenticated", "authz_stale", "forbidden", "source_revoked"].includes(turn.errorCode || "") ? "ordinary" : "unknown";
}
export interface AgentSourceNotice { fileId: string; sourceState: "deleted" | "scope_unavailable"; message?: string; }
export interface AgentTurn {
  [agentRequestCategory]?: AgentRequestCategory;
  sourceNotices?: AgentSourceNotice[];
  traceId?: string;
  turnId: string; sessionId: string; state: AgentTurnState; errorCode: string | null; retryable: boolean;
  settlementState: AgentSettlementState; lastEventId: string | null; eventsUrl: string;
  createdAt: string; completedAt: string | null; userMessageId: string | null;
  references: StructuredReferenceChip[]; excludedFileIds?: string[]; referencesUnavailable: boolean; replayStartSeq: number;
  retryInput: (CreateAgentTurnInput & { references: StructuredReferenceChip[] }) | null;
  requestedSkill?: AgentSkillName | null;
}
export const SAFE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  private_research_disabled: "私有研究尚未启用，材料未送。",
  private_research_unavailable: "私有研究或来源已不可用，请重新核对权限。",
  private_confirmation_conflict: "私有确认已失效，请重建材料清单。",
  invalid_request: "请求内容无效，请重新编辑。", state_conflict: "请求状态已改变，请刷新状态。",
  version_conflict: "引用版本已改变，请重新选择资料。", unauthenticated: "请重新登录。",
  public_source_disabled: "本项目已关闭公开资料，请取消选择相关材料后继续。",
  authz_stale: "权限已更新，请重新登录。", forbidden: "当前无权执行此操作。", not_found: "请求或资料已不可用。",
  idempotency_conflict: "原请求正在核对，请刷新状态。", stream_conflict: "当前连接较多，请刷新状态。",
  receipt_not_found: "暂未查到原请求记录，请稍后再次核实。",
  turn_submission_voided: "原提交已作废，请明确恢复草稿。",
  turn_already_admitted: "服务端已查到原请求记录，无法按未受理作废；请点击核实原请求查看状态。",
  offline: "当前处于离线状态，请恢复网络后重试。",
  stream_resume_unavailable: "执行状态已恢复，部分过程无法回放", stream_start_timeout: "连接未能及时建立，请重新提交请求。",
  site_budget_exhausted: "全站试用额度暂不可用，请稍后重试或联系管理员", quota_exceeded: "当前可用额度不足，请查看用量或联系管理员。",
  rate_limited: "请求较频繁，请稍后再试。", provider_unavailable: "回答服务暂不可用，请稍后重试。",
  usage_pending: "上一轮请求的费用仍待核对，当前对话已暂停。可刷新状态，或新建对话继续提问；系统不会自动重发。",
  answer_timeout: "回答生成超时，已停止本次请求。", answer_stream_interrupted: "回答连接中断，未能完成本次回答。",
  answer_invalid_response: "回答服务返回的数据异常，本次回答未完成。", answer_empty: "回答服务未返回可用正文。",
  tool_failed: "工具未能完成执行，请稍后重试。", internal_error: "请求未能完成，请稍后重试。",
  cancelled: "已取消，未记录更细原因",
  local_file_context_too_large: "所选内容超出本轮可处理范围，请缩小页码或问题范围；如勾选了多份文件，可适当减少选中文件。",
};

export interface TurnVoidDecision {
  status: "not_admitted_final";
  chargeStatus: "not_charged";
  amountNusd: "0";
  safeToRestore: true;
}
export function isTurnVoidDecision(value: unknown): value is TurnVoidDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const decision = value as Record<string, unknown>;
  return Object.keys(decision).length === 4 && decision.status === "not_admitted_final"
    && decision.chargeStatus === "not_charged" && decision.amountNusd === "0" && decision.safeToRestore === true;
}
export function agentTurnErrorMessage(code: string | null): string {
  return code && Object.hasOwn(SAFE_ERROR_MESSAGES, code) ? SAFE_ERROR_MESSAGES[code] : SAFE_ERROR_MESSAGES.internal_error;
}
const SAFE_DIAGNOSTIC_CODES = new Set([...Object.keys(SAFE_ERROR_MESSAGES),
  "request_failed", "status_unknown", "execution_failed", "not_ready", "invalid_response", "validation_failed",
  "network_error", "network_aborted", "stream_disconnected", "stream_failed", "frame_too_large",
  "source_revoked", "source_deleted", "report_archived", "authentication_required", "auth_required",
  "member_disabled", "member_not_allowed", "membership_revoked", "membership_required", "not_admitted",
  "not_approved", "not_allowed", "member_inactive", "daily_limit", "daily_limit_exceeded", "daily_limit_reached",
  "active_job_limit", "active_limit", "active_limit_reached", "context_mismatch", "temporarily_unavailable",
  "binding_missing", "file_scope_unavailable", "location_unavailable", "parse_version_changed", "file_not_ready",
  "file_too_large", "unsupported_format", "storage_quota_exceeded", "account_deleting", "session_expired",
  "confirmation_mismatch", "already_confirmed", "memory_not_enabled", "content_gone", "readonly", "move_failed", "unavailable",
  "account_bytes_exceeded", "account_files_exceeded", "encoding_unsupported", "invalid_content", "upload_in_progress", "csrf_failed",
  "billing_unknown", "unknown_pending", "billing_reconciliation_required", "no_readable_material", "duplicate_evidence",
  "stage_executor_unavailable", "access_lost", "manifest_revoked", "lease_lost", "packet_budget_exhausted",
  "confirmation_required", "manifest_changed", "source_revision_changed", "dependencies_changed", "source_unavailable",
  "confirmation_changed", "authorization_expired", "revision_conflict", "manifest_rebuild_required", "request_key_conflict",
  "matching_turn", "draft_not_accepted", "judgment_changed", "judgment_confirmation_required", "invalid_judgment_selection", "judgment_context_too_large",
  // Generic rejection codes retained by the frozen typed client contracts.
  "viewer_read_only", "rejected", "test_error",
]);
// Public diagnostic IDs are UUIDs or bounded legacy machine identifiers, never
// paths, authorization values, event cursors or arbitrary provider strings.
export function projectAgentDiagnostics(value: { code?: unknown; turnId?: unknown; traceId?: unknown }, fallback = "request_failed") {
  const identifier = (id: unknown) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)
    && !/^(?:bearer|basic|token|sk-|gh[pousr]_|github_pat_|auth|secret|password|api[_-]?key)/i.test(id) ? id : undefined;
  const code = typeof value.code === "string" && SAFE_DIAGNOSTIC_CODES.has(value.code) ? value.code
    : SAFE_DIAGNOSTIC_CODES.has(fallback) ? fallback : "request_failed";
  const turnId = identifier(value.turnId), traceId = identifier(value.traceId);
  return { code, ...(turnId ? { turnId } : {}), ...(traceId ? { traceId } : {}) };
}
export type AgentSkillName = "auto_retrieval" | "kb_decision_search" | "report_section_reader" | "note_lookup" | "feedback_lookup" | "public_daily_search" | "research_query" | "decompose_report" | "compare_reports";
// Execution tools may grow independently of the user-selectable skills.
export type AgentToolName = AgentSkillName | (string & {});
export type StructuredReferenceKind = "report" | "section" | "note" | "daily_report" | "public_selection" | "local_file" | "project";
// Selection-time UI metadata. Symbol keys survive composer copies but never enter JSON requests.
export const selectionPageCount = Symbol("selectionPageCount");
export interface StructuredReferenceChip {
  [selectionPageCount]?: number;
  evidenceId?: string; pinnedRevision?: string; noteVersion?: string; dailyVersion?: string; unavailable?: boolean;
  id: string; kind: StructuredReferenceKind; label: string; reportId?: string; reportVersion?: string;
  jsonPointer?: string; sectionId?: string; sectionTitle?: string; nodeId?: string; noteId?: string;
  dailyReportId?: string; studyId?: string; anchor?: string; fileId?: string; parseVersion?: string; locationId?: string; page?: number;
}
export interface RetrievalTraceHit extends Partial<LocalFileAnchor> {
  cited?: boolean;
  resourceId: string; text: string; sourceId: string; sourceArchived: boolean; score: number | null;
  scoreKind?: "retrieval_relevance"; modelId: string | null; sourcePath: string; title: string; level: number;
  reportId?: string; sectionId?: string; jsonPointer?: string;
  sourceType?: string; day?: string; url?: string; reportUrl?: string;
}
export interface RetrievalSourceState {
  tool: string; label: string; status: "completed" | "disabled" | "skipped" | "timeout" | "unavailable";
  matchCount?: number; truncated?: boolean; partialFailure?: true;
  partialReason?: "skipped" | "timeout" | "unavailable"; partialPhase?: "assist" | "supplement";
}

// Project the same bounded fields from a live tool receipt and from history.
// Nested hits, reader diagnostics and provider payloads are never status fields.
export function retrievalStates(value: unknown): RetrievalSourceState[] | undefined {
  if (!Array.isArray(value) || value.length > 4) return;
  const states: RetrievalSourceState[] = [];
  for (const item of value) {
    if (!item || !["kb_decision_search", "public_daily_search", "note_lookup", "feedback_lookup"].includes(item.tool)
      || typeof item.label !== "string" || !["completed", "disabled", "skipped", "timeout", "unavailable"].includes(item.status)) return;
    const state: RetrievalSourceState = { tool: item.tool, label: item.label, status: item.status };
    if (item.status === "completed") {
      if (!Number.isSafeInteger(item.matchCount) || item.matchCount < 0) return;
      state.matchCount = item.matchCount;
      if (item.data?.truncated === true || item.truncated === true) state.truncated = true;
    }
    if (item.partialFailure === true) {
      if (!["timeout", "skipped", "unavailable"].includes(item.partialReason) || !["assist", "supplement"].includes(item.partialPhase)) return;
      state.partialFailure = true;
      state.partialPhase = item.partialPhase;
      state.partialReason = item.partialReason;
    }
    states.push(state);
  }
  return states;
}

export interface TurnEvidence {
  sources?: RetrievalSourceState[];
  turnId: string; sessionId: string; status: "ready" | "unavailable" | "not_recorded";
  materialReadings?: string[];
  hits: RetrievalTraceHit[]; summary?: string; unavailableCount?: number; truncated?: boolean; callsTruncated?: boolean;
}
export interface AgentCitation extends Partial<LocalFileAnchor> {
  cardEvidence?: Pick<ProjectEvidenceItem, "readDepth" | "evidenceLevel" | "conditions" | "limitations">;
  citationSourceId?: string;
  sourceDeleted?: boolean;
  publicTarget?: { dailyReportId: string; anchor: string };
  citationId?: string; messageId?: string; resourceId?: string; url?: string; title?: string;
  sourcePath?: string; reportId?: string; sectionId?: string; jsonPointer?: string;
}
export interface CreateAgentTurnInput { excludedFileIds?: string[]; message: string; tool?: AgentSkillName; arguments?: Record<string, unknown>; references?: StructuredReferenceChip[]; }
export type AgentThinkingPhase = "classifying" | "planning" | "searching" | "retrieving" | "synthesizing" | "verifying" | "finalizing" | "unknown";
export type AgentThinkingStatus = "started" | "in_progress" | "completed";
export const AGENT_SSE_EVENT_TYPES = ["turn.started", "thinking.delta", "tool.called", "tool.result", "message.delta", "citation.attached", "memory.proposed", "memory.updated", "usage.recorded", "error", "turn.completed"] as const;
export type AgentSSEEventType = typeof AGENT_SSE_EVENT_TYPES[number];
export interface AgentSSEPayloads {
  "turn.started": { sessionId: string; messageId: string; reservationId: string; requestedSkill?: AgentSkillName | null };
  "thinking.delta": { phase: AgentThinkingPhase; status: AgentThinkingStatus };
  "tool.called": { callId: string; tool: AgentToolName; status: "started" | "pending_confirmation";
    confirmationHash?: string; argumentsDigest?: string; projectId?: string; query?: string; days?: ResearchDays; confirmationExpiresAt?: number };
  "tool.result": { callId: string; status: "completed" | "pending_confirmation"; result: Record<string, unknown> & { hits?: RetrievalTraceHit[]; mode?: string; sourceArchived?: boolean }; sourceArchived?: boolean };
  "message.delta": { answerFormat?: AnswerFormat; answerKind?: AnswerKind; messageId: string; text: string; sourceArchived?: boolean; paragraphIndex?: number };
  "citation.attached": AgentCitation & { paragraphIndex?: number };
  "memory.proposed": { proposalId: string; body: string; memoryType?: AgentMemoryType; sourceRefs?: string[] };
  "memory.updated": { memoryId: string; version: number; operation: "created" | "updated" | "confirmed" | "retracted" };
  "usage.recorded": { usageId: string; inputTokens: number; outputTokens: number; cachedTokens: number; tokens: number;
    costNusd: number; currency: "USD"; priceVersion: string; state: "settled" };
  "error": { code: string; message: string; retryable: boolean; traceId?: string };
  "turn.completed": { status: "completed" | "cancelled" | "failed"; settlementState: AgentSettlementState };
}
export type AgentSSEEvent = { [K in AgentSSEEventType]: {
  id: string; event: K; v: 1; turnId: string; seq: number; at: string; payload: AgentSSEPayloads[K];
} }[AgentSSEEventType];

export interface Track1UsageSummary {
  timezone: "Asia/Shanghai"; day: string; resetsAt: string; dailyGenerationLimit: number; activeJobLimit: number;
  charged: number; refunded: number; succeeded: number; failed: number; active: number; accepted?: number;
}
export interface Track2QuotaCounters { turns: number; tokens: number; costNusd: number; activeExecutions: number; activeStreams: number; burst60s: number; }
export interface Track2UsageSummary {
  timezone: "UTC"; day: string; resetsAt: string; currency: "USD"; configured: boolean;
  state: "ready" | "blocked" | "deleting" | "unconfigured";
  limits: Track2QuotaCounters; used: Track2QuotaCounters; remaining: Track2QuotaCounters;
}
export interface AgentUsageSummary { track1: Track1UsageSummary; track2: Track2UsageSummary; }

export type ResearchDays = 7 | 30 | 90 | 180 | 365;
export interface ResearchDraftQuota {
  dailyGenerationLimit: number; charged: number; active: number; activeJobLimit: number; day: string;
  resetsAt: string; remainingDaily: number; remainingActive: number; timezone: "Asia/Shanghai";
}
export type ResearchDraftStatus = "pending_confirmation" | "confirming" | "confirmed" | "rejected" | "expired" | "deleted";
export type ResearchProgressPhase = "queued" | "processing" | "planning" | "analyzing" | "archiving" | "searching" | "synthesizing" | "supplementing" | "reviewing" | "revising" | "rendering" | "ready" | "archived" | "failed" | "deleted";
export interface ResearchDraft {
  manifestId?: string; manifestRevision?: number; manifestDigest?: string; rebuildRequired?: boolean; privateContext?: "not_sent";
  callId: string; sessionId: string; turnId: string; toolName: "research_query"; createdAt: number;
  projectId: string; query: string; days: ResearchDays; draft: { projectId: string; query: string; days: ResearchDays };
  status: ResearchDraftStatus; draftVersion: number; authzVersion: number; argumentsDigest: string;
  confirmationExpiresAt: number; confirmationHash: string; researchIdempotencyKey: string; quota: ResearchDraftQuota;
  confirmStartedAt?: number; confirmedAt?: number; rejectedAt?: number; reason?: string; lastErrorCode?: string;
  estimatedDurationBasis?: string | null;
}
export interface ResearchCard extends ResearchDraft, Partial<ResearchQuality> {
  // research.quality.result_disclosure; absent on older servers.
  resultState?: "archived" | "evidence_only" | "needs_revision" | "ready" | "quality_unverified" | null;
  resultNotice?: string | null;
  title?: string;
  jobId?: string; studyId?: string; reportId?: string | null; reused?: boolean;
  job?: Record<string, unknown>; jobStatus?: string; stage?: string | null; stageHistory?: string[];
  progressPhase?: ResearchProgressPhase; reportReady?: boolean; reportArchived?: boolean;
  report?: Partial<Record<"html" | "pdf" | "json", string>>;
  finishedAt?: string | null; userReadableUntil?: string | null; errorCode?: string | null; retryable?: boolean; kbIndexed?: boolean;
}

export type NoteColor = "yellow" | "green" | "blue" | "pink" | "purple" | "none";
export interface TextQuoteSelector { type: "TextQuoteSelector"; exact: string; prefix?: string; suffix?: string; }
export interface TextPositionSelector { type: "TextPositionSelector"; start: number; end: number; }
export type NoteTextSelector = TextQuoteSelector | TextPositionSelector;
export interface ReportNoteTarget {
  reportId: string; sectionId: string; anchor: string; reportVersion?: string; title?: string;
  dailyReportId?: never; url?: never; canonicalArxivId?: never; selectors?: never;
}
export interface DailyReportNoteTarget {
  dailyReportId: string; anchor: string; title?: string;
  reportId?: never; reportVersion?: never; sectionId?: never; url?: never; canonicalArxivId?: never; selectors?: never;
}
export interface ExternalWebNoteTarget {
  url: string; title: string; canonicalArxivId?: string;
  selectors: [TextQuoteSelector] | [TextPositionSelector] | [TextQuoteSelector, TextPositionSelector] | [TextPositionSelector, TextQuoteSelector];
  reportId?: never; reportVersion?: never; sectionId?: never; dailyReportId?: never; anchor?: never;
}
export type PrivateNoteTarget = ReportNoteTarget | DailyReportNoteTarget | ExternalWebNoteTarget | LocalFileNoteTarget;
interface PrivateNoteIdentity { externalNoteId: string; sourceApp: string; version: number; visibility: "private"; createdAt: string; updatedAt: string; }
export interface PrivateNoteUpsertEvent extends PrivateNoteIdentity {
  operation: "upsert"; projectId?: string; target: PrivateNoteTarget; highlightText: string;
  noteMarkdown: string; tags: string[]; color: NoteColor; deletedAt?: null;
}
export type PrivateNoteIndexState = "pending" | "indexed" | "deleted" | "not_indexed";
export type PrivateNoteItem = (PrivateNoteUpsertEvent | (PrivateNoteIdentity & { operation: "delete"; deletedAt: string }))
  & { noteId: string; indexState: PrivateNoteIndexState; sourceDeleted?: boolean; sourceUnavailable?: boolean; sourceState?: "available" | "deleted" | "scope_unavailable"; sourceMessage?: string | null };
export interface NoteQuota { used: number; limit: number; remaining: number; }
export interface PrivateNoteListPage { quota?: NoteQuota; items: PrivateNoteItem[]; nextCursor: string | null; hasMore: boolean; }
export interface PrivateNoteWriteReceipt {
  requestId: string; externalNoteId: string; sourceApp: string; version: number;
  status: "applied" | "deleted" | "duplicate" | "ignored_stale" | "version_conflict" | "source_deleted" | "report_archived" | "note_limit_reached";
  noteId: string | null; indexState: PrivateNoteIndexState; currentVersion?: number; errorCode?: string;
}
export type NotesPatScope = "notes:read" | "notes:write";
export interface NotesPatMetadata { tokenId: string; prefix: string; scopes: NotesPatScope[]; createdAt: string; expiresAt: string; revokedAt: string | null; }
export interface NotesPatCreated extends NotesPatMetadata { token: string; }
export type NotesPatIssueInput = { scopes: NotesPatScope[] } & ({ expiresInDays?: number; expiresAt?: never } | { expiresAt: string; expiresInDays?: never });

export type AgentMemoryState = "proposed" | "committed" | "retracted";
export type AgentMemoryStatus = "proposed" | "confirmed" | "retracted";
export type AgentMemoryType = "conclusion" | "preference" | "hypothesis";
export interface MemoryEvidenceSource {
  reportId: string; reportVersion: string; studyId: string; nodeId: string; readableUntil: string;
}
export interface AgentMemoryItem {
  memoryId: string; sessionId: string; body: string; state: AgentMemoryState; status: AgentMemoryStatus; version: number;
  consentVersion: string | null; sourceRefs: string[]; createdAt: string; updatedAt: string; deletedAt: string | null;
  memoryType?: AgentMemoryType; retentionPolicy?: string;
  kind?: "preference" | "environment" | "terminology" | "explicit_fact" | "research_finding" | "legacy";
  scope?: "global" | "study"; studyId?: string | null; evidenceStatus?: "source_supported" | "manual" | "conflicted" | "not_applicable";
  manualLock?: boolean; sourceSessionTitle?: string; sourceStudyTitle?: string;
  evidenceSources?: MemoryEvidenceSource[];
}
export interface AgentMemoryListPage { items: AgentMemoryItem[]; limit: number; offset: number; hasMore: boolean; }
export interface AgentMemoryPatchInput { body: string; version: number; confirm?: boolean; memoryType?: AgentMemoryType; }
export interface SessionMemoryModeResult { sessionId: string; memoryMode: MemoryMode; consentVersion: string | null; }
export interface NotesListParams { sourceApp?: string; projectId?: string; reportId?: string; fileId?: string; dailyReportId?: string; includeOtherVersions?: boolean; sessionId?: string; includeTombstones?: boolean; limit?: number; cursor?: string; }
export interface MemoryListParams { status?: "proposed" | "committed" | "confirmed" | "retracted"; studyId?: string; projectId?: string; limit?: number; offset?: number; q?: string; kind?: "preference" | "research_finding"; }
export interface AgentWriteOptions { idempotencyKey: string; signal?: AbortSignal; }
export interface NotesClientLike {
  getQuota?(signal?: AbortSignal): Promise<NoteQuota | undefined>;
  listItems(params?: NotesListParams, signal?: AbortSignal): Promise<PrivateNoteListPage>;
  getItem(externalNoteId: string, sourceApp: string, signal?: AbortSignal): Promise<PrivateNoteItem>;
  upsertItem(event: PrivateNoteUpsertEvent, options: AgentWriteOptions): Promise<PrivateNoteWriteReceipt>;
  deleteItem(params: { externalNoteId: string; sourceApp: string; version: number }, options: AgentWriteOptions): Promise<PrivateNoteWriteReceipt>;
}
export interface MemoryClientLike {
  getMemory?(memoryId: string, signal?: AbortSignal): Promise<AgentMemoryItem>;
  listMemories(params?: MemoryListParams, signal?: AbortSignal): Promise<AgentMemoryListPage>;
  confirmMemory(memoryId: string, signal?: AbortSignal): Promise<AgentMemoryItem>;
  editMemory(memoryId: string, input: AgentMemoryPatchInput, signal?: AbortSignal): Promise<AgentMemoryItem>;
  rejectMemory(memoryId: string, signal?: AbortSignal): Promise<AgentMemoryItem>;
  undoMemory(memoryId: string, signal?: AbortSignal): Promise<AgentMemoryItem>;
  deleteMemory(memoryId: string, signal?: AbortSignal): Promise<AgentMemoryItem>;
  setSessionMemoryMode(sessionId: string, input: { memoryMode: MemoryMode; consentVersion?: string | null }, signal?: AbortSignal): Promise<SessionMemoryModeResult>;
}
export type ReportPanelTab = "original" | "outline" | "notes";
export interface AskAgentSectionPayload { reference: StructuredReferenceChip; promptDraft: string; quote?: string; }
export interface DeriveSubResearchPayload { projectId?: string; queryDraft: string; days?: ResearchDays; sourceReference?: StructuredReferenceChip; }
export interface NotesChangedEvent { action: "upsert" | "delete"; reportId?: string; projectId?: string; noteId?: string; externalNoteId?: string; }
export interface WorkbenchReportPanelAgentProps {
  enabled: boolean; projectId?: string; memberRole?: AgentRole; readOnly?: boolean; notesApi?: NotesClientLike;
  defaultStructured?: boolean; askDisabled?: boolean;
  activeTab?: ReportPanelTab; activeSectionId?: string; onTabChange?: (tab: ReportPanelTab) => void;
  onSelectSection?: (reference: StructuredReferenceChip) => void;
  onAskAgentAboutSection?: (payload: AskAgentSectionPayload) => void;
  onDeriveSubResearch?: (payload: DeriveSubResearchPayload) => void;
  onNotesChanged?: (event: NotesChangedEvent) => void; onAuthLost?: (error: AgentApiError) => void;
}
export interface WorkbenchMemoryPanelProps {
  open: boolean; disabled?: boolean; onClose: () => void; memoryApi: MemoryClientLike; sessionId: string | null; studyId?: string | null;
  memoryMode: MemoryMode; consentVersion?: string | null; memberRole?: AgentRole; readOnly?: boolean;
  hideWriteMode?: boolean;
  /** This modal's own dismiss control must remain outside background isolation. */
  backdropRef?: RefObject<HTMLElement | null>;
  refreshKey?: number;
  projects?: { id: string; name: string }[]; sourceTitles?: Record<string, string>;
  onMemoryModeChanged?: (result: SessionMemoryModeResult) => void;
  onMemoryChanged?: (memory: AgentMemoryItem, action: "confirm" | "edit" | "reject" | "undo" | "delete") => void;
  onOpenEvidence?: (source: MemoryEvidenceSource) => void;
  onAuthLost?: (error: AgentApiError) => void;
}
export interface WorkbenchMemoryProposalProps {
  memoryId: string; body: string; state: AgentMemoryState; version?: number; memoryType?: AgentMemoryType;
  sourceRefs?: string[]; autoCommitted?: boolean; memberRole?: AgentRole; readOnly?: boolean; disabled?: boolean;
  onConfirm?: (memoryId: string) => Promise<AgentMemoryItem | void> | void;
  onEditAndConfirm?: (memoryId: string, body: string, version: number) => Promise<AgentMemoryItem | void> | void;
  onReject?: (memoryId: string) => Promise<AgentMemoryItem | void> | void;
  onUndo?: (memoryId: string) => Promise<AgentMemoryItem | void> | void;
  onOpenMemoryPanel?: () => void;
}
