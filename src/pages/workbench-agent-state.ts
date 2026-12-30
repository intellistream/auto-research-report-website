import { agentCitationIdentity, messageParagraphs, updateAgentParagraph, type AgentLiveParagraph } from "./workbench-agent-paragraphs";
import type { Job, Study } from "./workbench-api";
import type { ContentFailure } from "./WorkbenchContentState";
import { normalizeRequestedSkill, type ComposerSkill } from "./workbench-agent-skills";
import { feedbackLookupPage, type FeedbackLookupPage, type FeedbackLookupArguments } from "./agent-feedback-results";
import { noteLookupPage, type NoteLookupArguments, type NoteLookupPage } from "./agent-note-results";
import {
  retrievalStates, projectAgentDiagnostics, agentRequestCategory, agentTurnRequestCategory, type RetrievalSourceState, AgentApiError, agentTurnErrorMessage, classifyAgentFailure as classifyContractFailure,
  type AgentCitation, type AgentFailureCategory, type AgentMemoryItem, type AgentMemoryType, type CreateAgentTurnInput,
  type AgentMessage, type AgentSession, type AgentSessionDetail, type AgentSettlementState,
  type AgentSkillName, type AgentSSEEvent, type AgentSSEPayloads, type AgentThinkingPhase,
  type AgentThinkingStatus, type AgentToolName, type AgentTurn, type AgentUsageSummary, type ProjectKnowledgeSettings,
  type ReportPanelTab, type ResearchCard, type ResearchDays, type RetrievalTraceHit, type StructuredReferenceChip,
} from "./workbench-agent-contracts";

export const THINKING_PHASE_LABELS: Record<AgentThinkingPhase, string> = {
  classifying: "正在分析问题意图", unknown: "助手处理中",
  planning: "规划研究步骤", searching: "搜索相关资料", retrieving: "检索知识来源",
  synthesizing: "综合研究材料", verifying: "核对来源与结论", finalizing: "整理回答",
};
export const DEFAULT_PROJECT_SETTINGS: ProjectKnowledgeSettings = {
  use_reports: true, use_notes: true, use_global_memory: true, use_public_daily: true,
};
export function researchReportAvailability(card: ResearchCard) {
  const phase = card.progressPhase || card.stage || card.jobStatus || card.status;
  const archived = card.reportArchived || phase === "archived" || (!!card.userReadableUntil && Date.parse(card.userReadableUntil) <= Date.now());
  const deleted = card.status === "deleted" || phase === "deleted";
  const complete = !archived && !deleted && (card.reportReady === true || phase === "ready" || card.jobStatus === "complete");
  const readableId = complete && card.reportReady !== false ? card.jobId || card.reportId : undefined;
  return { phase, archived, deleted, complete, readableId };
}
export const RESEARCH_DAYS: readonly ResearchDays[] = [7, 30, 90, 180, 365];
// A first request has no server session yet. Keep its immutable replay data
// with the exact private draft that owns it, including while parked.
export interface PendingFirstTurn {
  input: CreateAgentTurnInput;
  projectId: string | null;
  idempotencyKey: string;
  requestFingerprint: string;
  failure: AgentFailureRecord;
}
export interface AgentFailureRecord {
  key: string; inspected?: boolean; authoritativeUnavailable?: boolean;
  turnId?: string; awaitingVerification?: boolean;
  category: AgentFailureCategory; code: string; message: string; retryable: boolean;
  traceId?: string; retryAfterSeconds?: number; canResendDraft: boolean;
  operationKind?: "turn" | "research_confirm" | "research_reject" | "research_draft" | "research_supersede";
  callId?: string; sessionId?: string; projectId?: string | null; idempotencyKey?: string;
  requestedSkill?: AgentSkillName | null;
  verifying?: boolean;
  voiding?: boolean;
  voidError?: "turn_already_admitted" | "idempotency_conflict" | "state_conflict" | "error";
  receiptLookupStatus?: "not_found_yet" | "voided" | "conflict" | "not_started" | "error";
  receiptLookupCode?: "receipt_not_found" | "turn_submission_voided" | "idempotency_conflict" | "state_conflict";
}
export function requestedTurnSkill(input: CreateAgentTurnInput): AgentSkillName | null {
  return input.tool === "auto_retrieval" && input.arguments?.automatic === true ? null : input.tool ?? null;
}
export const RECEIPT_LOOKUP_MESSAGES = {
  voided: "服务端已确认原提交标记作废，请点击「作废原提交并恢复草稿」完成恢复。",
  not_found_yet: "暂未在服务端查到该请求记录；因可能存在延迟到达，暂不能排除已受理风险，原问题已保留，请稍后再次核实。",
  conflict: "原提交标记与服务端记录或请求范围不一致，已保持锁定以防重复执行，请勿重复发送。",
  not_started: "原请求尚未完成启动或状态暂不可恢复，核实不会触发重新执行，请稍后再查。",
  error: "本次核实失败，尚未确认原请求状态，原问题已保留，请稍后再次核实。",
};
export function classifyAgentFailure(status: number, code: string, options: { dispatched?: boolean; write?: boolean } = {}): AgentFailureCategory {
  if (code.startsWith("daily_limit") || code === "active_job_limit") return "quota_exceeded";
  if (options.write && (status === 408 || ["timeout", "request_timeout"].includes(code))) return "status_unknown";
  return classifyContractFailure(status, code, options);
}
export function agentFailure(error: unknown, options: { dispatched?: boolean; write?: boolean } = { write: true }): AgentFailureRecord {
  const failure = error instanceof AgentApiError ? error : new AgentApiError("网络请求未能确认，请刷新查看状态。", "network_error", 0, options);
  const explicit = failure.code.startsWith("daily_limit") || ["quota_exceeded", "active_job_limit", "internal_error", "tool_failed", "provider_unavailable", "execution_failed", "stream_resume_unavailable"].includes(failure.code);
  const category = failure.failureCategory === "status_unknown" ? "status_unknown" : explicit || (options.write && failure.status === 408)
    ? classifyAgentFailure(failure.status, failure.code, options) : failure.failureCategory;
  let message = failure.message;
  if (failure.code === "quota_exceeded") {
    switch (failure.details?.reason) {
      case "active_execution_limit": message = "已有问答正在执行或收尾，请等它结束后再发送。"; break;
      case "daily_quota_limit": message = "今日剩余问答额度不足，请在每日额度重置后再发送。"; break;
      default: message = agentTurnErrorMessage(failure.code);
    }
  } else if (failure.code === "rate_limited" || failure.code === "site_budget_exhausted") {
    message = agentTurnErrorMessage(failure.code);
  } else if (category === "quota_exceeded") {
    message = agentTurnErrorMessage("quota_exceeded");
  }
  return { key: "general", category, code: failure.code, message, retryable: category !== "status_unknown" && failure.retryable,
    traceId: projectAgentDiagnostics({ traceId: failure.traceId }).traceId,
    turnId: projectAgentDiagnostics({ turnId: failure.turnId }).turnId, retryAfterSeconds: failure.retryAfterSeconds,
    canResendDraft: category === "not_sent" };
}

export function receiptFailure(original: AgentFailureRecord, error: unknown): AgentFailureRecord {
  // A failed lookup says nothing about whether the original write arrived.
  const receiptLookupCode = error instanceof AgentApiError
    && (error.code === "receipt_not_found" || error.code === "turn_submission_voided" || error.code === "idempotency_conflict" || error.code === "state_conflict") ? error.code : undefined;
  const receiptLookupStatus = receiptLookupCode === "receipt_not_found" ? "not_found_yet"
    : receiptLookupCode === "turn_submission_voided" ? "voided" : receiptLookupCode === "idempotency_conflict" ? "conflict" : receiptLookupCode === "state_conflict" ? "not_started" : "error";
  return { ...original, inspected: false, canResendDraft: false, verifying: false, receiptLookupStatus, receiptLookupCode,
    message: RECEIPT_LOOKUP_MESSAGES[receiptLookupStatus] };
}

export function canVoidTurnSubmission(failure: AgentFailureRecord): boolean {
  return failure.category === "status_unknown" && failure.operationKind === "turn"
    && (failure.receiptLookupStatus === "not_found_yet" || failure.receiptLookupStatus === "voided");
}
export function voidTurnFailure(original: AgentFailureRecord, error: unknown): AgentFailureRecord {
  const code = error instanceof AgentApiError ? error.code : "error";
  const voidError = code === "turn_already_admitted" || code === "idempotency_conflict" || code === "state_conflict" ? code : "error";
  return { ...original, category: "status_unknown", canResendDraft: false, inspected: false, voiding: false, voidError };
}

export interface LocalResearchDraft { projectId: string; query: string; days: ResearchDays; estimatedDurationBasis?: string | null;
  materialMode?: "public" | "private"; actionId?: string;
  privateError?: string;
  parent?: import("./workbench-private-research").ProblemResearchParent;
  materialChoices?: import("./workbench-deep-materials").DeepMaterialChoice[]; }
export function normalizeResearchQuery(query: string): string { return query.normalize("NFKC").replace(/\s+/gu, " ").trim(); }
export function validResearchQuery(query: string): boolean {
  const normalized = normalizeResearchQuery(query), length = [...normalized].length;
  return length >= 2 && length <= 120 && /[\p{L}\p{N}]/u.test(normalized) && !/\p{Cc}/u.test(normalized);
}
export interface AgentToolCallState {
  sources?: RetrievalSourceState[];
  notePage?: NoteLookupPage; feedbackPage?: FeedbackLookupPage;
  callId: string; tool: AgentToolName; status: "started" | "pending_confirmation" | "completed";
  hits?: RetrievalTraceHit[]; sourceArchived?: boolean; confirmationHash?: string; argumentsDigest?: string;
  projectId?: string; query?: string; days?: ResearchDays; confirmationExpiresAt?: number; resultSummary?: string;
}
// Public search and automatic retrieval wrap the same evidence at different paths.
function retrievalHits(result: Record<string, unknown>): RetrievalTraceHit[] | undefined {
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  const groups = [result, ...(Array.isArray(result.sources) ? result.sources.flatMap(source => record(source) && record(source.data) ? [source.data] : []) : [])];
  const arrays = groups.flatMap(group => [group.hits, group.results].filter(Array.isArray));
  if (!arrays.length) {
    const known = (value: unknown) => record(value) && ["disabled", "skipped", "timeout", "unavailable", "completed"].includes(String(value.status));
    if (typeof result.summary === "string" && (known(result) || (Array.isArray(result.sources) && result.sources.some(known)))) return [];
    return;
  }
  const seen = new Set<string>();
  return arrays.flat().filter(record).flatMap(hit => {
    const text = (key: string) => typeof hit[key] === "string" ? hit[key] as string : "";
    const [id, sourceId, reportId, title, url, reportUrl] = ["resourceId", "sourceId", "reportId", "title", "url", "reportUrl"].map(key => text(key).trim());
    // Text or a score alone does not identify a source. Empty objects are not hits.
    if (![id, sourceId, reportId, title, url, reportUrl].some(Boolean)) return [];
    const key = id ? JSON.stringify(["id", id]) : JSON.stringify(["source", sourceId, reportId, title, url, reportUrl, text("sourcePath").trim(), text("day").trim()]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ resourceId: id || `retrieval:${key}`, text: text("text"), sourceId,
      sourceArchived: hit.sourceArchived === true, score: typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : null,
      modelId: text("modelId") || null, sourcePath: text("sourcePath"), title,
      level: typeof hit.level === "number" ? hit.level : 0,
      ...(typeof hit.reportId === "string" ? { reportId: hit.reportId } : {}),
      ...(typeof hit.sectionId === "string" ? { sectionId: hit.sectionId } : {}),
      ...(typeof hit.url === "string" ? { url: hit.url } : {}),
      ...(typeof hit.fileId === "string" && typeof hit.parseVersion === "string" && typeof hit.locationId === "string"
        ? { fileId: hit.fileId, parseVersion: hit.parseVersion, locationId: hit.locationId } : {}),
    }];
  });
}
export interface AgentTurnMemoryProposal {
  proposalId: string; memoryId: string; body: string; state: "proposed" | "confirmed" | "retracted" | "updated";
  version?: number; memoryType?: AgentMemoryType; sourceRefs?: string[]; autoCommitted?: boolean;
  unavailable?: boolean; conflict?: boolean;
}
export interface AgentLiveTurn {
  // Only an unchanged empty composer can recover the submitted selection.
  // Keep the empty array as an identity marker, never a copy of private chips.
  emptySelectionAtSend?: StructuredReferenceChip[];
  turnId: string; sessionId: string; messageId: string;
  streamState: "connecting" | "connected" | "reconnecting" | "completed" | "cancelled" | "failed";
  // lastSeq tracks observations. Only a contiguous applied event advances the resume ID.
  lastAppliedSeq?: number; bodyIncomplete?: boolean;
  lastEventId: string | null; lastSeq: number; thinkingPhase?: AgentThinkingPhase; thinkingStatus?: AgentThinkingStatus;
  streamingBody: string; citations: AgentCitation[]; paragraphs?: AgentLiveParagraph[]; toolCalls: AgentToolCallState[];
  memoryProposals: AgentTurnMemoryProposal[]; usageRecords: AgentSSEPayloads["usage.recorded"][];
  answerKind?: AgentMessage["answerKind"];
  answerFormat?: AgentMessage["answerFormat"];
  terminalStatus?: "completed" | "cancelled" | "failed"; settlementState?: AgentSettlementState;
  resumeUnavailable?: boolean; replayIncomplete?: boolean; failure?: AgentFailureRecord;
  streamRecoveryPending?: boolean; // SSE error on a handle that can still reconnect.
}
type TurnDenial = Partial<Record<"receipt" | AgentMessage["role"], true>>;
export interface AgentWorkspaceState {
  projects: Study[]; projectsLoading: boolean; projectsError: string; collapsedProjectIds: ReadonlySet<string>;
  sessions: AgentSession[]; sessionsLoading: boolean; sessionsError: string; searchQuery: string; indexCursor: string | null;
  activeProjectId: string | null; activeSessionId: string | null;
  turnDenials: ReadonlyMap<string, TurnDenial>;
  sessionDetail: AgentSessionDetail | null; sessionLoading: boolean; sessionError: string;
  turnsPageLoading: boolean; turnsPageError: string;
  sessionFailure?: ContentFailure;
  rejectedSessionProjects?: ReadonlySet<string>;
  cancellation?: { turnId: string; message: string };
  projectSettingsById: Record<string, ProjectKnowledgeSettings>; settingsLoading: boolean; settingsSaving: boolean; settingsError: string;
  usage: AgentUsageSummary | null; usageError: string;
  researchCards: ResearchCard[]; researchCardsLoading: boolean; researchCardsError: string;
  activeTurn: AgentLiveTurn | null; pendingFailures: Record<string, AgentFailureRecord>; localDraftResearchCard?: LocalResearchDraft | null;
  composer: { pendingStart?: PendingFirstTurn; excludedFileIds?: string[]; text: string; selectedSkill: ComposerSkill | null; references: StructuredReferenceChip[]; noteLookup?: NoteLookupArguments; feedbackLookup?: FeedbackLookupArguments };
  composerPage: string; draftId?: string;
  quarantinedSessions: ReadonlySet<string>;
  parkedDrafts: { projectId: string | null; page: string; draftId?: string; composer: AgentWorkspaceState["composer"] }[];
  pendingSessionMoves: Record<string, { sessionId: string; sourceProjectId: string | null; sourceBucket: string; targetProjectId: string | null;
    attemptId: string; phase: "pending" | "unknown" | "confirmed"; draftId?: string; snapshot: AgentWorkspaceState["composer"] }>;
  retainedSessionDrafts: Record<string, { projectId: string | null;
    drafts: { draftId?: string; composer: AgentWorkspaceState["composer"] }[] }>;
  localDraftComposer?: AgentWorkspaceState["composer"];
  researchComposerSources: Record<string, { sessionId: string; projectId: string | null; snapshot: AgentWorkspaceState["composer"] }>;
  reader: { open: boolean; fullscreen: boolean; mobilePane: "chat" | "reader"; jobId?: string; tab: ReportPanelTab;
    sectionId?: string; job?: Job; error?: string | ContentFailure; loading: boolean; projectJobsStatus?: "loading" | "ready" | "error"; projectJobs: Job[]; knownSections: StructuredReferenceChip[] };
  memoryDrawerOpen: boolean; drawerOpen: boolean; authClearedNotice?: string;
}
export function createInitialAgentWorkspaceState(): AgentWorkspaceState {
  return {
    projects: [], projectsLoading: false, projectsError: "", collapsedProjectIds: new Set(),
    sessions: [], sessionsLoading: false, sessionsError: "", searchQuery: "", indexCursor: null, activeProjectId: null, activeSessionId: null,
    turnDenials: new Map(), sessionDetail: null, sessionLoading: false, sessionError: "", turnsPageLoading: false, turnsPageError: "", projectSettingsById: {}, settingsLoading: false, settingsSaving: false, settingsError: "",
    usage: null, usageError: "", researchCards: [], researchCardsLoading: false, researchCardsError: "", activeTurn: null,
    pendingFailures: {}, localDraftResearchCard: null, composer: { text: "", selectedSkill: null, references: [] }, composerPage: "project", quarantinedSessions: new Set(), parkedDrafts: [], researchComposerSources: {},
    reader: { open: false, fullscreen: false, mobilePane: "chat", tab: "original", loading: false, projectJobs: [], knownSections: [] },
    memoryDrawerOpen: false, drawerOpen: false, pendingSessionMoves: {}, retainedSessionDrafts: {},
  };
}
export function upsertReference(references: StructuredReferenceChip[], reference: StructuredReferenceChip): StructuredReferenceChip[] {
  const kept = references.filter(item => {
    if (item.id === reference.id) return false;
    if (item.fileId && item.fileId === reference.fileId) {
      // A deliberate excerpt replaces whole-file focus. Never widen an excerpt in the background.
      return !!(item.locationId || item.page) && !!(reference.locationId || reference.page)
        && item.parseVersion === reference.parseVersion && (item.locationId !== reference.locationId || item.page !== reference.page);
    }
    if (item.noteId && item.noteId === reference.noteId) return false;
    if (item.dailyReportId && item.dailyReportId === reference.dailyReportId) return item.anchor !== reference.anchor;
    if (item.reportId && item.reportId === reference.reportId) {
      return item.kind === "section" && reference.kind === "section" && item.reportVersion === reference.reportVersion
        && (item.anchor !== reference.anchor || (item.jsonPointer ?? item.sectionId ?? item.nodeId) !== (reference.jsonPointer ?? reference.sectionId ?? reference.nodeId));
    }
    return true;
  });
  return [...kept, { ...reference }];
}
export function isTurnStreaming(turn: AgentLiveTurn | null): boolean {
  return !!turn && !turn.terminalStatus && ["connecting", "connected", "reconnecting"].includes(turn.streamState);
}
export function hasComposerDraft(composer: AgentWorkspaceState["composer"]): boolean {
  // A mode alone is an editing choice, not a private draft to restore on entry.
  return !!(composer.pendingStart || composer.text.trim() || composer.references.length || composer.excludedFileIds?.length
    || composer.noteLookup || composer.feedbackLookup);
}
export type AgentWorkspaceAction =
  | { type: "RESET_ALL" }
  | { type: "PATCH"; patch: Partial<AgentWorkspaceState> }
  | { type: "COMPOSER"; patch: Partial<AgentWorkspaceState["composer"]> }
  | { type: "BIND_RESEARCH_COMPOSER"; callId: string; sessionId: string; snapshot: AgentWorkspaceState["composer"] }
  | { type: "RELEASE_RESEARCH_COMPOSER_SOURCE"; callId: string }
  | { type: "CLEAR_SUBMITTED_COMPOSER"; callId: string; sessionId: string }
  | { type: "READER"; patch: Partial<AgentWorkspaceState["reader"]> }
  | { type: "SELECT_PROJECT"; projectId: string | null; legacyConversationId?: string }
  | { type: "SELECT_SESSION"; sessionId: string; projectId: string | null }
  | { type: "START_NEW_SESSION"; projectId: string | null }
  | { type: "ASSIGN_DRAFT_PROJECT"; projectId: string }
  | { type: "RECORD_SESSION_MOVE"; sessionId: string; sourceProjectId: string | null; targetProjectId: string | null; attemptId: string }
  | { type: "RECONCILE_SESSION_MOVE"; sessionId: string; projectId: string | null }
  | { type: "CLEAR_SESSION_MOVE"; sessionId: string; attemptId?: string }
  | { type: "SESSION_MOVE_UNKNOWN"; sessionId: string; attemptId: string }
  | { type: "RECOVER_SESSION_MOVE_DRAFT"; sessionId: string }
  | { type: "QUARANTINE_SESSION" | "VERIFY_SESSION"; sessionId: string }
  | { type: "MOVE_SESSION_DRAFT"; sessionId: string; projectId: string | null }
  | { type: "FORGET_DRAFTS"; projectId: string; pages?: ReadonlySet<string>; preserveNatureIdentity?: true }
  | { type: "FORGET_DRAFTS"; sessionId: string }
  | { type: "TOGGLE_PROJECT"; projectId: string }
  | { type: "ADD_REFERENCE"; reference: StructuredReferenceChip }
  | { type: "TURN_START"; turn: Pick<AgentTurn, "turnId" | "sessionId" | "state"> & Partial<AgentTurn>; userMessage?: AgentMessage }
  | { type: "TURN_STATUS"; turn: AgentTurn }
  | { type: "REJECT_SESSION_PROJECT"; projectId: string; sessionId: string }
  | { type: "SESSION_DETAIL"; detail: AgentSessionDetail }
  | { type: "SESSION_TURNS_PAGE"; detail: AgentSessionDetail; cursor: string }
  | { type: "SSE_SKIPPED"; turnId: string; seq: number; invalidate?: boolean }
  | { type: "SSE_EVENT"; event: AgentSSEEvent }
  | { type: "STREAM_STATE"; turnId: string; streamState: AgentLiveTurn["streamState"] }
  | { type: "TURN_FAILURE"; turnId?: string; failure: AgentFailureRecord }
  | { type: "SET_FAILURE"; failure: AgentFailureRecord }
  | { type: "CLEAR_FAILURE"; key: string }
  | { type: "CLEAR_TRANSIENT_FAILURES" }
  | { type: "SCRUB_MEMORY"; memoryId: string; permanent: boolean }
  | { type: "UPSERT_RESEARCH_CARD"; card: ResearchCard }
  | { type: "MEMORY_CHANGED"; memory: AgentMemoryItem };

// Use the same coordinates whether a draft is active, parked, or saved on route exit.
export function collectComposerDrafts(state: AgentWorkspaceState) {
  // A quarantined editor is a placeholder, never a replacement for the hidden draft.
  const pending = Object.keys(state.pendingFailures).length || isTurnStreaming(state.activeTurn) || state.localDraftResearchCard;
  if ((!state.draftId && !hasComposerDraft(state.composer) && !pending) || (state.activeSessionId && state.quarantinedSessions.has(state.activeSessionId))) return state.parkedDrafts;
  const projectId = state.activeProjectId;
  const page = state.activeSessionId ? `session:${state.activeSessionId}` : state.composerPage;
  return [...state.parkedDrafts.filter(item => item.projectId !== projectId || item.page !== page),
    { projectId, page, draftId: state.draftId, composer: state.composer }];
}

function restoreDraft(drafts: AgentWorkspaceState["parkedDrafts"], projectId: string | null, page: string, hidden: boolean) {
  const draft = hidden ? undefined : drafts.find(item => item.projectId === projectId && item.page === page);
  const composer: AgentWorkspaceState["composer"] = draft?.composer ?? { text: "", references: [], selectedSkill: null };
  return { composer, draftId: draft?.draftId,
    parkedDrafts: draft ? drafts.filter(item => item !== draft) : drafts };
}

function sessionProjectKey(state: AgentWorkspaceState) {
  return JSON.stringify([state.activeProjectId, state.activeSessionId]);
}
export function conflictingSessionProject(state: AgentWorkspaceState) {
  if (!state.activeSessionId || !state.activeProjectId) return false;
  if (state.rejectedSessionProjects?.has(sessionProjectKey(state))) return true;
  const owner = state.sessionDetail ?? state.sessions.find(item => item.sessionId === state.activeSessionId);
  return !!owner && owner.studyId !== state.activeProjectId;
}

// A missing index row or a failed retry cannot undo an observed conflict.
function rememberConflict(state: AgentWorkspaceState, explicit = false): AgentWorkspaceState {
  if (!explicit && !conflictingSessionProject(state)) return state;
  const pair = sessionProjectKey(state);
  return state.rejectedSessionProjects?.has(pair) ? state
    : { ...state, rejectedSessionProjects: new Set(state.rejectedSessionProjects).add(pair) };
}

function selectContext(state: AgentWorkspaceState, projectId: string | null, sessionId: string | null, composerPage = "project"): AgentWorkspaceState {
  const arriving = sessionId ? `session:${sessionId}` : composerPage;
  const { composer, draftId, parkedDrafts } = restoreDraft(collectComposerDrafts(state), projectId, arriving,
    !!sessionId && state.quarantinedSessions.has(sessionId));
  const pending = composer.pendingStart?.failure;
  return rememberConflict({ ...state, activeProjectId: projectId, activeSessionId: sessionId, sessionDetail: null,
    turnDenials: sessionId === state.activeSessionId ? state.turnDenials : new Map(),
    sessionLoading: false, sessionError: "", turnsPageLoading: false, turnsPageError: "", sessionFailure: undefined, cancellation: undefined, activeTurn: null, pendingFailures: pending ? { [pending.key]: pending } : {}, localDraftResearchCard: null,
    researchCards: [], researchCardsLoading: false, researchCardsError: "", composer, composerPage, draftId, parkedDrafts,
    localDraftComposer: undefined,
    settingsLoading: false, settingsSaving: false, settingsError: "", memoryDrawerOpen: false, drawerOpen: false,
    reader: projectId !== state.activeProjectId ? createInitialAgentWorkspaceState().reader : state.reader });
}
function endLiveProgress(turn: AgentLiveTurn): AgentLiveTurn {
  // Progress is ephemeral; keep evidence and independent confirmation prompts.
  return { ...turn, thinkingPhase: undefined, thinkingStatus: undefined,
    toolCalls: turn.toolCalls.filter(call => call.status !== "started") };
}
function incompleteBody(turn: AgentLiveTurn): AgentLiveTurn {
  return { ...turn, bodyIncomplete: true, streamingBody: "", paragraphs: undefined, citations: [], answerKind: undefined };
}
function finalizeTurn(state: AgentWorkspaceState, turn: AgentLiveTurn, at: string): AgentWorkspaceState {
  turn = endLiveProgress(turn);
  const detail = state.sessionDetail;
  if (turn.terminalStatus !== "completed" || !detail || detail.sessionId !== turn.sessionId || turn.bodyIncomplete || turn.replayIncomplete || !turn.streamingBody.trim()
    || detail.messages.some(message => message.messageId === turn.messageId || (message.turnId === turn.turnId && message.role === "assistant"))) return { ...state, activeTurn: turn };
  const message: AgentMessage = { messageId: turn.messageId || `${turn.turnId}:assistant`, turnId: turn.turnId,
    sessionId: turn.sessionId, role: "assistant", answerKind: turn.answerKind, answerFormat: turn.answerFormat, body: turn.streamingBody, sourceRefs: [], citations: turn.citations, ...(turn.paragraphs !== undefined ? { paragraphs: messageParagraphs(turn.paragraphs) } : {}), createdAt: at };
  return { ...state, activeTurn: turn, sessionDetail: { ...detail, messages: [...detail.messages, message] } };
}
function mergeRequestCategory(known: AgentTurn | undefined, incoming: AgentTurn) {
  const category = agentTurnRequestCategory(incoming);
  if (!known || known.sessionId !== incoming.sessionId || known.turnId !== incoming.turnId) return category;
  const previous = agentTurnRequestCategory(known);
  // A later null may already be redacted. It cannot establish ordinary QA;
  // definite skill evidence can only make the failure boundary stricter.
  return category === "skill" || previous === "skill" ? "skill" : previous;
}
function messageRequestCategory(turn: AgentTurn, messages: AgentMessage[]) {
  // Inspect authorized message metadata before the receipt overwrites it. A
  // contradiction can only exclude ordinary QA; retain no skill name here.
  const explicitSkill = messages.some(message => message.role === "user" && !message.sourceRedacted
    && message.sessionId === turn.sessionId && message.turnId === turn.turnId
    && (!turn.userMessageId || message.messageId === turn.userMessageId)
    && agentTurnRequestCategory({ requestedSkill: message.requestedSkill }) === "skill");
  return explicitSkill ? { ...turn, [agentRequestCategory]: "skill" as const } : turn;
}
// A turn cannot restart or become unsettled. Keep newer visibility and
// reference metadata even if the execution snapshot itself is lagging.
function mergeTurnStatus(known: AgentTurn | undefined, incoming: AgentTurn): AgentTurn {
  incoming = { ...incoming, [agentRequestCategory]: mergeRequestCategory(known, incoming) };
  if (!known || known.sessionId !== incoming.sessionId || known.turnId !== incoming.turnId) return incoming;
  if (!incoming.traceId && known.traceId) incoming = { ...incoming, traceId: known.traceId };
  const settlementState = known.settlementState === "settled" ? "settled" : incoming.settlementState;
  if ((incoming.state === "prepared" || incoming.state === "running")
    && known.state !== "prepared" && known.state !== "running") {
    const revoked = turnSourcesUnavailable(incoming) || turnSourcesUnavailable(known);
    return { ...incoming, state: known.state, completedAt: known.completedAt, errorCode: known.errorCode,
      referencesUnavailable: revoked, retryable: known.retryable && !revoked,
      retryInput: revoked ? null : known.retryInput, settlementState };
  }
  const state = known.state === "running" && incoming.state === "prepared" ? known.state : incoming.state;
  return state === incoming.state && settlementState === incoming.settlementState ? incoming : { ...incoming, state, settlementState };
}
function turnSourcesUnavailable(receipt?: Partial<AgentTurn> | null): boolean {
  return !!receipt && (!!receipt.referencesUnavailable
    || ["unauthenticated", "authz_stale", "forbidden", "source_revoked"].includes(receipt.errorCode || ""));
}
function receiptDenialKey(receipt?: Partial<AgentTurn> | null): "receipt" | "assistant" | undefined {
  if (turnSourcesUnavailable(receipt)) return "receipt";
  // A missing resource makes cached output unsafe without identifying a revoked reference.
  if (receipt?.errorCode === "not_found") return "assistant";
}
export function turnAnswerUnavailable(receipt?: Partial<AgentTurn> | null): boolean {
  return receiptDenialKey(receipt) !== undefined;
}
export function savedAnswerState(detail: AgentSessionDetail, live: AgentLiveTurn) {
  const { turnId } = live;
  const receipt = detail.turns?.find(turn => turn.turnId === turnId);
  const answer = detail.messages.find(message => message.turnId === turnId && message.role === "assistant");
  if (turnAnswerUnavailable(receipt) || answer?.sourceRedacted) return "hidden";
  // A completed, contiguous lookup can return only a paged tool card.
  if (!answer && !live.bodyIncomplete && !live.replayIncomplete && !live.streamingBody
    && live.toolCalls.some(call => call.notePage || call.feedbackPage)) return "lookup";
  return answer?.body.trim() ? "ready" : "missing";
}
// Only the live buffer needs a complete sequence of deltas. Saved messages have their own source checks.
export function liveTurnContentUnavailable(receipt?: Partial<AgentTurn> | null): boolean {
  return turnAnswerUnavailable(receipt) || receipt?.errorCode === "stream_resume_unavailable"
    || (receipt?.replayStartSeq ?? 1) > 1;
}
// The workspace remounts on identity/authz changes. Within this session a
// missing row or a default false flag is never a grant to restore a source.
function deniedReceipt(turn: AgentTurn, denial: TurnDenial): AgentTurn {
  return { ...turn, [agentRequestCategory]: agentTurnRequestCategory(turn), referencesUnavailable: !!denial.receipt, references: [], retryable: false, retryInput: null, requestedSkill: null };
}
function deniedMessage(message: AgentMessage): AgentMessage {
  const { messageId, sessionId, turnId, role, createdAt } = message;
  return { messageId, sessionId, turnId, role, createdAt, sourceRedacted: true, body: "", sourceRefs: [] };
}

// The server pins a running turn on page one, which may be older than the
// cursor. Retain microseconds that Date.parse would otherwise discard.
export function compareHistoryTime(left: string, right: string) {
  if (left === right) return 0;
  const time = Date.parse(left) - Date.parse(right);
  if (time) return time;
  const fraction = (stamp: string) => (stamp.match(/\.(\d+)/)?.[1].slice(3) || "").replace(/0+$/, "");
  const a = fraction(left), b = fraction(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function mergeMessagePage(known: AgentMessage[], page: AgentSessionDetail) {
  const messages = new Map(known.map(message => [message.messageId, message]));
  const turns = new Map(page.turns?.filter(turn => turn.sessionId === page.sessionId).map(turn => [turn.turnId, turn]));
  const additions: AgentMessage[] = [];
  let redacted = false;
  for (const message of page.messages) {
    if (message.sessionId !== page.sessionId) continue;
    const previous = messages.get(message.messageId);
    if (previous) {
      if (message.sourceRedacted && !previous.sourceRedacted) {
        messages.set(message.messageId, deniedMessage(previous));
        redacted = true;
      }
      continue;
    }
    const turn = turns.get(message.turnId);
    if (!turn || (message.role === "user" && turn.userMessageId && message.messageId !== turn.userMessageId)) continue;
    if (message.role === "assistant" && !message.sourceRedacted && !message.body.trim()) continue;
    messages.set(message.messageId, message);
    additions.push(message);
  }
  // Keep the server's relative order on tied timestamps. A redaction or
  // duplicate page must never reorder an already displayed question/answer.
  if (!additions.length) return redacted ? [...messages.values()] : known;
  const ordered = [...additions, ...known].map(item => messages.get(item.messageId)!);
  return ordered.sort((a, b) => compareHistoryTime(a.createdAt, b.createdAt));
}

function mergeSessionHistory(state: AgentWorkspaceState, incoming: AgentSessionDetail, page: boolean) {
  const known = new Map(state.sessionDetail?.turns?.map(turn => [turn.turnId, turn]));
  const byId = page ? new Map(known) : new Map<string, AgentTurn>();
  const turnDenials = new Map(state.turnDenials);
  // Message redaction is role-specific. A hidden answer need not hide an authorized question.
  for (const message of incoming.messages) if (message.sourceRedacted)
    turnDenials.set(message.turnId, { ...turnDenials.get(message.turnId), [message.role]: true });
  for (const turn of incoming.turns || []) {
    const key = receiptDenialKey(turn);
    if (key) turnDenials.set(turn.turnId, { ...turnDenials.get(turn.turnId), [key]: true });
    byId.set(turn.turnId, mergeTurnStatus(known.get(turn.turnId), messageRequestCategory(turn, incoming.messages)));
  }
  const rows = page && state.sessionDetail ? mergeMessagePage(state.sessionDetail.messages, incoming) : incoming.messages;
  const visibleIds = new Set(rows.map(message => message.turnId));
  for (const [id, denial] of turnDenials) {
    const receipt = byId.get(id) ?? known.get(id);
    if (receipt && (byId.has(id) || id === state.activeTurn?.turnId || visibleIds.has(id)))
      byId.set(id, deniedReceipt(receipt, denial));
  }
  const turns = [...byId.values()];
  const messages = rows.filter(message => page || message.role !== "assistant" || message.sourceRedacted || message.body.trim()).map(message => {
    const denial = turnDenials.get(message.turnId);
    // A denied receipt hides the turn in history. Keep only the owner's
    // unredacted question available for editing, never its stale references.
    if (denial?.[message.role] || (denial?.receipt && (message.role !== "user" || !byId.has(message.turnId))))
      return deniedMessage(message);
    if (message.role !== "user") return message;
    // A missing receipt can leave a local placeholder. Only the same page's
    // matching receipt and visible question may supply its editable text.
    if (page && denial?.receipt && message.sourceRedacted) {
      // The merged receipt stays denied even when the page defaults its flag to false.
      const matches = incoming.turns?.some(turn => turn.sessionId === incoming.sessionId
        && turn.turnId === message.turnId && turn.userMessageId === message.messageId);
      const question = matches && incoming.messages.find(item => item.role === "user" && !item.sourceRedacted
        && item.sessionId === incoming.sessionId && item.turnId === message.turnId && item.messageId === message.messageId);
      if (question) return { ...deniedMessage(message), body: question.body, sourceRedacted: false, references: [] };
    }
    const receipt = byId.get(message.turnId);
    if (receipt?.userMessageId && receipt.userMessageId !== message.messageId) return message;
    return receipt ? { ...message, requestedSkill: receipt.requestedSkill === undefined ? message.requestedSkill : receipt.requestedSkill, references: receipt.references } : message;
  });
  const activeTurn = state.activeTurn && turnDenials.has(state.activeTurn.turnId)
    ? incompleteBody({ ...state.activeTurn, replayIncomplete: true, toolCalls: [] }) : state.activeTurn;
  return { turns, messages, turnDenials, activeTurn };
}
function turnStatus(state: AgentWorkspaceState, receipt: AgentTurn): AgentWorkspaceState {
  if (receipt.sessionId !== state.activeSessionId) return state;
  receipt = messageRequestCategory(receipt, state.sessionDetail?.messages || []);
  receipt = { ...receipt, [agentRequestCategory]: mergeRequestCategory(state.sessionDetail?.turns?.find(turn => turn.turnId === receipt.turnId), receipt) };
  const key = receiptDenialKey(receipt);
  const previous = state.turnDenials.get(receipt.turnId);
  if (key && !previous?.[key])
    state = { ...state, turnDenials: new Map(state.turnDenials).set(receipt.turnId, { ...previous, [key]: true }) };
  const denial = state.turnDenials.get(receipt.turnId);
  if (denial) receipt = deniedReceipt(receipt, denial);
  if (state.activeTurn?.turnId === receipt.turnId && liveTurnContentUnavailable(receipt)) state = { ...state, activeTurn: {
    ...state.activeTurn, streamingBody: "", answerKind: undefined, answerFormat: undefined, citations: [], paragraphs: undefined, toolCalls: [], replayIncomplete: true,
  } };
  if (!state.sessionDetail) return state;
  const detail = state.sessionDetail;
  const prior = detail.turns?.find(turn => turn.turnId === receipt.turnId);
  receipt = mergeTurnStatus(prior, receipt);
  // A new terminal failure can supersede a previously clear session snapshot.
  const newFailure = (receipt.state === "failed" || receipt.state === "cancelled")
    && (prior?.state !== receipt.state || prior.settlementState !== receipt.settlementState);
  const turns = [...(detail.turns || []).filter(item => item.turnId !== receipt.turnId), receipt];
  const active = state.activeTurn;
  const terminal = ["completed", "failed", "cancelled"].includes(receipt.state) ? receipt.state as NonNullable<AgentLiveTurn["terminalStatus"]> : undefined;
  const messages = detail.messages.map(message => {
    if (message.turnId !== receipt.turnId) return message;
    if (denial?.[message.role] || (denial?.receipt && message.role !== "user")) return deniedMessage(message);
    if (message.role !== "user") return message;
    return { ...message, ...(denial ? { references: [] } : {}),
      requestedSkill: message.sourceRedacted ? null : receipt.requestedSkill === undefined ? message.requestedSkill : receipt.requestedSkill };
  });
  return { ...state, cancellation: terminal && state.cancellation?.turnId === receipt.turnId ? undefined : state.cancellation,
    sessionDetail: { ...detail, messages, turns,
      ...(newFailure && receipt.errorCode === "usage_pending" ? { usageBlocked: true }
        : newFailure && receipt.settlementState === "pending" && detail.usageBlocked === false ? { usageBlocked: undefined } : {}),
    }, activeTurn: active?.turnId !== receipt.turnId ? active : {
    ...(terminal ? endLiveProgress(active) : active),
    ...(terminal === "completed" && !active.terminalStatus && (active.streamingBody || active.citations.length)
      ? { bodyIncomplete: true } : {}),
    settlementState: receipt.settlementState,
    ...(terminal ? { terminalStatus: terminal, streamState: terminal, resumeUnavailable: false, streamRecoveryPending: false,
      failure: terminal === "completed" ? undefined : { key: `turn:${receipt.turnId}`, category: "execution_failed", code: receipt.errorCode || (terminal === "cancelled" ? "cancelled" : "internal_error"),
        traceId: receipt.traceId || active.failure?.traceId,
        message: agentTurnErrorMessage(receipt.errorCode || (terminal === "cancelled" ? "cancelled" : "internal_error")), retryable: receipt.retryable, canResendDraft: false } } : {}),
  } };
}
function reduceEvent(state: AgentWorkspaceState, event: AgentSSEEvent): AgentWorkspaceState {
  const active = state.activeTurn;
  if (!active || active.turnId !== event.turnId || active.sessionId !== state.activeSessionId || active.terminalStatus
    || (event.event === "turn.started" && event.payload.sessionId !== active.sessionId)
    || !Number.isSafeInteger(event.seq) || event.seq <= active.lastSeq) return state;
  const contiguous = !state.turnDenials.has(active.turnId) && !active.bodyIncomplete && event.seq === (active.lastAppliedSeq ?? active.lastSeq) + 1;
  const turn = contiguous
    ? { ...active, lastSeq: event.seq, lastAppliedSeq: event.seq, lastEventId: event.id }
    : { ...active, lastSeq: event.seq, replayIncomplete: true, bodyIncomplete: true,
      // Keep a structured draft for recovery, never render or append to it.
      ...(active.paragraphs === undefined ? { streamingBody: "", citations: [] } : {}) };
  // After a hole, trust only status signals. The authoritative detail replaces the body.
  if (!contiguous && event.event !== "turn.completed" && event.event !== "error")
    return { ...state, activeTurn: turn };
  switch (event.event) {
    case "turn.started":
      { const receipt = state.sessionDetail?.turns?.find(item => item.turnId === turn.turnId);
        if (receipt) state = turnStatus(state, { ...receipt, state: "running" }); }
      turn.messageId = event.payload.messageId; break;
    case "thinking.delta": {
      // Suppress buffered activity after an error, but still consume its cursor.
      if (!isTurnStreaming(turn)) break;
      const { phase, status } = event.payload;
      if (Object.hasOwn(THINKING_PHASE_LABELS, phase) && ["started", "in_progress", "completed"].includes(status)) {
        turn.thinkingPhase = phase; turn.thinkingStatus = status;
      }
      break;
    }
    case "message.delta": {
      if (turn.replayIncomplete || typeof event.payload.text !== "string") break;
      const { paragraphIndex, text } = event.payload;
      if (event.payload.answerKind) turn.answerKind = event.payload.answerKind;
      if (event.payload.answerFormat) turn.answerFormat = event.payload.answerFormat;
      turn.messageId = event.payload.messageId;
      if (paragraphIndex === undefined) { if (turn.paragraphs === undefined) turn.streamingBody += text; }
      else if (Number.isSafeInteger(paragraphIndex) && paragraphIndex >= 0) {
        turn.paragraphs = updateAgentParagraph(turn.paragraphs, paragraphIndex, paragraph => ({ ...paragraph,
          text: paragraph.text + (!paragraph.started && paragraphIndex > 0 && text.startsWith("\n\n") ? text.slice(2) : text),
          started: paragraph.started || text.length > 0,
        }));
        turn.streamingBody = turn.paragraphs.map(paragraph => paragraph.text).join("\n\n");
      }
      break;
    }
    case "citation.attached": {
      if (turn.replayIncomplete) break;
      const { paragraphIndex, ...citation } = event.payload;
      if (citation.citationSourceId && !turn.citations.some(item => item.citationSourceId === citation.citationSourceId)) turn.citations = [...turn.citations, citation];
      if (paragraphIndex === undefined) {
        const key = citation.citationId || citation.resourceId || citation.url;
        if (turn.paragraphs === undefined && key && !turn.citations.some(item => (item.citationId || item.resourceId || item.url) === key)) turn.citations = [...turn.citations, citation];
      } else if (Number.isSafeInteger(paragraphIndex) && paragraphIndex >= 0) {
        turn.paragraphs = updateAgentParagraph(turn.paragraphs, paragraphIndex, paragraph => {
          const key = agentCitationIdentity(citation);
          return !key || paragraph.citations.some(item => agentCitationIdentity(item) === key) ? paragraph : { ...paragraph, citations: [...paragraph.citations, citation] };
        });
      }
      break;
    }
    case "tool.called": {
      if (!isTurnStreaming(turn) && event.payload.status === "started") break;
      const previous = turn.toolCalls.find(call => call.callId === event.payload.callId);
      // Retain only the public step/confirmation fields, never raw tool arguments.
      const { callId, tool, status, confirmationHash, argumentsDigest, projectId, query, days, confirmationExpiresAt } = event.payload;
      const call = { ...previous, callId, tool, status, confirmationHash, argumentsDigest, projectId, query, days, confirmationExpiresAt };
      turn.toolCalls = previous ? turn.toolCalls.map(item => item.callId === call.callId ? call : item) : [...turn.toolCalls, call];
      break;
    }
    case "tool.result": {
      const payload = event.payload;
      turn.toolCalls = turn.toolCalls.map(call => {
        if (call.callId !== payload.callId) return call;
        if (!normalizeRequestedSkill(call.tool)) return { ...call, status: payload.status };
        return { ...call, status: payload.status,
          notePage: call.tool === "note_lookup" ? noteLookupPage(payload.result) : undefined,
          feedbackPage: call.tool === "feedback_lookup" ? feedbackLookupPage(payload.result) : undefined,
          sources: retrievalStates(payload.result.sources),
          hits: retrievalHits(payload.result) ?? call.hits,
          sourceArchived: payload.sourceArchived || payload.result.sourceArchived,
          resultSummary: typeof payload.result.summary === "string" ? payload.result.summary : typeof payload.result.resultSummary === "string" ? payload.result.resultSummary : undefined };
      });
      break;
    }
    case "memory.proposed": break; // Legacy wire event: never retain proposal text.
    case "memory.updated": {
      const { memoryId, version, operation } = event.payload;
      const previous = turn.memoryProposals.find(item => item.memoryId === memoryId || item.proposalId === memoryId);
      // Retraction is irreversible; late events/hydration must never restore private content.
      if (previous?.state === "retracted" || previous?.unavailable || (operation !== "retracted" && previous?.version !== undefined
        && (previous.version > version || (previous.conflict && previous.version >= version)))) break;
      const proposal: AgentTurnMemoryProposal = { ...previous, proposalId: previous?.proposalId || memoryId, memoryId,
        body: previous?.body || "", version: Math.max(previous?.version || 0, version), state: operation === "created" ? "confirmed" : operation,
        autoCommitted: previous?.autoCommitted || operation === "created", conflict: false,
        ...(operation === "retracted" ? { body: "", sourceRefs: [] } : {}) };
      turn.memoryProposals = previous ? turn.memoryProposals.map(item => item === previous ? proposal : item) : [...turn.memoryProposals, proposal];
      break;
    }
    case "usage.recorded":
      if (!turn.usageRecords.some(item => item.usageId === event.payload.usageId)) turn.usageRecords = [...turn.usageRecords, event.payload];
      break;
    case "error": {
      const p = event.payload;
      if (p.code === "local_file_context_too_large" && !state.composer.text && !state.composer.selectedSkill) {
        const user = state.sessionDetail?.messages.find(message => message.turnId === turn.turnId && message.role === "user" && !message.sourceRedacted);
        const receipt = state.sessionDetail?.turns?.find(receipt => receipt.turnId === turn.turnId);
        if (user) state = { ...state, composer: { text: user.body, selectedSkill: user.requestedSkill ?? receipt?.requestedSkill ?? null,
          references: state.composer.references === active.emptySelectionAtSend && !state.turnDenials.has(turn.turnId)
            ? [...(user.references ?? receipt?.references ?? [])] : state.composer.references,
          excludedFileIds: [...(receipt?.excludedFileIds || [])] } };
      }
      const diagnostics = projectAgentDiagnostics({ code: p.code, traceId: p.traceId });
      turn.failure = agentFailure(new AgentApiError(["local_file_context_too_large", "usage_pending"].includes(diagnostics.code) ? agentTurnErrorMessage(diagnostics.code) : p.message, diagnostics.code, 500, { retryable: p.retryable, traceId: diagnostics.traceId }), { write: false });
      if (p.code === "stream_resume_unavailable") { turn.resumeUnavailable = true; turn.replayIncomplete = true; turn.bodyIncomplete = true; if (turn.paragraphs === undefined) { turn.streamingBody = ""; turn.citations = []; } turn.streamState = "failed"; turn.toolCalls = turn.toolCalls.map(call => ({ ...call, notePage: undefined, feedbackPage: undefined })); }
      // An SSE error pauses activity; the same SDK handle can still reconnect.
      // Transport failures clear this flag and require a fresh connection.
      return { ...state, activeTurn: endLiveProgress({ ...turn, streamState: "failed",
        streamRecoveryPending: !turn.resumeUnavailable && (isTurnStreaming(active) || !!active.streamRecoveryPending) }) };
    }
    case "turn.completed":
      if (event.payload.status !== "completed") turn.answerKind = undefined;
      turn.terminalStatus = event.payload.status; turn.settlementState = event.payload.settlementState; turn.streamState = event.payload.status;
      turn.streamRecoveryPending = false;
      const receipt = state.sessionDetail?.turns?.find(item => item.turnId === turn.turnId);
      const finalized = finalizeTurn(state, turn, event.at);
      return receipt ? turnStatus(finalized, { ...receipt, state: event.payload.status, settlementState: event.payload.settlementState,
        traceId: turn.failure?.traceId || receipt.traceId,
        lastEventId: event.id, completedAt: event.at, errorCode: turn.failure?.code || (event.payload.status === "cancelled" ? "cancelled" : receipt.errorCode), retryable: false, retryInput: null }) : finalized;
  }
  return { ...state, activeTurn: turn };
}
function releaseResearchComposerSource(state: AgentWorkspaceState, callId: string): AgentWorkspaceState {
  if (!state.researchComposerSources[callId]) return state;
  const researchComposerSources = { ...state.researchComposerSources }; delete researchComposerSources[callId];
  return { ...state, researchComposerSources };
}
function releaseTerminalResearchComposerSources(state: AgentWorkspaceState, cards: readonly ResearchCard[]): AgentWorkspaceState {
  let next = state;
  // Pending/confirming cards and cards absent from a snapshot retain their source for a retry.
  for (const card of cards) {
    if (["confirmed", "rejected", "expired", "deleted"].includes(card.status)) {
      // A passive read must never edit the composer. Keep a matching source only
      // while an uncertain confirmation awaits explicit reconciliation.
      if (card.status === "confirmed" && Object.values(next.pendingFailures).some(failure =>
        failure.operationKind === "research_confirm" && failure.category === "status_unknown"
        && failure.callId === card.callId && failure.sessionId === card.sessionId)) continue;
      next = releaseResearchComposerSource(next, card.callId);
    }
  }
  return next;
}
export function agentWorkspaceReducer(state: AgentWorkspaceState, action: AgentWorkspaceAction): AgentWorkspaceState {
  switch (action.type) {
    case "RESET_ALL": return createInitialAgentWorkspaceState();
    case "PATCH": {
      const next = { ...state, ...action.patch };
      if (next.activeSessionId !== state.activeSessionId) next.turnDenials = new Map();
      const checked = next.sessions !== state.sessions ? rememberConflict(next) : next;
      return action.patch.researchCards ? releaseTerminalResearchComposerSources(checked, action.patch.researchCards) : checked;
    }
    case "COMPOSER": return { ...state, composer: { ...state.composer, noteLookup: undefined,
      feedbackLookup: state.composer.selectedSkill === "feedback_lookup" && (action.patch.selectedSkill === undefined || action.patch.selectedSkill === "feedback_lookup") && state.composer.feedbackLookup ? { ...state.composer.feedbackLookup, offset: 0 } : undefined, ...action.patch } };
    case "BIND_RESEARCH_COMPOSER": return action.sessionId !== state.activeSessionId ? state : { ...state,
      researchComposerSources: { ...state.researchComposerSources, [action.callId]: { sessionId: action.sessionId, projectId: state.activeProjectId, snapshot: action.snapshot } } };
    case "RELEASE_RESEARCH_COMPOSER_SOURCE": return releaseResearchComposerSource(state, action.callId);
    case "CLEAR_SUBMITTED_COMPOSER": {
      const source = state.researchComposerSources[action.callId];
      if (!source || source.sessionId !== action.sessionId || action.sessionId !== state.activeSessionId) return state;
      const researchComposerSources = { ...state.researchComposerSources }; delete researchComposerSources[action.callId];
      return { ...state, researchComposerSources,
        composer: state.composer === source.snapshot ? { text: "", selectedSkill: null, references: state.composer.references } : state.composer };
    }
    case "READER": return { ...state, reader: { ...state.reader, ...action.patch } };
    case "SELECT_PROJECT": return selectContext(state, action.projectId, null, action.legacyConversationId ? `legacy:${action.legacyConversationId}` : "project");
    case "SELECT_SESSION": return selectContext(state, action.projectId, action.sessionId);
    case "START_NEW_SESSION": return selectContext(state, action.projectId, null, "new");
    case "ASSIGN_DRAFT_PROJECT": {
      if (state.activeSessionId || state.activeProjectId || state.draftId) return state;
      // Transfer the source atomically; never leave a second copy in the unassigned bucket.
      const parkedDrafts = state.parkedDrafts.filter(item => item.projectId !== null || item.page !== state.composerPage);
      const next = selectContext({ ...state, parkedDrafts, composer: { text: "", selectedSkill: null, references: [] } }, action.projectId, null, "new");
      return { ...next, composer: state.composer };
    }
    case "RECORD_SESSION_MOVE": {
      const page = `session:${action.sessionId}`;
      const source = state.activeSessionId === action.sessionId && state.activeProjectId === action.sourceProjectId
        ? { composer: state.composer, draftId: state.draftId }
        : collectComposerDrafts(state).find(item => item.page === page && item.projectId === action.sourceProjectId);
      if (!source) return state;
      // A request attempt never owns or replaces the already confirmed draft set.
      return { ...state, pendingSessionMoves: { ...state.pendingSessionMoves, [action.sessionId]: {
        sessionId: action.sessionId, sourceProjectId: action.sourceProjectId, sourceBucket: page, targetProjectId: action.targetProjectId,
        attemptId: action.attemptId, phase: "pending", draftId: source.draftId, snapshot: source.composer,
      } } };
    }
    case "CLEAR_SESSION_MOVE": {
      if (action.attemptId && state.pendingSessionMoves[action.sessionId]?.attemptId !== action.attemptId) return state;
      const pendingSessionMoves = { ...state.pendingSessionMoves }; delete pendingSessionMoves[action.sessionId];
      return { ...state, pendingSessionMoves };
    }
    case "SESSION_MOVE_UNKNOWN": {
      const move = state.pendingSessionMoves[action.sessionId];
      return move?.attemptId === action.attemptId && move.phase === "pending" ? { ...state,
        pendingSessionMoves: { ...state.pendingSessionMoves, [action.sessionId]: { ...move, phase: "unknown" } } } : state;
    }
    case "RECONCILE_SESSION_MOVE": {
      const move = state.pendingSessionMoves[action.sessionId];
      if (!move || move.phase === "confirmed") return state;
      // A read after an uncertain response can establish that ownership stayed put.
      if (move.phase === "unknown" && move.sourceProjectId === action.projectId)
        return agentWorkspaceReducer(state, { type: "CLEAR_SESSION_MOVE", sessionId: action.sessionId, attemptId: move.attemptId });
      if (move.targetProjectId !== action.projectId) return state;
      const active = state.activeSessionId === move.sessionId;
      const drafts = collectComposerDrafts(state);
      const source = drafts.find(item => item.page === move.sourceBucket && item.projectId === move.sourceProjectId
        && item.draftId === move.draftId);
      const sourceDraft = source ?? { draftId: move.draftId, composer: move.snapshot };
      const destination = drafts.find(item => item.page === move.sourceBucket && item.projectId === move.targetProjectId);
      const pendingSessionMoves = { ...state.pendingSessionMoves };
      const retainedSessionDrafts = { ...state.retainedSessionDrafts };
      const saved = retainedSessionDrafts[move.sessionId];
      const retained = saved?.projectId === move.sourceProjectId ? saved.drafts : [];
      // Keep both versions reachable if the destination already has another draft.
      const chosen = destination && hasComposerDraft(destination.composer) ? destination : sourceDraft;
      const alternatives = [sourceDraft, ...retained]
        .filter((item, index, all) => item.composer !== chosen.composer && hasComposerDraft(item.composer)
          && all.findIndex(other => other.composer === item.composer) === index);
      pendingSessionMoves[move.sessionId] = { ...move, phase: "confirmed" };
      if (alternatives.length) retainedSessionDrafts[move.sessionId] = { projectId: move.targetProjectId, drafts: alternatives };
      else delete retainedSessionDrafts[move.sessionId];
      const parkedDrafts = drafts.filter(item => item !== source && item !== destination);
      parkedDrafts.push({ projectId: move.targetProjectId, page: move.sourceBucket, draftId: chosen.draftId, composer: chosen.composer });
      const atDestination = active && state.activeProjectId === move.targetProjectId;
      return { ...state, pendingSessionMoves, retainedSessionDrafts,
        ...(atDestination ? { composer: chosen.composer, draftId: chosen.draftId } : {}),
        ...(active && state.activeProjectId === move.sourceProjectId && source ? { composer: { text: "", selectedSkill: null, references: [] }, draftId: undefined } : {}),
        parkedDrafts: atDestination ? parkedDrafts.filter(item => item.page !== move.sourceBucket || item.projectId !== move.targetProjectId) : parkedDrafts };
    }
    case "RECOVER_SESSION_MOVE_DRAFT": {
      const saved = state.retainedSessionDrafts[action.sessionId], first = saved?.drafts[0];
      if (!first || state.activeSessionId !== action.sessionId || state.activeProjectId !== saved.projectId) return state;
      const retainedSessionDrafts = { ...state.retainedSessionDrafts };
      const drafts = [...saved.drafts.slice(1), ...(hasComposerDraft(state.composer) ? [{ composer: state.composer, draftId: state.draftId }] : [])];
      if (drafts.length) retainedSessionDrafts[action.sessionId] = { ...saved, drafts };
      else delete retainedSessionDrafts[action.sessionId];
      return { ...state, composer: first.composer, draftId: first.draftId, retainedSessionDrafts };
    }
    case "QUARANTINE_SESSION": {
      const quarantinedSessions = new Set(state.quarantinedSessions).add(action.sessionId);
      if (state.activeSessionId !== action.sessionId) return { ...state, quarantinedSessions };
      return { ...state, quarantinedSessions, parkedDrafts: collectComposerDrafts(state),
        composer: { text: "", references: [], selectedSkill: null }, pendingFailures: {} };
    }
    case "VERIFY_SESSION": {
      const quarantinedSessions = new Set(state.quarantinedSessions);
      quarantinedSessions.delete(action.sessionId);
      if (state.activeSessionId !== action.sessionId || !state.quarantinedSessions.has(action.sessionId)) return { ...state, quarantinedSessions };
      return { ...state, quarantinedSessions,
        ...restoreDraft(state.parkedDrafts, state.activeProjectId, `session:${action.sessionId}`, false) };
    }
    case "MOVE_SESSION_DRAFT": {
      const page = `session:${action.sessionId}`;
      const researchComposerSources = Object.fromEntries(Object.entries(state.researchComposerSources).map(([callId, source]) =>
        [callId, source.sessionId === action.sessionId ? { ...source, projectId: action.projectId } : source]));
      const move = state.pendingSessionMoves[action.sessionId];
      if (move && move.targetProjectId === action.projectId) {
        const next = agentWorkspaceReducer(state, { type: "RECONCILE_SESSION_MOVE", sessionId: action.sessionId, projectId: action.projectId });
        return { ...(state.activeSessionId === action.sessionId ? selectContext(next, action.projectId, action.sessionId) : next), researchComposerSources };
      }
      if (state.activeSessionId === action.sessionId) {
        const next = selectContext(state, action.projectId, action.sessionId);
        return { ...next, composer: state.composer, researchComposerSources, parkedDrafts: next.parkedDrafts.filter(draft => draft.page !== page) };
      }
      return { ...state, researchComposerSources, parkedDrafts: state.parkedDrafts.map(draft =>
        draft.page === page ? { ...draft, projectId: action.projectId } : draft) };
    }
    case "FORGET_DRAFTS": {
      const forget = (projectId: string | null, page: string) => "sessionId" in action
        ? page === `session:${action.sessionId}` : projectId === action.projectId && (!action.pages || action.pages.has(page));
      const active = forget(state.activeProjectId, state.activeSessionId ? `session:${state.activeSessionId}` : state.composerPage);
      const quarantinedSessions = new Set(state.quarantinedSessions);
      if ("sessionId" in action) quarantinedSessions.delete(action.sessionId);
      return { ...state, quarantinedSessions,
        pendingSessionMoves: Object.fromEntries(Object.entries(state.pendingSessionMoves).filter(([id, move]) => "sessionId" in action
          ? id !== action.sessionId : (move.sourceProjectId !== action.projectId && move.targetProjectId !== action.projectId)
            || !!action.pages && !action.pages.has(`session:${id}`))),
        retainedSessionDrafts: Object.fromEntries(Object.entries(state.retainedSessionDrafts).filter(([id, saved]) => !forget(saved.projectId, `session:${id}`))),
        ...(active ? { draftId: undefined, composer: { text: "", selectedSkill: null, references: [] },
        localDraftComposer: undefined, localDraftResearchCard: null, pendingFailures: {} } : {}),
        researchComposerSources: Object.fromEntries(Object.entries(state.researchComposerSources).filter(([, source]) =>
          !forget(source.projectId, `session:${source.sessionId}`))),
        parkedDrafts: state.parkedDrafts.filter(draft => !forget(draft.projectId, draft.page)) };
    }
    case "TOGGLE_PROJECT": {
      const ids = new Set(state.collapsedProjectIds); if (ids.has(action.projectId)) ids.delete(action.projectId); else ids.add(action.projectId);
      return { ...state, collapsedProjectIds: ids };
    }
    case "ADD_REFERENCE":
      if (action.reference.studyId && action.reference.studyId !== state.activeProjectId) return state;
      return { ...state, composer: { ...state.composer, noteLookup: undefined, feedbackLookup: undefined, references: upsertReference(state.composer.references, action.reference) } };
    case "REJECT_SESSION_PROJECT":
      return action.projectId === state.activeProjectId && action.sessionId === state.activeSessionId ? rememberConflict(state, true) : state;
    case "SESSION_DETAIL": {
      if (action.detail.sessionId !== state.activeSessionId || action.detail.studyId !== state.activeProjectId) return state;
      const { turns, messages, turnDenials, activeTurn } = mergeSessionHistory(state, action.detail, false);
      let next = { ...state, turnDenials, activeTurn, turnsPageLoading: false, turnsPageError: "", sessionDetail: { ...action.detail, messages, turns, turnsNextCursor: action.detail.turnsNextCursor ?? null } };
      // Only an accepted detail for this exact pair can permit reading again.
      const pair = sessionProjectKey(state);
      if (state.rejectedSessionProjects?.has(pair)) {
        const pairs = new Set(state.rejectedSessionProjects);
        pairs.delete(pair);
        next.rejectedSessionProjects = pairs;
      }
      // History already merged every saved receipt. Only live UI state needs
      // the additional progress and cancellation transition.
      for (const receipt of turns) if (receipt.turnId === next.activeTurn?.turnId || receipt.turnId === next.cancellation?.turnId)
        next = turnStatus(next, receipt) as typeof next;
      const receipt = turns.find(turn => turn.turnId === next.activeTurn?.turnId);
      const saved = next.activeTurn && savedAnswerState(next.sessionDetail, next.activeTurn);
      const keepDraft = next.activeTurn?.terminalStatus === "failed" && !next.activeTurn.replayIncomplete
        && !liveTurnContentUnavailable(receipt || { errorCode: next.activeTurn.failure?.code })
        && !messages.some(message => message.turnId === next.activeTurn?.turnId && (message.role === "assistant" || message.sourceRedacted));
      if (next.activeTurn && (next.activeTurn.terminalStatus || receipt?.referencesUnavailable)) next = { ...next, activeTurn: {
        ...next.activeTurn,
        ...(next.activeTurn.terminalStatus === "completed"
          ? { bodyIncomplete: saved === "missing" || saved === "hidden" } : {}),
        streamingBody: keepDraft ? next.activeTurn.streamingBody : "", citations: keepDraft ? next.activeTurn.citations : [],
        paragraphs: keepDraft ? next.activeTurn.paragraphs : undefined,
        toolCalls: next.activeTurn.terminalStatus === "completed" && !next.activeTurn.replayIncomplete
          && !receipt?.referencesUnavailable && !messages.some(message => message.turnId === next.activeTurn?.turnId && message.sourceRedacted)
          ? next.activeTurn.toolCalls.filter(call => call.notePage || call.feedbackPage).map(call => ({ ...call, hits: undefined, sources: undefined, resultSummary: undefined }))
          : [],
        ...(receipt?.referencesUnavailable ? { replayIncomplete: true } : {}),
      } };
      return next;
    }
    case "SESSION_TURNS_PAGE": {
      const detail = state.sessionDetail;
      if (!detail || action.detail.sessionId !== state.activeSessionId || action.detail.studyId !== state.activeProjectId
        || detail.turnsNextCursor !== action.cursor) return state;
      const { turns, messages, turnDenials, activeTurn } = mergeSessionHistory(state, action.detail, true);
      return { ...state, turnDenials, activeTurn, turnsPageLoading: false, turnsPageError: "", sessionDetail: { ...detail, messages, turns, turnsNextCursor: action.detail.turnsNextCursor ?? null } };
    }
    case "TURN_STATUS": return turnStatus(state, action.turn);
    case "TURN_START": {
      if (action.turn.sessionId !== state.activeSessionId) return state;
      const receipt: AgentTurn = { errorCode: null, retryable: false, settlementState: "pending", lastEventId: null,
        eventsUrl: `/api/agent/turns/${action.turn.turnId}/events`, createdAt: "", completedAt: null, userMessageId: null,
        references: [], referencesUnavailable: false, replayStartSeq: 1, retryInput: null, ...action.turn };
      const message = action.userMessage, detail = state.sessionDetail;
      const terminal = ["completed", "failed", "cancelled"].includes(action.turn.state) ? action.turn.state as NonNullable<AgentLiveTurn["terminalStatus"]> : undefined;
      return turnStatus({ ...state,
        sessionDetail: message && detail && !detail.messages.some(item => item.messageId === message.messageId)
          ? { ...detail, messages: [...detail.messages, message] } : detail,
        activeTurn: { turnId: action.turn.turnId, sessionId: action.turn.sessionId, messageId: "", streamState: terminal || "connecting", terminalStatus: terminal,
          emptySelectionAtSend: message && !state.composer.references.length ? state.composer.references : undefined,
          replayIncomplete: receipt.replayStartSeq > 1 || receipt.referencesUnavailable,
          lastEventId: null, lastSeq: 0, lastAppliedSeq: 0, streamingBody: "", citations: [], toolCalls: [], memoryProposals: [], usageRecords: [] } }, receipt);
    }
    case "SSE_SKIPPED": {
      const turn = state.activeTurn;
      if (!turn || turn.turnId !== action.turnId || turn.terminalStatus || (!action.invalidate && action.seq <= turn.lastSeq)) return state;
      return { ...state, activeTurn: incompleteBody({ ...turn, lastSeq: Math.max(turn.lastSeq, action.seq) }) };
    }
    case "SSE_EVENT": return reduceEvent(state, action.event);
    case "STREAM_STATE": {
      const turn = state.activeTurn;
      if (!turn || turn.turnId !== action.turnId || turn.terminalStatus) return state;
      if (!isTurnStreaming(turn) && action.streamState !== "connecting"
        && !["failed", "cancelled", "completed"].includes(action.streamState)
        && !(turn.streamRecoveryPending && action.streamState === "reconnecting")) return state;
      const next = { ...turn, streamState: action.streamState, streamRecoveryPending: false,
        ...(["connecting", "connected"].includes(action.streamState) ? { failure: undefined } : {}) };
      return { ...state, activeTurn: isTurnStreaming(next) ? next : endLiveProgress(next) };
    }
    case "TURN_FAILURE":
      return action.turnId && state.activeTurn?.turnId === action.turnId && !state.activeTurn.terminalStatus
        ? { ...state, activeTurn: endLiveProgress({ ...state.activeTurn, streamState: "failed", streamRecoveryPending: false, failure: action.failure,
          resumeUnavailable: action.failure.code === "stream_resume_unavailable",
          ...(action.failure.code === "stream_resume_unavailable" ? { replayIncomplete: true, bodyIncomplete: true, paragraphs: undefined, streamingBody: "", citations: [] } : {}) }) }
        : action.turnId ? state : { ...state, pendingFailures: { ...state.pendingFailures, [action.failure.key]: action.failure } };
    case "SET_FAILURE": return { ...state, pendingFailures: { ...state.pendingFailures, [action.failure.key]: action.failure } };
    case "CLEAR_FAILURE": {
      const pendingFailures = { ...state.pendingFailures }; delete pendingFailures[action.key];
      return { ...state, pendingFailures };
    }
    case "CLEAR_TRANSIENT_FAILURES": return { ...state, pendingFailures: Object.fromEntries(Object.entries(state.pendingFailures)
      .filter(([, failure]) => failure.category === "status_unknown" || failure.operationKind === "research_supersede")) };
    case "SCRUB_MEMORY": return !state.activeTurn ? state : { ...state, activeTurn: { ...state.activeTurn,
      memoryProposals: state.activeTurn.memoryProposals.map(item => item.memoryId !== action.memoryId ? item : { ...item,
        body: "", sourceRefs: [], ...(action.permanent ? { state: "retracted" as const, unavailable: true } : { conflict: true }) }) } };
    case "UPSERT_RESEARCH_CARD": {
      if (action.card.sessionId !== state.activeSessionId) return state;
      const next = { ...state, researchCards: [...state.researchCards.filter(card => card.callId !== action.card.callId), action.card] };
      return releaseTerminalResearchComposerSources(next, [action.card]);
    }
    case "MEMORY_CHANGED": {
      const retracted = action.memory.state === "retracted" || action.memory.status === "retracted" || action.memory.deletedAt != null;
      return !state.activeTurn ? state : { ...state, activeTurn: { ...state.activeTurn,
        memoryProposals: state.activeTurn.memoryProposals.map(item => item.memoryId === action.memory.memoryId
          && item.state !== "retracted" && !item.unavailable && action.memory.sessionId === state.activeTurn!.sessionId
          && (retracted || item.version === undefined || (item.conflict ? action.memory.version > item.version : action.memory.version >= item.version))
          ? { ...item, body: retracted ? "" : action.memory.body, sourceRefs: retracted ? [] : action.memory.sourceRefs,
            version: action.memory.version, state: retracted ? "retracted" : action.memory.status, memoryType: action.memory.memoryType, conflict: false } : item) } };
    }
  }
}
