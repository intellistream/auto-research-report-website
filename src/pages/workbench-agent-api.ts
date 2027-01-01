import { agentObject, agentPathId, agentQuery } from "./workbench-agent-http";
import { WorkspaceClient, type CreateSession, type WorkspacePage, type WorkspaceQuery } from "./workbench-workspace-client";
export type { WorkspacePage, WorkspaceQuery } from "./workbench-workspace-client";
import { parseComposerFiles } from "./workbench-local-files-types";
import { normalizeAgentParagraphs } from "./workbench-agent-paragraphs";
import { parsePrivateResearchCard, parsePrivateAttempt, type PrivateResearchCard } from "./workbench-private-research";
import { parseStudy } from "./workbench-api";
import { AGENT_SKILL_LABELS, normalizeRequestedSkill } from "./workbench-agent-skills";
import {
  retrievalStates, isAnswerKind, projectAgentDiagnostics, agentRequestCategory, agentTurnRequestCategory, AgentApiError, type AgentSession, type AgentSessionDetail, type AgentSessionListPage,
  type AgentMessage, type AgentTurn, type AgentUsageSummary, type CreateAgentTurnInput,
  type ProjectKnowledgeSettings, type ResearchCard, type ResearchDays, type AgentWriteOptions,
  type StructuredReferenceChip, type AgentSkillName, type TurnEvidence, isTurnVoidDecision, type TurnVoidDecision,
} from "./workbench-agent-contracts";

function stringIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100 || value.some(id => typeof id !== "string" || !id)) throw new Error("Invalid excluded file IDs");
  return [...new Set(value)] as string[];
}
function requiredString(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected string");
  return value;
}
function normalizeTurnReferences(value: unknown): StructuredReferenceChip[] {
  if (!Array.isArray(value)) throw new Error("Invalid turn references");
  return value.map(ref => {
    if (!agentObject(ref) || typeof ref.id !== "string" || typeof ref.label !== "string"
      || !["report", "section", "note", "daily_report", "public_selection", "local_file", "project"].includes(String(ref.kind))) throw new Error("Invalid reference");
    const chip: Record<string, string> = { id: ref.id, label: ref.label, kind: String(ref.kind) };
    for (const key of ["reportId", "reportVersion", "jsonPointer", "sectionId", "sectionTitle", "nodeId", "noteId", "dailyReportId", "studyId", "anchor", "fileId", "parseVersion", "locationId", "noteVersion", "dailyVersion", "evidenceId", "pinnedRevision"]) {
      if (ref[key] !== undefined) chip[key] = requiredString(ref[key]);
    }
    if (ref.page !== undefined && (!Number.isSafeInteger(ref.page) || Number(ref.page) < 1 || Number(ref.page) > 1_000_000))
      throw new Error("Invalid reference page");
    return { ...chip, ...(ref.page !== undefined ? { page: ref.page } : {}), ...(ref.unavailable === true ? {unavailable:true} : {}) } as unknown as StructuredReferenceChip;
  });
}
/** Only the public recovery DTO crosses into UI state, never runtime metadata. */
export function normalizeAgentTurn(value: unknown, expectedSessionId?: string, expectedTurnId?: string): AgentTurn {
  if (!agentObject(value)) throw new Error("Invalid turn");
  const turnId = requiredString(value.turnId), sessionId = requiredString(value.sessionId);
  if (!projectAgentDiagnostics({ turnId }).turnId) throw new Error("Invalid turn ID");
  const state = value.state === "reserved" ? "prepared" : value.state;
  if ((expectedSessionId !== undefined && sessionId !== expectedSessionId) || (expectedTurnId !== undefined && turnId !== expectedTurnId)
    || !["prepared", "running", "completed", "failed", "cancelled"].includes(String(state))) throw new Error("Invalid turn");
  const nullableString = (key: string) => value[key] == null ? null : requiredString(value[key]);
  const boolean = (key: string) => { if (value[key] !== undefined && typeof value[key] !== "boolean") throw new Error("Invalid boolean"); return value[key] === true; };
  const eventsUrl = value.eventsUrl === undefined ? `/api/agent/turns/${agentPathId(turnId)}/events` : requiredString(value.eventsUrl);
  if (eventsUrl !== `/api/agent/turns/${agentPathId(turnId)}/events`) throw new Error("Invalid events URL");
  const lastEventId = nullableString("lastEventId");
  if (lastEventId !== null && (!lastEventId.startsWith(`${turnId}:`) || !/^[1-9]\d*$/.test(lastEventId.slice(turnId.length + 1)))) throw new Error("Invalid event cursor");
  const settlementState = value.settlementState ?? "pending", replayStartSeq = value.replayStartSeq ?? 1;
  if (!["pending", "settled"].includes(String(settlementState)) || !Number.isSafeInteger(replayStartSeq) || Number(replayStartSeq) < 1) throw new Error("Invalid recovery state");
  const createdAt = value.createdAt === undefined ? "" : requiredString(value.createdAt), completedAt = nullableString("completedAt");
  if ((createdAt && !Number.isFinite(Date.parse(createdAt))) || (completedAt !== null && !Number.isFinite(Date.parse(completedAt)))) throw new Error("Invalid timestamp");
  const references = normalizeTurnReferences(value.references ?? []), referencesUnavailable = boolean("referencesUnavailable");
  let retryInput: AgentTurn["retryInput"] = null;
  if (value.retryInput != null && value.errorCode !== "usage_pending") {
    const input = value.retryInput;
    if (!agentObject(input) || typeof input.message !== "string" || !input.message.trim()
      || (input.tool !== undefined && (typeof input.tool !== "string" || !Object.hasOwn(AGENT_SKILL_LABELS, input.tool)))
      || (input.arguments !== undefined && !agentObject(input.arguments))) throw new Error("Invalid retry input");
    retryInput = { message: input.message, references: normalizeTurnReferences(input.references),
      ...(input.excludedFileIds !== undefined ? { excludedFileIds: stringIds(input.excludedFileIds) } : {}),
      ...(input.tool !== undefined ? { tool: input.tool as AgentSkillName } : {}), ...(input.arguments !== undefined ? { arguments: input.arguments as Record<string, unknown> } : {}) };
  }
  const diagnostics = projectAgentDiagnostics({ code: value.errorCode, turnId, traceId: value.traceId });
  const errorCode = value.errorCode == null ? null : diagnostics.code;
  const retryable = errorCode !== "usage_pending" && boolean("retryable") && ["failed", "cancelled"].includes(String(state)) && settlementState === "settled" && !referencesUnavailable && retryInput !== null;
  return { turnId, sessionId, state: state as AgentTurn["state"], errorCode, retryable,
    [agentRequestCategory]: agentTurnRequestCategory({ requestedSkill: value.requestedSkill, referencesUnavailable, errorCode }),
    ...(diagnostics.traceId ? { traceId: diagnostics.traceId } : {}),
    settlementState: settlementState as AgentTurn["settlementState"], lastEventId, eventsUrl, createdAt, completedAt,
    userMessageId: nullableString("userMessageId"), requestedSkill: normalizeRequestedSkill(value.requestedSkill),
    ...(value.sourceNotices !== undefined ? { sourceNotices: (() => {
      if (!Array.isArray(value.sourceNotices) || value.sourceNotices.length > 100 || value.sourceNotices.some(notice => !agentObject(notice) || typeof notice.fileId !== "string" || !["deleted", "scope_unavailable"].includes(String(notice.sourceState)))) throw new Error("Invalid source notices");
      return value.sourceNotices.map(notice => ({ fileId: notice.fileId, sourceState: notice.sourceState, message: notice.sourceState === "deleted" ? "来源已删除" : "当前范围不可用" }));
    })() } : {}), references, ...(value.excludedFileIds !== undefined ? { excludedFileIds: stringIds(value.excludedFileIds) } : {}), referencesUnavailable, replayStartSeq: Number(replayStartSeq), retryInput: retryable ? retryInput : null };
}
/** Current runtime rows contain UNIX seconds and source_refs_json; Pass 2 DTOs use camelCase. */
function parseSession(value: unknown, expectedSessionId?: string): AgentSession {
  if (!agentObject(value)) throw new Error("Invalid session");
  const sessionId = requiredString(value.sessionId);
  if ((expectedSessionId !== undefined && sessionId !== expectedSessionId) || typeof value.title !== "string"
    || (value.studyId !== null && typeof value.studyId !== "string")
    || (value.memoryMode !== "confirm_first" && value.memoryMode !== "auto_commit_with_undo")) throw new Error("Invalid session");
  return value as unknown as AgentSession;
}
function parseWorkspace(value: unknown): WorkspacePage {
  if (!agentObject(value) || !Array.isArray(value.projects) || !Array.isArray(value.sessions)
    || !(value.nextCursor === null || (typeof value.nextCursor === "string" && value.nextCursor.length > 0)))
    throw new Error("Invalid workspace page");
  const projects = value.projects.map(parseStudy), sessions = value.sessions.map(row => parseSession(row));
  if (new Set(projects.map(p => p.id)).size !== projects.length
    || new Set(sessions.map(s => s.sessionId)).size !== sessions.length) throw new Error("Duplicate workspace identity");
  return { projects, sessions, nextCursor: value.nextCursor };
}
export function normalizeAgentSessionDetail(value: unknown, expectedSessionId?: string): AgentSessionDetail {
  if (!agentObject(value) || !Array.isArray(value.messages)) throw new Error("Invalid session");
  const { sessionId } = parseSession(value, expectedSessionId);
  const messages = value.messages.map((row): AgentMessage => {
    if (!agentObject(row)) throw new Error("Invalid message");
    const messageId = requiredString(row.messageId ?? row.message_id);
    const turnId = requiredString(row.turnId ?? row.turn_id);
    const owner = requiredString(row.sessionId ?? row.session_id);
    if (owner !== sessionId || !["user", "assistant", "system"].includes(String(row.role))) throw new Error("Invalid message");
    const refs: unknown = row.sourceRefs ?? (typeof row.source_refs_json === "string" ? JSON.parse(row.source_refs_json) : undefined);
    if (!Array.isArray(refs) || refs.some(ref => typeof ref !== "string")) throw new Error("Invalid references");
    const stamp = row.createdAt ?? row.created_at;
    const createdAt = typeof stamp === "number" ? new Date(stamp * 1000).toISOString() : requiredString(stamp);
    if (!Number.isFinite(Date.parse(createdAt))) throw new Error("Invalid timestamp");
    if (row.answerFormat !== undefined && row.answerFormat !== "markdown-citations-v1") throw new Error("Invalid answer format");
    if (row.answerKind !== undefined && !isAnswerKind(row.answerKind)) throw new Error("Invalid answer kind");
    const redacted = row.sourceRedacted ?? row.source_redacted;
    if (redacted !== undefined && typeof redacted !== "boolean") throw new Error("Invalid redaction");
    const body = redacted ? "" : requiredString(row.body);
    const paragraphs = !redacted && Array.isArray(row.paragraphs) ? normalizeAgentParagraphs(row.paragraphs) : undefined;
    // A partial projection must never replace the canonical saved answer.
    const consistent = paragraphs && Array.isArray(row.paragraphs) && paragraphs.length === row.paragraphs.length
      && body.trim() && paragraphs.map(part => part.text).join("\n\n") === body;
    if (row.citations !== undefined && !Array.isArray(row.citations)) throw new Error("Invalid citations");
    if (row.references !== undefined && !Array.isArray(row.references)) throw new Error("Invalid references");
    return {
      messageId, turnId, sessionId: owner, role: row.role as AgentMessage["role"],
      body, sourceRefs: redacted ? [] : refs, createdAt,
      requestedSkill: !redacted && row.role === "user" ? normalizeRequestedSkill(row.requestedSkill) : null,
      ...(!redacted && row.role === "assistant" && row.answerKind ? { answerKind: row.answerKind } : {}),
      ...(redacted !== undefined ? { sourceRedacted: redacted } : {}),
      ...(!redacted && row.role === "assistant" && row.answerFormat === "markdown-citations-v1" ? { answerFormat: row.answerFormat } : {}),
      ...(consistent ? { paragraphs } : {}),
      ...(!redacted && row.citations !== undefined ? { citations: row.citations as AgentMessage["citations"] } : {}),
      ...(!redacted && typeof row.citationNotice === "string" ? { citationNotice: row.citationNotice } : {}),
      ...(!redacted && row.references !== undefined ? { references: row.references as AgentMessage["references"] } : {}),
    };
  });
  if (value.turns !== undefined && !Array.isArray(value.turns)) throw new Error("Invalid turns");
  const turns = (value.turns ?? []) as unknown[];
  if (value.turnsNextCursor != null && typeof value.turnsNextCursor !== "string") throw new Error("Invalid turns cursor");
  return { ...value, messages, usageBlocked: typeof value.usageBlocked === "boolean" ? value.usageBlocked : undefined,
    ...(value.composerFiles === undefined ? {} : { composerFiles: parseComposerFiles(value.composerFiles) }), turns: turns.map(turn => normalizeAgentTurn(turn, sessionId)), turnsNextCursor: value.turnsNextCursor ?? null } as AgentSessionDetail;
}

export interface ResearchReportOrigin { sessionId: string; projectId: string | null; callId: string; }
export class WorkbenchAgentApi extends WorkspaceClient {
  issuePrivateResearchCard(sessionId: string, input: { manifestId: string; revision: number; digest: string; actionId: string;
    parent?: { artifactId: string; revision: number } }, signal?: AbortSignal) {
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/private-research/cards`, {
      method: "POST", body: input, signal, parse: parsePrivateResearchCard,
    });
  }
  confirmPrivateResearchCard(card: PrivateResearchCard, signal?: AbortSignal): Promise<{ runId: string; attemptId: string; status: "approved" }> {
    return this.request(`/api/agent/private-research/cards/${agentPathId(card.callId)}/confirm`, {
      method: "POST", body: { challenge: card.challenge, confirmationHash: card.confirmationHash }, signal, parse: value => {
        if (!agentObject(value) || typeof value.runId !== "string" || typeof value.attemptId !== "string" || value.status !== "approved") throw new Error("Invalid private approval");
        agentPathId(value.runId); agentPathId(value.attemptId);
        return { runId: value.runId, attemptId: value.attemptId, status: "approved" };
      },
    });
  }
  listPrivateResearchCards(sessionId: string, signal?: AbortSignal) {
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/private-research/cards`, {
      signal, headers: { "Cache-Control": "no-store" }, parse: value => {
        if (!agentObject(value) || !Array.isArray(value.cards)) throw new Error("Invalid private cards");
        const cards = value.cards.map(parsePrivateResearchCard);
        if (cards.some(card => card.sessionId !== sessionId) || new Set(cards.map(c => c.callId)).size !== cards.length) throw new Error("Invalid private scope");
        return cards;
      },
    });
  }
  privateResearchAttempt(card: PrivateResearchCard, signal?: AbortSignal) {
    if (!card.runId || !card.attemptId) throw new Error("Missing private attempt");
    const { runId, attemptId } = card;
    return this.request(`/api/agent/private-research/runs/${agentPathId(runId)}/attempts/${agentPathId(attemptId)}`, {
      signal, headers: { "Cache-Control": "no-store" }, parse: value => parsePrivateAttempt(value, runId, attemptId, card),
    });
  }
  cancelPrivateResearch(card: PrivateResearchCard, signal?: AbortSignal) {
    if (!card.runId || !card.attemptId) throw new Error("Missing private attempt");
    return this.request(`/api/agent/private-research/runs/${agentPathId(card.runId)}/cancel`, {
      method: "POST", body: {}, signal, parse: value => parsePrivateAttempt(value, card.runId!, card.attemptId!, card),
    });
  }
  workspace(query: WorkspaceQuery = {}, signal?: AbortSignal): Promise<WorkspacePage> {
    const options = { signal, parse: parseWorkspace };
    return Object.keys(query).length ? this.queryWorkspaceRequest(query, options) : this.getWorkspaceRequest(options);
  }
  materials(sessionId: string, signal: AbortSignal, change?: { studyId: string | null; add: StructuredReferenceChip[]; remove: string[] }) {
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/materials`, {
      signal, ...(change ? { method: "PATCH", body: change } : {}), parse: value => {
        if (!agentObject(value) || typeof value.pending !== "boolean" || !(value.studyId === null || typeof value.studyId === "string")) throw new Error("Invalid materials");
        return { references: normalizeTurnReferences(value.references), pending: value.pending, studyId: value.studyId };
      }
    });
  }
  getReportOrigin(projectId: string, jobId: string, signal?: AbortSignal): Promise<ResearchReportOrigin | null> {
    return this.request(`/api/agent/projects/${agentPathId(projectId)}/jobs/${agentPathId(jobId)}/origin`, { signal, parse: value => {
      if (!agentObject(value)) throw new Error("Invalid report origin");
      if (value.source === null) return null;
      if (!agentObject(value.source)) throw new Error("Invalid report origin");
      const { sessionId, projectId, callId } = value.source;
      const id = (value: unknown) => { const result = requiredString(value); agentPathId(result); return result; };
      return { sessionId: id(sessionId), projectId: projectId === null ? null : id(projectId), callId: id(callId) };
    } });
  }
  listSessions(params: { studyId?: string | null; standaloneOnly?: boolean; limit?: number; offset?: number } = {}, signal?: AbortSignal): Promise<AgentSessionListPage> {
    return this.listSessionsRequest(params, { signal });
  }
  createSession(input: CreateSession, signal?: AbortSignal): Promise<AgentSession> {
    return this.createSessionRequest(input, { signal, parse: value => parseSession(value) });
  }
  getSession(sessionId: string, signal?: AbortSignal, params: { turnsLimit?: number; turnsCursor?: string } = {}): Promise<AgentSessionDetail> {
    if (params.turnsLimit !== undefined && (!Number.isSafeInteger(params.turnsLimit) || params.turnsLimit < 1)) {
      throw new AgentApiError("Invalid turns limit.", "invalid_request", 400, { dispatched: false });
    }
    const query = agentQuery({ turns_limit: params.turnsLimit === undefined ? undefined : Math.min(100, params.turnsLimit), turns_cursor: params.turnsCursor });
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}${query}`, { signal, parse: value => normalizeAgentSessionDetail(value, sessionId) });
  }
  renameSession(sessionId: string, title: string, signal?: AbortSignal): Promise<AgentSession> {
    return this.renameSessionRequest(sessionId, { title }, { signal, parse: value => parseSession(value, sessionId) });
  }
  moveSession(sessionId: string, studyId: string | null, signal?: AbortSignal, expectedStudyId?: string | null): Promise<AgentSession> {
    const target = studyId === null ? null : agentPathId(studyId);
    const expected = expectedStudyId == null ? expectedStudyId : agentPathId(expectedStudyId);
    const body = { studyId: target, ...(expected !== undefined ? { expectedStudyId: expected } : {}) };
    return this.moveSessionRequest(sessionId, body, {
      signal, parse: value => {
        const session = parseSession(value, sessionId);
        if (session.studyId !== studyId) throw new Error("Invalid moved session");
        return session;
      },
    });
  }
  async deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.deleteSessionRequest(sessionId, { signal });
  }
  private turnBody(input: CreateAgentTurnInput): CreateAgentTurnInput {
    // These tools resolve report IDs from the chips. Omitting arguments makes the
    // server default args based on the selected tool; the report tools still need
    // an explicit empty object so the server can fill them from references.
    const reportTool = input.tool === "decompose_report" || input.tool === "compare_reports" || input.tool === "report_section_reader";
    return reportTool && input.arguments === undefined && input.references?.some(ref => ref.kind === "report" || ref.kind === "section")
      ? { ...input, arguments: {} } : input;
  }
  startConversation(studyId: string | null, input: CreateAgentTurnInput, options: AgentWriteOptions & { receiptOnly?: boolean }): Promise<{ session: AgentSession; turn: AgentTurn }> {
    const { receiptOnly, ...write } = options;
    return this.request(receiptOnly ? "/api/agent/turn-receipt" : "/api/agent/turns", {
      method: "POST", body: { ...this.turnBody(input), studyId }, ...write, parse: value => {
        if (!agentObject(value)) throw new Error("Invalid conversation receipt");
        const session = parseSession(value.session);
        if (session.studyId !== studyId || session.archivedAt != null) throw new Error("Conversation scope changed");
        return { session, turn: normalizeAgentTurn(value.turn, session.sessionId) };
      },
    });
  }
  createTurn(sessionId: string, input: CreateAgentTurnInput, options: AgentWriteOptions & { receiptOnly?: boolean }): Promise<AgentTurn> {
    const body = this.turnBody(input);
    const { receiptOnly, ...write } = options;
    const route = receiptOnly ? "turn-receipt" : "turns";
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/${route}`, { method: "POST", body, ...write,
      parse: value => normalizeAgentTurn(value, sessionId) });
  }
  voidTurnSubmission(scope: { sessionId?: string; studyId: string | null }, input: CreateAgentTurnInput, options: AgentWriteOptions): Promise<TurnVoidDecision> {
    const existing = "sessionId" in scope;
    const path = existing ? `/api/agent/sessions/${agentPathId(scope.sessionId!)}/turn-receipt/void` : "/api/agent/turn-receipt/void";
    // Match createTurn's canonical wire input without changing its tool branch.
    const reportTool = input.tool === "decompose_report" || input.tool === "compare_reports";
    const normalized = reportTool && input.arguments === undefined && input.references?.some(ref => ref.kind === "report" || ref.kind === "section")
      ? { ...input, arguments: {} } : input;
    return this.request(path, { method: "POST", body: { ...(existing ? normalized : input), studyId: scope.studyId }, ...options,
      parse: value => { if (!isTurnVoidDecision(value)) throw new Error("Invalid void decision"); return value; } });
  }
  getTurn(turnId: string, signal?: AbortSignal): Promise<AgentTurn> {
    return this.request(`/api/agent/turns/${agentPathId(turnId)}`, { signal, parse: value => normalizeAgentTurn(value, undefined, turnId) });
  }
  getChargeReceipt(turnId: string, signal: AbortSignal): Promise<unknown> {
    return this.request(`/api/agent/turns/${agentPathId(turnId)}/charge-receipt`, { signal });
  }
  getTurnSources(turnId: string, signal?: AbortSignal): Promise<TurnEvidence> {
    return this.request(`/api/agent/turns/${agentPathId(turnId)}/sources`, { signal, parse: value => {
      if (!agentObject(value) || value.turnId !== turnId || typeof value.sessionId !== "string" || !Array.isArray(value.hits)
        || (value.summary !== undefined && typeof value.summary !== "string")
        || (value.materialReadings !== undefined && (!Array.isArray(value.materialReadings) || value.materialReadings.some(item => typeof item !== "string")))
        || !["ready", "unavailable", "not_recorded"].includes(String(value.status))) throw new Error("Invalid turn evidence");
      if (value.hits.length > 50 || (value.status !== "ready" && value.hits.length > 0) || value.hits.some(hit =>
        !agentObject(hit) || ["resourceId", "text", "sourceId", "sourcePath", "title"].some(key => typeof hit[key] !== "string")
        || typeof hit.sourceArchived !== "boolean" || !Number.isInteger(hit.level))) throw new Error("Invalid evidence hit");
      if (value.sources !== undefined) {
        const sources = retrievalStates(value.sources);
        if (!sources || value.status !== "ready") throw new Error("Invalid source states");
        return { ...value, sources } as unknown as TurnEvidence;
      }
      return value as unknown as TurnEvidence;
    } });
  }
  cancelTurn(turnId: string, signal?: AbortSignal): Promise<AgentTurn> {
    return this.request(`/api/agent/turns/${agentPathId(turnId)}/cancel`, { method: "POST", signal, parse: value => normalizeAgentTurn(value, undefined, turnId) });
  }
  getUsage(signal?: AbortSignal): Promise<AgentUsageSummary> { return this.request("/api/agent/usage", { signal }); }
  getProjectSettings(studyId: string, signal?: AbortSignal): Promise<ProjectKnowledgeSettings> {
    return this.getProjectSettingsRequest(studyId, { signal });
  }
  updateProjectSettings(studyId: string, patch: Partial<ProjectKnowledgeSettings>, signal?: AbortSignal): Promise<ProjectKnowledgeSettings> {
    return this.updateProjectSettingsRequest(studyId, patch, { signal });
  }
  createResearchDraft(sessionId: string, input: { projectId: string; query: string; days?: ResearchDays; turnId?: string; callId?: string; manifestId?: string; manifestRevision?: number }, signal?: AbortSignal): Promise<ResearchCard> {
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/research-drafts`, { method: "POST", body: input, signal });
  }
  getToolCall(callId: string, signal?: AbortSignal): Promise<ResearchCard> {
    return this.request(`/api/agent/tool-calls/${agentPathId(callId)}`, { signal });
  }
  confirmResearchToolCall(callId: string, input: { confirmationHash: string; argumentsDigest?: string; projectId?: string; query?: string; days?: ResearchDays; manifestDigest?: string }, signal?: AbortSignal): Promise<ResearchCard> {
    return this.request(`/api/agent/tool-calls/${agentPathId(callId)}/confirm`, { method: "POST", body: input, signal });
  }
  rejectResearchToolCall(callId: string, reason?: string, signal?: AbortSignal): Promise<ResearchCard> {
    return this.request(`/api/agent/tool-calls/${agentPathId(callId)}/reject`, { method: "POST", body: reason === undefined ? undefined : { reason }, signal });
  }
  listSessionResearchCards(sessionId: string, signal?: AbortSignal): Promise<{ sessionId: string; cards: ResearchCard[] }> {
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/research-cards`, { signal });
  }
}
