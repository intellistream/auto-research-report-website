import type { LocalFileRecord } from "./workbench-local-files-types";
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
// @vitest-environment jsdom
import { SelectionExcerpts, selectionKey, selectionQuestion } from "./AgentSelectionContext";
import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, isInaccessible, render, screen, waitFor, within } from "@testing-library/react";
import { createRequire } from "node:module";
import { HashRouter, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import CommandSearchModal from "../shell/CommandSearchModal";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ResearchWorkbench from "./ResearchWorkbench";
import * as paperGuard from "./WorkbenchPaperGuard";
import WorkbenchSelectionAssistant from "../shell/WorkbenchSelectionAssistant";
import { useAgentSelection } from "./AgentSelectionContext";
import { WorkbenchSessionProvider, useWorkbenchSession, type WorkbenchSessionState } from "./WorkbenchSession";
import { homeQuestion, prepareHomeQuestion } from "./research-prefill";
import WorkbenchAgentWorkspace, { type WorkbenchAgentReportSlotProps, type WorkbenchAgentWorkspaceProps } from "./WorkbenchAgentWorkspace";
import { WorkbenchAgentApi } from "./workbench-agent-api";
import WorkbenchReportPanel from "./WorkbenchReportPanel";
import WorkbenchAgentMessage from "./WorkbenchAgentMessage";
import { isSafeHttpUrl } from "../shell/safe-http-url";
import { formatNusd } from "./WorkbenchAgentUsage";
import { AgentFailureCard, ResearchConfirmCard, ThinkingPhaseCard, submissionRecovery } from "./WorkbenchAgentToolCard";
import { WorkbenchApi, WorkbenchError, type Job, type Session, type Study } from "./workbench-api";
import { MAX_REVALIDATION_EVENTS, WorkbenchAgentStreamClient, type AgentStreamOptions } from "./workbench-agent-stream";
import {
  AgentApiError, SAFE_ERROR_MESSAGES, agentTurnRequestCategory, type AgentMemoryItem, type AgentMessage, type AgentSession, type AgentSessionDetail, type AgentSSEEvent,
  type AgentSSEEventType, type AgentTurn, type AgentUsageSummary, type ProjectKnowledgeSettings,
  type ResearchCard, type StructuredReferenceChip, type WorkbenchMemoryPanelProps,
} from "./workbench-agent-contracts";
import {
  agentFailure, agentWorkspaceReducer, createInitialAgentWorkspaceState, DEFAULT_PROJECT_SETTINGS,
  normalizeResearchQuery, THINKING_PHASE_LABELS, validResearchQuery, type AgentWorkspaceState,
} from "./workbench-agent-state";
import { createComposerDraftStore } from "./workbench-composer-drafts";
import { readableManifestFixture } from "./workbench-skill-runs-fixtures";
import historyManifest from "./workbench-deep-material-history-fixture.json";
import { materialManifestFixture } from "./workbench-material-manifest-fixtures";
import * as workspaceState from "./workbench-agent-state";
import { AGENT_SKILL_LABELS } from "./workbench-agent-skills";
import { parseAgentResearchParams, researchPath, safeNextPath, safeResearchContext, siteLoginReturn } from "./workbench-navigation";
import "./workbench-agent.css";

const stamp = "2026-12-01T08:00:00Z", future = "2099-01-01T00:00:00Z";
const project = (id: string, name = id === "p1" ? "Project A" : "Project B"): Study => ({ id, name, description: "", createdAt: stamp, updatedAt: stamp, reportCount: 2, activeJobCount: 0 });
const thread = (sessionId: string, studyId: string | null = "p1", title = sessionId): AgentSession => ({ sessionId, studyId, title, memoryMode: "confirm_first", createdAt: stamp });
const login = (userId = "owner-a", version: number | undefined = 2, role: Session["member"]["role"] = "researcher", readOnly = false): Session => ({
  authenticated: true, csrf_token: "fixture-csrf", expires_at: future,
  member: { user_id: userId, auth_provider: "local", github_id: null, github_login: null, username: userId,
    display_name: userId, is_admin: false, status: "active", daily_generation_limit: 10, active_job_limit: 2,
    ...(readOnly ? { read_only: true } : {}),
    ...(version !== undefined ? { authz_version: version, role } : {}) },
});
const report = (id = "j1", studyId = "p1", number = 1): Job => ({ id, studyId, number, status: "complete", query: "同名报告", days: 30,
  createdAt: stamp, completedAt: stamp, userReadableUntil: future, reportId: id,
  report: { html: `/api/research/studies/${studyId}/jobs/${id}/report.html`, json: `/api/research/studies/${studyId}/jobs/${id}/report.json` },
});
const sectionRef: StructuredReferenceChip = { id: "section:j1:version-7:stable-section", kind: "section", label: "同名章节",
  reportId: "j1", reportVersion: "version-7", sectionId: "stable-section", jsonPointer: "/sections/0", studyId: "p1" };
const usage: AgentUsageSummary = {
  track1: { timezone: "Asia/Shanghai", day: "2026-12-01", resetsAt: "2026-12-01T16:00:00Z", dailyGenerationLimit: 10, activeJobLimit: 2, charged: 3, refunded: 0, succeeded: 2, failed: 0, active: 1 },
  track2: { timezone: "UTC", day: "2026-12-01", resetsAt: "2026-12-02T00:00:00Z", currency: "USD", configured: true, state: "ready",
    limits: { turns: 50, tokens: 100000, costNusd: 10_000_000_000, activeExecutions: 2, activeStreams: 2, burst60s: 5 },
    used: { turns: 4, tokens: 1234, costNusd: 1_250_000_000, activeExecutions: 1, activeStreams: 1, burst60s: 1 },
    remaining: { turns: 46, tokens: 98766, costNusd: 8_750_000_000, activeExecutions: 1, activeStreams: 1, burst60s: 4 } },
};
function researchCard(patch: Partial<ResearchCard> = {}): ResearchCard {
  const draft = { projectId: "p1", query: "规范化研究问题", days: 30 as const };
  return { callId: "call1", sessionId: "s1", turnId: "t1", toolName: "research_query", createdAt: 1796112000,
    ...draft, draft, status: "pending_confirmation", draftVersion: 1, authzVersion: 2, argumentsDigest: "digest-1",
    confirmationExpiresAt: 4070908800, confirmationHash: "confirmation-hash", researchIdempotencyKey: "research-key",
    quota: { dailyGenerationLimit: 10, charged: 3, active: 1, activeJobLimit: 2, remainingDaily: 7, remainingActive: 1,
      day: "2026-12-01", resetsAt: "2026-12-01T16:00:00Z", timezone: "Asia/Shanghai" }, ...patch };
}
function memory(memoryId: string, memoryType: AgentMemoryItem["memoryType"] = "hypothesis"): AgentMemoryItem {
  return { memoryId, memoryType, sessionId: "s1", body: `私密记忆 ${memoryId}`, state: "proposed", status: "proposed", version: 7,
    consentVersion: null, sourceRefs: ["private-source"], createdAt: stamp, updatedAt: stamp, deletedAt: null };
}
function recoveryTurn(patch: Partial<AgentTurn> = {}): AgentTurn {
  const turnId = patch.turnId || "t1";
  return { turnId, sessionId: "s1", state: "running", errorCode: null, retryable: false, settlementState: "pending",
    lastEventId: null, eventsUrl: `/api/agent/turns/${turnId}/events`, createdAt: stamp, completedAt: null,
    userMessageId: `${turnId}:user`, references: [], referencesUnavailable: false, replayStartSeq: 1, retryInput: null, requestedSkill: null, ...patch };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }

// Real byte streams go through the frozen SDK, including SSE framing and fetch.
class SSEChannel {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  seq = 0;
  cancel = vi.fn();
  readonly response: Response;
  constructor(readonly turnId: string) {
    this.response = new Response(new ReadableStream<Uint8Array>({ start: controller => { this.controller = controller; }, cancel: this.cancel }), { headers: { "Content-Type": "text/event-stream" } });
  }
  frame(event: AgentSSEEventType, payload: unknown, seq = ++this.seq) {
    this.seq = Math.max(this.seq, seq);
    // Model the durable test server separately from the browser's applied buffer.
    const turn = turns[this.turnId], p = payload as Record<string, unknown>;
    if (turn && seq > (serverBuffers[this.turnId]?.seq || 0)) {
      const buffer = serverBuffers[this.turnId] ||= { seq: 0, body: "", messageId: `${this.turnId}:assistant`, citations: [] };
      buffer.seq = seq;
      if ((event === "message.delta" || event === "citation.attached") && typeof p.paragraphIndex === "number") {
        buffer.paragraphs ||= new Map();
        const part = buffer.paragraphs.get(p.paragraphIndex) || { text: "", citations: [], started: false };
        if (event === "message.delta" && typeof p.text === "string") {
          part.text += !part.started && p.paragraphIndex > 0 && p.text.startsWith("\n\n") ? p.text.slice(2) : p.text;
          part.started = part.started || p.text.length > 0;
          buffer.messageId = String(p.messageId);
        } else { const { paragraphIndex: _index, ...citation } = p; part.citations.push(citation); }
        buffer.paragraphs.set(p.paragraphIndex, part);
        buffer.body = [...buffer.paragraphs].sort(([a], [b]) => a - b).map(([, part]) => part.text).join("\n\n");
      } else {
        if (event === "message.delta" && typeof p.text === "string") { buffer.body += p.text; buffer.messageId = String(p.messageId); }
        if (event === "citation.attached") buffer.citations.push(p);
      }
      if (event === "tool.result") retrievalRecords[this.turnId] = p.result as Record<string, unknown>;
      if (event === "error" && typeof p.code === "string") turn.errorCode = p.code;
      if (event === "turn.completed") {
        turn.state = p.status as AgentTurn["state"]; turn.settlementState = p.settlementState as AgentTurn["settlementState"]; turn.completedAt = stamp;
        const detail = details[turn.sessionId];
        if (detail && buffer.body && !detail.messages.some(message => message.turnId === this.turnId && message.role === "assistant")) detail.messages.push({
          messageId: buffer.messageId, turnId: this.turnId, sessionId: turn.sessionId, role: "assistant", body: buffer.body,
          citations: buffer.citations, ...(buffer.paragraphs ? { paragraphs: [...buffer.paragraphs].sort(([a], [b]) => a - b).map(([, part]) => ({ text: part.text, citations: part.citations })) } : {}), sourceRefs: [], createdAt: stamp,
        });
      }
    }
    return `id: ${this.turnId}:${seq}\nevent: ${event}\ndata: ${JSON.stringify({ v: 1, turnId: this.turnId, seq, at: stamp, payload })}\n\n`;
  }
  emit(event: AgentSSEEventType, payload: unknown, seq?: number) { this.push(this.frame(event, payload, seq)); }
  push(frame: string) { this.controller.enqueue(new TextEncoder().encode(frame)); }
  close() { this.controller.close(); }
}

let api: WorkbenchApi, serverSession: Session | undefined, sessions: AgentSession[], details: Record<string, AgentSessionDetail>;
let projects: Study[], jobs: Job[], cards: ResearchCard[], memories: AgentMemoryItem[], settings: Record<string, ProjectKnowledgeSettings>;
let channels: SSEChannel[], turns: Record<string, AgentTurn>, nextTurn: number, nextSession: number;
let serverBuffers: Record<string, { seq: number; body: string; messageId: string; citations: Record<string, unknown>[]; paragraphs?: Map<number, { text: string; citations: Record<string, unknown>[]; started: boolean }> }>;
let localFileFixtures: LocalFileRecord[] = [];
let retrievalRecords: Record<string, Record<string, unknown>>;
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
let intercept: ((path: string, init: RequestInit) => Response | Promise<Response> | undefined) | undefined;
let sessionState: WorkbenchSessionState | null, reportSlot: WorkbenchAgentReportSlotProps | undefined;

type Material = import("./workbench-agent-contracts").StructuredReferenceChip;
let savedMaterials: Record<string, Material[]>;
beforeEach(async () => {
  savedMaterials = {};
  vi.stubGlobal("innerWidth", 1440);
  // Native fetch on Node 24 can otherwise construct jsdom's Blob, which lacks text().
  const bufferModule = "node:buffer";
  const { Blob: FetchBlob } = await import(/* @vite-ignore */ bufferModule);
  vi.stubGlobal("Blob", FetchBlob);
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled"); vi.stubEnv("VITE_WORKBENCH_ORIGIN", "");
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(stamp));
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  // jsdom has no pointer capture or PointerEvent; preserve the actual event fields.
  vi.stubGlobal("PointerEvent", class extends MouseEvent { pointerId: number; constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 1; } });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: 1000, height: 800, left: 0, right: 1000, top: 0, bottom: 800, x: 0, y: 0, toJSON() {} });
  for (const [name, value] of Object.entries({ setPointerCapture: vi.fn(), hasPointerCapture: vi.fn(() => true), releasePointerCapture: vi.fn() })) {
    Object.defineProperty(Element.prototype, name, { configurable: true, value });
  }
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:agent-fixture") });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  vi.stubGlobal("EventSource", vi.fn(() => { throw new Error("EventSource is forbidden"); }));
  retrievalRecords = {}; localFileFixtures = [];
  serverSession = login(); sessions = [thread("s1", "p1", "A 第一对话"), thread("s2", "p1", "A 第二对话"), thread("s3", "p2", "B 对话"), thread("solo", null, "独立对话")];
  details = Object.fromEntries(sessions.map(item => [item.sessionId, { ...item, messages: [] }]));
  projects = [project("p1"), project("p2")]; jobs = [report(), report("j2", "p1", 2)]; cards = []; memories = [];
  settings = { p1: { ...DEFAULT_PROJECT_SETTINGS }, p2: { ...DEFAULT_PROJECT_SETTINGS } };
  channels = []; turns = {}; serverBuffers = {}; nextTurn = 0; nextSession = 0; intercept = undefined; sessionState = null; reportSlot = undefined;
  fetcher = vi.fn(async (input, init = {}) => {
    const path = String(input), url = new URL(path, "https://fixture.test"), method = init.method || "GET";
    const overridden = intercept?.(path, init); if (overridden !== undefined) return overridden;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const materialPath = /^\/api\/agent\/sessions\/([^/]+)\/materials$/.exec(url.pathname);
    if (materialPath) {
      const id = materialPath[1];
      const saved = savedMaterials[id] ??= [];
      if (method === "PATCH") savedMaterials[id] = [...saved.filter(item =>
        !body.remove.includes(item.id) && !body.add.some((other: Material) => other.id === item.id)), ...body.add];
      return json({ studyId: sessions.find(item => item.sessionId === id)?.studyId ?? null, references: savedMaterials[id], pending: false });
    }
    if (url.pathname === "/api/session") return serverSession ? json(serverSession) : json({ detail: { code: "authentication_required" } }, 401);
    if (/^\/api\/session\/logout/.test(path)) { serverSession = undefined; return json({ ok: true }); }
    if (/^\/api\/agent\/projects\/[^/]+\/(evidence|judgments)$/.test(url.pathname)) return json({ items: [], nextCursor: null });
    if (url.pathname === "/api/agent/usage") return json(usage);
    if (url.pathname === "/api/agent/local-files") return json({ files: localFileFixtures, total: localFileFixtures.length, limit: 100, offset: 0 });
    if (url.pathname === "/api/agent/local-files/limits") return json({ limits: { singleFileBytes: { pdf: 20971520, txt: 2097152, md: 2097152, html: 2097152 }, accountBytes: 209715200, accountFiles: 100 }, usage: { bytes: 0, files: 0 }, remaining: { bytes: 209715200, files: 100 } });
    if (url.pathname === "/api/agent/workspace") return json({ projects, sessions, nextCursor: null });
    function createConversation() {
      const item = thread(`new${++nextSession}`, body.studyId ?? null, body.title || "新对话");
      sessions.push(item);
      details[item.sessionId] = { ...item, messages: [] };
      return item;
    }
    if (url.pathname === "/api/agent/sessions") {
      if (method === "POST") return json(createConversation());
      const offset = Number(url.searchParams.get("offset") || 0);
      return json({ sessions: sessions.slice(offset, offset + 100), total: sessions.length, hasMore: false });
    }
    let match = /^\/api\/agent\/projects\/([^/]+)\/settings$/.exec(url.pathname);
    if (match) { if (method === "PATCH") settings[match[1]] = { ...settings[match[1]], ...body }; return json(settings[match[1]]); }
    match = /^\/api\/agent\/sessions\/([^/]+)\/project$/.exec(url.pathname);
    if (match && method === "PATCH") { const id = match[1]; sessions = sessions.map(item => item.sessionId === id ? { ...item, studyId: body.studyId } : item); details[id] = { ...details[id], studyId: body.studyId }; return json(sessions.find(item => item.sessionId === id)); }
    match = /^\/api\/agent\/sessions\/([^/]+)\/memory-mode$/.exec(url.pathname);
    if (match) {
      const result = { sessionId: match[1], memoryMode: body.memoryMode, consentVersion: body.consentVersion ?? null };
      details[match[1]] = { ...details[match[1]], ...result }; return json(result);
    }
    match = /^\/api\/agent\/turns\/([^/]+)\/sources$/.exec(url.pathname);
    if (match) return json({ turnId: match[1], sessionId: turns[match[1]]?.sessionId ?? "s1", status: retrievalRecords[match[1]] ? "ready" : "not_recorded", hits: retrievalRecords[match[1]]?.hits ?? [] });
    match = /^\/api\/agent\/sessions\/([^/]+)\/project$/.exec(url.pathname);
    if (match) {
      const id = match[1]; sessions = sessions.map(item => item.sessionId === id ? { ...item, studyId: body.studyId } : item);
      details[id] = { ...details[id], studyId: body.studyId }; return json(sessions.find(item => item.sessionId === id));
    }
    if (url.pathname === "/api/notes/v1/items/n1" && method === "DELETE") return json({ requestId: "delete-n1", externalNoteId: "n1", sourceApp: "workbench", version: 2, status: "deleted", noteId: "n1", indexState: "deleted" });
    match = /^\/api\/agent\/sessions\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const id = match[1];
      if (method === "DELETE") { sessions = sessions.filter(item => item.sessionId !== id); delete details[id]; return new Response(null, { status: 204 }); }
      if (method === "PATCH") { sessions = sessions.map(item => item.sessionId === id ? { ...item, title: body.title } : item); details[id] = { ...details[id], title: body.title }; return json(sessions.find(item => item.sessionId === id)); }
      return json({ ...details[id], composerFiles: localFileFixtures });
    }
    match = /^\/api\/agent\/sessions\/([^/]+)\/turns$/.exec(url.pathname);
    if (url.pathname === "/api/agent/sessions/s1/turn-receipt") {
      turns.t1 = recoveryTurn({ references: body.references || [] });
      return json(turns.t1);
    }
    const started = url.pathname === "/api/agent/turns" && method === "POST" ? createConversation() : null;
    if (started || match) {
      const turn = recoveryTurn({ turnId: `t${++nextTurn}`, sessionId: started?.sessionId ?? match![1], userMessageId: `t${nextTurn}:user`, references: body.references || [], requestedSkill: body.tool === "auto_retrieval" && body.arguments?.automatic === true ? null : body.tool ?? null });
      turns[turn.turnId] = turn;
      details[turn.sessionId].messages.push({ messageId: turn.userMessageId!, turnId: turn.turnId, sessionId: turn.sessionId, role: "user", body: body.message, references: turn.references, sourceRefs: [], createdAt: stamp });
      (details[turn.sessionId].turns ||= []).push(turn);
      return json(started ? { session: started, turn } : turn);
    }
    match = /^\/api\/agent\/turns\/([^/]+)\/events$/.exec(url.pathname);
    if (match) { const channel = new SSEChannel(match[1]); channels.push(channel); return channel.response; }
    match = /^\/api\/agent\/turns\/([^/]+)(\/cancel)?$/.exec(url.pathname);
    if (match) { if (match[2]) Object.assign(turns[match[1]], { state: "cancelled", settlementState: "settled" }); return json(turns[match[1]]); }
    match = /^\/api\/agent\/sessions\/([^/]+)\/research-cards$/.exec(url.pathname);
    if (match) return json({ sessionId: match[1], cards: cards.filter(card => card.sessionId === match![1]) });
    match = /^\/api\/agent\/sessions\/([^/]+)\/research-drafts$/.exec(url.pathname);
    if (match) {
      // create_draft is insert-only; reusing a call ID is a real backend 409.
      const callId = body.callId || crypto.randomUUID();
      if (cards.some(card => card.callId === callId)) return json({ detail: { code: "confirmation_mismatch" } }, 409);
      const card = researchCard({ ...body, callId, sessionId: match[1], draft: { projectId: body.projectId, query: body.query, days: body.days },
        draftVersion: 1, confirmationHash: `confirmation-${callId}`, argumentsDigest: `digest-${callId}` });
      cards.push(card); return json(card);
    }
    match = /^\/api\/agent\/tool-calls\/([^/]+)(\/(confirm|reject))?$/.exec(url.pathname);
    if (match) { const card = cards.find(item => item.callId === match![1])!; if (match[3]) {
      if (match[3] === "confirm" && (body.confirmationHash !== card.confirmationHash || body.projectId !== card.projectId || body.query !== card.query || body.days !== card.days)) return json({ detail: { code: "confirmation_mismatch" } }, 409);
      const next = { ...card, status: match[3] === "confirm" ? "confirmed" as const : "rejected" as const }; cards = cards.map(item => item.callId === next.callId ? next : item); return json(next); } return json(card); }
    if (url.pathname === "/api/agent/memories") return json({ items: memories, limit: 100, offset: 0, hasMore: false });
    match = /^\/api\/agent\/memories\/([^/]+)(\/(confirm|reject|undo))?$/.exec(url.pathname);
    if (match) { const item = memories.find(item => item.memoryId === match![1])!;
      const retracted = match[3] === "reject" || match[3] === "undo" || method === "DELETE";
      const next: AgentMemoryItem = { ...item, ...body, version: item.version + 1, body: retracted ? "" : body.body ?? item.body,
        sourceRefs: retracted ? [] : item.sourceRefs, deletedAt: method === "DELETE" ? stamp : item.deletedAt,
        state: retracted ? "retracted" : "committed", status: retracted ? "retracted" : "confirmed" };
      memories = memories.map(item => item.memoryId === next.memoryId ? next : item); return json(next); }
    throw new Error(`Unexpected fixture endpoint: ${method} ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  // Track 1 is read-only in these fixtures. Agent API and SSE use real SDKs.
  vi.spyOn(WorkbenchApi.prototype, "studies").mockImplementation(async (offset = 0) => ({ items: projects.slice(offset), offset, total: projects.length, limit: 20 }));
  vi.spyOn(WorkbenchApi.prototype, "jobs").mockImplementation(async id => ({ items: jobs.filter(job => job.studyId === id), offset: 0, total: jobs.filter(job => job.studyId === id).length, limit: 20 }));
  vi.spyOn(WorkbenchApi.prototype, "job").mockImplementation(async (_study, id) => jobs.find(job => job.id === id)!);
  vi.spyOn(WorkbenchApi.prototype, "ownerReport").mockImplementation(async id => jobs.find(job => job.id === id)!);
  vi.spyOn(WorkbenchApi.prototype, "ownerReports").mockImplementation(async () => ({ items: jobs.map(job => ({ ...job, projectId: job.studyId, projectName: project(job.studyId).name, conversationId: "c1", conversationName: "历史研究" })) }));
  vi.spyOn(WorkbenchApi.prototype, "archives").mockResolvedValue({ items: [] });
  vi.spyOn(WorkbenchApi.prototype, "conversations").mockResolvedValue({ items: [], total: 0, offset: 0, limit: 20 });
  vi.spyOn(WorkbenchApi.prototype, "conversation").mockImplementation(async id => ({ ...project("p1"), id, name: "历史对话", projectId: "p1", storageStudyId: "p1", requestCount: 1, legacy: false }));
  vi.spyOn(WorkbenchApi.prototype, "conversationJobs").mockResolvedValue({ items: jobs, total: jobs.length, offset: 0, limit: 20 });
  vi.spyOn(WorkbenchApi.prototype, "usage").mockResolvedValue({ ...usage.track1, accepted: 3 });
  vi.spyOn(WorkbenchApi.prototype, "report").mockImplementation(async () => new Response("<h1>私密报告正文</h1>", { headers: { "Content-Type": "text/html" } }).blob());
  vi.spyOn(WorkbenchApi.prototype, "createStudy").mockImplementation(async name => { const item = project("p3", name); projects.push(item); return item; });
  vi.spyOn(WorkbenchApi.prototype, "renameStudy").mockImplementation(async (id, name) => { const item = project(id, name); projects = projects.map(old => old.id === id ? item : old); return item; });
  vi.spyOn(WorkbenchApi.prototype, "deleteStudy").mockResolvedValue({ studyId: "p1", deleteState: "complete", affectedReportIds: [], failedReportIds: [] } as Awaited<ReturnType<WorkbenchApi["deleteStudy"]>>);
  api = new WorkbenchApi(); api.adoptSession(serverSession);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); localStorage.clear(); sessionStorage.clear(); });

function calls(path: string | RegExp, method?: string) {
  return fetcher.mock.calls.filter(([input, init]) => {
    const pathname = new URL(String(input), "https://fixture.test").pathname;
    return (typeof path === "string" ? pathname === path : path.test(pathname)) && (!method || (init?.method || "GET") === method);
  });
}
describe("deep material manifest binding in the workspace", () => {
  function materialServer(conflict = false) {
    let bound = structuredClone(materialManifestFixture);
    const privateNote = { noteId: "n1", externalNoteId: "n1", sourceApp: "workbench", operation: "upsert", version: 3,
      visibility: "private", projectId: "p1", indexState: "pending", target: { reportId: "j1", sectionId: "intro", anchor: "intro", title: "项目材料笔记" },
      highlightText: "secret-highlight", noteMarkdown: "secret-private-note-body", tags: [], color: "none", createdAt: stamp, updatedAt: stamp };
    intercept = (path, init) => {
      const url = new URL(path, "https://fixture.test"), body = init.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/api/notes/v1/items") return json({ items: [privateNote], hasMore: false, nextCursor: null });
      if (url.pathname === "/api/agent/material-manifests/m1") return json(bound);
      if (url.pathname === "/api/agent/sessions/s1/material-manifests") {
        bound = structuredClone(materialManifestFixture);
        bound.manifest!.query = body.query; bound.manifest!.days = body.days;
        bound.manifest!.materials = body.selections.map((item: { evidenceId: string; selected: boolean; pinnedRevision: string }) => ({
          ...item, kind: "project_note", sourceKey: `note:${item.evidenceId}`, expectedUse: "private_context", contentDigest: "b".repeat(64),
          textDigest: "c".repeat(64), textBytes: 24, locator: { page: null, locationId: item.evidenceId, section: "note_markdown", parseVersion: null },
          exclusionReason: item.selected ? "engine_materials_unsupported" : "user_excluded",
        }));
        bound.receipts = bound.manifest!.materials.map(item => ({ evidenceId: item.evidenceId, status: "not_sent", reason: item.selected ? "engine_materials_unsupported" : "user_excluded", consumedDigest: null, consumerStage: null }));
        bound.manifest!.receipts = bound.receipts; bound.unsupported = bound.receipts.filter(item => item.reason === "engine_materials_unsupported");
        return json(bound, 201);
      }
      if (url.pathname === "/api/agent/sessions/s1/research-drafts") {
        const result = researchCard({ ...body, manifestDigest: bound.manifest!.digest, privateContext: "not_sent" });
        cards.push(result); return json(result);
      }
      if (conflict && /\/tool-calls\/[^/]+\/confirm$/.test(url.pathname)) {
        bound = { ...bound, state: "revoked", revision: 2, canConfirm: false, manifest: null, invalidationReason: "source_revision_changed" };
        return json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409);
      }
    };
  }
  async function prepareMaterialDraft() {
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "材料对照研究" } });
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.click(screen.getByRole("button", { name: "选择研究材料" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /项目材料笔记/ }));
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    await screen.findByText(/清单版本 1 · 发送与消费回执/);
    await waitFor(() => expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(false));
  }
  it("binds the exact manifest and digest to draft and paid confirmation without sending private note prose", async () => {
    materialServer(); await prepareMaterialDraft();
    expect(confirmations()).toHaveLength(0);
    const manifestInput = JSON.parse(String(calls("/api/agent/sessions/s1/material-manifests", "POST")[0][1]?.body));
    expect(manifestInput.selections).toEqual([{ evidenceId: "n1", pinnedRevision: "3", expectedUse: "private_context", kind: "project_note", selected: true }]);
    const draftInput = JSON.parse(String(calls("/api/agent/sessions/s1/research-drafts", "POST")[0][1]?.body));
    expect(draftInput).toMatchObject({ projectId: "p1", query: "材料对照研究", days: 30, manifestId: "m1", manifestRevision: 1 });
    expect(draftInput).not.toHaveProperty("materialChoices");
    const start = screen.getByRole("button", { name: "开始研究" }); fireEvent.click(start); fireEvent.click(start);
    await screen.findByRole("region", { name: "研究进度" });
    expect(confirmations()).toHaveLength(1);
    expect(JSON.parse(String(confirmations()[0][1]?.body))).toMatchObject({ manifestDigest: "a".repeat(64), confirmationHash: expect.any(String), argumentsDigest: expect.any(String) });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => init?.body).join(" ")).not.toMatch(/secret-private-note-body|secret-highlight|materialChoices/);
    await screen.findByRole("region", { name: "深研材料回执" });
    expect(screen.getByText(/未发送.*当前研究引擎不支持私有材料/)).toBeTruthy();
  });
  it("rebuilds after a source conflict and never automatically confirms the replacement", async () => {
    materialServer(true); await prepareMaterialDraft();
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByText(/材料版本或权限已变化/);
    await screen.findByText(/材料已失效，无法显示当前回执/);
    const replacement = await screen.findByRole("checkbox", { name: /项目材料笔记/ }) as HTMLInputElement;
    expect(replacement.checked).toBe(false); fireEvent.click(replacement);
    await waitFor(() => expect((screen.getByRole("button", { name: "核对材料并生成确认卡" }) as HTMLButtonElement).disabled).toBe(false));
    expect(confirmations()).toHaveLength(1);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    await waitFor(() => expect(calls("/api/agent/sessions/s1/research-drafts", "POST")).toHaveLength(2));
    await flush(); expect(confirmations()).toHaveLength(1);
  });
  it("cancels only the prepared research card and never deletes project evidence", async () => {
    materialServer(); await prepareMaterialDraft();
    fireEvent.click(within(screen.getByRole("region", { name: "深度研究确认" })).getByRole("button", { name: "取消" }));
    await screen.findByRole("region", { name: "研究进度" });
    expect(calls(/\/tool-calls\/[^/]+\/reject$/, "POST")).toHaveLength(1);
    expect(cards[0].status).toBe("rejected"); expect(confirmations()).toHaveLength(0);
    expect(calls(/\/projects\/[^/]+\/evidence\/[^/]+$/, "DELETE")).toHaveLength(0);
    expect(calls(/\/material-manifests\/[^/]+$/, "DELETE")).toHaveLength(0);
  });
});

const turnPosts = () => calls(/\/agent(?:\/sessions\/[^/]+)?\/turns$/, "POST");
const receiptPosts = () => calls(/\/sessions\/[^/]+\/turn-receipt$/, "POST");
const voidPosts = () => calls(/\/turn-receipt\/void$/, "POST");
describe("explicit unadmitted submission void and draft restoration", () => {
  const decision = { status: "not_admitted_final", chargeStatus: "not_charged", amountNusd: "0", safeToRestore: true };
  const label = "作废原提交并恢复草稿", question = "保持原问题快照";
  async function unknown(first: boolean, overrides: Partial<WorkbenchAgentWorkspaceProps> = {}, rendered?: (view: ReturnType<typeof show>) => void) {
    intercept = path => path.endsWith("/turns") ? Promise.reject(new TypeError("lost acknowledgement"))
      : path.endsWith("/turn-receipt") ? json({ detail: { code: "receipt_not_found" } }, 404) : undefined;
    const view = show(first ? "/research?project=p1" : "/research?project=p1&session=s1", overrides); rendered?.(view); await ready();
    fireEvent.change(composer(), { target: { value: question } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    const verify = await screen.findByRole("button", { name: "核实原请求" });
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    fireEvent.click(verify);
    await screen.findByRole("button", { name: label });
    return turnPosts()[0][1]!;
  }
  function locked(original: RequestInit) {
    expect(composer().disabled).toBe(true); expect(composer().value).toBe(question);
    expect(screen.getByText("费用状态：待核实（暂无法确认是否扣费）")).toBeTruthy();
    expect(screen.queryByText(/原提交已作废，未受理且未产生模型预算扣费/)).toBeNull();
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    for (const [, init] of voidPosts()) {
      expect(JSON.parse(String(init?.body))).toEqual({ ...JSON.parse(String(original.body)), studyId: "p1" });
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(new Headers(original.headers).get("Idempotency-Key"));
    }
  }
  it.each([true, false])("restores only after explicit authoritative void and uses a fresh key on the next explicit send: first=%s", async first => {
    const original = await unknown(first);
    expect(composer().disabled).toBe(true);
    intercept = path => path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(composer().value).toBe(question);
    expect(screen.getByText(/原提交已作废，未受理且未产生模型预算扣费/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull();
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    expect(voidPosts()).toHaveLength(1);
    expect(JSON.parse(String(voidPosts()[0][1]?.body))).toEqual({ ...JSON.parse(String(original.body)), studyId: "p1" });
    expect(new Headers(voidPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(new Headers(original.headers).get("Idempotency-Key"));
    fireEvent.change(composer(), { target: { value: "修改后明确发送" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(2));
    expect(new Headers(turnPosts()[1][1]?.headers).get("Idempotency-Key")).not.toBe(new Headers(original.headers).get("Idempotency-Key"));
    expect(JSON.parse(String(turnPosts()[1][1]?.body)).message).toBe("修改后明确发送");
  });
  it.each([true, false])("keeps an eligible unknown submission locked when void is clicked offline: first=%s", async first => {
    const original = await unknown(first);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: label }));
    await screen.findByText(/本次作废未能确认/); locked(original);
    expect(voidPosts()).toHaveLength(0);
    online.mockReturnValue(true);
    intercept = path => path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(voidPosts()).toHaveLength(1); expect(turnPosts()).toHaveLength(1);
  });
  const failures = ["turn_already_admitted", "idempotency_conflict", "state_conflict", "404", "500", "network", "json", "invalid-decision"];
  it.each([true, false].flatMap(first => failures.map(failure => ({ first, failure }))))(
    "never unlocks or claims no charge after a failed void: first=$first failure=$failure", async ({ first, failure }) => {
      const original = await unknown(first);
      intercept = path => path.endsWith("/turn-receipt/void") ? failure === "network" ? Promise.reject(new TypeError("lost"))
        : failure === "json" ? new Response("{broken", { status: 200 })
        : failure === "invalid-decision" ? json({ ...decision, safeToRestore: false })
        : failure === "404" || failure === "500" ? json({ detail: { code: "not_found", message: "UNTRUSTED_SERVER_TEXT" } }, Number(failure))
        : json({ detail: { code: failure, message: "UNTRUSTED_SERVER_TEXT" } }, 409) : undefined;
      fireEvent.click(screen.getByRole("button", { name: label }));
      await waitFor(() => expect((screen.getByRole("button", { name: label }) as HTMLButtonElement).disabled).toBe(false));
      locked(original); expect(voidPosts()).toHaveLength(1);
      expect(document.body.textContent).not.toContain("UNTRUSTED_SERVER_TEXT");
      if (failure === "turn_already_admitted") expect(screen.getByText(/服务端已查到原请求记录，无法按未受理作废/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "核实原请求" })).toBeTruthy();
    });
  it.each([true, false])("prevents double void and concurrent verification: first=%s", async first => {
    await unknown(first);
    const pending = deferred<Response>();
    intercept = path => path.endsWith("/turn-receipt/void") ? pending.promise : undefined;
    const button = screen.getByRole("button", { name: label });
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => expect(voidPosts()).toHaveLength(1));
    expect((screen.getByRole("button", { name: "核实原请求" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => pending.resolve(json(decision)));
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(turnPosts()).toHaveLength(1);
  });
  it.each([true, false].flatMap(first => [true, false].map(remount => ({ first, remount }))))(
    "retains synchronous original-request controls after exhausted resource retries: first=$first remount=$remount", async ({ first, remount }) => {
      const module = await submissionRecovery.load(), composerDraftStore = createComposerDraftStore();
      submissionRecovery.ready = undefined;
      const load = vi.spyOn(submissionRecovery, "import").mockRejectedValue(new TypeError("resource retries exhausted"));
      const persist = vi.spyOn(Storage.prototype, "setItem"), cookie = vi.spyOn(document, "cookie", "set");
      const originalIdb = globalThis.indexedDB, open = vi.fn();
      Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open } });
      try {
        const original = await unknown(first, { composerDraftStore });
        await screen.findByRole("button", { name: "重新加载辅助操作" });
        locked(original);
        fireEvent.click(screen.getByRole("button", { name: label }));
        await waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(1));
        await waitFor(() => expect((screen.getByRole("button", { name: label }) as HTMLButtonElement).disabled).toBe(false));
        expect(voidPosts()).toHaveLength(0); locked(original);
        if (remount) {
          const attempts = load.mock.calls.length;
          cleanup(); await flush();
          show(first ? "/research?project=p1" : "/research?project=p1&session=s1", { composerDraftStore });
          await screen.findByRole("button", { name: "核实原请求" });
          await waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(attempts));
          await screen.findByRole("button", { name: "重新加载辅助操作" });
          locked(original);
        }
        load.mockResolvedValue(module);
        fireEvent.click(screen.getByRole("button", { name: "重新加载辅助操作" }));
        await screen.findByRole("button", { name: "复制反馈信息" });
        fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
        await waitFor(() => expect(calls(/\/turn-receipt$/, "POST").length).toBeGreaterThan(1));
        await screen.findByRole("button", { name: label });
        locked(original);
        intercept = path => path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
        fireEvent.click(screen.getByRole("button", { name: label }));
        await waitFor(() => expect(composer().disabled).toBe(false));
        expect(composer().value).toBe(question); expect(voidPosts()).toHaveLength(1);
        const key = new Headers(original.headers).get("Idempotency-Key")!;
        for (const [, init] of [...calls(/\/turn-receipt$/, "POST"), ...voidPosts()]) expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(key);
        expect(new Headers(voidPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(key);
        expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
        for (const args of [...persist.mock.calls, ...cookie.mock.calls]) {
          expect(JSON.stringify(args)).not.toContain(question); expect(JSON.stringify(args)).not.toContain(key);
        }
        expect(open).not.toHaveBeenCalled();
      } finally {
        cleanup(); submissionRecovery.ready = module;
        Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: originalIdb });
      }
    });
  it.each([true, false])("rechecks the latest write permission after an import and permits the same-key explicit retry: first=%s", async first => {
    const composerDraftStore = createComposerDraftStore();
    let view!: ReturnType<typeof show>;
    const original = await unknown(first, { composerDraftStore }, value => { view = value; });
    const module = await submissionRecovery.load(), pending = deferred<typeof module>();
    submissionRecovery.ready = undefined;
    const load = vi.spyOn(submissionRecovery, "import").mockReturnValue(pending.promise);
    intercept = path => path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const rerender = (available: boolean) => view.rerender(<MemoryRouter initialEntries={[first ? "/research?project=p1" : "/research?project=p1&session=s1"]}><Harness overrides={{ composerDraftStore, available }} /></MemoryRouter>);
    rerender(false);
    expect((screen.getByRole("button", { name: label }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => pending.resolve(module)); await flush();
    expect(voidPosts()).toHaveLength(0); locked(original);
    rerender(true);
    await waitFor(() => expect((screen.getByRole("button", { name: label }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(voidPosts()).toHaveLength(1); expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    expect(composer().value).toBe(question);
    expect(new Headers(voidPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(new Headers(original.headers).get("Idempotency-Key"));
    expect(JSON.parse(String(voidPosts()[0][1]?.body))).toEqual({ ...JSON.parse(String(original.body)), studyId: "p1" });
  });
  it.each([true, false])("retains the original locked operation after unmount during void and permits an explicit retry: first=%s", async first => {
    const composerDraftStore = createComposerDraftStore();
    const original = await unknown(first, { composerDraftStore }), pending = deferred<Response>();
    intercept = path => path.endsWith("/turn-receipt/void") ? pending.promise : undefined;
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(voidPosts()).toHaveLength(1));
    cleanup(); await flush();
    await act(async () => pending.resolve(json(decision)));
    await flush();
    show(first ? "/research?project=p1" : "/research?project=p1&session=s1", { composerDraftStore });
    const retry = await screen.findByRole("button", { name: label });
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    locked(original);
    intercept = path => path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
    fireEvent.click(retry);
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(composer().value).toBe(question); expect(voidPosts()).toHaveLength(2);
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    for (const [, init] of voidPosts()) expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(new Headers(original.headers).get("Idempotency-Key"));
  });
  it("preserves an existing usage_pending guard after restoring the editable question", async () => {
    await unknown(false);
    details.s1.usageBlocked = true;
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await chatReady();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" }));
    await screen.findByRole("button", { name: label });
    await screen.findByText(/上一轮请求的费用仍待核对/);
    intercept = path => path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(composer().value).toBe(question);
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(composer(), { key: "Enter", code: "Enter" });
    fireEvent.submit(composer().closest("form")!); await flush();
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    expect(screen.getByText(/上一轮请求的费用仍待核对/)).toBeTruthy();
  });
  it.each([true, false])("allows explicit idempotent close-out after a voided read-only receipt: first=%s", async first => {
    const original = await unknown(first);
    intercept = path => path.endsWith("/turn-receipt") ? json({ detail: { code: "turn_submission_voided" } }, 409)
      : path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
    await screen.findByText(/服务端已确认原提交标记作废/); locked(original);
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(turnPosts()).toHaveLength(1);
  });
  function DraftNavigation() {
    const navigate = useNavigate();
    return <button onClick={() => navigate("/research?project=p1&draft=new")}>测试切换作废新草稿</button>;
  }
  const destinations = [{ first: false, destination: "session" }, { first: false, destination: "project" },
    { first: true, destination: "session" }, { first: true, destination: "project" }, { first: true, destination: "new-draft" }];
  it.each(destinations.flatMap(context => ["success", "conflict", "network"].map(result => ({ ...context, result }))))(
    "isolates void completion and cleanup from another editor: first=$first destination=$destination result=$result", async ({ first, destination, result }) => {
      intercept = path => path.endsWith("/turns") ? Promise.reject(new TypeError("lost"))
        : path.endsWith("/turn-receipt") ? json({ detail: { code: "receipt_not_found" } }, 404) : undefined;
      render(<MemoryRouter initialEntries={[first ? "/research?project=p1" : "/research?project=p1&session=s1"]}><Harness /><DraftNavigation /></MemoryRouter>); await ready();
      fireEvent.change(composer(), { target: { value: question } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
      fireEvent.click(await screen.findByRole("button", { name: "核实原请求" }));
      const original = turnPosts()[0][1]!, pending = deferred<Response>();
      intercept = path => path.endsWith("/turn-receipt/void") ? pending.promise : undefined;
      fireEvent.click(await screen.findByRole("button", { name: label }));
      await waitFor(() => expect(voidPosts()).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: destination === "session" ? "A 第二对话" : destination === "project" ? "Project B" : "测试切换作废新草稿" }));
      await chatReady(); fireEvent.change(composer(), { target: { value: "B 页面草稿" } });
      const assertOther = () => {
        expect(composer().value).toBe("B 页面草稿"); expect(composer().disabled).toBe(false);
        expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull();
        expect(screen.queryByText(/原提交已作废，未受理且未产生模型预算扣费|本次作废未能确认/)).toBeNull();
        expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
      };
      assertOther();
      if (result === "network") await act(async () => pending.reject(new TypeError("late failure")));
      else await act(async () => pending.resolve(result === "success" ? json(decision) : json({ detail: { code: "idempotency_conflict" } }, 409)));
      await flush(); assertOther();
      intercept = path => path.endsWith("/turn-receipt/void") ? json(decision) : undefined;
      fireEvent.click(screen.getByRole("button", { name: first ? "Project A" : "A 第一对话" }));
      const retry = await screen.findByRole("button", { name: label });
      await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
      expect(composer().value).toBe(question); expect(composer().disabled).toBe(true);
      fireEvent.click(retry); await waitFor(() => expect(composer().disabled).toBe(false));
      expect(voidPosts()).toHaveLength(2); expect(turnPosts()).toHaveLength(1);
      for (const [, init] of voidPosts()) {
        expect(JSON.parse(String(init?.body))).toEqual({ ...JSON.parse(String(original.body)), studyId: "p1" });
        expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(new Headers(original.headers).get("Idempotency-Key"));
      }
    });
});
const confirmations = () => calls(/\/tool-calls\/[^/]+\/confirm$/, "POST");
const composer = () => screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
const currentWorkspace = () => document.querySelector(".wb-agent-workspace") as HTMLElement;
async function flush() { await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); }); }
function Harness({ overrides = {} }: { overrides?: Partial<WorkbenchAgentWorkspaceProps> }) {
  const location = useLocation(), navigate = useNavigate();
  return <><output data-testid="location">{location.pathname + location.search}</output><WorkbenchAgentWorkspace api={api} session={serverSession || login()} available researchSearch={location.search}
    onNavigate={navigate} onArchives={() => navigate("/research/archives")} deletedReports={new Set()} onReportDeleted={vi.fn()} {...overrides} /></>;
}
function show(path = "/research?project=p1&session=s1", overrides: Partial<WorkbenchAgentWorkspaceProps> = {}, strict = false) {
  const content = <MemoryRouter initialEntries={[path]}><Harness overrides={overrides} /></MemoryRouter>;
  return render(strict ? <StrictMode>{content}</StrictMode> : content);
}
async function ready() {
  await screen.findByRole("button", { name: "A 第一对话" });
  await chatReady();
}
async function chatReady() {
  await waitFor(() => expect(composer().disabled).toBe(false));
  await flush();
}
describe("offline admission and receipt clarity", () => {
  const contexts = ["/research?project=p1", "/research?project=p1&session=s1"];
  it.each(contexts.flatMap(path => [false, true].map(skill => ({ path, skill }))))(
    "blocks a new offline operation with an editable draft and no SDK/fetch: $path skill=$skill", async ({ path, skill }) => {
      const composerDraftStore = createComposerDraftStore(), view = show(path, { composerDraftStore }); await ready();
      if (skill) {
        searchMention("检索笔记"); fireEvent.click(await screen.findByRole("option", { name: "@检索笔记" }));
      }
      fireEvent.change(composer(), { target: { value: "离线前保留的问题" } });
      const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      const first = vi.spyOn(WorkbenchAgentApi.prototype, "startConversation"), followup = vi.spyOn(WorkbenchAgentApi.prototype, "createTurn");
      await flush(); fetcher.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
      expect(fetcher).not.toHaveBeenCalled(); expect(first).not.toHaveBeenCalled(); expect(followup).not.toHaveBeenCalled();
      expect(composer().value).toBe("离线前保留的问题"); expect(composer().disabled).toBe(false);
      expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
      const card = screen.getByRole("alert");
      expect(card.getAttribute("data-category")).toBe("not_sent");
      expect(within(card).getByText("费用状态：未扣费（请求未提交）")).toBeTruthy();
      expect(card.textContent).toContain("本次请求未提交，未产生模型预算扣费");
      expect(within(card).queryByText("@自动检索")).toBeNull();
      if (skill) expect(within(card).getByText("@检索笔记")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "核实原请求" })).toBeNull();
      fireEvent.change(composer(), { target: { value: "恢复后由用户编辑的问题" } });
      view.unmount(); await flush();
      const saved = composerDraftStore.read(composerDraftStore.epoch())!;
      expect(saved.pendingTurns.size).toBe(0);
      expect(saved.parkedDrafts.every(item => item.composer.pendingStart === undefined)).toBe(true);
      online.mockReturnValue(true); await flush();
      expect(fetcher).not.toHaveBeenCalled();
      show(path, { composerDraftStore }); await ready();
      expect(composer().value).toBe("恢复后由用户编辑的问题");
      expect(first).not.toHaveBeenCalled(); expect(followup).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() => expect(turnPosts()).toHaveLength(1)); await flush();
      expect(JSON.parse(String(turnPosts()[0][1]?.body)).message).toBe("恢复后由用户编辑的问题");
      expect(screen.queryByText("费用状态：未扣费（请求未提交）")).toBeNull();
      expect(first.mock.calls.length + followup.mock.calls.length).toBe(1);
    });
  const results = [
    { status: 404, code: "receipt_not_found", conclusion: "暂未在服务端查到该请求记录；因可能存在延迟到达，暂不能排除已受理风险，原问题已保留，请稍后再次核实。" },
    { status: 409, code: "idempotency_conflict", conclusion: "原提交标记与服务端记录或请求范围不一致，已保持锁定以防重复执行，请勿重复发送。" },
    { status: 409, code: "state_conflict", conclusion: "原请求尚未完成启动或状态暂不可恢复，核实不会触发重新执行，请稍后再查。" },
    { status: 404, code: "not_found", conclusion: "本次核实失败，尚未确认原请求状态，原问题已保留，请稍后再次核实。" },
    { status: 500, code: "internal_error", conclusion: "本次核实失败，尚未确认原请求状态，原问题已保留，请稍后再次核实。" },
    { status: 0, code: "network_error", conclusion: "本次核实失败，尚未确认原请求状态，原问题已保留，请稍后再次核实。" },
  ];
  it.each(contexts.flatMap(path => results.map(result => ({ path, ...result }))))(
    "renders the safe lookup conclusion while retaining the exact operation: $path $code", async ({ path, status, code, conclusion }) => {
      const pending = deferred<Response>();
      intercept = route => route.endsWith("/turns") ? Promise.reject(new TypeError("network"))
        : route.endsWith("/turn-receipt") ? pending.promise : undefined;
      show(path); await ready();
      fireEvent.change(composer(), { target: { value: "原始待核问题" } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      const verify = await screen.findByRole("button", { name: "核实原请求" });
      expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
      expect(screen.queryByText("@自动检索")).toBeNull();
      const original = turnPosts()[0][1]!, key = new Headers(original.headers).get("Idempotency-Key");
      const checks = () => calls(/\/turn-receipt$/, "POST");
      const first = !path.includes("session=");
      if (first) {
        expect(screen.getByRole("alert").textContent).not.toContain("请先刷新");
        expect(screen.queryByRole("button", { name: "刷新状态" })).toBeNull();
      } else expect(screen.getByRole("button", { name: "刷新状态" })).toBeTruthy();
      fireEvent.click(verify); fireEvent.click(verify);
      await waitFor(() => expect(checks()).toHaveLength(1));
      expect((verify as HTMLButtonElement).disabled).toBe(true);
      expect(verify.getAttribute("aria-busy")).toBe("true");
      if (status) await act(async () => pending.resolve(json({ detail: { code, message: "PRIVATE_LOOKUP_DETAIL" } }, status)));
      else await act(async () => pending.reject(new TypeError("PRIVATE_LOOKUP_DETAIL")));
      await waitFor(() => expect(screen.getByText(conclusion)).toBeTruthy());
      expect(screen.getByText("费用状态：待核实（暂无法确认是否扣费）")).toBeTruthy();
      expect(screen.queryByText("费用状态：未扣费（请求未提交）")).toBeNull();
      expect(document.body.textContent).not.toContain("PRIVATE_LOOKUP_DETAIL");
      expect(composer().disabled).toBe(true); expect(composer().value).toBe("原始待核问题");
      expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "核实原请求" }) as HTMLButtonElement).disabled).toBe(false);
      expect(screen.queryByRole("button", { name: /解除锁定|重新发送|明确重试/ })).toBeNull();
      if (first) expect(screen.getByRole("alert").textContent).not.toContain("请先刷新");
      intercept = route => route.endsWith("/turn-receipt") ? json({ detail: { code: "receipt_not_found" } }, 404) : undefined;
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      fireEvent.click(screen.getByRole("button", { name: "核实原请求" })); await flush();
      expect(turnPosts()).toHaveLength(1); expect(checks()).toHaveLength(2); expect(channels).toHaveLength(0);
      for (const [, init] of checks()) {
        expect(init?.body).toBe(original.body);
        expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(key);
      }
      expect(composer().disabled).toBe(true);
    });
  it.each(contexts)("never relabels an in-flight failure as unsent after going offline: %s", async path => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    intercept = route => {
      if (route.endsWith("/turns")) { online.mockReturnValue(false); return Promise.reject(new TypeError("ERR_INTERNET_DISCONNECTED")); }
      if (route.endsWith("/turn-receipt")) return json({ detail: { code: "receipt_not_found" } }, 404);
    };
    show(path); await ready(); fireEvent.change(composer(), { target: { value: "发送在途断网" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    const verify = await screen.findByRole("button", { name: "核实原请求" });
    const original = turnPosts()[0][1]!;
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.keyDown(composer(), { key: "Enter", code: "Enter" });
    fireEvent.submit(composer().closest("form")!); await flush();
    expect(turnPosts()).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
    expect(screen.queryByText("费用状态：未扣费（请求未提交）")).toBeNull();
    fireEvent.click(verify); await flush();
    expect(screen.getByText(results[3].conclusion)).toBeTruthy();
    expect(calls(/\/turn-receipt$/, "POST")).toHaveLength(0);
    expect(composer().disabled).toBe(true);
    expect(screen.getByText("费用状态：待核实（暂无法确认是否扣费）")).toBeTruthy();
    expect(screen.queryByText("费用状态：未扣费（请求未提交）")).toBeNull();
    online.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" })); await flush();
    const lookup = calls(/\/turn-receipt$/, "POST")[0][1]!;
    expect(lookup.body).toBe(original.body);
    expect(new Headers(lookup.headers).get("Idempotency-Key")).toBe(new Headers(original.headers).get("Idempotency-Key"));
    expect(turnPosts()).toHaveLength(1); expect(composer().disabled).toBe(true);
  });
  it.each(contexts)("allows another explicit verification after unmounting an in-flight lookup: %s", async path => {
    const composerDraftStore = createComposerDraftStore(), pending = deferred<Response>();
    intercept = route => route.endsWith("/turns") ? Promise.reject(new TypeError("network"))
      : route.endsWith("/turn-receipt") ? pending.promise : undefined;
    const view = show(path, { composerDraftStore }); await ready();
    fireEvent.change(composer(), { target: { value: "切页时保留原提交" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.click(await screen.findByRole("button", { name: "核实原请求" }));
    await waitFor(() => expect(calls(/\/turn-receipt$/, "POST")).toHaveLength(1));
    view.unmount(); await flush();
    intercept = route => route.endsWith("/turn-receipt") ? json({ detail: { code: "receipt_not_found" } }, 404) : undefined;
    show(path, { composerDraftStore });
    const verify = await screen.findByRole("button", { name: "核实原请求" });
    await waitFor(() => expect((verify as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(verify); await screen.findByText(results[0].conclusion);
    expect(calls(/\/turn-receipt$/, "POST")).toHaveLength(2); expect(turnPosts()).toHaveLength(1);
    expect(composer().disabled).toBe(true); expect(composer().value).toBe("切页时保留原提交");
  });
});
describe("receipt verification context isolation (PR526 Fix1)", () => {
  function DraftNavigation() {
    const navigate = useNavigate();
    return <button onClick={() => navigate("/research?project=p1&draft=new")}>测试切换新草稿</button>;
  }
  const destinations = [
    { first: false, destination: "session" },
    { first: true, destination: "session" },
    { first: true, destination: "project" },
    { first: true, destination: "new-draft" },
  ];
  it.each(destinations.flatMap(context => ["missing", "network", "running"].map(result => ({ ...context, result }))))(
    "keeps a pending receipt local to its original editor: first=$first destination=$destination result=$result", async ({ first, destination, result }) => {
      intercept = path => path.endsWith("/turns") ? Promise.reject(new TypeError("original response lost")) : undefined;
      render(<MemoryRouter initialEntries={[first ? "/research?project=p1" : "/research?project=p1&session=s1"]}><Harness /><DraftNavigation /></MemoryRouter>); await ready();
      const question = "原编辑器的待核问题", draft = "新编辑器的可发送草稿";
      fireEvent.change(composer(), { target: { value: question } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      const verify = await screen.findByRole("button", { name: "核实原请求" });
      const original = turnPosts()[0][1]!, key = new Headers(original.headers).get("Idempotency-Key");
      const pending = deferred<Response>(), failureKey = first ? "turn:new" : "turn:s1";
      const checks = () => calls(/\/turn-receipt$/, "POST");
      intercept = path => path.endsWith("/turn-receipt") ? pending.promise : undefined;
      fireEvent.click(verify);
      await waitFor(() => expect(checks()).toHaveLength(1));
      expect((verify as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: destination === "session" ? "A 第二对话" : destination === "project" ? "Project B" : "测试切换新草稿" }));
      await chatReady();
      expect(screen.getByTestId("location").textContent).toContain(destination === "session" ? "session=s2" : destination === "project" ? "project=p2" : "draft=new");
      fireEvent.change(composer(), { target: { value: draft } });
      const assertCurrentEditor = () => {
        expect(document.querySelector(`[data-failure-key="${failureKey}"]`)).toBeNull();
        expect(screen.queryByRole("button", { name: "核实原请求" })).toBeNull();
        expect(composer().value).toBe(draft); expect(composer().disabled).toBe(false);
        expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
        expect(within(screen.getByLabelText("对话记录")).queryByText(question)).toBeNull();
        expect(channels).toHaveLength(0); expect(turnPosts()).toHaveLength(1);
      };
      // Check before settling the old fetch: cancellation itself must not publish
      // the old editor's failure into the newly selected context.
      assertCurrentEditor();
      if (result === "network") await act(async () => pending.reject(new TypeError("late network failure")));
      else await act(async () => pending.resolve(result === "missing"
        ? json({ detail: { code: "receipt_not_found" } }, 404)
        : json(first ? { session: details.s1, turn: recoveryTurn() } : recoveryTurn())));
      await flush(); assertCurrentEditor();
      expect(details.s2.messages).toHaveLength(0);
      intercept = path => path.endsWith("/turn-receipt") ? json({ detail: { code: "receipt_not_found" } }, 404) : undefined;
      fireEvent.click(screen.getByRole("button", { name: first ? "Project A" : "A 第一对话" }));
      const retry = await screen.findByRole("button", { name: "核实原请求" });
      await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
      expect(composer().value).toBe(question); expect(composer().disabled).toBe(true);
      expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(retry);
      await screen.findByText(/暂未在服务端查到该请求记录/);
      expect(checks()).toHaveLength(2); expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
      for (const [, init] of checks()) {
        expect(init?.body).toBe(original.body);
        expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(key);
      }
      expect(composer().disabled).toBe(true);
    });
});
function openSources() { if (!screen.queryByRole("dialog", { name: "使用范围" })) fireEvent.click(screen.getByRole("button", { name: "使用范围" })); }
function sourceSwitch(name: string) { openSources(); return screen.getByRole("switch", { name }); }
function allSourceSwitches() { openSources(); return screen.getAllByRole("switch"); }
async function openReportHistory() {
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const panel = await screen.findByRole("tabpanel", { name: "项目资料" });
  const history = await within(panel).findByText("历史报告与归档");
  if (!history.closest("details")?.open) fireEvent.click(history);
}
function openReportPane() { const button = screen.queryByRole("button", { name: "打开报告栏" }); if (button) fireEvent.click(button); }
async function send(text = "私密用户消息") {
  await chatReady(); fireEvent.change(composer(), { target: { value: text } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(channels.length).toBeGreaterThan(0)); await flush(); return channels[channels.length - 1];
}
async function emit(channel: SSEChannel, event: AgentSSEEventType, payload: unknown, seq?: number) { await act(async () => { channel.emit(event, payload, seq); }); await flush(); }
function reportRenderer(props: WorkbenchAgentReportSlotProps) {
  reportSlot = props;
  return <div className="wb-report-panel"><div className="wb-report-panel-body" tabIndex={0}>Reader fixture{props.jobs.map(job => <button key={job.id} onClick={() => props.onSelect?.(job.id)}>报告 #{job.number} · {job.query}</button>)}</div></div>;
}
function SessionControls() {
  sessionState = useWorkbenchSession(); const navigate = useNavigate();
  return <><button onClick={() => navigate("/research/archives")}>测试归档</button><button onClick={() => navigate("/research?project=p1&session=s1")}>测试返回</button></>;
}
function showResearch(path = "/research") { return render(<MemoryRouter initialEntries={[path]}><WorkbenchSessionProvider><SessionControls /><ResearchWorkbench /></WorkbenchSessionProvider></MemoryRouter>); }

function AssistantSelection() {
  const selection = useAgentSelection();
  return <button onClick={() => selection?.openSelection({ id: "public-draft", kind: "public_selection", label: "日报选文",
    dailyReportId: `daily:2026-12-12@${"a".repeat(64)}`, anchor: "pub-sel:v1?ptr=%2Fintro%2F0&s=0&e=2" }, "日报片段")}>测试选文</button>;
}
async function showAssistant() {
  render(<MemoryRouter initialEntries={["/reports/2026-12-12"]}><WorkbenchSessionProvider><SessionControls />
    <WorkbenchSelectionAssistant><AssistantSelection /></WorkbenchSelectionAssistant></WorkbenchSessionProvider></MemoryRouter>);
  await waitFor(() => expect(sessionState?.checking).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "测试选文" }));
  await screen.findByRole("dialog", { name: "小马 AI 检索" }); await flush();
}

describe("floating assistant session revalidation and IME draft isolation", () => {
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
  it("opens only the selected conversation and hands off its new session to the full workspace", async () => {
    await showAssistant();
    const dialog = screen.getByRole("dialog", { name: "小马 AI 检索" });
    await within(dialog).findByRole("button", { name: "移除引用：日报选文" });
    expect(within(dialog).queryByRole("complementary", { hidden: true })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "新建对话" })).toBeNull();
    const link = within(dialog).getByRole("link", { name: "打开研究助手" });
    expect(within(dialog).getByText("日报片段")).toBeTruthy();
    const channel = await send("解释一下这段话");
    expect(link.getAttribute("href")).toBe("/research?session=new1");
    expect(String(turnPosts()[0][1]?.body)).not.toContain("日报片段");
    const quote = await within(dialog).findByRole("link", { name: /日报片段/ });
    expect(quote.closest("article")?.textContent).toContain("解释一下这段话");
    expect(quote.getAttribute("target")).toBe("_blank");
    expect(new URL(quote.getAttribute("href")!, "https://fixture.invalid").searchParams.get("selection")).toBe("pub-sel:v1?ptr=%2Fintro%2F0&s=0&e=2");
    await emit(channel, "error", { code: "provider_unavailable", message: "unavailable", retryable: true });
    await emit(channel, "turn.completed", { status: "failed", settlementState: "pending" });
    const receipt = await within(dialog).findByRole("region", { name: "请求状态" });
    expect(within(receipt).queryByRole("button", { name: "重试" })).toBeNull();
    fireEvent.click(within(receipt).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(calls("/api/agent/turns/t1", "GET").length).toBeGreaterThan(0));
    await flush();
    expect(turnPosts()).toHaveLength(1);
    expect(calls("/api/agent/workspace")).toHaveLength(0);
    fireEvent.click(link);
    expect(screen.queryByRole("dialog", { name: "小马 AI 检索" })).toBeNull();
  });

  it.each(["assistant", "workspace"])("keeps focus and the mention menu, dispatching one send after confirmation in %s", async host => {
    if (host === "assistant") await showAssistant();
    else { showResearch("/research?project=p1&session=s1"); await ready(); }
    const input = composer();
    input.focus();
    fireEvent.change(input, { target: { value: "请你 @" } });
    const menu = screen.getByRole("listbox");
    const pending = deferred<Response>();
    intercept = path => path === "/api/session" ? pending.promise : undefined;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    expect(sessionState?.routineRevalidating).toBe(true);
    expect(screen.getByRole("listbox")).toBe(menu);
    expect(document.activeElement).toBe(input);
    for (const name of ["使用范围", "发送", "上传文献"]) expect(button(name).disabled).toBe(false);
    fireEvent.change(input, { target: { value: "请你分析" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await flush();
    expect(turnPosts()).toHaveLength(0);
    await act(async () => pending.resolve(json(serverSession)));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
  });

  it("prefills a floating selection prompt and leaves the quote removable until sending", async () => {
    await showAssistant();
    const dialog = screen.getByRole("dialog", { name: "小马 AI 检索" });
    const example = await within(dialog).findByRole("button", { name: "举个例子" });
    fireEvent.click(example);
    expect(composer().value).toContain("具体的推理场景");
    expect(document.activeElement).toBe(composer());
    expect(within(dialog).queryByRole("group", { name: "选文快捷提问" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "移除引用：日报选文" }));
    expect(within(dialog).queryByText("日报片段")).toBeNull();
    expect(composer().value).toContain("具体的推理场景");
    expect(turnPosts()).toHaveLength(0);
  });

  it.each([[401, "session_expired"], [403, "member_disabled"]] as const)("clears draft, selection and API credentials on revalidation %s", async (status, code) => {
    await showAssistant(); fireEvent.change(composer(), { target: { value: "敏感未发送草稿" } });
    intercept = path => path === "/api/session" ? json({ detail: { code } }, status) : undefined;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
    expect(document.body.textContent).not.toContain("敏感未发送草稿"); expect(document.body.textContent).not.toContain("日报片段");
    expect(sessionState?.session).toBeUndefined(); expect(sessionState?.api.getCsrfToken()).toBe("");
    expect(turnPosts()).toHaveLength(0);
  });

  it("does not expose an editor to an anonymous member", async () => {
    serverSession = undefined; await showAssistant();
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
    expect(screen.getByRole("link", { name: "登录并返回此处" }).getAttribute("href")).toContain("/login?next=");
  });

  it("keeps a viewer's textarea and actions disabled during checks", async () => {
    serverSession = login("viewer", 2, "viewer"); await showAssistant();
    expect(composer().disabled).toBe(true); expect(composer().value).toBe("");
    const pending = deferred<Response>(); intercept = path => path === "/api/session" ? pending.promise : undefined;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    expect(composer().disabled).toBe(true); expect(button("发送").disabled).toBe(true);
    await act(async () => pending.resolve(json(serverSession)));
  });

  it.each(["account", "authz"])("discards the draft and selection on %s change after a silent check", async kind => {
    await showAssistant(); fireEvent.change(composer(), { target: { value: "原账号敏感草稿" } });
    serverSession = kind === "account" ? login("other") : login("owner-a", 3);
    const pending = deferred<Response>();
    intercept = path => path === "/api/session" ? pending.promise : undefined;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    fireEvent.click(button("发送"));
    await act(async () => pending.resolve(json(serverSession))); await flush();
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0);
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
    fireEvent.click(button("打开小马 AI")); await flush();
    expect(composer().value).toBe(""); expect(document.body.textContent).not.toContain("日报片段");
  });
});

describe("routine session revalidation stream queue", () => {
  const first = "复核前第一段", parts = [first, "核准后第二段", "核准后第三段", "核准后第四段"];
  function observe() {
    const snapshots: AgentWorkspaceState["activeTurn"][] = [], reduce = agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => {
      const next = reduce(state, action); snapshots.push(next.activeTurn); return next;
    });
    return snapshots;
  }
  function callbacks() {
    const captured: Omit<AgentStreamOptions, "turnId">[] = [], original = WorkbenchAgentStreamClient.prototype.streamTurn;
    vi.spyOn(WorkbenchAgentStreamClient.prototype, "streamTurn").mockImplementation(function (this: WorkbenchAgentStreamClient, id, options = {}) {
      captured.push(options); return original.call(this, id, options);
    });
    return captured;
  }
  async function late(options: Omit<AgentStreamOptions, "turnId">, turnId: string) {
    await act(async () => options.onEvent?.({ id: `${turnId}:1000`, turnId, seq: 1000, v: 1, at: stamp,
      event: "message.delta", payload: { messageId: "queued-answer", text: parts[2], paragraphIndex: 2 } }));
    await flush();
  }
  async function start(host = "assistant") {
    if (host === "assistant") await showAssistant();
    else { showResearch("/research?project=p1&session=s1"); await ready(); }
    fireEvent.change(composer(), { target: { value: "解释这段选文" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(channels).toHaveLength(1));
    const channel = channels[0];
    await emit(channel, "message.delta", { messageId: "queued-answer", text: first, paragraphIndex: 0 });
    expect(screen.getByText(first)).toBeTruthy(); return channel;
  }
  async function hold() {
    const pending = deferred<Response>(); intercept = path => path === "/api/session" ? pending.promise : undefined;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    expect(sessionState?.validating).toBe(true); expect(sessionState?.routineRevalidating).toBe(true);
    return pending;
  }
  const delta = (channel: SSEChannel, index: number, seq?: number) => emit(channel, "message.delta", {
    messageId: "queued-answer", text: "\n\n" + parts[index], paragraphIndex: index,
  }, seq);

  it.each(["assistant", "workspace"])("keeps approved text visible and replays all queued frames once in %s", async host => {
    const snapshots = observe(), channel = await start(host), visibility: boolean[] = [];
    const observer = new MutationObserver(() => visibility.push(document.body.textContent!.includes(first)));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    try {
      const pending = await hold();
      for (const index of [1, 2, 3]) {
        await delta(channel, index);
        expect(screen.getByText(first)).toBeTruthy(); expect(screen.queryByText(parts[index])).toBeNull();
      }
      await emit(channel, "citation.attached", { citationId: "queued-citation", title: "排队引用", url: "https://example.org/queued", paragraphIndex: 3 });
      await emit(channel, "usage.recorded", { usageId: "queued-usage", inputTokens: 3, outputTokens: 4, costNusd: 5 });
      await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
      expect(screen.queryByTitle("排队引用")).toBeNull();
      expect(snapshots.at(-1)).toMatchObject({ lastSeq: 1, lastAppliedSeq: 1, lastEventId: `${channel.turnId}:1` });
      await act(async () => pending.resolve(json(serverSession))); await flush();
      for (const part of parts) expect(screen.getAllByText(part)).toHaveLength(1);
      expect(screen.getByTitle("排队引用").getAttribute("href")).toBe("https://example.org/queued");
      expect(snapshots.some(turn => turn?.lastAppliedSeq === 7 && turn.terminalStatus === "completed"
        && turn.usageRecords.length === 1 && turn.paragraphs?.length === 4)).toBe(true);
      expect(visibility.length).toBeGreaterThan(0); expect(visibility.every(Boolean)).toBe(true);
      expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(1);
    } finally { observer.disconnect(); }
  });

  it.each(["assistant", "workspace"])("stops locally and sends exactly one cancellation after confirmation in %s", async host => {
    const captured = callbacks(), channel = await start(host), pending = await hold();
    await delta(channel, 1);
    fireEvent.click(screen.getByRole("button", { name: "停止生成" })); await flush();
    expect(channel.cancel).toHaveBeenCalledTimes(1);
    expect(calls(`/api/agent/turns/${channel.turnId}/cancel`, "POST")).toHaveLength(0);
    await act(async () => pending.resolve(json(serverSession)));
    expect(screen.queryByText(parts[1])).toBeNull();
    await waitFor(() => expect(calls(`/api/agent/turns/${channel.turnId}/cancel`, "POST")).toHaveLength(1)); await flush();
    expect(channel.cancel).toHaveBeenCalledTimes(1); expect(turns[channel.turnId].state).toBe("cancelled");
    expect(screen.getByRole("heading", { name: "已取消" })).toBeTruthy();
    await late(captured[0], channel.turnId);
    expect(screen.queryByText(parts[2])).toBeNull();
    expect(calls(`/api/agent/turns/${channel.turnId}/cancel`, "POST")).toHaveLength(1);
    expect(channels).toHaveLength(1); expect(turnPosts()).toHaveLength(1);
  });

  it("handles consecutive checks, a check without frames and duplicate sequences without losing its cursor", async () => {
    const snapshots = observe(), channel = await start();
    let pending = await hold(); await act(async () => pending.resolve(json(serverSession))); await flush();
    expect(screen.getByText(first)).toBeTruthy();
    for (const index of [1, 2, 3]) {
      pending = await hold(); await delta(channel, index); await delta(channel, index, channel.seq);
      expect(screen.queryByText(parts[index])).toBeNull(); expect(screen.getByText(first)).toBeTruthy();
      await act(async () => pending.resolve(json(serverSession))); await flush();
      for (const part of parts.slice(0, index + 1)) expect(screen.getAllByText(part)).toHaveLength(1);
      expect(snapshots.at(-1)?.lastAppliedSeq).toBe(index + 1);
    }
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    expect(turnPosts()).toHaveLength(1);
  });

  it("runs buffered side effects only after approval and appends arrivals behind the draining queue", async () => {
    const captured = callbacks(), snapshots = observe(), channel = await start("workspace"), pending = await hold();
    const card = researchCard({ callId: "queued-tool", turnId: channel.turnId }); cards.push(card);
    await delta(channel, 1);
    await emit(channel, "tool.called", { callId: card.callId, tool: "research_query", status: "pending_confirmation" });
    await emit(channel, "memory.updated", { memoryId: "queued-memory", operation: "retracted", version: 2 });
    expect(calls("/api/agent/tool-calls/queued-tool")).toHaveLength(0);
    const reduce = vi.mocked(workspaceState.agentWorkspaceReducer).getMockImplementation()!;
    let injected = false;
    vi.mocked(workspaceState.agentWorkspaceReducer).mockImplementation((state, action) => {
      const next = reduce(state, action);
      if (!injected && action.type === "SSE_EVENT" && action.event.seq === 2) {
        injected = true;
        captured[0].onEvent?.({ id: `${channel.turnId}:5`, turnId: channel.turnId, seq: 5, v: 1, at: stamp,
          event: "message.delta", payload: { messageId: "queued-answer", text: "\n\n" + parts[2], paragraphIndex: 2 } });
      }
      return next;
    });
    await act(async () => pending.resolve(json(serverSession))); await flush();
    expect(injected).toBe(true); expect(snapshots.at(-1)?.lastAppliedSeq).toBe(5);
    for (const part of parts.slice(0, 3)) expect(screen.getAllByText(part)).toHaveLength(1);
    expect(calls("/api/agent/tool-calls/queued-tool")).toHaveLength(1);
    // A retracted memory cannot be revived by a later proposal from this stream.
    await emit(channel, "memory.proposed", { proposalId: "queued-memory", body: "不得恢复的记忆" }, 6);
    expect(document.body.textContent).not.toContain("不得恢复的记忆"); expect(turnPosts()).toHaveLength(1);
  });

  it.each(["network", "server", "401", "403", "authz", "account", "expired", "logout", "authz_stale", "source_revoked"])("discards unapproved and late frames on %s", async reason => {
    const captured = callbacks(), snapshots = observe(), channel = await start(), pending = await hold(), oldLogin = serverSession!;
    await delta(channel, 1); expect(screen.queryByText(parts[1])).toBeNull();
    if (["authz_stale", "source_revoked"].includes(reason)) await emit(channel, "error", { code: reason, message: "撤权", retryable: false });
    else if (reason === "logout") await act(async () => { await sessionState!.logout(false); });
    else if (reason === "network") { await act(async () => pending.reject(new TypeError("Failed to fetch"))); await flush(); }
    else {
      const response = reason === "server" ? json({}, 503) : reason === "401" || reason === "403"
        ? json({ detail: { code: reason === "401" ? "session_expired" : "member_disabled" } }, Number(reason))
        : json(reason === "account" ? login("other") : reason === "authz" ? login("owner-a", 3) : { ...oldLogin, expires_at: stamp });
      await act(async () => pending.resolve(response)); await flush();
    }
    expect(document.body.textContent).not.toContain(first); expect(document.body.textContent).not.toContain(parts[1]);
    const before = snapshots.length;
    await late(captured[0], channel.turnId);
    await act(async () => pending.resolve(json(oldLogin))); await flush();
    expect(document.body.textContent).not.toContain(first); expect(document.body.textContent).not.toContain(parts[2]);
    expect(snapshots.slice(before).every(turn => !turn || !turn.streamingBody.includes(parts[2]))).toBe(true);
    expect(turnPosts()).toHaveLength(1);
  });

  it("hides approved text on a failed quiet check without inventing a received cursor", async () => {
    const snapshots = observe(); await start(); const pending = await hold();
    await act(async () => pending.reject(new TypeError("Failed to fetch"))); await flush();
    expect(document.body.textContent).not.toContain(first);
    expect(snapshots.at(-1)).toMatchObject({ lastSeq: 1, lastAppliedSeq: 1, bodyIncomplete: true, streamingBody: "" });
    expect(turnPosts()).toHaveLength(1);
  });

  it.each(["gap", "overflow", "resumeUnavailable"])("uses read-only reconciliation for %s and never resends a turn", async reason => {
    const snapshots = observe(), channel = await start(), pending = await hold();
    const detail = deferred<Response>(), sessionId = turns[channel.turnId].sessionId;
    intercept = path => path === "/api/session" ? pending.promise : path === `/api/agent/sessions/${sessionId}` ? detail.promise : undefined;
    if (reason === "overflow") {
      await act(async () => { for (let i = 0; i <= MAX_REVALIDATION_EVENTS; i++) channel.emit("message.delta", { messageId: "queued-answer", text: "排队内容" }); });
      await flush(); expect(document.body.textContent).not.toContain(first);
    } else if (reason === "gap") await delta(channel, 1, 3);
    else await emit(channel, "error", { code: "stream_resume_unavailable", message: "无法回放", retryable: false });
    expect(document.body.textContent).not.toContain(first); expect(screen.queryByText(parts[1])).toBeNull();
    await act(async () => pending.resolve(json(serverSession))); await flush();
    expect(document.body.textContent).not.toContain(first); expect(document.body.textContent).not.toContain(parts[1]);
    expect(snapshots.some(turn => turn?.bodyIncomplete)).toBe(true);
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(1);
    await act(async () => detail.resolve(json(details[sessionId]))); await flush();
  });

  it.each(["session", "project", "unmount"])("drops the old queue and refuses callbacks after %s change", async reason => {
    const captured = callbacks(); await start("workspace"); const channel = channels[0], pending = await hold(); await delta(channel, 1);
    if (reason === "unmount") cleanup();
    else act(() => { sessionState!.openResearch(reason === "session" ? "/research?project=p1&session=s2" : "/research?project=p2&session=s3"); });
    await flush(); expect(channel.cancel).toHaveBeenCalled();
    await act(async () => pending.resolve(json(serverSession))); await flush();
    await late(captured[0], channel.turnId);
    expect(document.body.textContent).not.toContain(first); expect(document.body.textContent).not.toContain(parts[1]);
    expect(document.body.textContent).not.toContain(parts[2]);
    expect(turnPosts()).toHaveLength(1);
  });

  it.each(["unconfirmed", "superseded", "login"])("never releases queued content with a %s validation snapshot", async reason => {
    const captured = callbacks();
    const snapshot = { loginGeneration: 1, checkGeneration: 1, confirmedGeneration: 1 };
    const tree = (available: boolean, routineRevalidating: boolean, sessionValidation = snapshot) => <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}>
      <Harness overrides={{ available, routineRevalidating, sessionValidation }} /></MemoryRouter>;
    const view = render(tree(true, false)), channel = await send();
    await emit(channel, "message.delta", { messageId: "queued-answer", text: first, paragraphIndex: 0 });
    view.rerender(tree(false, true, { ...snapshot, checkGeneration: 2 })); await delta(channel, 1);
    expect(screen.getByText(first)).toBeTruthy(); expect(screen.queryByText(parts[1])).toBeNull();
    view.rerender(tree(true, false, reason === "unconfirmed" ? { ...snapshot, checkGeneration: 2 }
      : reason === "superseded" ? { ...snapshot, checkGeneration: 3, confirmedGeneration: 3 }
        : { loginGeneration: 2, checkGeneration: 2, confirmedGeneration: 2 }));
    await flush(); await late(captured[0], channel.turnId);
    expect(document.body.textContent).not.toContain(first); expect(document.body.textContent).not.toContain(parts[1]);
    expect(document.body.textContent).not.toContain(parts[2]); expect(channel.cancel).toHaveBeenCalled(); expect(turnPosts()).toHaveLength(1);
  });
});

describe("issue 273 cross-route drafts", () => {
  function RouteHarness() {
    const location = useLocation(), navigate = useNavigate();
    sessionState = useWorkbenchSession();
    return <><button onClick={() => navigate("/topics/aclgraph")}>测试打开专题</button>
      <button onClick={() => navigate(-1)}>测试后退</button>
      <button onClick={() => navigate("/research")}>测试工作台首页</button>
      <output data-testid="route">{location.pathname + location.search}</output>
      {location.pathname === "/research" && <ResearchWorkbench />}</>;
  }
  function SearchRouteHarness() {
    const location = useLocation(), navigate = useNavigate(), [open, setOpen] = useState(false);
    return <><button onClick={() => setOpen(true)}>顶部全局搜索</button>
      <button onClick={() => navigate(-1)}>测试后退</button>
      <output data-testid="route">{location.pathname + location.search}</output>
      {location.pathname === "/research" && <ResearchWorkbench />}
      <CommandSearchModal open={open} onClose={() => setOpen(false)} days={[]} />
    </>;
  }
  it("keeps text, skill, report reference and skipped file through HashRouter and global search", async () => {
    const previousURL = window.location.href;
    const oldScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    localFileFixtures = [{ fileId: "f1", filename: "无敏感延迟样例.txt", format: "txt", byteLength: 70,
      state: "processing", phase: "queued", parseVersion: null, error: null,
      bindings: [{ bindingId: "b1", scope: "session", sessionId: "s1" }],
      coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] }, createdAt: 0, updatedAt: 0 }];
    window.history.replaceState(null, "", "#/research?project=p1&session=s1");
    try {
      render(<StrictMode><HashRouter><WorkbenchSessionProvider><SearchRouteHarness /></WorkbenchSessionProvider></HashRouter></StrictMode>);
      await ready();
      // The main workbench's compact action menu only shows primary skills.
      // Search by keyword to select a secondary skill and a report reference.
      searchMention("检索笔记");
      fireEvent.click(await screen.findByRole("option", { name: "@检索笔记" }));
      searchMention("报告：");
      const options = await screen.findAllByRole("option", { name: /^@报告：/ });
      fireEvent.click(options[0]);
      const reference = screen.getByRole("button", { name: /^移除引用：/ }).getAttribute("aria-label")!;
      fireEvent.change(composer(), { target: { value: "跨专题导航的原始研究草稿" } });
      fireEvent.click(await screen.findByLabelText("本轮略过"));
      fireEvent.click(screen.getByRole("button", { name: "顶部全局搜索" }));
      fireEvent.click(screen.getByRole("tab", { name: "专题与推理环节" }));
      fireEvent.change(screen.getByRole("searchbox", { name: "全局搜索关键词" }), { target: { value: "流水线优化" } });
      fireEvent.click(await within(screen.getByRole("listbox", { name: "搜索结果" })).findByRole("option", { name: /^流水线优化\s+技术专题/ }));
      await waitFor(() => expect(window.location.hash).toContain("/topics/pipeline-reordering"));
      expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "测试后退" }));
      await ready();
      expect(composer().value).toBe("跨专题导航的原始研究草稿");
      expect(screen.getByRole("button", { name: "移除技能：检索笔记" })).toBeTruthy();
      expect(screen.getByRole("button", { name: reference })).toBeTruthy();
      expect((await screen.findByLabelText("本轮略过") as HTMLInputElement).checked).toBe(true);
      expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
    } finally {
      cleanup(); window.history.replaceState(null, "", previousURL);
      Element.prototype.scrollIntoView = oldScrollIntoView;
    }
  });
  function showRoute(path: string) {
    return render(<StrictMode><MemoryRouter initialEntries={[path]}><WorkbenchSessionProvider><RouteHarness /></WorkbenchSessionProvider></MemoryRouter></StrictMode>);
  }
  it.each([[401, "authz_stale"], [403, "membership_revoked"], [403, "public_source_disabled"]] as const)(
    "keeps first receipt scoped to current access: %s %s", async (status, code) => {
      intercept = path => path === "/api/agent/turns" ? Promise.reject(new TypeError("offline"))
        : path === "/api/agent/turn-receipt" ? json({ detail: { code } }, status) : undefined;
      showRoute("/research?project=p1"); await ready();
      fireEvent.change(composer(), { target: { value: "PRIVATE_FIRST" } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      fireEvent.click(await screen.findByRole("button", { name: "核实原请求" }));
      await flush();
      if (code === "public_source_disabled") {
        expect(composer().disabled).toBe(true);
        expect(composer().value).toBe("PRIVATE_FIRST");
      } else {
        await waitFor(() => expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull());
        expect(document.body.textContent).not.toContain("PRIVATE_FIRST");
      }
      expect(calls("/api/agent/turn-receipt", "POST")).toHaveLength(1);
      expect(turnPosts()).toHaveLength(1);
      expect(channels).toHaveLength(0);
    });
  it.each(["missing", "unsupported", "prepared", "unknown", "wrong-project", "late", "completed", "cancelled"] as const)(
    "observes first turn without a second submission or subscription: %s", async mode => {
      intercept = path => path === "/api/agent/turns" ? Promise.reject(new TypeError("network")) : undefined;
      const view = showRoute("/research?project=p1"); await ready();
      const question = "first offline";
      fireEvent.change(composer(), { target: { value: question } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      const verify = await screen.findByRole("button", { name: "核实原请求" });
      const pending = deferred<Response>();
      intercept = path => path === "/api/agent/turn-receipt" ? pending.promise : undefined;
      fireEvent.click(verify); fireEvent.click(verify);
      const checks = () => calls("/api/agent/turn-receipt", "POST");
      await waitFor(() => expect(checks()).toHaveLength(1));
      const original = calls("/api/agent/turns", "POST")[0][1]!;
      const lookup = checks()[0][1]!;
      expect(lookup.body).toBe(original.body);
      const key = new Headers(original.headers).get("Idempotency-Key");
      expect(key).toBeTruthy();
      expect(new Headers(lookup.headers).get("Idempotency-Key")).toBe(key);
      expect(new Headers(lookup.headers).has("X-Turn-Receipt-Only")).toBe(false);
      const terminal = mode === "completed" || mode === "cancelled";
      const turn = recoveryTurn({ state: terminal ? mode : "prepared", settlementState: terminal ? "settled" : "pending",
        errorCode: mode === "cancelled" ? "stream_start_timeout" : null });
      details.s1.turns = [turn];
      details.s1.messages = [{ messageId: turn.userMessageId!, turnId: turn.turnId, sessionId: "s1",
        role: "user", body: question, sourceRefs: [], references: [], createdAt: stamp }];
      if (mode === "late") {
        view.unmount();
        showRoute("/research?project=p2"); await ready();
        fireEvent.change(composer(), { target: { value: "另一项目草稿" } });
      }
      const result = { session: mode === "wrong-project" ? { ...details.s1, studyId: "p2" } : details.s1,
        turn: mode === "unknown" ? { ...turn, state: "unknown" } : mode === "late" || mode === "wrong-project" ? { ...turn, state: "running" } : turn };
      await act(async () => pending.resolve(mode === "unsupported" ? json({}, 404) : mode === "missing"
        ? json({ detail: { code: "receipt_not_found" } }, 404) : json(result)));
      await flush();
      if (mode === "late") expect(composer().value).toBe("另一项目草稿");
      else if (terminal) {
        await waitFor(() => expect(composer().value).toBe(""));
        if (mode === "cancelled") {
          fireEvent.click(await screen.findByRole("button", { name: "恢复问题到输入框" }));
          expect(composer().value).toBe(question);
        }
      } else {
        expect(composer().value).toBe(question);
        expect(composer().disabled).toBe(true);
        expect(screen.getByRole("button", { name: "核实原请求" })).toBeTruthy();
      }
      expect(checks()).toHaveLength(1);
      expect(turnPosts()).toHaveLength(1);
      expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
      expect(channels).toHaveLength(0);
    });
  it.each(["/research", "/research?draft=new"])("discards a mode-only draft across a route boundary: %s", async path => {
    showRoute(path); await ready();
    chooseNatureSkill();
    expect(screen.getByRole("region", { name: "选择项目保存本次成果" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    fireEvent.click(screen.getByRole("button", { name: "测试后退" })); await ready();
    expect(composer().value).toBe(""); expect(screen.queryByRole("button", { name: "移除技能：精读论文" })).toBeNull();
    expect(screen.queryByRole("region", { name: "选择项目保存本次成果" })).toBeNull();
    expect(turnPosts()).toHaveLength(0); expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0);
  });
  it.each(["text", "attachment"])("preserves a real nature draft across a route boundary: %s", async content => {
    localFileFixtures = [inlinePaper];
    showRoute("/research?session=solo"); await ready();
    if (content === "attachment") {
      searchMention("文件："); fireEvent.click(await screen.findByRole("option", { name: "@文件：项目选择样例.txt" }));
      await waitFor(() => expect(savedMaterials.solo).toHaveLength(1));
    }
    chooseNatureSkill();
    if (content === "text") fireEvent.change(composer(), { target: { value: "保留真实问题" } });
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    fireEvent.click(screen.getByRole("button", { name: "测试后退" })); await ready();
    expect(screen.getByRole("button", { name: "移除技能：精读论文" })).toBeTruthy();
    if (content === "text") expect(composer().value).toBe("保留真实问题");
    else expect(document.querySelector('[data-ref-id="local:inline-paper"]')).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
  it.each(["/research?project=p1", "/research?project=p1&session=s1"])("restores the exact unsent composer after a real route unmount: %s", async path => {
    showRoute(path); await ready();
    searchMention("检索笔记");
    fireEvent.click(await screen.findByRole("option", { name: "@检索笔记" }));
    fireEvent.change(composer(), { target: { value: "未发送的研究草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "测试后退" }));
    await ready(); expect(composer().value).toBe("未发送的研究草稿");
    expect(screen.getByRole("button", { name: "移除技能：检索笔记" })).toBeTruthy();
    expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
  });
  it("keeps project and new-conversation drafts distinct after leaving and returning", async () => {
    showRoute("/research?project=p1"); await ready();
    fireEvent.change(composer(), { target: { value: "项目草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect(composer().value).toBe("");
    fireEvent.change(composer(), { target: { value: "新对话草稿" } });
    expect(screen.getByTestId("route").textContent).toContain("draft=new");
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    fireEvent.click(screen.getByRole("button", { name: "测试后退" })); await ready();
    expect(composer().value).toBe("新对话草稿");
    fireEvent.click(screen.getByRole("button", { name: "Project A" })); await flush();
    expect(composer().value).toBe("项目草稿");
    expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
  });
  it("preserves the original idempotency key and lock across a route unmount", async () => {
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? Promise.reject(new TypeError("lost response")) : undefined;
    showRoute("/research?project=p1&session=s1"); await ready();
    fireEvent.change(composer(), { target: { value: "发送状态未知的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    const originalKey = new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key");
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    fireEvent.click(screen.getByRole("button", { name: "测试后退" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    expect(composer().disabled).toBe(true); expect(turnPosts()).toHaveLength(1);
    intercept = path => path.endsWith("/turn-receipt") ? json(recoveryTurn({ turnId: "recovered", sessionId: "s1", state: "completed" })) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
    await waitFor(() => expect(receiptPosts()).toHaveLength(1)); expect(turnPosts()).toHaveLength(1);
    expect(new Headers(receiptPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(originalKey);
    expect(receiptPosts()[0][1]?.body).toBe(turnPosts()[0][1]?.body);
  });
  it.each(["prepared", "unknown", "missing", "unsupported", "remount", "running", "completed"])("observes original receipts without creating or starting a turn: %s", async mode => {
    intercept = path => path.endsWith("/turns") ? Promise.reject(new TypeError("lost")) : undefined;
    showRoute("/research?project=p1&session=s1"); await ready();
    fireEvent.change(composer(), { target: { value: "保留原请求" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("button", { name: "核实原请求" });
    const turn = recoveryTurn({ state: mode === "running" || mode === "completed" ? mode : "prepared" });
    turns.t1 = turn;
    if (mode === "remount") {
      fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
      details.s1.turns = [turn];
      fireEvent.click(screen.getByRole("button", { name: "测试后退" }));
      await screen.findByRole("button", { name: "核实原请求" });
    } else {
      intercept = path => path.endsWith("/turn-receipt") ? mode === "unsupported" ? json({}, 404)
        : mode === "missing" ? json({ detail: { code: "receipt_not_found" } }, 404)
        : json(mode === "unknown" ? { ...turn, state: "unknown" } : turn) : undefined;
      fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
    }
    await flush();
    expect(turnPosts()).toHaveLength(1);
    expect(calls("/api/agent/sessions/s1/turn-receipt", "POST")).toHaveLength(mode === "remount" ? 0 : 1);
    expect(calls(/\/events$/).map(([, init]) => init?.method)).toEqual(mode === "running" ? ["POST"] : []);
    if (mode !== "running" && mode !== "completed") {
      expect(composer().value).toBe("保留原请求");
      expect(composer().disabled).toBe(true);
      expect(screen.getByRole("button", { name: "核实原请求" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "重新发送" })).toBeNull();
    }
  });
  it("checks only the original receipt during material loading and keeps a missing receipt locked", async () => {
    const loading = deferred<Response>();
    intercept = path => path.endsWith("/turns") ? Promise.reject(new TypeError("lost")) : undefined;
    showRoute("/research?project=p1&session=s1"); await ready();
    fireEvent.change(composer(), { target: { value: "只核对这笔" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("button", { name: "核实原请求" });
    const [url, first] = turnPosts()[0];
    const key = new Headers(first?.headers).get("Idempotency-Key");
    expect(key).toBeTruthy();
    expect(new Headers(first?.headers).has("X-Turn-Receipt-Only")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    intercept = path => path.endsWith("/s1/materials") ? loading.promise
      : path.endsWith("/turn-receipt") ? json({ detail: { code: "idempotency_conflict" } }, 409) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "测试后退" }));
    const verify = await screen.findByRole("button", { name: "核实原请求" });
    await screen.findByText("正在加载资料清单…");
    fireEvent.keyDown(composer(), { key: "Enter" }); await flush();
    expect(turnPosts()).toHaveLength(1);
    fireEvent.click(verify); await flush();
    expect(receiptPosts()).toHaveLength(1); expect(turnPosts()).toHaveLength(1);
    expect(receiptPosts()[0][0]).toBe(String(url).replace(/\/turns$/, "/turn-receipt"));
    expect(new Headers(receiptPosts()[0][1]?.headers).has("X-Turn-Receipt-Only")).toBe(false);
    expect(receiptPosts()[0][1]).toMatchObject({ method: "POST", credentials: "include", body: first?.body,
      headers: { "Idempotency-Key": key, "X-CSRF-Token": "fixture-csrf" } });
    await act(async () => loading.resolve(json({ studyId: "p1", references: [], pending: false })));
    expect(composer().disabled).toBe(true);
    expect(screen.getByRole("button", { name: "核实原请求" })).toBeTruthy();
    expect(receiptPosts()).toHaveLength(1); expect(turnPosts()).toHaveLength(1);
    expect(channels).toHaveLength(0);
  });
  it("blocks a fresh text-only turn when material ownership differs from session detail", async () => {
    intercept = path => path.endsWith("/s1/materials") ? json({ studyId: "p2", references: [], pending: false }) : undefined;
    show(); await ready();
    await screen.findByText(/会话归属尚未确认/);
    fireEvent.change(composer(), { target: { value: "不要发到别的项目" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(turnPosts()).toHaveLength(0);
  });
  it("preserves a research composer until its uncertain confirmation is explicitly reconciled", async () => {
    showRoute("/research?project=p1&session=s1"); await ready();
    fireEvent.change(composer(), { target: { value: "需要核实的研究问题" } });
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
    intercept = (path, init) => path.endsWith("/confirm") && init.method === "POST" ? Promise.reject(new TypeError("lost response")) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    cards = cards.map(card => ({ ...card, status: "confirmed", jobId: "j1" }));
    fireEvent.click(screen.getByRole("button", { name: "测试后退" }));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("需要核实的研究问题");
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull());
    expect(composer().value).toBe("");
    expect(confirmations()).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
  });
  it("clears a confirmed research draft after returning through the workbench landing page", async () => {
    showRoute("/research?project=p1&session=s1"); await ready();
    fireEvent.change(composer(), { target: { value: "需要核实的研究问题" } });
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
    intercept = (path, init) => path.endsWith("/confirm") && init.method === "POST" ? Promise.reject(new TypeError("lost response")) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    cards = cards.map(card => ({ ...card, status: "confirmed", jobId: "j1" }));
    fireEvent.click(screen.getByRole("button", { name: "测试工作台首页" })); await ready();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" }));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("需要核实的研究问题");
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(composer().value).toBe(""));
    expect(confirmations()).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
  });
  it.each(["account", "authz"])("clears parked drafts when %s changes while on a public page", async kind => {
    showRoute("/research?project=p1&session=s1"); await ready();
    fireEvent.change(composer(), { target: { value: "旧授权私人草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "测试打开专题" }));
    const next = kind === "account" ? login("owner-b") : login("owner-a", 3);
    serverSession = next; act(() => sessionState!.acceptSession(next)); await flush();
    fireEvent.click(screen.getByRole("button", { name: "测试后退" })); await ready();
    expect(composer().value).toBe(""); expect(turnPosts()).toHaveLength(0);
  });
});

describe("issue 185 existing session project management", () => {
  it.each(["sources", "menu"])("moves the same standalone conversation via %s and preserves messages and draft", async entry => {
    details.solo.messages = [{ messageId: "keep-message", turnId: "t0", sessionId: "solo", role: "assistant", body: "保留已有消息与引用", sourceRefs: [], createdAt: stamp }];
    const targetSettings = deferred<void>();
    settings.p2 = { ...DEFAULT_PROJECT_SETTINGS, use_reports: false };
    intercept = (path, init) => path === "/api/agent/projects/p2/settings" && (init.method || "GET") === "GET"
      ? targetSettings.promise.then(() => json(settings.p2)) : undefined;
    show("/research?session=solo"); await ready();
    fireEvent.change(composer(), { target: { value: "移动前的未发送内容" } });
    if (entry === "sources") { openSources(); fireEvent.click(screen.getByRole("button", { name: "移入项目" })); }
    else { fireEvent.click(screen.getByRole("button", { name: "对话操作：独立对话" })); fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：独立对话" })); }
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p2" } });
    fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("project=p2&session=solo"));
    expect(await screen.findByText("保留已有消息与引用")).toBeTruthy(); expect(composer().value).toBe("移动前的未发送内容");
    expect(screen.getByText(/已移入项目/)).toBeTruthy();
    expect(calls("/api/agent/sessions/solo/project", "PATCH")).toHaveLength(1);
    expect(JSON.parse(String(calls("/api/agent/sessions/solo/project", "PATCH")[0][1]?.body))).toEqual({ studyId: "p2", expectedStudyId: null });
    await waitFor(() => expect(calls("/api/agent/projects/p2/settings", "GET").length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.queryByRole("button", { name: "确认移入" })).toBeNull());
    openSources();
    const dialog = await screen.findByRole("dialog", { name: "使用范围" });
    expect(within(dialog).getByRole("heading", { name: "Project B" })).toBeTruthy();
    const region = within(dialog).getByRole("region", { name: "使用范围" });
    const controls = within(region).getAllByRole("switch") as HTMLButtonElement[];
    expect(controls).toHaveLength(4);
    expect(region.getAttribute("aria-busy")).toBe("true");
    expect(controls.every(control => control.disabled)).toBe(true);
    await act(async () => { targetSettings.resolve(); await targetSettings.promise; });
    await waitFor(() => {
      expect(region.getAttribute("aria-busy")).toBe("false");
      expect(controls.every(control => !control.disabled)).toBe(true);
      expect(within(region).getByRole("switch", { name: "项目报告" }).getAttribute("aria-checked")).toBe("false");
    });
    fireEvent.click(within(region).getByRole("switch", { name: "项目报告" }));
    await waitFor(() => expect(within(region).getByRole("switch", { name: "项目报告" }).getAttribute("aria-checked")).toBe("true"));
    expect(calls("/api/agent/projects/p2/settings", "PATCH")).toHaveLength(1);
    expect(JSON.parse(String(calls("/api/agent/projects/p2/settings", "PATCH")[0][1]?.body))).toEqual({ use_reports: true });
    expect(calls("/api/agent/projects/p1/settings", "PATCH")).toHaveLength(0);
  });
  it.each(["local", "added", "removed", "pending"])("protects moved section drafts against external changes (%s)", async scenario => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: props => { reportSlot = props; return null; } }); await ready(); await flush();
    act(() => reportSlot!.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "核对原章节" }));
    if (scenario === "removed") {
      await waitFor(() => expect(savedMaterials.s1).toEqual([sectionRef]));
      await flush();
    }
    const button = (name: string) => screen.getByRole("button", { name });
    fireEvent.click(button("对话操作：A 第一对话"));
    fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：A 第一对话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p2" } });
    intercept = path => {
      if (details.s1.studyId !== "p2" || !path.endsWith("/s1/materials")) return;
      return json({ studyId: "p2", pending: scenario === "pending", references: scenario === "added"
        ? [{ ...sectionRef, reportVersion: "other-version" }] : [] });
    };
    fireEvent.click(button("确认移入"));
    await screen.findByText("已移入项目「Project B」"); await flush();
    expect(composer().value).toBe("核对原章节");
    expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
    if (scenario !== "local") {
      fireEvent.keyDown(composer(), { key: "Enter", code: "Enter" }); await flush();
      expect(turnPosts()).toHaveLength(0);
      fireEvent.click(button("发送")); await flush();
      expect(turnPosts()).toHaveLength(0);
      if (scenario !== "pending") expect(screen.getByText("检测到会话资料已在其他位置更新")).toBeTruthy();
      return;
    }
    expect(savedMaterials.s1).toEqual([]);
    fireEvent.change(composer(), { target: { value: "   " } });
    fireEvent.keyDown(composer(), { key: "Enter" }); fireEvent.click(button("发送")); await flush();
    expect(turnPosts()).toHaveLength(0);
    fireEvent.change(composer(), { target: { value: "核对原章节" } });
    fireEvent.click(button("发送"));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).references).toEqual([sectionRef]);
  });
  it.each([true, false])("keeps the original draft and reference across move, retry and return (active=%s)", async active => {
    show("/research?project=p1&session=s1&job=j1"); await ready();
    const button = (name: string) => screen.getByRole("button", { name });
    const openMove = (destination: string) => {
      fireEvent.click(button("对话操作：A 第一对话"));
      fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：A 第一对话" }));
      fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: destination } });
    };
    searchMention("检索笔记");
    fireEvent.click(screen.getByRole("option", { name: "@检索笔记" }));
    searchMention("报告：");
    fireEvent.click(screen.getAllByRole("option", { name: "@报告：同名报告" })[0]);
    const referenceId = document.querySelector(".wb-agent-composer [data-ref-id]")!.getAttribute("data-ref-id");
    fireEvent.change(composer(), { target: { value: "跨项目核对原报告" } });
    if (!active) {
      fireEvent.click(button("A 第二对话")); await flush();
      fireEvent.change(composer(), { target: { value: "第二个会话的草稿" } });
    }

    const move = vi.spyOn(WorkbenchAgentApi.prototype, "moveSession").mockRejectedValueOnce(new AgentApiError("冲突", "state_conflict", 409));
    openMove("p2"); fireEvent.click(button("确认移入"));
    await screen.findByText(/对话正在处理回答或已归档/);
    expect(details.s1.studyId).toBe("p1");
    expect(composer().value).toBe(active ? "跨项目核对原报告" : "第二个会话的草稿");
    move.mockRestore(); fireEvent.click(button("确认移入"));
    await screen.findByText("已移入项目「Project B」");
    expect(details.s1.studyId).toBe("p2");
    if (!active) {
      expect(composer().value).toBe("第二个会话的草稿");
      fireEvent.click(button("A 第一对话")); await flush();
    }
    expect(composer().value).toBe("跨项目核对原报告");
    expect(button("移除技能：检索笔记")).toBeTruthy();
    expect(document.querySelector(".wb-agent-composer [data-ref-id]")?.getAttribute("data-ref-id")).toBe(referenceId);

    // Delete the previous owner while S1 is parked, before it can be opened there again.
    fireEvent.click(button("B 对话")); await flush();
    if (active) {
      openMove("p1"); fireEvent.click(button("确认移入"));
      await screen.findByText("已移入项目「Project A」");
    }
    fireEvent.click(button(active ? "项目操作：Project B" : "项目操作：Project A"));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除项目" }));
    fireEvent.click(button("确认删除"));
    await waitFor(() => expect(api.deleteStudy).toHaveBeenCalledWith(active ? "p2" : "p1"));
    await flush();
    fireEvent.click(button("A 第一对话")); await flush();
    expect(composer().value).toBe("跨项目核对原报告");
    fireEvent.click(button("发送")); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    const payload = JSON.parse(String(turnPosts()[0][1]?.body));
    expect(payload.tool).toBe("note_lookup");
    expect(payload.references).toHaveLength(1);
    expect(payload.references[0]).toMatchObject({ id: referenceId, studyId: "p1", reportId: "j1" });
  });
  it("reuses the newly created project when the first migration fails", async () => {
    const move = vi.spyOn(WorkbenchAgentApi.prototype, "moveSession").mockRejectedValueOnce(new AgentApiError("当前回答尚未完成", "state_conflict", 409));
    show("/research?session=solo"); await ready(); openSources(); fireEvent.click(screen.getByRole("button", { name: "移入项目" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "new" } });
    fireEvent.change(screen.getByRole("textbox", { name: "新项目名称" }), { target: { value: "新建目标项目" } });
    fireEvent.click(screen.getByRole("button", { name: "确认移入" })); await screen.findByText(/对话正在处理回答或已归档/);
    expect(screen.getByTestId("location").textContent).toBe("/research?session=solo");
    expect(WorkbenchApi.prototype.createStudy).toHaveBeenCalledTimes(1);
    move.mockRestore(); fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("project=p3&session=solo"));
    expect(WorkbenchApi.prototype.createStudy).toHaveBeenCalledTimes(1);
  });
});

describe('Independent performance audit: stable callbacks and history lifecycle',()=>{
  it('uses the latest navigation prop from an already-rendered history citation',async()=>{
    details.s1.messages=[{messageId:'audit-citation',sessionId:'s1',turnId:'old',role:'assistant',body:'Audit historical citation',sourceRefs:[],createdAt:stamp,citations:[{reportId:'j2',sectionId:'/sections/2',title:'AUDIT_OPEN_REPORT'}]}];
    const first=vi.fn(),next=vi.fn();const view=show('/research?project=p1&session=s1',{onNavigate:first,renderReportPanel:reportRenderer});await ready();
    const row=document.querySelector('[data-message-id="audit-citation"]');fireEvent.change(composer(),{target:{value:'Keep unsent draft'}});
    view.rerender(<MemoryRouter initialEntries={['/research?project=p1&session=s1']}><Harness overrides={{onNavigate:next,renderReportPanel:reportRenderer}}/></MemoryRouter>);await flush();
    fireEvent.click(screen.getByRole('button',{name:'AUDIT_OPEN_REPORT'}));expect(first).not.toHaveBeenCalled();expect(next).toHaveBeenCalledTimes(1);
    const query=new URLSearchParams(next.mock.calls[0][0].split('?')[1]);expect(query.get('project')).toBe('p1');expect(query.get('session')).toBe('s1');expect(query.get('job')).toBe('j2');expect(query.get('section')).toBe('/sections/2');expect(query.get('tab')).toBe('original');expect(document.querySelector('[data-message-id="audit-citation"]')).toBe(row);expect(composer().value).toBe('Keep unsent draft');expect(turnPosts()).toHaveLength(0);
  });
  it('re-fetches same-id history revisions and source redaction after leaving and returning to a session',async()=>{
    const m={messageId:'audit-revision',sessionId:'s1',turnId:'old',role:'assistant' as const,body:'AUDIT_ORIGINAL',sourceRefs:[],createdAt:stamp,citations:[{reportId:'j1',title:'AUDIT_PRIVATE_SOURCE'}]};details.s1.messages=[m];show();await ready();expect(screen.getByText('AUDIT_ORIGINAL')).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'A 第二对话'}));await flush();expect(screen.queryByText('AUDIT_ORIGINAL')).toBeNull();details.s1={...details.s1,messages:[{...m,body:'AUDIT_REVISED'}]};
    fireEvent.click(screen.getByRole('button',{name:'A 第一对话'}));await ready();expect(screen.getByText('AUDIT_REVISED')).toBeTruthy();expect(screen.queryByText('AUDIT_ORIGINAL')).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'A 第二对话'}));await flush();details.s1={...details.s1,messages:[{...m,body:'AUDIT_REVISED',sourceRedacted:true}]};fireEvent.click(screen.getByRole('button',{name:'A 第一对话'}));await ready();expect(screen.queryByText('AUDIT_REVISED')).toBeNull();expect(screen.queryByText('AUDIT_PRIVATE_SOURCE')).toBeNull();expect(screen.getByText(/正文已隐藏/)).toBeTruthy();
  });
  it('ignores a late session response while the new project citation opens its current report mapping',async()=>{
    const late=deferred<Response>();intercept=(path,init)=>path==='/api/agent/sessions/s2'&&(init.method||'GET')==='GET'?late.promise:undefined;
    jobs.push({...report('j3','p2',3),reportId:'r3'});details.s3.messages=[{messageId:'audit-b',sessionId:'s3',turnId:'old',role:'assistant',body:'AUDIT_CONTEXT_B',sourceRefs:[],createdAt:stamp,citations:[{reportId:'r3',title:'AUDIT_B_REPORT'}]}];
    show(undefined,{renderReportPanel:reportRenderer});await ready();fireEvent.click(screen.getByRole('button',{name:'A 第二对话'}));await flush();fireEvent.click(screen.getByRole('button',{name:'B 对话'}));await flush();await screen.findByText('AUDIT_CONTEXT_B');
    await act(async()=>late.resolve(json({...details.s2,messages:[{messageId:'late',sessionId:'s2',turnId:'old',role:'assistant',body:'AUDIT_LATE_WRONG_HISTORY',sourceRefs:[],createdAt:stamp}]})));await flush();expect(screen.queryByText('AUDIT_LATE_WRONG_HISTORY')).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'AUDIT_B_REPORT'}));await flush();const q=new URLSearchParams(screen.getByTestId('location').textContent!.split('?')[1]);expect(q.get('project')).toBe('p2');expect(q.get('session')).toBe('s3');expect(q.get('job')).toBe('j3');expect(turnPosts()).toHaveLength(0);
  });
});

describe('Independent performance audit: cached history authorization lifetime',()=>{
  it.each(['account','authz'])('clears cached historical bodies immediately on %s change before new history resolves',async kind=>{
    details.s1.messages=[{messageId:'audit-private-cache',sessionId:'s1',turnId:'old',role:'assistant',body:'AUDIT_OLD_PRIVATE_CACHED_BODY',sourceRefs:[],createdAt:stamp,citations:[{reportId:'j1',title:'AUDIT_OLD_PRIVATE_REFERENCE'}]}];
    showResearch('/research?project=p1&session=s1');await ready();expect(screen.getByText('AUDIT_OLD_PRIVATE_CACHED_BODY')).toBeTruthy();const oldRoot=currentWorkspace();
    const pending=deferred<Response>();intercept=(path,init)=>path==='/api/agent/sessions/s1'&&(init.method||'GET')==='GET'?pending.promise:undefined;
    const next=kind==='account'?login('owner-b'):login('owner-a',3);serverSession=next;act(()=>sessionState!.acceptSession(next));await flush();
    expect(currentWorkspace()).not.toBe(oldRoot);expect(oldRoot.isConnected).toBe(false);expect(screen.queryByText('AUDIT_OLD_PRIVATE_CACHED_BODY')).toBeNull();expect(screen.queryByText('AUDIT_OLD_PRIVATE_REFERENCE')).toBeNull();expect(composer().value).toBe('');expect(turnPosts()).toHaveLength(0);
  });
});

describe("v3/v4 routing and private workspace lifetime", () => {
  it("prefills an editable homepage question once without starting an agent turn", async () => {
    prepareHomeQuestion("推测解码如何验证候选？");
    showResearch();
    await ready();
    expect(composer().value).toBe("推测解码如何验证候选？");
    expect(homeQuestion()).toBe("");
    expect(channels).toHaveLength(0);
    fireEvent.change(composer(), { target: { value: "继续编辑" } });
    expect(composer().value).toBe("继续编辑");
  });
  it("places a homepage question in a new legacy draft without a submission", async () => {
    serverSession = login("legacy");
    delete serverSession.member.authz_version;
    delete serverSession.member.role;
    prepareHomeQuestion("KV Cache");
    showResearch();
    await screen.findByText("开始一次研究");
    expect((screen.getByLabelText("报告内容") as HTMLTextAreaElement).value).toBe("KV Cache");
    expect(homeQuestion()).toBe("");
  });
  it.each(["bundle", "binding"])("keeps PaperGuard hidden without a trusted %s", async missing => {
    if (import.meta.env.VITE_PAPERGUARD !== "enabled") expect(paperGuard.paperGuardLoader()).toBeUndefined();
    const load = vi.fn<paperGuard.PaperGuardLoader>();
    vi.spyOn(paperGuard, "paperGuardLoader").mockReturnValue(missing === "bundle" ? undefined : load);
    serverSession = missing === "bundle" ? { ...login(), read_binding: "a".repeat(64) } : login();
    showResearch("/research?project=p1&session=s1"); await ready(); openReportPane();
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    await screen.findByRole("group", { name: "可证伪判断" });
    expect(screen.queryByRole("button", { name: "稿件复核" })).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(calls(/paperguard/)).toHaveLength(0);
  });
  it("opens PaperGuard on demand and disposes it even when the workspace stays mounted", async () => {
    const dispose = Object.assign(vi.fn(), { extendSession: vi.fn(() => true) });
    const mount = vi.fn((root: HTMLElement) => { root.textContent = "review-fixture"; return dispose; });
    const load = vi.fn(async () => mount);
    vi.spyOn(paperGuard, "paperGuardLoader").mockReturnValue(load);
    serverSession = { ...login(), read_binding: "a".repeat(64) };
    showResearch("/research?project=p1&session=s1"); await ready(); openReportPane();
    async function openReview() {
      fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
      const button = await screen.findByRole("button", { name: "稿件复核" });
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(load.mock.calls.length).toBe(dispose.mock.calls.length);
      fireEvent.click(button); await screen.findByText("review-fixture");
    }
    await openReview();
    expect(mount).toHaveBeenCalledWith(expect.any(HTMLElement), { project: "p1", session: sessionState!.session });
    await act(async () => { await sessionState!.checkSession(); });
    expect(dispose.extendSession).not.toHaveBeenCalled();
    for (const minute of ["02", "04"]) {
      serverSession = { ...serverSession, expires_at: `2099-01-01T00:${minute}:00Z` };
      await act(async () => { await sessionState!.checkSession(); });
      expect(dispose.extendSession).toHaveBeenLastCalledWith(sessionState!.session);
    }
    expect(load).toHaveBeenCalledTimes(1); expect(dispose).not.toHaveBeenCalled();
    expect(screen.getByText("review-fixture")).toBeTruthy();
    serverSession = { ...serverSession, expires_at: "2099-01-01T00:03:00Z" };
    await act(async () => { await sessionState!.checkSession(); });
    expect(screen.queryByText("review-fixture")).toBeNull();
    expect(dispose.extendSession).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(1);
    await openReview();
    fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));
    expect(dispose).toHaveBeenCalledTimes(2);
    await openReview();
    fireEvent.click(screen.getByRole("button", { name: "关闭报告栏" }));
    expect(dispose).toHaveBeenCalledTimes(3);
    openReportPane(); await openReview();
    fireEvent.click(screen.getByRole("button", { name: "测试归档" }));
    expect(dispose).toHaveBeenCalledTimes(4);
    expect(document.body.textContent).not.toContain("review-fixture");
  });
  it("mounts a pending PaperGuard import with the latest confirmed deadline", async () => {
    const pending = deferred<Awaited<ReturnType<paperGuard.PaperGuardLoader>>>();
    const mount = vi.fn(() => vi.fn()), session = { ...login(), read_binding: "a".repeat(64) };
    const load = vi.fn(() => pending.promise);
    const view = render(<paperGuard.WorkbenchPaperGuard project="p1" session={session} load={load} />);
    fireEvent.click(screen.getByRole("button", { name: "稿件复核" }));
    const next = { ...session, expires_at: "2099-01-01T00:02:00Z" };
    view.rerender(<paperGuard.WorkbenchPaperGuard project="p1" session={next} load={load} />);
    await act(async () => { pending.resolve(mount); });
    expect(load).toHaveBeenCalledTimes(1);
    expect(mount).toHaveBeenCalledWith(expect.any(HTMLElement), { project: "p1", session: next });
  });
  it.each(["legacy", "rejected", "expired"])("closes a %s PaperGuard mount on renewal", async kind => {
    const extendSession = vi.fn(() => false);
    const dispose = Object.assign(vi.fn(), kind === "legacy" ? {} : { extendSession });
    const load = async () => (root: HTMLElement) => { root.textContent = "review-fixture"; return dispose; };
    const session = { ...login(), read_binding: "a".repeat(64) };
    const view = render(<paperGuard.WorkbenchPaperGuard project="p1" session={session} load={load} />);
    fireEvent.click(screen.getByRole("button", { name: "稿件复核" })); await flush();
    expect(screen.getByText("review-fixture")).toBeTruthy();
    if (kind === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.parse(session.expires_at));
    const next = { ...session, expires_at: "2099-01-01T00:02:00Z" };
    view.rerender(<paperGuard.WorkbenchPaperGuard project="p1" session={next} load={load} />);
    expect(extendSession).toHaveBeenCalledTimes(kind === "rejected" ? 1 : 0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("review-fixture")).toBeNull();
  });
  it.each(["binding", "role"])("drops late PaperGuard imports on project change and closes on %s changes", async change => {
    const pending = deferred<Awaited<ReturnType<paperGuard.PaperGuardLoader>>>();
    const dispose = vi.fn(), mount = vi.fn(() => dispose);
    const load = vi.fn<paperGuard.PaperGuardLoader>(async () => mount).mockImplementationOnce(() => pending.promise);
    vi.spyOn(paperGuard, "paperGuardLoader").mockReturnValue(load);
    serverSession = { ...login(), read_binding: "a".repeat(64) };
    showResearch("/research?project=p1&session=s1"); await ready(); openReportPane();
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    fireEvent.click(await screen.findByRole("button", { name: "稿件复核" }));
    fireEvent.click(screen.getByRole("button", { name: "Project B" }));
    await act(async () => { pending.resolve(mount); });
    expect(mount).not.toHaveBeenCalled();
    openReportPane(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    fireEvent.click(await screen.findByRole("button", { name: "稿件复核" })); await flush();
    expect(mount).toHaveBeenCalledWith(expect.any(HTMLElement), { project: "p2", session: sessionState!.session });
    serverSession = change === "binding" ? { ...serverSession, read_binding: "b".repeat(64) }
      : { ...serverSession, member: { ...serverSession.member, role: "viewer" } };
    await act(async () => { await sessionState!.checkSession(); });
    expect(dispose).toHaveBeenCalledTimes(1); expect(load).toHaveBeenCalledTimes(2);
  });
  it("renders three panes for v4 and keeps their DOM and draft alive through archives", async () => {
    showResearch("/research?project=p1&session=s1&job=j1"); await ready(); await screen.findByTitle("当前报告预览");
    const root = currentWorkspace(), history = root.querySelector(".wb-message-history"), body = root.querySelector(".wb-report-panel-body"), input = composer();
    expect(root.querySelector(".wb-agent-sidebar")).toBeTruthy(); expect(root.querySelector(".wb-agent-main")).toBeTruthy(); expect(root.querySelector(".wb-agent-reader")).toBeTruthy();
    fireEvent.change(input, { target: { value: "私密未发送草稿" } }); fireEvent.click(screen.getByRole("button", { name: "测试归档" }));
    await screen.findByRole("heading", { name: "已归档报告", level: 1 }); expect(root.closest("[data-workbench-view]")?.hasAttribute("hidden")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "测试返回" })); await waitFor(() => expect(root.closest("[data-workbench-view]")?.hasAttribute("hidden")).toBe(false));
    expect(currentWorkspace()).toBe(root); expect(composer()).toBe(input); expect(input.value).toBe("私密未发送草稿");
    expect(root.querySelector(".wb-message-history")).toBe(history); expect(root.querySelector(".wb-report-panel-body")).toBe(body);
  });
  it.each(["account", "authz"])("remounts and aborts an active stream on %s change", async kind => {
    showResearch("/research?project=p1&session=s1"); const channel = await send();
    await emit(channel, "message.delta", { messageId: "assistant-1", text: "旧账号私密回答" }); fireEvent.change(composer(), { target: { value: "旧账号私密草稿" } });
    const oldRoot = currentWorkspace(), oldInput = composer(), signal = calls(/\/events$/)[0][1]?.signal;
    const next = kind === "account" ? login("owner-b") : login("owner-a", 3); serverSession = next;
    act(() => sessionState!.acceptSession(next));
    expect(signal?.aborted).toBe(true); await ready(); expect(currentWorkspace()).not.toBe(oldRoot); expect(composer()).not.toBe(oldInput);
    expect(composer().value).toBe(""); expect(document.body.textContent).not.toContain("旧账号私密回答"); expect(channel.cancel).toHaveBeenCalled();
  });
  it.each([
    { entry: "selector", tab: "outline", section: undefined },
    { entry: "history", tab: "notes", section: undefined },
    { entry: "overview", tab: "outline", section: undefined },
    { entry: "citation", tab: "notes", section: undefined },
    { entry: "citation", tab: "outline", section: "/sections/2" },
  ])("resets reader coordinates when $entry opens another report from $tab (section=$section)", async ({ entry, tab, section }) => {
    details.s1.messages = [{ messageId: "citation-message", sessionId: "s1", turnId: "t0", role: "assistant", body: "报告引用", sourceRefs: [], createdAt: stamp,
      citations: [{ citationId: "j2-citation", reportId: "j2", sectionId: section, title: "打开第二份报告" }] }];
    vi.mocked(api.report).mockImplementation(async (_study, _job, format) => new Response(format === "json" ? JSON.stringify({ title: "Report", sections: [{ title: "Section", body: "Evidence" }] }) : "<h1>私密报告正文</h1>").blob());
    const rendered: WorkbenchAgentReportSlotProps[] = [];
    show(`/research?project=p1&session=s1&job=j1&tab=${tab}&section=%2Fsections%2F0${entry === "overview" ? "&view=reports" : ""}`, {
      renderReportPanel: props => { reportSlot = props; rendered.push(props); return <WorkbenchReportPanel {...props} />; },
    });
    if (entry === "overview") { await screen.findByRole("region", { name: "本人报告总览" }); await flush(); }
    else { await ready(); await flush(); }
    if (tab === "outline") {
      await screen.findByRole("article", { name: "结构化报告" });
      act(() => reportSlot!.agent.onTabChange!("outline")); await flush();
    } else await screen.findByRole("region", { name: "笔记" });
    expect(reportSlot!.agent.activeTab).toBe(tab); expect(reportSlot!.agent.activeSectionId).toBe("/sections/0");
    const jsonBeforeSwitch = vi.mocked(api.report).mock.calls.filter(call => call[2] === "json").length;
    if (entry === "selector") fireEvent.change(screen.getByRole("combobox", { name: "项目报告" }), { target: { value: "j2" } });
    else if (entry === "history") fireEvent.change(screen.getByRole("combobox", { name: "项目报告" }), { target: { value: "j2" } });
    else if (entry === "overview") fireEvent.click(await within(screen.getByRole("region", { name: "本人报告总览" })).findByRole("button", { name: /同名报告.*报告 #2/ }));
    else fireEvent.click(await screen.findByRole("button", { name: "打开第二份报告" }));
    await waitFor(() => expect(api.report).toHaveBeenCalledWith("p1", "j2", "json", expect.any(AbortSignal))); await flush();
    const query = new URLSearchParams(screen.getByTestId("location").textContent!.split("?")[1]);
    expect(query.get("job")).toBe("j2"); expect(query.get("tab")).toBe("original");
    if (section) expect(query.get("section")).toBe(section); else expect(query.has("section")).toBe(false);
    const nextReport = rendered.filter(props => props.jobId === "j2"); expect(nextReport.length).toBeGreaterThan(0);
    for (const props of nextReport) { expect(props.agent.activeTab).toBe("original"); expect(props.agent.activeSectionId).toBe(section); }
    expect(vi.mocked(api.report).mock.calls.filter(call => call[2] === "json")).toHaveLength(jsonBeforeSwitch + 1);
    expect(calls(/\/report\.json$/)).toHaveLength(0);
  });
  it("opens owner report overview and its reports, with archive and memory entry points", async () => {
    show("/research?view=reports"); const overview = await screen.findByRole("region", { name: "本人报告总览" });
    expect(api.ownerReports).toHaveBeenCalled(); fireEvent.click((await within(overview).findAllByRole("button", { name: /同名报告/ }))[0]);
    await screen.findByTitle("当前报告预览"); expect(vi.mocked(api.report).mock.calls.every(call => ["html", "json"].includes(call[2]))).toBe(true);
    expect(screen.getAllByRole("button", { name: "已归档报告" }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); await screen.findByRole("dialog", { name: "我的记忆" });
    expect(calls("/api/agent/memories")).toHaveLength(1);
  });
});

describe("navigation allowlist across all entry points", () => {
  it.each(["?study=s1&job=j1", "?conversation=c1&job=j1", "?view=reports", "?project=p1&session=s1&job=j1&tab=outline&section=%2Fsections%2F0"])("preserves %s", search => {
    const path = "/research" + search;
    expect(researchPath(search)).toBe(path); expect(safeNextPath(path)).toBe(path);
    expect(safeResearchContext({ path, scrollY: 123 })).toEqual({ path, scrollY: 123 }); expect(siteLoginReturn("/research", search)).toBe("/#" + path);
    expect(parseAgentResearchParams(search).invalid).toBe(false);
  });
  it.each([
    "?project=p1&job=j1&tab=invalid",
    "?study=s1&project=p1",
    "?conversation=c1&session=s1",
    "?project=p1&project=p2",
    "?job=j1&job=j1&view=reports",
    "?project=p1&job=j1&tab=notes&tab=outline",
    "?project=p1&job=j1&section=%2Fsections%2F..%2F0",
    "?project=p1&tab=outline",
    "?project=..",
  ])("rejects invalid or ambiguous coordinates %s", search => {
    expect(researchPath(search)).toBe("/research"); expect(safeNextPath("/research" + search)).toBe("/research");
    expect(siteLoginReturn("/research", search)).toBe("/#/research"); expect(safeResearchContext({ path: "/research" + search, scrollY: 0 })).toBeUndefined();
    expect(parseAgentResearchParams(search).invalid).toBe(true);
  });
  it("strips unknown/private query values and rejects them as restorable state", () => {
    const search = "?project=p1&session=s1&message=PRIVATE&draft=PRIVATE&token=PRIVATE&memory=PRIVATE&notes=PRIVATE";
    expect(researchPath(search)).toBe("/research?project=p1&session=s1"); expect(safeNextPath("/research" + search)).toBe("/research?project=p1&session=s1");
    expect(siteLoginReturn("/research", search)).toBe("/#/research?project=p1&session=s1"); expect(safeResearchContext({ path: "/research" + search, scrollY: 1 })).toBeUndefined();
  });
});

describe("workbench layout and navigation", () => {
  it("opens materials from an unfiled conversation without moving it, submitting or losing its draft", async () => {
    show("/research?session=solo"); await ready();
    fireEvent.change(composer(), { target: { value: "未发出的独立问题" } });
    openReportPane();
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const panel = within(screen.getByRole("tabpanel", { name: "项目资料" }));
    expect(panel.queryByRole("combobox")).toBeNull();
    expect(panel.queryByRole("searchbox")).toBeNull();
    expect(panel.queryByRole("group", { name: "可证伪判断" })).toBeNull();
    expect(calls(/\/(evidence|judgments)$/)).toHaveLength(0);
    fireEvent.click(panel.getByRole("button", { name: "打开项目：Project A" }));
    await waitFor(() => expect(calls("/api/agent/projects/p1/evidence")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1"));
    const selected = within(screen.getByRole("tabpanel", { name: "项目资料" }));
    await selected.findByRole("group", { name: "可证伪判断" });
    expect(selected.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "独立对话" }));
    await waitFor(() => expect(composer().value).toBe("未发出的独立问题"));
    expect(calls(/\/solo\/project$/, "PATCH")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0);
  });
  it("keeps the mobile materials drawer open when cancelling creation and picking a project", async () => {
    vi.stubGlobal("innerWidth", 390);
    show("/research"); await chatReady();
    fireEvent.click(screen.getByRole("button", { name: "资料" }));
    const drawer = screen.getByRole("dialog", { name: "报告阅读面板" });
    fireEvent.click(await within(drawer).findByRole("button", { name: "在资料栏新建项目" }));
    fireEvent.keyDown(within(drawer).getByRole("textbox", { name: "项目名称" }), { key: "Escape" });
    fireEvent.click(within(drawer).getByRole("button", { name: "打开项目：Project A" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1"));
    expect(await screen.findByRole("dialog", { name: "报告阅读面板" })).toBe(drawer);
    expect(within(drawer).getByRole("tab", { name: "项目资料", selected: true })).toBeTruthy();
    await waitFor(() => expect(calls("/api/agent/projects/p1/evidence")).toHaveLength(1));
  });
  it("creates the first project in the materials tab and opens its collection", async () => {
    projects = []; sessions = []; jobs = [];
    show("/research"); await chatReady(); openReportPane();
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const panel = within(screen.getByRole("tabpanel", { name: "项目资料" }));
    fireEvent.click(await panel.findByRole("button", { name: "在资料栏新建项目" }));
    fireEvent.change(panel.getByRole("textbox", { name: "项目名称" }), { target: { value: "  推理优化  " } });
    fireEvent.click(panel.getByRole("button", { name: "创建项目" }));
    await waitFor(() => expect(calls("/api/agent/projects/p3/evidence")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p3"));
    expect(screen.getByRole("button", { name: "推理优化" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "项目资料", selected: true })).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
  it("disables report operations and references when project reports are excluded", async () => {
    show(); await ready(); fireEvent.click(sourceSwitch("项目报告"));
    await waitFor(() => expect(sourceSwitch("项目报告").getAttribute("aria-checked")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" })); searchMention("报告");
    expect(screen.getByRole("group", { name: "操作" })).toBeTruthy(); expect(screen.getByRole("group", { name: "引用" })).toBeTruthy();
    for (const name of ["@拆解报告", "@跨报告对比", "@报告：同名报告"]) {
      const option = screen.getAllByRole("option", { name })[0]; expect(option.getAttribute("aria-disabled")).toBe("true");
      expect(option.getAttribute("title")).toContain("开启项目报告"); fireEvent.click(option);
    }
    searchMention("深度研究"); expect(document.querySelector('.wb-agent-skill-pill[data-kind="skill"]')).toBeNull(); expect(turnPosts()).toHaveLength(0);
    expect(screen.getByRole("option", { name: "@深度研究" }).getAttribute("aria-disabled")).toBe("false");
  });
  it("shows a read-only default source range for unassigned conversations", async () => {
    show("/research?session=solo"); await ready(); openSources();
    expect(screen.getByText(/未归入项目的对话使用默认资料范围/)).toBeTruthy();
    for (const control of screen.getAllByRole("switch") as HTMLButtonElement[]) expect(control.disabled).toBe(true);
    expect(calls(/\/settings$/, "PATCH")).toHaveLength(0);
  });
  it("fills examples without submitting and keeps the draft through sidebar collapse", async () => {
    show(); await ready();
    fireEvent.click(screen.getByRole("button", { name: "总结本项目最新报告的关键结论" }));
    expect(composer().value).toBe("总结本项目最新报告的关键结论"); await waitFor(() => expect(document.activeElement).toBe(composer())); expect(turnPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "折叠侧栏" }));
    expect(currentWorkspace().getAttribute("data-sidebar-collapsed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    expect(currentWorkspace().getAttribute("data-sidebar-collapsed")).toBe("false"); expect(composer().value).toBe("总结本项目最新报告的关键结论");
  });
  it("offers a general prompt and takes an unassigned user to the project picker", async () => {
    show("/research"); await ready();
    expect(screen.queryByRole("button", { name: "总结本项目最新报告的关键结论" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "如何把一个研究方向拆成可验证的问题？" }));
    expect(composer().value).toBe("如何把一个研究方向拆成可验证的问题？");
    fireEvent.click(screen.getByRole("button", { name: "折叠侧栏" }));
    fireEvent.click(screen.getByRole("button", { name: "选择项目以使用报告" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Project A" })));
    expect(turnPosts()).toHaveLength(0);
  });
  it("shows a generation action when no current project report can be cited", async () => {
    jobs = [
      { ...report(), reportArchived: true }, { ...report("j2"), userReadableUntil: stamp },
      { ...report("j3"), deleteState: "pending" }, { ...report("j4"), status: "running" },
      { ...report("j5"), reportExpired: true }, { ...report("j6"), report: undefined }, report("j7"),
      { ...report("j8"), deleteState: "complete" }, report("foreign", "p2", 9),
    ];
    // A stale or mixed response must not bypass the active project's citation scope.
    vi.mocked(api.jobs).mockResolvedValue({ items: jobs, total: jobs.length, offset: 0, limit: 20 });
    show(undefined, { deletedReports: new Set(["j7"]) }); await ready();
    expect(screen.getByText(/可引用 0 份在线报告，归档原文不参与/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "总结本项目最新报告的关键结论" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    expect(screen.queryByRole("group", { name: "引用" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    fireEvent.click(screen.getByRole("button", { name: "生成一份深度研究报告" }));
    expect(composer().value).toBe("探索一个新的研究方向"); expect(screen.getByRole("button", { name: "移除技能：深度研究" })).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
  it("expires compact mention options and homepage examples together without another report fetch", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(stamp));
    jobs = [
      { ...report(), userReadableUntil: new Date(Date.parse(stamp) + 1000).toISOString() },
      { ...report("j2", "p1", 2), userReadableUntil: new Date(Date.parse(stamp) + 2000).toISOString() },
    ];
    show();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await flush();
    expect(composer().disabled).toBe(false);
    searchMention("报告：");
    expect(screen.getAllByRole("option", { name: "@报告：同名报告" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "对比两份报告的主要发现" })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByRole("option", { name: "@报告：同名报告" }).getAttribute("aria-description")).toBe("报告 #2");
    expect(screen.getByText(/可引用 1 份在线报告/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "对比两份报告的主要发现" })).toBeNull();
    expect(screen.getByRole("button", { name: "总结本项目最新报告的关键结论" })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByRole("option", { name: "@报告：同名报告" })).toBeNull();
    expect(screen.getByText(/可引用 0 份在线报告/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "总结本项目最新报告的关键结论" })).toBeNull();
    expect(screen.getByRole("button", { name: "生成一份深度研究报告" })).toBeTruthy();
    expect(api.jobs).toHaveBeenCalledTimes(1);
    expect(turnPosts()).toHaveLength(0);
  });
  it("keeps late reads out of the new project's one-report example and submits its exact reference", async () => {
    const late = deferred<Awaited<ReturnType<WorkbenchApi["jobs"]>>>();
    const page = (items: Job[]) => ({ items, total: items.length, offset: 0, limit: 20 });
    vi.mocked(api.jobs).mockImplementation(id => id === "p1" ? late.promise : Promise.resolve(page([{ ...report("b1", "p2", 3), reportVersion: "b-v1" }])));
    show(); await ready();
    expect(screen.queryByText(/可引用 0 份/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "B 对话" })); await flush();
    await act(async () => late.resolve(page([report(), report("a2")])));
    expect(await screen.findByText(/「Project B」可引用 1 份.*需要第二份/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "对比两份报告的主要发现" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "总结本项目最新报告的关键结论" }));
    expect(screen.getByRole("button", { name: "移除引用：#3 · 同名报告" })).toBeTruthy();
    expect(turnPosts()).toHaveLength(0); fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(String(turnPosts()[0][0])).toContain("/sessions/s3/turns");
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ tool: "decompose_report", references: [{ reportId: "b1", studyId: "p2", reportVersion: "b-v1" }] });
  });
  it("offers reports from every page, selects the latest by date, and confirms replacement of an existing draft", async () => {
    const records = [report("first"), { ...report("latest", "p1", 2), completedAt: "2026-12-03T09:00:00Z" }, report("third", "p1", 3)];
    vi.mocked(api.jobs).mockImplementation(async (_id, offset = 0) => ({ items: records.slice(offset, offset + 1), total: records.length, offset, limit: 1 }));
    show(); await ready();
    expect(await screen.findByText(/可引用 3 份在线报告/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "总结本项目最新报告的关键结论" }));
    expect(document.querySelector('[data-ref-id="report:latest"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对比两份报告的主要发现" }));
    let dialog = screen.getByRole("dialog", { name: "选择对比报告" });
    expect(within(dialog).getByText("项目 · Project A")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(composer().value).toBe("总结本项目最新报告的关键结论");
    fireEvent.click(screen.getByRole("button", { name: "对比两份报告的主要发现" }));
    dialog = screen.getByRole("dialog", { name: "选择对比报告" });
    const choose = (label: string, value: string) => fireEvent.change(within(dialog).getByRole("combobox", { name: label }), { target: { value } });
    choose("第二份报告", "report:latest");
    const apply = within(dialog).getByRole("button", { name: "替换现有草稿" }) as HTMLButtonElement; expect(apply.disabled).toBe(true);
    choose("第一份报告", "report:first"); choose("第二份报告", "report:third"); fireEvent.click(apply);
    expect(turnPosts()).toHaveLength(0); expect(document.querySelector('[data-ref-id="report:latest"]')).toBeNull();
    expect(composer().value).toBe("对比两份报告的主要发现");
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ tool: "compare_reports", references: [
      { reportId: "first", studyId: "p1", label: "#1 · 同名报告" }, { reportId: "third", studyId: "p1", label: "#3 · 同名报告" },
    ] });
  });
  it("offers an actionable retry on a failed report list and source settings when reports are excluded", async () => {
    // A stalled second page must not advertise a partial count as authoritative.
    vi.mocked(api.jobs).mockResolvedValueOnce({ items: [report()], total: 2, limit: 1, offset: 0 })
      .mockResolvedValueOnce({ items: [], total: 2, limit: 1, offset: 1 });
    show(); await ready();
    expect(screen.queryByText(/可引用 1 份/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "重新加载项目资料" }));
    await screen.findByText(/可引用 2 份在线报告/);
    fireEvent.click(sourceSwitch("项目报告"));
    await waitFor(() => expect(sourceSwitch("项目报告").getAttribute("aria-checked")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" }));
    expect(screen.queryByRole("button", { name: "总结本项目最新报告的关键结论" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "设置使用范围" }));
    expect(screen.getByRole("dialog", { name: "使用范围" })).toBeTruthy();
  });
  it("keeps project deletion inside a keyboard menu and requires a second confirmation", async () => {
    show(); await ready(); const remove = vi.mocked(api.deleteStudy);
    expect(screen.queryByRole("menuitem", { name: "删除项目" })).toBeNull();
    const trigger = screen.getByRole("button", { name: "项目操作：Project A" });
    fireEvent.click(trigger); const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "在此项目新建对话" }));
    fireEvent.keyDown(menu, { key: "End" }); expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "删除项目" }));
    fireEvent.keyDown(menu, { key: "Escape" }); expect(screen.queryByRole("menu")).toBeNull(); expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger); fireEvent.click(screen.getByRole("menuitem", { name: "删除项目" }));
    expect(remove).not.toHaveBeenCalled(); fireEvent.click(screen.getByRole("button", { name: "取消删除" })); expect(remove).not.toHaveBeenCalled();
    fireEvent.click(trigger); fireEvent.click(screen.getByRole("menuitem", { name: "删除项目" })); fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("p1"));
  });
  it("toggles an empty report drawer and closes it with Escape", async () => {
    vi.stubGlobal("innerWidth", 1024);
    show(); await ready(); expect(currentWorkspace().getAttribute("data-reader-open")).toBe("false");
    openReportPane();
    expect(currentWorkspace().getAttribute("data-reader-open")).toBe("true");
    fireEvent.keyDown(screen.getByRole("dialog", { name: "报告阅读面板" }), { key: "Escape" });
    expect(currentWorkspace().getAttribute("data-reader-open")).toBe("false");
  });
  it("opens the report column by default on wide displays", async () => {
    vi.stubGlobal("innerWidth", 1440); show(); await ready();
    expect(currentWorkspace().getAttribute("data-reader-open")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "收起报告栏" }));
    expect(currentWorkspace().getAttribute("data-reader-open")).toBe("false");
  });
  it.each([
    ["active_execution_limit", "已有问答正在执行或收尾，请等它结束后再发送。"],
    ["daily_quota_limit", "今日剩余问答额度不足，请在每日额度重置后再发送。"],
    ["future_reason", "当前可用额度不足，请查看用量或联系管理员。"],
  ])("shows the admission reason %s returned by the create endpoint", async (reason, message) => {
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST"
      ? json({ detail: { code: "quota_exceeded", message: "The configured quota has been reached.", reason } }, 429) : undefined;
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "测试问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(turnPosts()).toHaveLength(1);
    expect(calls(/\/events$/)).toHaveLength(0);
    expect(composer().value).toBe("测试问题");
  });
  it("shows a stream rate limit on the accepted turn without resending", async () => {
    intercept = path => path.endsWith("/events")
      ? json({ detail: { code: "rate_limited", message: "Please wait before trying again." } }, 429) : undefined;
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "测试问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText(/连接.*频繁/)).toBeTruthy();
    expect(calls(/\/events$/)).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "重新发送" })).toBeNull();
  });
  it("keeps a friendly backend quota failure after quota cards are removed", async () => {
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? json({ detail: { code: "quota_exceeded", message: "当前请求次数较多，请稍后再试。" } }, 429) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "测试问题" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "达到使用上限" }); expect(turnPosts()).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "研究和 Agent 用量" })).toBeNull();
  });
});

describe("project tree, isolation, settings, usage and viewer permissions", () => {
  it.each(["unsent", "quota", "network"] as const)("restores the %s composer after leaving its conversation (#176)", async scenario => {
    show(); await ready();
    const button = (name: string) => screen.getByRole("button", { name });
    const snapshot = () => ({
      text: composer().value,
      skill: !!screen.queryByRole("button", { name: "移除技能：检索笔记" }),
      reference: !!screen.queryByRole("button", { name: "移除引用：同名报告" }),
    });
    const draft = { text: "核对这份报告", skill: true, reference: true };
    searchMention("检索笔记"); fireEvent.click(screen.getByRole("option", { name: "@检索笔记" }));
    searchMention("报告："); fireEvent.click(screen.getAllByRole("option", { name: "@报告：同名报告" })[0]);
    fireEvent.change(composer(), { target: { value: draft.text } });
    if (scenario !== "unsent") {
      intercept = (path, init) => {
        if (!path.endsWith("/turns") || init.method !== "POST") return;
        if (scenario === "network") throw new TypeError("connection lost");
        return json({ detail: { code: "quota_exceeded" } }, 429);
      };
      fireEvent.click(button("发送"));
      await screen.findByRole("heading", { name: scenario === "quota" ? "达到使用上限" : "发送结果待确认" });
    }
    openSources(); fireEvent.click(button("关闭使用范围"));
    expect(snapshot()).toEqual(draft);
    if (scenario === "quota") {
      fireEvent.click(button("项目操作：Project B")); fireEvent.click(screen.getByRole("menuitem", { name: /使用范围/ }));
      fireEvent.click(button("关闭使用范围"));
    } else {
      fireEvent.click(button("A 第二对话"));
    }
    await flush();
    expect(snapshot()).toEqual({ text: "", skill: false, reference: false });
    fireEvent.change(composer(), { target: { value: "另一份草稿" } });
    fireEvent.click(button("A 第一对话")); await flush();
    expect(snapshot()).toEqual(draft);
    expect(turnPosts()).toHaveLength(scenario === "unsent" ? 0 : 1);
    if (scenario === "network") expect(composer().disabled).toBe(true);
    if (scenario === "quota") {
      intercept = undefined;
      fireEvent.click(button("发送")); await waitFor(() => expect(turnPosts()).toHaveLength(2));
      expect(turnPosts()[1][1]?.body).toEqual(turnPosts()[0][1]?.body);
    }
  });
  it("leaves a saved thread with no messages and opens a fresh draft in its project", async () => {
    show(); await ready();
    expect(details.s1.messages).toHaveLength(0);
    const fresh = screen.getByRole("button", { name: "新建对话" });
    const label = fresh.textContent;
    fireEvent.click(fresh);
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&draft=new");
    expect(screen.getByRole("button", { name: "A 第一对话" }).hasAttribute("aria-current")).toBe(false);
    expect(fresh.textContent).not.toBe(label);
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0);
  });
  it("gives repeat feedback on a blank page without creating empty threads or losing the draft", async () => {
    projects = []; sessions = []; jobs = [];
    show("/research"); await chatReady();
    expect(screen.queryByRole("button", { name: "选择新对话的项目" })).toBeNull();
    const fresh = screen.getByRole("button", { name: "新建对话" });
    const original = fresh.textContent;
    fireEvent.click(fresh);
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    const opened = fresh.textContent;
    expect(opened).not.toBe(original);
    fireEvent.click(fresh);
    expect(fresh.textContent).not.toBe(opened);
    const repeated = fresh.textContent;
    fireEvent.change(composer(), { target: { value: "保留未发送的问题" } });
    fireEvent.click(fresh);
    expect(fresh.textContent).not.toBe(repeated);
    expect(composer().value).toBe("保留未发送的问题");
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0);
  });
  it("closes only the project menu on Escape, then starts in the chosen project from the drawer", async () => {
    vi.stubGlobal("innerWidth", 390);
    show(); await chatReady();
    fireEvent.click(screen.getByRole("button", { name: "打开项目与对话" }));
    const drawer = screen.getByRole("dialog", { name: "项目与对话" });
    const toggle = within(drawer).getByRole("button", { name: "选择新对话的项目" });
    fireEvent.click(toggle);
    const item = within(drawer).getByRole("menuitem", { name: "Project A" });
    expect(item.getAttribute("aria-current")).toBe("true");
    fireEvent.keyDown(item, { key: "Escape" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    expect(screen.getByRole("dialog", { name: "项目与对话" })).toBe(drawer);
    fireEvent.click(toggle);
    fireEvent.click(within(drawer).getByRole("menuitem", { name: "Project B" }));
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(screen.queryByRole("dialog", { name: "项目与对话" })).toBeNull();
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p2&draft=new");
    expect(turnPosts()).toHaveLength(0);
  });
  it("keeps an unsent project draft separate from a newly created conversation (#176)", async () => {
    show("/research?project=p1"); await ready();
    fireEvent.change(composer(), { target: { value: "项目中的未发送问题" } });
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect(composer().value).toBe("");
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Project A" })); await flush();
    expect(composer().value).toBe("项目中的未发送问题");
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    await flush(); expect(composer().value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Project A" })); await flush();
    expect(composer().value).toBe("");
  });
  it("retains the draft's exact report reference after browsing a different report and switching projects (#176)", async () => {
    show("/research?project=p1&session=s1&job=j1"); await ready();
    const button = (name: string) => screen.getByRole("button", { name });
    searchMention("检索笔记"); fireEvent.click(screen.getByRole("option", { name: "@检索笔记" }));
    searchMention("报告："); fireEvent.click(screen.getAllByRole("option", { name: "@报告：同名报告" })[0]);
    const referenceId = document.querySelector(".wb-agent-composer [data-ref-id]")!.getAttribute("data-ref-id");
    expect(referenceId).toMatch(/^report:j1/);
    fireEvent.change(composer(), { target: { value: "核对第一份报告" } });
    fireEvent.change(screen.getByRole("combobox", { name: "项目报告" }), { target: { value: "j2" } });
    await waitFor(() => expect(api.report).toHaveBeenCalledWith("p1", "j2", "html", expect.any(AbortSignal)));
    fireEvent.click(screen.getByTitle("收起报告"));
    fireEvent.click(button("B 对话")); await flush(); expect(composer().value).toBe("");
    fireEvent.click(button("A 第一对话")); await ready();
    expect(composer().value).toBe("核对第一份报告");
    expect(button("移除技能：检索笔记")).toBeTruthy();
    expect(document.querySelector(".wb-agent-composer [data-ref-id]")?.getAttribute("data-ref-id")).toBe(referenceId);
    fireEvent.change(composer(), { target: { value: "继续编辑第一份报告的问题" } });
    fireEvent.click(button("发送")); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    const input = JSON.parse(String(turnPosts()[0][1]?.body));
    expect(input.message).toBe("继续编辑第一份报告的问题"); expect(input.tool).toBe("note_lookup");
    expect(input.references).toHaveLength(1); expect(input.references[0]).toMatchObject({ id: referenceId, reportId: "j1", studyId: "p1" });
  });
  it("renders project threads and standalone sessions, and collapses/searches groups", async () => {
    show(); await ready();
    expect(screen.getByRole("button", { name: "A 第一对话" })).toBeTruthy(); expect(screen.getByRole("button", { name: "A 第二对话" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "独立对话" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "折叠项目：Project A" })); expect(screen.queryByRole("button", { name: "A 第一对话" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开项目：Project A" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索项目和对话名称" }), { target: { value: "第二对话" } });
    expect(screen.getByRole("button", { name: "A 第二对话" })).toBeTruthy(); expect(screen.queryByRole("button", { name: "B 对话" })).toBeNull();
  });
  it("opens separate questions in one request and keeps project reports after renaming and deleting a session", async () => {
    show("/research?project=p1"); await ready();
    fireEvent.click(screen.getByRole("button", { name: "项目操作：Project A" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在此项目新建对话" }));
    await flush(); expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    fireEvent.change(composer(), { target: { value: "待发送草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "新建对话" })); await flush();
    expect(composer().value).toBe("待发送草稿"); expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    const channel = await send("请创建对话");
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(JSON.parse(String(calls("/api/agent/turns", "POST")[0][1]?.body))).toMatchObject({ studyId: "p1", message: "请创建对话" });
    fireEvent.click(screen.getByRole("button", { name: "对话操作：新对话" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名对话：新对话" }));
    fireEvent.change(screen.getByRole("textbox", { name: "重命名对话" }), { target: { value: "已改名" } }); fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    await screen.findByRole("button", { name: "已改名" }); expect(JSON.parse(String(calls("/api/agent/sessions/new1", "PATCH")[0][1]?.body))).toEqual({ title: "已改名" });
    fireEvent.click(screen.getByRole("button", { name: "对话操作：已改名" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除对话：已改名" })); const dialog = screen.getByRole("alertdialog", { name: "确认删除" });
    expect(calls("/api/agent/sessions/new1", "DELETE")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "取消删除" })); expect(calls("/api/agent/sessions/new1", "DELETE")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "对话操作：已改名" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除对话：已改名" })); fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "已改名" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "新建对话" })); await flush(); expect(calls("/api/agent/turns", "POST")).toHaveLength(1);
    await send("第二个对话"); await waitFor(() => expect(calls("/api/agent/turns", "POST")).toHaveLength(2));
    expect(JSON.parse(String(calls("/api/agent/turns", "POST")[1][1]?.body)).studyId).toBe("p1"); expect(jobs).toHaveLength(2);
  });
  it("refreshes the active title at settlement without listing on send", async () => {
    const list = sessions.find(item => item.sessionId === "s1")!;
    list.title = "新对话"; details.s1.title = "新对话";
    show(); await waitFor(() => expect(composer().disabled).toBe(false)); await flush();
    const before = fetcher.mock.calls.filter(([url]) => String(url).startsWith("/api/agent/workspace")).length;
    list.title = details.s1.title = "KV cache 量化方案";
    fireEvent.change(composer(), { target: { value: "比较 KV cache 量化方案" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(channels).toHaveLength(1));
    expect(fetcher.mock.calls.filter(([url]) => String(url).startsWith("/api/agent/workspace"))).toHaveLength(before);
    await emit(channels[0], "turn.completed", { status: "completed", settlementState: "settled" });
    await waitFor(() => expect(screen.getByRole("button", { name: "重命名当前对话" }).textContent).toBe("KV cache 量化方案"));
    expect(screen.getByRole("button", { name: "KV cache 量化方案" })).toBeTruthy();
  });
  it("clears Project A references/drafts and rejects stale reader callbacks after selecting B", async () => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer }); await ready(); const stale = reportSlot!.agent;
    act(() => stale.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "A 的私密问题" }));
    act(() => stale.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "A 的私密研究草稿" }));
    expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy(); expect(screen.getByRole("textbox", { name: "研究问题" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Project B" })); await flush();
    expect(composer().value).toBe(""); expect(document.querySelector(".wb-agent-skill-pill")).toBeNull();
    expect(document.querySelector(".wb-agent-reference-chip")).toBeNull(); expect(screen.queryByRole("region", { name: "深度研究确认" })).toBeNull();
    act(() => {
      stale.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "迟到的 A 问题" });
      stale.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "迟到的 A 研究" }); stale.onSelectSection!(sectionRef);
    });
    expect(composer().value).toBe(""); expect(document.querySelector(".wb-agent-skill-pill")).toBeNull();
    expect(document.querySelector(".wb-agent-reference-chip")).toBeNull(); expect(document.body.textContent).not.toContain("A 的私密研究草稿");
    expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0); expect(screen.getByTestId("location").textContent).toBe("/research?project=p2");
  });
  it("fences late project reads, including clients that ignore their AbortSignal", async () => {
    const late = deferred<{ items: Job[]; total: number; offset: number; limit: number }>();
    vi.mocked(api.jobs).mockImplementation(id => id === "p1" ? late.promise : Promise.resolve({ items: [report("b-job", "p2")], total: 1, offset: 0, limit: 20 }));
    show(); await ready(); const oldSignal = vi.mocked(api.jobs).mock.calls.find(call => call[0] === "p1")![2];
    fireEvent.click(screen.getByRole("button", { name: "Project B" })); expect(oldSignal?.aborted).toBe(true);
    await act(async () => late.resolve({ items: [report("private-a")], total: 1, offset: 0, limit: 20 })); await flush();
    expect(screen.queryByRole("button", { name: /private-a/ })).toBeNull();
    expect(calls("/api/agent/projects/p2/settings")).toHaveLength(1);
    searchMention("报告：");
    expect(screen.getAllByRole("option").filter(option => option.textContent?.startsWith("@报告："))).toHaveLength(1);
  });
  it.each(["success", "failure"] as const)("fences late settings and report %s after switching conversations in the same project", async outcome => {
    const oldSettings = deferred<ProjectKnowledgeSettings>();
    const oldJobs = deferred<Awaited<ReturnType<WorkbenchApi["jobs"]>>>();
    const getSettings = vi.spyOn(WorkbenchAgentApi.prototype, "getProjectSettings").mockImplementationOnce(() => oldSettings.promise.then(value => {
      if (outcome === "failure") throw new Error("old settings failed");
      return value;
    }));
    vi.mocked(api.jobs).mockImplementationOnce(() => oldJobs.promise.then(value => {
      if (outcome === "failure") throw new Error("old report list failed");
      return value;
    }));
    settings.p1 = { ...DEFAULT_PROJECT_SETTINGS, use_reports: false };
    jobs = [{ ...report("fresh"), query: "当前会话核对的报告" }];
    show(); await ready();
    const settingsSignal = getSettings.mock.calls[0][1], jobsSignal = vi.mocked(api.jobs).mock.calls[0][2];
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    expect(settingsSignal?.aborted).toBe(true); expect(jobsSignal?.aborted).toBe(true);
    expect(getSettings).toHaveBeenCalledTimes(2); expect(api.jobs).toHaveBeenCalledTimes(2);
    const control = sourceSwitch("项目报告");
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("false"));
    await act(async () => {
      oldSettings.resolve({ ...DEFAULT_PROJECT_SETTINGS });
      oldJobs.resolve({ items: [{ ...report("stale"), query: "旧会话迟到的报告" }], total: 1, offset: 0, limit: 20 });
    });
    expect(control.getAttribute("aria-checked")).toBe("false"); expect((control as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" }));
    await openReportHistory();
    expect(screen.getByRole("button", { name: /报告 #1 · 当前会话核对的报告/ })).toBeTruthy();
    expect(screen.queryByText("旧会话迟到的报告")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试同步" })).toBeNull();
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s2");
  });
  it("GETs settings and PATCHes exactly one of the four fields per toggle", async () => {
    show(); await ready(); const switches = [
      ["项目报告", "use_reports", false], ["笔记", "use_notes", false],
      ["我的记忆", "use_global_memory", false], ["公开日报", "use_public_daily", false],
    ] as const;
    for (const [label, key, checked] of switches) {
      const control = sourceSwitch(label); await waitFor(() => expect((control as HTMLButtonElement).disabled).toBe(false));
      expect(control.getAttribute("aria-checked")).toBe(String(!checked)); fireEvent.click(control);
      await waitFor(() => expect(control.getAttribute("aria-checked")).toBe(String(checked)));
      const patches = calls("/api/agent/projects/p1/settings", "PATCH"); expect(JSON.parse(String(patches.at(-1)![1]?.body))).toEqual({ [key]: checked });
    }
    expect(calls("/api/agent/projects/p1/settings", "GET")).toHaveLength(1); expect(calls("/api/agent/projects/p1/settings", "PATCH")).toHaveLength(4);
  });
  it("blocks sending and context adoption from a mismatched project/session URL, including refresh", async () => {
    details.s1.messages = [{ messageId: "private-a", turnId: "old", sessionId: "s1", role: "assistant", body: "PROJECT_A_PRIVATE_HISTORY", sourceRefs: [], createdAt: stamp }];
    show("/research?project=p2&session=s1"); const retry = await screen.findByRole("button", { name: "重新读取对话" });
    expect(composer().disabled).toBe(true); expect(document.body.textContent).not.toContain("PROJECT_A_PRIVATE_HISTORY"); expect(turnPosts()).toHaveLength(0);
    fireEvent.click(retry); await flush();
    expect(composer().disabled).toBe(true); expect(document.body.textContent).not.toContain("PROJECT_A_PRIVATE_HISTORY"); expect(turnPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "B 对话" })); await ready(); expect(composer().value).toBe("");
    await send("Project B 新问题"); expect(new URL(String(turnPosts()[0][0]), "https://fixture.test").pathname).toBe("/api/agent/sessions/s3/turns");
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).references).toEqual([]);
  });
  it("hides quota cards while preserving usage reads and integer nano-USD formatting", async () => {
    show(); await ready(); expect(screen.queryByRole("region", { name: "研究和 Agent 用量" })).toBeNull();
    expect(calls("/api/agent/usage").length).toBeGreaterThan(0);
    expect(screen.queryByText("Track 1 Deep Research")).toBeNull(); expect(screen.queryByText("Track 2 Agent")).toBeNull();
    expect(formatNusd(1_250_000_000)).toBe("$1.25"); expect(formatNusd(0)).toBe("$0.00");
  });
  it("blocks all knowledge writes, sending, and research confirmation for viewers", async () => {
    cards = [researchCard()]; show(undefined, { session: login("viewer", 2, "viewer") });
    await screen.findByRole("region", { name: "深度研究确认" }); await waitFor(() => expect(allSourceSwitches()).toHaveLength(4));
    expect(document.body.textContent).toContain("当前账号为只读权限");
    for (const control of allSourceSwitches() as HTMLButtonElement[]) { expect(control.disabled).toBe(true); fireEvent.click(control); }
    expect(composer().disabled).toBe(true); expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    const start = screen.getByRole("button", { name: "开始研究" }); fireEvent.click(start); fireEvent.click(start);
    expect(calls(/\/settings$/, "PATCH")).toHaveLength(0); expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
  });
  it("blocks knowledge writes, sending, research confirmation and file mutations for read-only accounts", async () => {
    cards = [researchCard()];
    localFileFixtures = [{ fileId: "ro1", filename: "已有文献.txt", format: "txt", byteLength: 42, state: "ready", phase: "complete", parseVersion: "v1", error: null,
      bindings: [{ bindingId: "b1", scope: "session", sessionId: "s1" }], coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] }, createdAt: 0, updatedAt: 0 }];
    show(undefined, { session: login("owner-a", 2, "researcher", true) });
    await screen.findByRole("region", { name: "深度研究确认" }); await waitFor(() => expect(allSourceSwitches()).toHaveLength(4));
    expect(document.body.textContent).toContain("当前账号仅供浏览验收，不能修改数据或启动任务。");
    for (const control of allSourceSwitches() as HTMLButtonElement[]) { expect(control.disabled).toBe(true); fireEvent.click(control); }
    expect(composer().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "上传文献" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    const start = screen.getByRole("button", { name: "开始研究" }); fireEvent.click(start); fireEvent.click(start);
    expect(calls(/\/settings$/, "PATCH")).toHaveLength(0); expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
    expect((screen.getByRole("button", { name: "重命名当前对话" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" }));
    openSources(); fireEvent.click(screen.getByRole("button", { name: "文件管理" }));
    await act(async () => { await import("./WorkbenchLocalFilesPanel"); });
    const manager = await screen.findByRole("dialog", { name: "文件管理" });
    const card = await within(manager).findByRole("article", { name: "已有文献.txt" });
    expect((within(manager).getByRole("button", { name: "上传文献" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(card).getByRole("button", { name: /展开/ }));
    expect(within(card).queryByRole("button", { name: "删除文件" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "撤销关联" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "重试处理" })).toBeNull();
  });
  it("keeps write controls enabled for ordinary researchers", async () => {
    show(); await ready();
    expect(composer().disabled).toBe(false);
    expect((screen.getByRole("button", { name: "上传文献" }) as HTMLButtonElement).disabled).toBe(false);
    expect((sourceSwitch("项目报告") as HTMLButtonElement).disabled).toBe(false);
  });
  it("shows the server quota once in the research confirmation", async () => {
    cards = [researchCard()];
    show();
    const card = await screen.findByRole("region", { name: "深度研究确认" });
    expect(await within(card).findByText(`今日研究额度剩余 ${cards[0].quota!.remainingDaily} 次`)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "研究和 Agent 用量" })).toBeNull();
  });
});

describe("@ composer, structured reference identity and reader callbacks", () => {
  it("supports ArrowDown/ArrowUp/Enter/Tab/Escape without auto-sending", async () => {
    show(); await ready(); const input = composer();
    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
    expect(screen.getByRole("listbox", { name: "技能与引用" })).toBeTruthy(); expect(screen.getByRole("option", { name: "@深度研究" }).getAttribute("aria-selected")).toBe("false");
    fireEvent.keyDown(input, { key: "ArrowDown" }); expect(screen.getByRole("option", { name: "@深度研究" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" }); expect(screen.getByRole("option", { name: "@精读论文" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowUp" }); expect(screen.getByRole("option", { name: "@深度研究" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" }); fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByRole("listbox")).toBeNull(); expect(document.querySelector('[data-kind="skill"]')?.textContent).toContain("精读论文"); expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "@跨报告", selectionStart: 4 } }); fireEvent.keyDown(input, { key: "Tab" });
    expect(document.querySelector('[data-kind="skill"]')?.textContent).toContain("跨报告对比");
    fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull(); expect(input.value).toBe("@"); expect(turnPosts()).toHaveLength(0);
  });
  it("keeps a long reference title on one truncated line with the full text in title", async () => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer }); await ready();
    act(() => reportSlot!.agent.onSelectSection!(sectionRef)); await flush();
    searchMention("报告：");
    await flush();
    fireEvent.click(screen.getAllByRole("option", { name: /@报告/ })[0]);
    const chip = document.querySelector(".wb-agent-reference-chip") as HTMLElement;
    expect(chip.getAttribute("title")).toBe("同名报告");
    expect(chip.querySelector("span")?.textContent).toBe("同名报告");
  });
  it("keeps the picker open while an IME composition cancels with Escape", async () => {
    show(); await ready(); const input = composer();
    fireEvent.change(input, { target: { value: "@检", selectionStart: 2 } }); await flush();
    expect(screen.getByRole("listbox", { name: "技能与引用" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(screen.getByRole("listbox", { name: "技能与引用" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
  it("keeps a literal @ handle that matched no option", async () => {
    show(); await ready(); const input = composer();
    fireEvent.change(input, { target: { value: "解释 @torch.compile", selectionStart: 17 } }); await flush();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("解释 @torch.compile");
    fireEvent.blur(input);
    expect(input.value).toBe("解释 @torch.compile");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).message).toBe("解释 @torch.compile");
  });
  it("only picks a skill on plain Enter without sending", async () => {
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "@检索笔", selectionStart: 4 } }); await flush();
    fireEvent.keyDown(composer(), { key: "Enter" });
    expect(document.querySelector('[data-kind="skill"]')?.textContent).toContain("检索笔记");
    expect(turnPosts()).toHaveLength(0);
  });
  it("sends the draft verbatim when the picker is still open", async () => {
    show(); await ready(); const input = composer();
    fireEvent.change(input, { target: { value: "解释这份报告 @检索笔", selectionStart: 11 } }); await flush();
    expect(screen.getByRole("listbox", { name: "技能与引用" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).message).toBe("解释这份报告 @检索笔");
    expect(document.querySelector('[data-kind="skill"]')).toBeNull();
  });
  it("sends a bare @ token instead of dropping it", async () => {
    show(); await ready(); const input = composer();
    fireEvent.change(input, { target: { value: "@深度研究", selectionStart: 5 } }); await flush();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).message).toBe("@深度研究");
  });
  it("sends on Ctrl+Enter instead of picking a skill", async () => {
    show(); await ready(); const input = composer();
    fireEvent.change(input, { target: { value: "帮我查笔记 @检索笔", selectionStart: 10 } }); await flush();
    expect(screen.getByRole("listbox", { name: "技能与引用" })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).message).toBe("帮我查笔记 @检索笔");
    expect(document.querySelector('[data-kind="skill"]')).toBeNull();
  });
  it("dismisses the skill picker on an outside click or a second @ click without selecting", async () => {
    show(); await ready();
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    expect(screen.getByRole("listbox", { name: "技能与引用" })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    expect(screen.getByRole("listbox", { name: "技能与引用" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    expect(screen.queryByRole("listbox")).toBeNull(); expect(turnPosts()).toHaveLength(0);
  });
  it("moves the selected skill into the composer footer as a capsule", async () => {
    show(); await ready();
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
    const pill = document.querySelector('[data-kind="skill"]') as HTMLElement;
    expect(pill.textContent).toContain("深度研究");
    expect(pill.closest(".wb-agent-composer-controls")).toBeTruthy();
    expect(document.querySelector(".wb-agent-reference-bar")?.textContent).not.toContain("深度研究");
  });
  it.each([["@拆解报告", "decompose_report"], ["@跨报告对比", "compare_reports"], ["@检索笔记", "note_lookup"]] as const)("sends %s with the exact report/section coordinates", async (label, tool) => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer }); await ready();
    act(() => reportSlot!.agent.onSelectSection!(sectionRef)); await flush();
    fireEvent.change(composer(), { target: { value: label, selectionStart: label.length } }); fireEvent.click(screen.getByRole("option", { name: label }));
    searchMention("报告：");
    const reportOptions = screen.getAllByRole("option", { name: "@报告：同名报告" }); expect(reportOptions).toHaveLength(2); fireEvent.click(reportOptions[0]);
    searchMention("章节："); fireEvent.click(screen.getByRole("option", { name: "@章节：同名章节" }));
    expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy(); await send("按结构化引用分析");
    const input = JSON.parse(String(turnPosts()[0][1]?.body)); expect(input).toEqual({ message: "按结构化引用分析", tool, ...(tool === "note_lookup" ? {} : { arguments: {} }), references: [
      sectionRef,
    ] });
    expect(turnPosts()[0][1]?.headers).toMatchObject({ "X-CSRF-Token": "fixture-csrf", "Idempotency-Key": expect.any(String) });
  });
  it("removes chips by stable ID even when report titles are identical", async () => {
    show(); await ready();
    for (let index = 0; index < 2; index++) { searchMention("报告："); fireEvent.click(screen.getAllByRole("option", { name: "@报告：同名报告" })[index]); }
    expect(document.querySelectorAll('.wb-agent-composer [data-kind="report"]')).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "移除引用：同名报告" })[0]); await send();
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).references.map((ref: StructuredReferenceChip) => ref.reportId)).toEqual(["j2"]);
  });
  it.each([
    { remount: false, result: 200 }, { remount: false, result: "append" },
    { remount: true, result: 200 }, { remount: true, result: 503 }, { remount: true, result: 404 },
  ])(
    "protects a hidden draft from real report actions (remount $remount, $result)", async ({ remount, result }) => {
      const store = createComposerDraftStore();
      const original = { text: "original-private", selectedSkill: null, references: [sectionRef] };
      savedMaterials.s1 = [sectionRef];
      store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: original }],
        pendingNature: new Map(), pendingTurns: new Map(), unresolved: new Map(), researchSources: {} });
      vi.mocked(api.report).mockImplementation(async () => new Response(JSON.stringify({
        title: "Report", sections: [{ title: "Section", body: "Evidence" }],
      })).blob());
      const rows = Array.from({ length: 100 }, (_, i) => thread("s" + (101 - i)));
      let detail = deferred<Response>(), omit = true;
      intercept = path => {
        if (path.startsWith("/api/agent/workspace") && omit) return json({ projects, sessions: rows, nextCursor: "older" });
        if (path === "/api/agent/sessions/s1") return detail.promise;
      };
      if (remount) {
        const other = show("/research?project=p1&session=s2", { composerDraftStore: store });
        await waitFor(() => expect(calls("/api/agent/sessions/s1")).toHaveLength(1));
        other.unmount();
        expect(store.read(store.epoch())!.parkedDrafts).toHaveLength(0);
        omit = false;
        detail = deferred<Response>();
      }
      const open = () => show("/research?project=p1&session=s1&job=j1&tab=outline", {
        composerDraftStore: store, initialQuestion: "do not replace",
        renderReportPanel: props => { reportSlot = props; return <WorkbenchReportPanel {...props} />; },
      });
      let view = open();
      await screen.findByText(/会话详情尚未确认/);
      const ask = async () => (await screen.findAllByRole("button", { name: "就这节提问" }))[0] as HTMLButtonElement;
      for (const tab of ["original", "outline"] as const) {
        act(() => reportSlot!.agent.onTabChange!(tab));
        const button = await ask();
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
      }
      act(() => {
        reportSlot!.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "blocked" });
        reportSlot!.agent.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "blocked" });
      });
      expect(composer().value).toBe("");
      expect(screen.queryByRole("textbox", { name: "研究问题" })).toBeNull();
      expect(document.querySelector(".wb-agent-composer [data-ref-id]")).toBeNull();
      await act(async () => detail.resolve(result === 503 || result === 404
        ? json({ detail: { code: "unavailable" } }, result) : json(details.s1)));
      if (result === 503) {
        expect((await ask()).disabled).toBe(true);
        view.unmount();
        expect(store.read(store.epoch())!.parkedDrafts).toHaveLength(0);
        omit = false; intercept = undefined;
        view = open();
        await ready();
      }
      if (result !== 404) {
        expect(composer().value).toBe(original.text);
        expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy();
        if (result === "append") fireEvent.click(await ask());
      } else expect(composer().value).toBe("");
      view.unmount();
      const saved = store.claim().snapshot!;
      if (result === 404) expect(saved.parkedDrafts).toHaveLength(0);
      else {
        expect(saved.parkedDrafts).toHaveLength(1);
        expect(saved.parkedDrafts[0].composer).toEqual(result === "append"
          ? { ...original, text: expect.stringMatching(/^original-private\n.+Section/),
            references: [expect.objectContaining({ kind: "section", reportId: "j1", sectionId: "/sections/0" })] }
          : original);
      }
      expect(turnPosts()).toHaveLength(0);
    });

  it("does not merge a placeholder over a quarantined draft even if a caller mutates it", () => {
    const original = { text: "private", selectedSkill: null, references: [sectionRef] };
    const state = { ...createInitialAgentWorkspaceState(), activeSessionId: "s1", activeProjectId: "p1",
      quarantinedSessions: new Set(["s1"]), parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: original }],
      composer: { text: "placeholder", selectedSkill: null, references: [] } };
    expect(workspaceState.collectComposerDrafts(state)).toEqual(state.parkedDrafts);
    expect(agentWorkspaceReducer(state, { type: "VERIFY_SESSION", sessionId: "s1" }).composer).toBe(original);
  });

  it("onAskAgentAboutSection only prefills a draft and chip; derive only prepares a local card", async () => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer }); await ready();
    act(() => reportSlot!.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "请解释本节", quote: "私密选中文字" }));
    expect(composer().value).toBe("请解释本节"); expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy(); expect(turnPosts()).toHaveLength(0);
    act(() => reportSlot!.agent.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "第一次子研究", days: 90 }));
    expect((screen.getByRole("textbox", { name: "研究问题" }) as HTMLTextAreaElement).value).toBe("第一次子研究");
    act(() => reportSlot!.agent.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "第二次子研究", days: 7 }));
    expect((screen.getByRole("textbox", { name: "研究问题" }) as HTMLTextAreaElement).value).toBe("第二次子研究");
    expect((screen.getByRole("combobox", { name: "研究时间范围" }) as HTMLSelectElement).value).toBe("7");
    expect(calls(/\/research-drafts$/, "POST")).toHaveLength(0); expect(confirmations()).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });

  it.each([false, true])("uses automatic retrieval for ordinary text in floating=%s", async floating => {
    show("/research?project=p1&session=s1", { floating });
    await chatReady();
    await send("KV cache");
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ message: "KV cache", tool: "auto_retrieval" });
  });
  const selectionOffsets = new Map<string, number>();
  function inlineSelection(id: string, text?: string) {
    if (!selectionOffsets.has(id)) selectionOffsets.set(id, selectionOffsets.size * 2);
    const offset = selectionOffsets.get(id)!;
    const reference: StructuredReferenceChip = { id: "public:" + id, kind: "public_selection", label: id,
      dailyReportId: `daily:2026-12-02@${"a".repeat(64)}`, anchor: `pub-sel:v1?ptr=%2Fintro%2F0&s=${offset}&e=${offset+2}` };
    return { id, reference, quote: "选中文本", question: text ? selectionQuestion(text) : undefined };
  }
  function floatingView(initialSelection: ReturnType<typeof inlineSelection>, researchSearch = "?project=p1&session=s1") {
    return <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}>
      <Harness overrides={{ floating: true, initialSelection, researchSearch }} /></MemoryRouter>;
  }
  it.each(["switch", "verify", "reference"])("holds floating selections during an uncertain ordinary turn (%s)", async scenario => {
    const view = render(floatingView(inlineSelection("原引用")));
    await chatReady();
    intercept = path => path.endsWith("/sessions/s1/turns") ? Promise.reject(new TypeError("lost receipt")) : undefined;
    fireEvent.change(composer(), { target: { value: "原消息" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    const verify = await screen.findByRole("button", { name: "核实原请求" });
    intercept = undefined;
    const original = turnPosts()[0][1]!;
    expect(JSON.parse(String(original.body))).toMatchObject({ message: "原消息", references: [inlineSelection("原引用").reference] });
    const key = new Headers(original.headers).get("Idempotency-Key");
    expect(key).toBeTruthy();
    const next = inlineSelection("新引用", scenario === "reference" ? undefined : "新问题");
    view.rerender(floatingView(next));
    if (next.question) {
      expect(next.question.status).toBe("pending");
      expect(screen.getByText("追加到草稿")).toBeTruthy();
      expect(screen.getByText("放弃新问题")).toBeTruthy();
    } else {
      expect(screen.getByRole("button", { name: "移除引用：新引用" })).toBeTruthy();
      view.rerender(floatingView(inlineSelection("再一条引用")));
    }
    expect(turnPosts()).toHaveLength(1);
    if (scenario === "switch") {
      view.rerender(floatingView(next, "?project=p2"));
      await waitFor(() => expect(composer().value).toBe(""));
    } else {
      fireEvent.click(verify);
      await waitFor(() => expect(channels).toHaveLength(1));
    }
    await flush();
    if (next.question) {
      expect(next.question.status).toBe("pending");
      expect(screen.getByText("追加到草稿")).toBeTruthy();
    } else {
      expect(screen.getByRole("button", { name: "移除引用：新引用" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "移除引用：再一条引用" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "移除引用：原引用" })).toBeTruthy();
      expect(composer().value).toBe("");
    }
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(1); expect(receiptPosts()).toHaveLength(scenario === "switch" ? 0 : 1);
    for (const [, init] of [...turnPosts(), ...receiptPosts()]) {
      expect(init?.body).toBe(original.body);
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(key);
    }
  });
  it("keeps the existing draft and references separate until the inline question is explicitly appended", async () => {
    const first = inlineSelection("旧引用1"), second = inlineSelection("旧引用2"), next = inlineSelection("新引用", "新问题");
    const view = render(floatingView(first));
    await chatReady();
    view.rerender(floatingView(second));
    fireEvent.change(composer(), { target: { value: "旧草稿" } });
    view.rerender(floatingView(next));
    await screen.findByText("新问题");
    expect(composer().value).toBe("旧草稿");
    expect(screen.queryByRole("button", { name: "移除引用：新引用" })).toBeNull();
    expect(turnPosts()).toHaveLength(0);
    fireEvent.click(screen.getByText("追加到草稿"));
    expect(composer().value).toBe("旧草稿\n\n新问题");
    expect(turnPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({
      message: "旧草稿\n\n新问题", references: [first.reference, second.reference, next.reference],
    });
    view.unmount();
    render(floatingView(next));
    await chatReady();
    expect(turnPosts()).toHaveLength(1);
    expect(screen.queryByText("追加到草稿")).toBeNull();
  });
  it("defers while loading and never auto-sends a pending question on remount", async () => {
    const pending = deferred<Response>();
    intercept = path => path === "/api/agent/sessions/s1" ? pending.promise : undefined;
    const view = show(undefined, { floating: true });
    await waitFor(() => expect(calls("/api/agent/sessions/s1").length).toBeGreaterThan(0));
    const next = inlineSelection("新引用", "忙碌时写的问题");
    view.rerender(floatingView(next));
    await screen.findByText("忙碌时写的问题");
    intercept = undefined;
    await act(async () => pending.resolve(json(details.s1)));
    await chatReady();
    view.unmount();
    render(floatingView(next));
    await chatReady();
    expect(screen.getByText("忙碌时写的问题")).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
  it("sends a clean inline question once and defers the next during streaming", async () => {
    const view = show(undefined, { floating: true });
    await chatReady();
    const next = inlineSelection("新引用", "自动发送的问题");
    view.rerender(floatingView(next));
    await waitFor(() => expect(channels.length).toBe(1));
    view.rerender(floatingView(inlineSelection("另一个引用", "下一条问题")));
    expect(await screen.findByText("下一条问题")).toBeTruthy();
    expect(turnPosts()).toHaveLength(1);
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ message: "自动发送的问题", references: [next.reference] });
  });

  it("public selection remains a removable draft and sends coordinates without client quote", async () => {
    const reference: StructuredReferenceChip = { id: "public:test", kind: "public_selection", label: "日报选文", dailyReportId: `daily:2026-12-02@${"a".repeat(64)}`, anchor: "pub-sel:v1?ptr=%2Fintro%2F0&s=0&e=2" };
    show("/research?project=p1&session=s1", { floating: true, initialSelection: { id: "handoff-1", reference, quote: "选中文本" } });
    await chatReady();
    expect(screen.getByText("选中文本")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开报告栏" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开项目与对话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重命名当前对话" })).toBeNull();
    expect(currentWorkspace().querySelector(".wb-agent-sidebar, .wb-agent-reader, .wb-agent-mobile-tabs, .wb-workspace-resizer")).toBeNull();
    expect(calls("/api/agent/workspace")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0);
    expect(composer().value).toBe("");
    await send("请结合我的笔记解释");
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual({ message: "请结合我的笔记解释", tool: "auto_retrieval", arguments: { query: "请结合我的笔记解释", automatic: true }, references: [reference] });
    expect(screen.getByText("选中文本")).toBeTruthy();
  });

  it.each(["/research", "/research?project=p1&session=s1"])("keeps first-open selection through StrictMode replay at %s", async path => {
    const reference: StructuredReferenceChip = { id: "public:strict", kind: "public_selection", label: "专题选文", dailyReportId: `topic:sample@${"a".repeat(64)}`, anchor: "pub-sel:v1?ptr=%2Fabstract&s=0&e=2" };
    show(path, { floating: true, initialSelection: { id: "strict-handoff", reference, quote: "首次打开的完整原文" } }, true);
    await chatReady();
    expect(screen.getByText("首次打开的完整原文")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "移除引用：专题选文" })).toHaveLength(1);
    expect(turnPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "移除引用：专题选文" }));
    fireEvent.change(composer(), { target: { value: "不带选文的新问题" } });
    await flush();
    expect(screen.queryByText("首次打开的完整原文")).toBeNull();
    expect(screen.queryByRole("button", { name: "移除引用：专题选文" })).toBeNull();
  });

  it("renders the quote in the supplied side panel and clears it with the active reference", async () => {
    const container = document.createElement("aside"); document.body.append(container);
    const reference: StructuredReferenceChip = { id: "public:side", kind: "public_selection", label: "专题选文", dailyReportId: `topic:sample@${"a".repeat(64)}`, anchor: "pub-sel:v1?ptr=%2Fabstract&s=0&e=2" };
    try {
      show("/research", { floating: true, selectionPreviewContainer: container, initialSelection: { id: "side-draft", reference, quote: "左侧独立原文" } }, true);
      await chatReady();
      expect(container.textContent).toContain("左侧独立原文");
      expect(currentWorkspace().textContent).not.toContain("左侧独立原文");
      expect(screen.getByText("已引用 6 字")).toBeTruthy();
      expect(screen.getByRole("button", { name: "通俗解释" })).toBeTruthy();
      expect(turnPosts()).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "移除引用：专题选文" }));
      expect(container.childElementCount).toBe(0);
      expect(screen.queryByRole("button", { name: "通俗解释" })).toBeNull();
    } finally { cleanup(); container.remove(); }
  });

  it("removing a selected public reference also clears its quote preview", async () => {
    const reference: StructuredReferenceChip = { id: "public:remove", kind: "public_selection", label: "专题选文", dailyReportId: `topic:sample@${"a".repeat(64)}`, anchor: "pub-sel:v1?ptr=%2Fabstract&s=0&e=2" };
    show("/research?project=p1&session=s1", { initialSelection: { id: "handoff-2", reference, quote: "待移除选文" } }); await ready();
    fireEvent.click(screen.getByRole("button", { name: "移除引用：专题选文" }));
    expect(screen.queryByText("待移除选文")).toBeNull(); expect(turnPosts()).toHaveLength(0);
  });
  it("does not submit during IME composition and sends with Ctrl+Enter only after explicit input", async () => {
    show(); await ready(); fireEvent.change(composer(), { target: { value: "输入法私密草稿" } });
    fireEvent.keyDown(composer(), { key: "Enter", ctrlKey: true, isComposing: true }); expect(turnPosts()).toHaveLength(0);
    fireEvent.keyDown(composer(), { key: "Enter", ctrlKey: true }); await waitFor(() => expect(turnPosts()).toHaveLength(1));
  });
});

describe("owner note retrieval pages", () => {
  it("offers explicit published-content retrieval through the existing turn endpoint", async () => {
    show(); await ready(); searchMention("检索公开资料");
    fireEvent.click(screen.getByRole("option", { name: "@检索公开资料" }));
    await send("vLLM 调度"); expect(JSON.parse(String(turnPosts()[0][1]?.body)).tool).toBe("public_daily_search");
  });
  it("links server verified public citations to the pinned source selection", () => {
    const publicTarget = { dailyReportId: `daily:2026-12-02@${"a".repeat(64)}`, anchor: "pub-sel:v1?ptr=%2Fintro%2F0&s=0&e=2" };
    render(<MemoryRouter><WorkbenchAgentMessage message={{ messageId: "a", turnId: "t", sessionId: "s", role: "assistant", body: "结果", sourceRefs: [], createdAt: stamp, citations: [{ resourceId: "public:test", title: "已核验日报", publicTarget }] }} /></MemoryRouter>);
    const href = screen.getByRole("link", { name: "已核验日报 · 定位原文" }).getAttribute("href")!;
    expect(href).toContain(`/reports/2026-12-02?version=${"a".repeat(64)}`);
    expect(new URL(href, "https://fixture.invalid").searchParams.get("selection")).toBe(publicTarget.anchor);
  });
  it("shows each public excerpt only for its original source, version and position", () => {
    const first: StructuredReferenceChip = { kind: "public_selection", id: "a", label: "日报选文",
      dailyReportId: `daily:2026-12-02@${"a".repeat(64)}`, anchor: "pub-sel:v1?ptr=%2Fintro%2F0&s=0&e=2" };
    const second = { ...first, id: "b", anchor: "pub-sel:v1?ptr=%2Fintro%2F0&s=2&e=4" };
    const excerpts = new Map([[selectionKey(first), "选文甲"], [selectionKey(second), "选文乙"]]);
    const view = (references: StructuredReferenceChip[], sourceRedacted = false) => <MemoryRouter>
      <SelectionExcerpts.Provider value={excerpts}>
        <WorkbenchAgentMessage message={{ messageId: "m", turnId: "t", sessionId: "s", role: "user", body: "比较两段", sourceRefs: [], createdAt: stamp, references, sourceRedacted }} />
      </SelectionExcerpts.Provider>
    </MemoryRouter>;
    const { rerender } = render(view([first, second]));
    expect(screen.getAllByRole("link").map(link => link.textContent)).toEqual(["选文甲", "选文乙"]);
    rerender(view([{ ...first, anchor: second.anchor }, { ...second, dailyReportId: `daily:2026-12-02@${"b".repeat(64)}` }]));
    expect(screen.queryByText(/选文甲|选文乙/)).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(2);
    rerender(view([{ ...first, anchor: "invalid" }]));
    expect(screen.queryByRole("link")).toBeNull();
    rerender(view([first], true));
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText("选文甲")).toBeNull();
  });
  const page = { notes: [], returnedNotes: 0, scannedNotes: 100, hasMore: true, nextOffset: 100, countScope: "page", lookup: { query: "最早的笔记", limit: 20 } };
  async function lookup(result: unknown = page, terminal = true) {
    show(); const channel = await send("找我的笔记");
    await emit(channel, "tool.called", { callId: "notes-call", tool: "note_lookup", status: "started" });
    await emit(channel, "tool.result", { callId: "notes-call", status: "completed", result, sourceArchived: false });
    if (terminal) await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    return channel;
  }
  it("distinguishes an empty page from an exhausted search and sends the same filter only after explicit send", async () => {
    await lookup(); expect(screen.getByText("本页没有匹配，仍有笔记尚未检索。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "准备检索下一页" }));
    expect(turnPosts()).toHaveLength(1); expect(composer().value).toContain("最早的笔记");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(2));
    expect(JSON.parse(String(turnPosts()[1][1]?.body))).toMatchObject({ tool: "note_lookup", arguments: { query: "最早的笔记", offset: 100, limit: 20 } });
  });
  it("clears continuation offsets when the user changes the question", async () => {
    await lookup(); fireEvent.click(screen.getByRole("button", { name: "准备检索下一页" }));
    fireEvent.change(composer(), { target: { value: "改查另一条笔记" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await waitFor(() => expect(turnPosts()).toHaveLength(2));
    expect(JSON.parse(String(turnPosts()[1][1]?.body)).arguments).toBeUndefined();
  });
  it("does not replace an unfinished draft with a page request", async () => {
    await lookup(); fireEvent.change(composer(), { target: { value: "未发送的草稿" } });
    expect((screen.getByRole("button", { name: "准备检索下一页" }) as HTMLButtonElement).disabled).toBe(true);
    expect(turnPosts()).toHaveLength(1);
  });
  it("renders retained notes without archived excerpts and prepares a note reference", async () => {
    await lookup({ ...page, notes: [{ noteId: "n1", note_markdown: "本人保留的研究想法", highlight_text: "不应展示的过期原文", sourceArchived: true }], returnedNotes: 1, hasMore: false, nextOffset: null });
    expect(screen.getByText("本人保留的研究想法")).toBeTruthy(); expect(screen.queryByText("不应展示的过期原文")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "引用这条笔记提问" }));
    expect(screen.getByRole("button", { name: "移除引用：我的笔记" })).toBeTruthy(); expect(turnPosts()).toHaveLength(1);
  });
  it("applies private handoff after entering the owning project", async () => {
    show("/research?project=p1&session=s1", { floating: true, initialSelection: { id: "private-handoff", reference: { ...sectionRef, anchor: "wb-sel:v1?ptr=%2Fsections%2F0&s=0&e=2" }, quote: "私人报告选文" } });
    await chatReady(); expect(screen.getByRole("button", { name: "移除引用：同名章节" })).toBeTruthy(); expect(screen.getByText("私人报告选文")).toBeTruthy(); expect(turnPosts()).toHaveLength(0);
  });
  it("removes displayed note results when source validation invalidates the stream", async () => {
    const channel = await lookup({ ...page, notes: [{ noteId: "n1", note_markdown: "随后撤回的笔记", highlight_text: "", sourceArchived: false }], returnedNotes: 1 }, false);
    expect(screen.getByText("随后撤回的笔记")).toBeTruthy();
    await emit(channel, "error", { code: "stream_resume_unavailable", message: "来源已失效", retryable: false });
    expect(screen.queryByText("随后撤回的笔记")).toBeNull(); expect(screen.queryByRole("button", { name: "准备检索下一页" })).toBeNull();
  });
});

describe("explicit Track 1 confirmation and truthful research progress", () => {
  function observeWorkspaceState() {
    let latest: AgentWorkspaceState;
    const reduce = agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => {
      latest = reduce(state, action); return latest;
    });
    return () => latest;
  }
  async function researchFromComposer() {
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "需要调研的原始问题" } });
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
    searchMention("报告："); fireEvent.click(screen.getAllByRole("option", { name: /@报告/ })[0]);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.queryByRole("heading", { name: "从一个研究问题开始" })).toBeNull();
  }
  it("clears the submitted text and skill but keeps chosen materials after confirmation", async () => {
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe(""); expect(document.querySelector(".wb-agent-skill-pill")).toBeNull();
    expect(document.querySelector(".wb-agent-reference-chip")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "从一个研究问题开始" })).toBeNull();
  });
  it("audit regression: retains an unrelated draft written before confirming a local research card", async () => {
    await researchFromComposer();
    fireEvent.change(composer(), { target: { value: "A separate unsent research question" } });
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("A separate unsent research question");
    expect(document.querySelector('[data-kind="skill"]')).toBeTruthy(); expect(document.querySelector('[data-kind="report"]')).toBeTruthy();
  });
  it("audit regression: retains a new draft when confirming a restored pending research card", async () => {
    cards = [researchCard()]; show(); await ready(); await screen.findByRole("region", { name: "深度研究确认" });
    fireEvent.change(composer(), { target: { value: "Unrelated new draft" } });
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("Unrelated new draft"); expect(confirmations()).toHaveLength(1);
  });
  it("audit regression: retains a new draft when confirming research derived from a report section", async () => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer }); await ready();
    fireEvent.change(composer(), { target: { value: "Unrelated section draft" } });
    act(() => reportSlot!.agent!.onDeriveSubResearch!({ queryDraft: "Synthetic section research", projectId: "p1", days: 30, sourceReference: sectionRef }));
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("Unrelated section draft");
  });
  it.each(["failure", "unknown", "unconfirmed"])("retains composer contents when confirmation is %s", async outcome => {
    intercept = path => path.endsWith("/confirm") ? outcome === "failure" ? json({ detail: { code: "quota_exceeded" } }, 429)
      : outcome === "unknown" ? Promise.reject(new TypeError("response lost")) : json({ ...cards[0], status: "pending_confirmation" }) : undefined;
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await waitFor(() => expect(confirmations()).toHaveLength(1)); await flush();
    expect(composer().value).toBe("需要调研的原始问题");
    expect(document.querySelector('[data-kind="skill"]')).toBeTruthy(); expect(document.querySelector('[data-kind="report"]')).toBeTruthy();
  });
  function addReportToDraft() {
    searchMention("报告："); fireEvent.click(screen.getAllByRole("option", { name: "@报告：同名报告" })[0]);
    fireEvent.change(composer(), { target: { value: "另一个问题" } });
  }
  async function removeReportAndSend(confirmCount: number) {
    const remove = screen.getByRole("button", { name: "移除引用：同名报告" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(false);
    fireEvent.click(remove);
    expect(screen.queryByRole("button", { name: "移除引用：同名报告" })).toBeNull();
    const message = "另一个普通问题，不引用报告";
    await send(message);
    expect(turnPosts()).toHaveLength(1);
    const [post] = calls("/api/agent/sessions/s1/turns", "POST");
    expect(JSON.parse(String(post[1]?.body))).toMatchObject({ message, tool: "auto_retrieval", references: [] });
    expect(confirmations()).toHaveLength(confirmCount);
  }
  it.each(["lost", "remount", "untouched", "confirmed", "reconciled"])(
    "removes a report from an independent draft after research confirmation (%s)", async outcome => {
      cards = [researchCard()];
      const composerDraftStore = createComposerDraftStore();
      const view = show(undefined, { composerDraftStore }); await ready();
      await screen.findByRole("region", { name: "深度研究确认" });
      addReportToDraft();
      if (outcome !== "untouched") {
        if (outcome !== "confirmed") intercept = path => path.endsWith("/confirm") ? Promise.reject(new TypeError("lost")) : undefined;
        fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
        if (outcome === "confirmed") await screen.findByRole("region", { name: "研究进度" });
        else await screen.findByRole("heading", { name: "发送结果待确认" });
      }
      if (outcome === "remount") {
        view.unmount();
        show(undefined, { composerDraftStore }); await ready();
        expect(composer().value).toBe("另一个问题");
        expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
      }
      if (outcome === "reconciled") {
        cards = [researchCard({ status: "confirmed", jobId: "j-confirmed" })];
        fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
        await screen.findByRole("region", { name: "研究进度" });
        await waitFor(() => expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull());
      }
      await removeReportAndSend(outcome === "untouched" ? 0 : 1);
    });
  it("removes the skill and report after a lost composer research confirmation without creating another card", async () => {
    await researchFromComposer();
    intercept = path => path.endsWith("/confirm") ? Promise.reject(new TypeError("lost")) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    const remove = screen.getByRole("button", { name: "移除技能：深度研究" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(false);
    fireEvent.click(remove);
    expect(screen.queryByRole("button", { name: "移除技能：深度研究" })).toBeNull();
    await removeReportAndSend(1);
    expect(screen.getAllByRole("region", { name: "深度研究确认" })).toHaveLength(1);
    expect(calls(/\/research-drafts$/, "POST")).toHaveLength(1);
  });
  it("removes a report after refreshing a lost session rename", async () => {
    show(); await ready(); addReportToDraft();
    const path = "/api/agent/sessions/s1";
    intercept = (url, init) => url === path && init.method === "PATCH" ? Promise.reject(new TypeError("lost")) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "对话操作：A 第一对话" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名对话：A 第一对话" }));
    fireEvent.change(screen.getByRole("textbox", { name: "重命名对话" }), { target: { value: "新名称" } });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    const reads = calls(path, "GET").length;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await ready();
    expect(calls(path, "GET")).toHaveLength(reads + 1);
    expect(calls(path, "PATCH")).toHaveLength(1);
    await removeReportAndSend(0);
  });
  it.each(["prepare", "confirm"])("does not erase new input typed while awaiting %s", async phase => {
    const pending = deferred<Response>();
    await researchFromComposer();
    intercept = (path, init) => phase === "prepare" && path.endsWith("/research-drafts") && init.method === "POST" ? pending.promise
      : phase === "confirm" && path.endsWith("/confirm") ? pending.promise : undefined;
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await waitFor(() => expect(calls(phase === "prepare" ? /\/research-drafts$/ : /\/confirm$/, "POST")).toHaveLength(1));
    fireEvent.change(composer(), { target: { value: "等待期间新写的问题" } });
    const wire = phase === "prepare" ? JSON.parse(String(calls(/\/research-drafts$/, "POST")[0][1]?.body)) : undefined;
    if (phase === "prepare") cards = [researchCard({ ...wire, sessionId: "s1", query: wire.query, confirmationHash: "test-hash", argumentsDigest: "test-digest" })];
    await act(async () => pending.resolve(json(phase === "prepare" ? cards[0] : { ...cards[0], status: "confirmed" })));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("等待期间新写的问题"); expect(document.querySelector('[data-kind="skill"]')).toBeTruthy();
  });
  it.each(["prepare", "confirm"])("fences a late %s research receipt after a session switch", async phase => {
    const pending = deferred<Response>(); await researchFromComposer();
    intercept = (path, init) => phase === "prepare" && path.endsWith("/research-drafts") && init.method === "POST" ? pending.promise
      : phase === "confirm" && path.endsWith("/confirm") ? pending.promise : undefined;
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await waitFor(() => expect(calls(phase === "prepare" ? /\/research-drafts$/ : /\/confirm$/, "POST")).toHaveLength(1));
    const wire = phase === "prepare" ? JSON.parse(String(calls(/\/research-drafts$/, "POST")[0][1]?.body)) : undefined;
    const receipt = phase === "prepare" ? researchCard({ ...wire, sessionId: "s1" }) : { ...cards[0], status: "confirmed" as const };
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
    fireEvent.change(composer(), { target: { value: "New session draft" } });
    await act(async () => pending.resolve(json(receipt))); await flush();
    expect(composer().value).toBe("New session draft"); expect(screen.getByTestId("location").textContent).toContain("session=s2");
    expect(screen.queryByRole("region", { name: "研究进度" })).toBeNull();
  });
  it.each(["callId", "sessionId"])("retains the submitted composer for a confirmed receipt with a mismatched %s", async field => {
    intercept = path => path.endsWith("/confirm") ? json({ ...cards[0], status: "confirmed", [field]: "other-fixture" }) : undefined;
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await waitFor(() => expect(confirmations()).toHaveLength(1)); await flush();
    expect(composer().value).toBe("需要调研的原始问题");
  });
  it("retains the original source binding across a failed confirmation and retry", async () => {
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: "quota_exceeded" } }, 429) : undefined;
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "达到使用上限" });
    fireEvent.change(composer(), { target: { value: "Unrelated retry draft" } }); intercept = undefined;
    fireEvent.click(screen.getByRole("button", { name: "开始研究" })); await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("Unrelated retry draft"); expect(calls(/\/research-drafts$/, "POST")).toHaveLength(1);
  });
  it.each(["confirmed", "rejected", "expired", "deleted"] as const)("releases the source binding on a %s list refresh without changing the composer", async status => {
    const state = observeWorkspaceState();
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: "quota_exceeded" } }, 429) : undefined;
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "达到使用上限" });
    const card = state().researchCards[0], source = state().composer;
    expect(state().researchComposerSources[card.callId]?.snapshot).toBe(source);
    cards = cards.map(item => item.callId === card.callId ? { ...item, status } : item);
    fireEvent.click(screen.getByRole("button", { name: "刷新查看状态" }));
    await waitFor(() => expect(state().researchCards.find(item => item.callId === card.callId)?.status).toBe(status));
    expect(state().composer).toBe(source); expect(state().researchComposerSources).toEqual({});
  });
  it("preserves the source binding on pending, confirming and partial list refreshes", async () => {
    const state = observeWorkspaceState();
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: "quota_exceeded" } }, 429) : undefined;
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "达到使用上限" });
    const card = state().researchCards[0], source = state().composer, sources = state().researchComposerSources;
    expect(sources[card.callId]?.snapshot).toBe(source);
    for (const status of ["pending_confirmation", "confirming", "missing"] as const) {
      cards = status === "missing" ? [] : [{ ...card, status }];
      const previousCards = state().researchCards;
      fireEvent.click(screen.getByRole("button", { name: "刷新查看状态" }));
      await waitFor(() => expect(state().researchCards).not.toBe(previousCards));
      expect(state().researchCards.map(item => item.status)).toEqual(status === "missing" ? [] : [status]);
      expect(state().researchComposerSources).toBe(sources); expect(state().composer).toBe(source);
    }
  });
  it("releases the source binding after cancelling a failed confirmation without changing the composer", async () => {
    const state = observeWorkspaceState();
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: "quota_exceeded" } }, 429) : undefined;
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "达到使用上限" });
    const card = state().researchCards[0], source = state().composer;
    expect(state().researchComposerSources[card.callId]?.snapshot).toBe(source);
    expect(Object.keys(state().researchComposerSources)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(state().researchCards.find(item => item.callId === card.callId)?.status).toBe("rejected"));
    expect(cards.find(item => item.callId === card.callId)?.status).toBe("rejected");
    expect(state().researchComposerSources).toEqual({}); expect(state().composer).toBe(source);
    expect(composer().value).toBe("需要调研的原始问题");
    expect(document.querySelector('[data-kind="skill"]')).toBeTruthy(); expect(document.querySelector('[data-kind="report"]')).toBeTruthy();
  });
  it("releases the old source on supersede and the replacement source after confirmation", async () => {
    const state = observeWorkspaceState();
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: "quota_exceeded" } }, 429) : undefined;
    await researchFromComposer(); fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await screen.findByRole("heading", { name: "达到使用上限" });
    const oldCallId = state().researchCards[0].callId, source = state().composer, pending = deferred<Response>();
    expect(state().researchComposerSources[oldCallId]?.snapshot).toBe(source);
    intercept = path => path.endsWith("/confirm") ? pending.promise : undefined;
    fireEvent.change(screen.getByRole("textbox", { name: "研究问题" }), { target: { value: "替换后的研究问题" } });
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await waitFor(() => expect(confirmations()).toHaveLength(2));
    const replacement = state().researchCards.find(item => item.callId !== oldCallId)!;
    expect(state().researchCards.some(item => item.callId === oldCallId)).toBe(false);
    expect(state().researchComposerSources[oldCallId]).toBeUndefined();
    expect(state().researchComposerSources[replacement.callId]?.snapshot).toBe(source);
    expect(Object.keys(state().researchComposerSources)).toHaveLength(1); expect(state().composer).toBe(source);
    cards = cards.map(item => item.callId === replacement.callId ? { ...item, status: "confirmed" } : item);
    await act(async () => pending.resolve(json(cards.find(item => item.callId === replacement.callId))));
    await screen.findByRole("region", { name: "研究进度" });
    expect(state().researchCards.find(item => item.callId === replacement.callId)?.status).toBe("confirmed");
    expect(state().researchCards.some(item => item.callId === oldCallId)).toBe(false);
    expect(state().researchComposerSources).toEqual({}); expect(composer().value).toBe("");
    expect(state().composer).toEqual({ text: "", selectedSkill: null, references: source.references });
  });
  // jsdom has no layout. Give the history a 400px viewport and put new entries below it.
  function transcriptGeometry() {
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const history = this.closest<HTMLElement>(".wb-message-history");
      if (!history) return original.call(this);
      if (this === history) return DOMRect.fromRect({ y: 100, height: 400 });
      const tall = this.matches(".wb-agent-research-confirmation");
      return DOMRect.fromRect({ y: 800 - history.scrollTop, height: tall ? 600 : this.textContent?.includes("继续") ? 180 : 120 });
    });
    return () => screen.getByLabelText("对话记录");
  }
  it("reveals the action end of both hydrated and locally submitted confirmation cards", async () => {
    const history = transcriptGeometry();
    cards = [researchCard()]; show(); await ready(); await screen.findByRole("region", { name: "深度研究确认" });
    expect(screen.queryByRole("heading", { name: "从一个研究问题开始" })).toBeNull();
    expect(history().scrollTop).toBe(900);
    history().scrollTop = 0; fireEvent.scroll(history());
    fireEvent.change(composer(), { target: { value: "独立的新研究" } });
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getAllByRole("button", { name: "开始研究" })).toHaveLength(2);
    expect(history().scrollTop).toBe(900);
  });
  it("keeps a historical session in place and reveals the progress of an explicitly confirmed draft", async () => {
    const history = transcriptGeometry();
    cards = [researchCard({ callId: "past", status: "confirmed" })];
    await researchFromComposer();
    expect(history().scrollTop).toBe(900);
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await waitFor(() => expect(screen.getAllByRole("region", { name: "研究进度" })).toHaveLength(2));
    expect(history().scrollTop).toBe(700);
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
    history().scrollTop = 150;
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    expect(screen.getAllByRole("region", { name: "研究进度" })).toHaveLength(2);
    expect(history().scrollTop).toBe(150);
  });
  it("reveals a new turn and its processing status, pauses streaming follow when reading above, and resumes at the response", async () => {
    const history = transcriptGeometry();
    show(); const channel = await send();
    expect(history().scrollTop).toBe(420);
    history().scrollTop = 0; fireEvent.scroll(history());
    await emit(channel, "message.delta", { messageId: "a1", text: "正在回答" });
    expect(history().scrollTop).toBe(0);
    history().scrollTop = 420; fireEvent.scroll(history());
    await emit(channel, "message.delta", { messageId: "a1", text: "，继续" });
    expect(history().scrollTop).toBe(480);
  });
  it("brings the quota failure into view even when an older research card follows it in the DOM", async () => {
    const history = transcriptGeometry();
    cards = [researchCard()]; show(); await ready();
    history().scrollTop = 0; fireEvent.scroll(history());
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST"
      ? json({ detail: { code: "quota_exceeded", message: "当前请求次数较多，请稍后再试。" } }, 429) : undefined;
    fireEvent.change(composer(), { target: { value: "普通问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "达到使用上限" });
    expect(history().scrollTop).toBe(420);
  });
  it("shows one review card and starts once after explicit confirmation", async () => {
    show(); await ready(); fireEvent.change(composer(), { target: { value: "  ＡＩ   研究  " } });
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
    expect(screen.queryByRole("region", { name: "深度研究确认" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getAllByRole("region", { name: "深度研究确认" })).toHaveLength(1);
    expect(confirmations()).toHaveLength(0); expect(turnPosts()).toHaveLength(0); expect(calls(/\/research-drafts$/, "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    await waitFor(() => expect(confirmations()).toHaveLength(1));
    expect(JSON.parse(String(calls(/\/research-drafts$/, "POST")[0][1]?.body))).toEqual({ projectId: "p1", query: "AI 研究", days: 30, callId: cards[0].callId });
    expect(JSON.parse(String(confirmations()[0][1]?.body))).toEqual({ projectId: "p1", query: "AI 研究", days: 30, confirmationHash: cards[0].confirmationHash, argumentsDigest: cards[0].argumentsDigest });
  });
  it("requires an explicit target project in a standalone session, then confirms exactly once", async () => {
    cards = [researchCard({ sessionId: "solo" })]; show("/research?session=solo"); await ready(); await screen.findByRole("region", { name: "深度研究确认" });
    const confirm = screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true); expect((screen.getByRole("combobox", { name: "目标项目" }) as HTMLSelectElement).value).toBe("");
    fireEvent.click(confirm); expect(confirmations()).toHaveLength(0);
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p1" } }); expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm); fireEvent.click(confirm); await waitFor(() => expect(confirmations()).toHaveLength(1));
    expect(JSON.parse(String(confirmations()[0][1]?.body))).toMatchObject({ confirmationHash: "confirmation-hash", projectId: "p1", query: "规范化研究问题", days: 30 });
  });
  it("loads a real tool.called pending_confirmation card and never confirms on receipt", async () => {
    show(); const channel = await send(); cards = [researchCard()];
    await emit(channel, "tool.called", { callId: "call1", tool: "research_query", status: "pending_confirmation", confirmationHash: "confirmation-hash", query: "规范化研究问题", days: 30 });
    const card = await screen.findByRole("region", { name: "深度研究确认" });
    expect(card.textContent).toContain("消耗 1 次研究次数"); expect(card.textContent).not.toContain("活跃任务 1 / 2"); expect(card.textContent).toContain("预计需要十几分钟");
    expect(confirmations()).toHaveLength(0); expect(turnPosts()).toHaveLength(1);
    fireEvent.click(within(card).getByRole("button", { name: "取消" })); await waitFor(() => expect(calls("/api/agent/tool-calls/call1/reject", "POST")).toHaveLength(1)); expect(confirmations()).toHaveLength(0);
  });
  it.each(["query", "project", "days", "cleanup-failure"])("starts with revised parameters safely (%s)", async change => {
    cards = [researchCard({ callId: "call-1" })]; show(); await ready(); await screen.findByRole("region", { name: "深度研究确认" });
    if (change === "project") fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p2" } });
    else if (change === "days") fireEvent.change(screen.getByRole("combobox", { name: "研究时间范围" }), { target: { value: "90" } });
    else fireEvent.change(screen.getByRole("textbox", { name: "研究问题" }), { target: { value: "修改过的研究问题" } });
    if (change === "cleanup-failure") intercept = path => path === "/api/agent/tool-calls/call-1/reject" ? json({ detail: { code: "internal_error" } }, 500) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "开始研究" })); await waitFor(() => expect(cards).toHaveLength(2)); await flush();
    const next = cards[1]; expect(next.callId).not.toBe("call-1");
    if (change === "cleanup-failure") {
      expect(confirmations()).toHaveLength(0);
      for (const button of screen.getAllByRole("button", { name: "开始研究" }) as HTMLButtonElement[]) expect(button.disabled).toBe(true);
      intercept = undefined; fireEvent.click(screen.getByRole("button", { name: "重新核对研究请求" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "重新核对研究请求" })).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    }
    await waitFor(() => expect(confirmations()).toHaveLength(1));
    expect(calls(`/api/agent/tool-calls/${next.callId}/confirm`, "POST")).toHaveLength(1);
    expect(JSON.parse(String(confirmations()[0][1]?.body))).toMatchObject({ confirmationHash: next.confirmationHash, projectId: next.projectId, query: next.query, days: next.days });
    await screen.findByRole("region", { name: "研究进度" });
  });
  it.each(["expired", "daily", "active", "query"])("disables confirmation for invalid %s", reason => {
    const card = researchCard(reason === "expired" ? { confirmationExpiresAt: 1 } : reason === "query" ? { query: "x" } : {});
    if (reason === "daily") card.quota.remainingDaily = 0; if (reason === "active") card.quota.remainingActive = 0;
    const confirm = vi.fn(); render(<ResearchConfirmCard card={card} projects={projects} standalone={false} onConfirm={confirm} onCancel={vi.fn()} />);
    const button = screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement; expect(button.disabled).toBe(true); fireEvent.click(button); expect(confirm).not.toHaveBeenCalled();
    expect(screen.getAllByRole("option").filter(option => / 天$/.test(option.textContent || "")).map(option => option.getAttribute("value"))).toEqual(["7", "30", "90", "180", "365"]);
  });
  it("opens a completed research card directly in the right reader and fetches HTML only", async () => {
    cards = [researchCard({ status: "confirmed", progressPhase: "ready", jobId: "j1", reportId: "j1", reportReady: true })]; show(); await ready();
    fireEvent.click(await screen.findByRole("button", { name: "打开报告" })); await screen.findByTitle("当前报告预览");
    expect(currentWorkspace().getAttribute("data-reader-open")).toBe("true"); expect(vi.mocked(api.report).mock.calls.filter(call => call[2] === "html")).toHaveLength(1); expect(vi.mocked(api.report).mock.calls[0][2]).toBe("json");
    expect(screen.getByTestId("location").textContent).toContain("job=j1");
  });
  it("cancels a local draft without any network write", async () => {
    show(); await ready(); fireEvent.change(composer(), { target: { value: "待取消的研究问题" } }); fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" })); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.click(within(screen.getByRole("region", { name: "深度研究确认" })).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("region", { name: "深度研究确认" })).toBeNull(); expect(calls(/\/research-drafts$/, "POST")).toHaveLength(0); expect(confirmations()).toHaveLength(0);
  });
  it("normalizes NFKC and counts Unicode code points for research query bounds", () => {
    expect(normalizeResearchQuery("  ＡＩ\t研究  ")).toBe("AI 研究"); expect(validResearchQuery("𠀀𠀁")).toBe(true);
    expect(validResearchQuery("𠀀".repeat(120))).toBe(true); expect(validResearchQuery("𠀀".repeat(121))).toBe(false);
    for (const value of ["", "x", "!!", "研究\u0000问题"]) expect(validResearchQuery(value)).toBe(false);
  });
});

describe("real fetch SSE streaming, cancellation, reconnection and terminal safety", () => {
  it("renders the persisted Skill badge together with recovered evidence", async () => {
    details.s1.messages = [
      { messageId: "skill-user", turnId: "skill-turn", sessionId: "s1", role: "user", body: "Prefill", requestedSkill: "kb_decision_search", sourceRefs: [], createdAt: stamp },
      { messageId: "skill-answer", turnId: "skill-turn", sessionId: "s1", role: "assistant", body: "Saved answer", sourceRefs: [], createdAt: stamp },
    ];
    retrievalRecords["skill-turn"] = { hits: [{ resourceId: "original-node", sourceId: "daily", sourceArchived: false, score: 0.8, modelId: null, sourcePath: "日报", title: "公开资料", text: "PERSISTED_SKILL_EVIDENCE", level: 3 }] };
    show(); await ready();
    expect(screen.getByLabelText("技能：检索知识库")).toBeTruthy();
    fireEvent.click(screen.getByText("查看本次依据"));
    await screen.findByText("PERSISTED_SKILL_EVIDENCE");
    expect(screen.getByLabelText("技能：检索知识库")).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
  it("keeps per-answer evidence after completion, another turn, session switching and remount", async () => {
    const view = show(); const channel = await send("第一问");
    await emit(channel, "tool.called", { callId: "evidence-call", tool: "kb_decision_search", status: "started" });
    await emit(channel, "tool.result", { callId: "evidence-call", status: "completed", sourceArchived: false,
      result: { hits: [{ resourceId: "original-node", sourceId: "original-source", sourceArchived: false, score: 0.8, modelId: null, sourcePath: "原始日报路径", title: "本轮原始标题", text: "FIRST_TURN_SAVED_EVIDENCE", level: 3 }] } });
    await emit(channel, "message.delta", { messageId: "answer-one", text: "第一轮回答" });
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" }); await flush();
    const evidenceForFirst = () => within(screen.getByText("第一轮回答").closest(".wb-agent-message")!.parentElement!);
    fireEvent.click(evidenceForFirst().getByText("查看本次依据")); await screen.findByText("FIRST_TURN_SAVED_EVIDENCE");
    const second = await send("第二问"); await emit(second, "message.delta", { messageId: "answer-two", text: "第二轮回答" });
    await emit(second, "turn.completed", { status: "completed", settlementState: "settled" }); await flush();
    expect(evidenceForFirst().getByText("FIRST_TURN_SAVED_EVIDENCE")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush(); expect(screen.queryByText("FIRST_TURN_SAVED_EVIDENCE")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await screen.findByText("第一轮回答");
    fireEvent.click(evidenceForFirst().getByText("查看本次依据")); await screen.findByText("FIRST_TURN_SAVED_EVIDENCE");
    view.unmount(); show(); await ready(); fireEvent.click(evidenceForFirst().getByText("查看本次依据")); await screen.findByText("FIRST_TURN_SAVED_EVIDENCE");
    expect(turnPosts()).toHaveLength(2); expect(calls("/api/agent/turns/t1/sources", "GET").length).toBeGreaterThanOrEqual(3);
  });
  it("streams every structured event incrementally and commits one terminal assistant message", async () => {
    memories = [memory("m1", "conclusion")]; show(); const channel = await send();
    const init = calls("/api/agent/turns/t1/events")[0][1]!;
    expect(init).toMatchObject({ method: "POST", credentials: "include", cache: "no-store", redirect: "error", headers: { Accept: "text/event-stream", "X-CSRF-Token": "fixture-csrf" } });
    expect(globalThis.EventSource).not.toHaveBeenCalled();
    await emit(channel, "turn.started", { sessionId: "s1", messageId: "a1", reservationId: "reservation1" });
    await emit(channel, "thinking.delta", { phase: "retrieving", status: "in_progress" });
    expect(screen.getByText("检索知识来源…")).toBeTruthy(); expect(document.querySelector(".wb-agent-thinking-card")?.textContent).toBe("检索知识来源…");
    await emit(channel, "tool.called", { callId: "retrieval1", tool: "kb_decision_search", status: "started" });
    await emit(channel, "tool.result", { callId: "retrieval1", status: "completed", sourceArchived: true, result: { summary: "检索完成", hits: [{
      resourceId: "resource1", text: "私密检索摘录", sourceId: "source1", sourceArchived: true, score: 0.8123, scoreKind: "retrieval_relevance", modelId: "embedding-fixture-v1",
      sourcePath: "reports/j1/sections/0", title: "来源章节", level: 2, reportId: "j1", sectionId: "stable-section",
    }] } });
    const retrieval = screen.getByLabelText("检索来源");
    expect(retrieval.textContent).toContain("reports/j1/sections/0"); expect(retrieval.textContent).toContain("embedding-fixture-v1");
    expect(retrieval.textContent).toContain("检索相关性：0.812"); expect(retrieval.textContent).toContain("不代表事实准确性"); expect(retrieval.textContent).toContain("原文已归档");
    await emit(channel, "message.delta", { messageId: "a1", text: "私密增量" }); expect(screen.getByText("私密增量")).toBeTruthy();
    await emit(channel, "message.delta", { messageId: "a1", text: "回答<script>alert(1)</script>" });
    expect(screen.getByText("私密增量回答<script>alert(1)</script>")).toBeTruthy(); expect(document.querySelector(".wb-agent-message script")).toBeNull();
    for (const [citationId, url, title] of [["unsafe", "javascript:alert(1)", "危险引用"], ["https", "https://example.org/paper", "安全引用"]]) {
      await emit(channel, "citation.attached", { citationId, url, title });
    }
    await emit(channel, "citation.attached", { citationId: "internal", reportId: "j1", sectionId: "stable-section", title: "内部报告引用" });
    expect(screen.queryByRole("link", { name: "危险引用" })).toBeNull(); expect(screen.getByRole("link", { name: "安全引用" }).getAttribute("href")).toBe("https://example.org/paper");
    expect(screen.getByRole("button", { name: "内部报告引用" })).toBeTruthy();
    await emit(channel, "memory.proposed", { proposalId: "m1", body: "私密记忆 m1", memoryType: "conclusion", sourceRefs: ["private-source"] });
    expect(screen.queryByRole("article", { name: "长期记忆提议" })).toBeNull();
    expect(calls("/api/agent/memories/m1/confirm", "POST")).toHaveLength(0);
    await emit(channel, "usage.recorded", { usageId: "u1", inputTokens: 60, outputTokens: 40, cachedTokens: 10, tokens: 100, costNusd: 250_000_000, currency: "USD", priceVersion: "prices-v1", state: "settled" });
    expect(screen.queryByText("本轮已结算：100 tokens · $0.25 USD")).toBeNull();
    const terminalSeq = channel.seq + 1;
    await act(async () => channel.push(channel.frame("turn.completed", { status: "completed", settlementState: "settled" })
      + channel.frame("turn.completed", { status: "completed", settlementState: "settled" }, terminalSeq)
      + channel.frame("message.delta", { messageId: "a1", text: "终态后不应出现" })));
    await screen.findByText("回答完成"); expect(screen.getAllByText("私密增量回答<script>alert(1)</script>")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("终态后不应出现"); expect(channel.cancel).toHaveBeenCalled(); expect(turnPosts()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "内部报告引用" })); await screen.findByTitle("当前报告预览");
    expect(vi.mocked(api.report).mock.calls.every(call => ["html", "json"].includes(call[2]))).toBe(true);
  });
  it.each(Object.entries(THINKING_PHASE_LABELS))("renders only the fixed phase copy for %s", (phase, label) => {
    render(<ThinkingPhaseCard phase={phase as keyof typeof THINKING_PHASE_LABELS} status="in_progress" />); expect(screen.getByRole("status").textContent).toBe(label + "…");
  });
  it("never renders untrusted thinking strings or raw reasoning fields", async () => {
    show(); const channel = await send();
    await emit(channel, "thinking.delta", { phase: "planning", status: "in_progress", reasoning: "RAW_PRIVATE_CHAIN_OF_THOUGHT<script>" });
    await screen.findByRole("heading", { name: "发送结果待确认" }); expect(document.body.textContent).not.toContain("RAW_PRIVATE_CHAIN_OF_THOUGHT");
    expect(document.querySelector(".wb-agent-thinking-card")).toBeNull(); expect(turnPosts()).toHaveLength(1);
  });
  it("calls POST /turns/{id}/cancel exactly once and immediately stops the stream", async () => {
    show(); const channel = await send(); const signal = calls("/api/agent/turns/t1/events")[0][1]?.signal;
    await emit(channel, "message.delta", { messageId: "a1", text: "取消前的回答" });
    fireEvent.click(screen.getAllByRole("button", { name: "停止生成" })[0]); await waitFor(() => expect(calls("/api/agent/turns/t1/cancel", "POST")).toHaveLength(1));
    expect(signal?.aborted).toBe(true); await screen.findByText("已取消"); expect(channel.cancel).toHaveBeenCalled();
    expect(turnPosts()).toHaveLength(1); expect(screen.queryByRole("button", { name: "停止生成" })).toBeNull();
  });
  it("reconnects with Last-Event-ID, ignores replayed deltas, and completes the original turn", async () => {
    const retry = deferred<void>(), sleep = vi.fn(() => retry.promise);
    const client = new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher, sleep }); show(undefined, { streamClient: client }); const first = await send();
    await emit(first, "message.delta", { messageId: "a1", text: "原始增量" }); await act(async () => first.close());
    await screen.findByText(/连接中断，正在按已接收事件恢复当前执行/); expect(sleep).toHaveBeenCalledWith(250, expect.any(AbortSignal));
    await act(async () => retry.resolve()); await waitFor(() => expect(channels).toHaveLength(2));
    expect(calls("/api/agent/turns/t1/events")[1][1]?.headers).toMatchObject({ "Last-Event-ID": "t1:1" });
    const second = channels[1]; await emit(second, "message.delta", { messageId: "a1", text: "不应重复" }, 1);
    await emit(second, "message.delta", { messageId: "a1", text: "恢复增量" }, 2); await emit(second, "turn.completed", { status: "completed", settlementState: "settled" }, 3);
    expect(screen.getByText("原始增量恢复增量")).toBeTruthy(); expect(document.body.textContent).not.toContain("不应重复"); expect(turnPosts()).toHaveLength(1);
  });
  it("409 stream_resume_unavailable warns 状态未知 and never sends/rebills a new turn", async () => {
    const retry = deferred<void>(), client = new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher, sleep: () => retry.promise });
    show(undefined, { streamClient: client }); const first = await send(); await emit(first, "message.delta", { messageId: "a1", text: "已接收的回答" });
    intercept = path => path.endsWith("/events") ? json({ detail: { code: "stream_resume_unavailable", message: "已有执行无法续接" } }, 409) : undefined;
    await act(async () => first.close()); await screen.findByText(/连接中断，正在按已接收事件恢复当前执行/); await act(async () => retry.resolve());
    await screen.findByRole("heading", { name: "发送结果待确认" }); expect(screen.getByText(/已提交，正在确认状态。连接暂时无法恢复/)).toBeTruthy();
    expect(calls("/api/agent/turns/t1/events")).toHaveLength(2); expect(calls("/api/agent/turns/t1/events")[1][1]?.headers).toMatchObject({ "Last-Event-ID": "t1:1" });
    expect(screen.queryByRole("button", { name: "重新发送" })).toBeNull(); expect(screen.queryByRole("button", { name: "明确重试" })).toBeNull(); expect(composer().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush(); expect(turnPosts()).toHaveLength(1); expect(confirmations()).toHaveLength(0);
  });
  it.each([
    ["not_sent", "未提交，可重试", 400, "validation_failed", "重新发送"], ["status_unknown", "发送结果待确认", 0, "network_error", null],
    ["execution_failed", "失败", 500, "tool_failed", null], ["quota_exceeded", "达到使用上限", 429, "quota_exceeded", null],
    ["quota_exceeded", "达到使用上限", 429, "site_budget_exhausted", null],
  ] as const)("distinguishes %s and offers only safe actions", (category, title, status, code, action) => {
    const resend = vi.fn(), refresh = vi.fn();
    render(<AgentFailureCard failure={agentFailure(new AgentApiError("可读错误", code, status, { write: true }))} onResend={resend} onRefresh={refresh} />);
    expect(screen.getByRole("heading", { name: title })).toBeTruthy(); expect(screen.getByRole("alert").getAttribute("data-category")).toBe(category);
    if (category === "status_unknown") expect(screen.getByRole("alert").textContent).toMatch(/重复执行|重复提交|重复计费/);
    if (code === "site_budget_exhausted") expect(screen.getByRole("alert").textContent).toMatch(/全站.*额度/);
    if (action) { fireEvent.click(screen.getByRole("button", { name: action })); expect(resend).toHaveBeenCalledTimes(1); }
    else { expect(screen.queryByRole("button", { name: "重新发送" })).toBeNull(); expect(screen.queryByRole("button", { name: "明确重试" })).toBeNull(); }
    fireEvent.click(screen.getByRole("button", { name: category === "status_unknown" ? "刷新状态" : "刷新查看状态" })); expect(refresh).toHaveBeenCalledTimes(1);
  });
  it("retains a not-sent draft and only resends on the explicit action", async () => {
    let first = true; intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" && first
      ? (first = false, json({ detail: { code: "validation_failed", message: "发送前校验失败" } }, 400)) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "保留私密失败草稿" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "未提交，可重试" }); expect(composer().value).toBe("保留私密失败草稿"); expect(turnPosts()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "重新发送" })); await waitFor(() => expect(channels).toHaveLength(1)); expect(turnPosts()).toHaveLength(2);
  });
  it("a dispatched POST network failure is status_unknown, preserves draft, and offers no resend", async () => {
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? Promise.reject(new TypeError("connection lost")) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "状态未知的私密草稿" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "发送结果待确认" }); expect(composer().value).toBe("状态未知的私密草稿");
    expect(screen.queryByRole("button", { name: "重新发送" })).toBeNull(); expect(composer().disabled).toBe(true); expect(turnPosts()).toHaveLength(1);
  });
});

describe("memory proposal lifecycle through the frozen panel contract", () => {
  it.each([
    { status: 409, code: "state_conflict" }, { status: 410, code: "report_archived" }, { status: 410, code: "source_deleted" },
  ].flatMap(failure => ["edit", "delete"].map(action => ({ ...failure, action }))))(
    "clears stale drawer content and refreshes after $action returns $status $code", async ({ action, status, code }) => {
      const committed = ["edit", "undo", "delete"].includes(action);
      const stale: AgentMemoryItem = { ...memory("m1"), ...(committed ? { state: "committed", status: "confirmed" } as const : {}) };
      const healthy = { ...memory("m2"), state: "committed" as const, status: "confirmed" as const, body: "另一条有效记忆" }, draft = "STALE_MEMORY_EDIT_DRAFT";
      memories = [stale, healthy]; show(); await ready();
      fireEvent.click(screen.getByRole("button", { name: "我的记忆" }));
      const drawer = screen.getByRole("dialog", { name: "我的记忆" }); await within(drawer).findByText(stale.body);
      const row = within(drawer).getByText(stale.body).closest("article")!;
      fireEvent.click(within(row).getByRole("button", { name: committed ? "编辑正文" : "修改正文后确认" }));
      fireEvent.change(within(row).getByRole("textbox", { name: "记忆正文" }), { target: { value: draft } });
      const refresh = deferred<Response>();
      intercept = (path, init) => path.startsWith("/api/agent/memories?") ? refresh.promise
        : path.startsWith("/api/agent/memories/m1") && init.method !== "GET" ? json({ detail: { code } }, status) : undefined;
      const button = { confirm: "确认", edit: "保存修改", "edit-confirm": "保存修改并确认", reject: "删除", undo: "删除", delete: "删除" }[action]!;
      fireEvent.click(within(row).getByRole("button", { name: button }));
      if (["reject", "undo", "delete"].includes(action)) fireEvent.click(within(drawer).getByRole("button", { name: "确认删除" }));
      await waitFor(() => expect(calls("/api/agent/memories", "GET")).toHaveLength(2));
      expect(within(drawer).queryByText(stale.body)).toBeNull(); expect(within(drawer).queryByDisplayValue(draft)).toBeNull();
      expect(within(drawer).queryByRole("textbox")).toBeNull(); expect(within(drawer).queryByRole("alertdialog")).toBeNull();
      expect(within(drawer).getByText(healthy.body)).toBeTruthy();
      const authoritative: AgentMemoryItem = { ...stale, version: stale.version + 1,
        body: status === 409 ? "权威刷新后的记忆" : "EXPIRED_MEMORY_BODY", sourceRefs: [status === 409 ? "AUTHORITATIVE_SOURCE_REF" : "EXPIRED_SOURCE_REF"],
        state: status === 409 ? "committed" : "retracted", status: status === 409 ? "confirmed" : "retracted" };
      await act(async () => refresh.resolve(json({ items: [authoritative, healthy], limit: 50, offset: 0, hasMore: false }))); await flush();
      if (status === 409) { expect(within(drawer).getByText(authoritative.body)).toBeTruthy(); expect(within(drawer).getByText("AUTHORITATIVE_SOURCE_REF")).toBeTruthy(); }
      expect(drawer.textContent).not.toContain("EXPIRED_MEMORY_BODY"); expect(drawer.textContent).not.toContain("EXPIRED_SOURCE_REF");
      expect(within(drawer).queryByDisplayValue(draft)).toBeNull(); expect(calls("/api/agent/memories", "GET")).toHaveLength(2);
      expect(calls(/^\/api\/agent\/memories\/m1(?:\/|$)/)).toHaveLength(1);
    });
  it("hides deleted and retracted memory bodies, sources and edit actions in the drawer", async () => {
    memories = [
      { ...memory("deleted"), body: "DELETED_MEMORY_BODY", sourceRefs: ["DELETED_SOURCE_REF"], deletedAt: stamp, state: "committed", status: "confirmed" },
      { ...memory("retracted"), body: "RETRACTED_MEMORY_BODY", sourceRefs: ["RETRACTED_SOURCE_REF"], state: "retracted", status: "retracted" },
    ];
    show(); await ready(); fireEvent.click(screen.getByRole("button", { name: "我的记忆" }));
    const drawer = screen.getByRole("dialog", { name: "我的记忆" }); await flush();
    expect(drawer.textContent).not.toMatch(/(?:DELETED|RETRACTED)_(?:MEMORY_BODY|SOURCE_REF)/);
    expect(within(drawer).queryByRole("article", { name: "个人私有记忆" })).toBeNull();
    expect(within(drawer).queryByRole("button", { name: /^(编辑正文|修改正文后确认)$/ })).toBeNull();
    expect(within(drawer).getByText("还没有已保存的记忆")).toBeTruthy();
  });

});

describe("dual resizers, mounted responsive panes and storage privacy", () => {
  it("supports every left/right keyboard resize action and persists only integer preferences", async () => {
    show("/research?project=p1&session=s1&job=j1"); await ready();
    const left = screen.getByRole("separator", { name: "调整左侧栏宽度" }), right = screen.getByRole("separator", { name: "调整右侧报告栏宽度" });
    expect(left.getAttribute("aria-valuenow")).toBe("260"); expect(right.getAttribute("aria-valuenow")).toBe("42"); expect(localStorage.length).toBe(0);
    const check = (element: HTMLElement, key: string, value: number, shiftKey = false) => {
      fireEvent.keyDown(element, { key, shiftKey }); expect(element.getAttribute("aria-valuenow")).toBe(String(value));
    };
    check(left, "ArrowLeft", 252); check(left, "ArrowRight", 260); check(left, "ArrowRight", 284, true); check(left, "ArrowLeft", 260, true); check(left, "Home", 184); check(left, "ArrowLeft", 184); check(left, "End", 360); check(left, "ArrowRight", 360);
    check(right, "ArrowLeft", 44); check(right, "ArrowRight", 42); check(right, "ArrowLeft", 47, true); check(right, "ArrowRight", 42, true); check(right, "Home", 30); check(right, "ArrowRight", 30); check(right, "End", 62); check(right, "ArrowLeft", 62);
    expect(left.getAttribute("aria-valuemin")).toBe("184"); expect(left.getAttribute("aria-valuemax")).toBe("360"); expect(right.getAttribute("aria-valuemin")).toBe("30"); expect(right.getAttribute("aria-valuemax")).toBe("62");
    expect(localStorage.getItem("sage-research-workspace-width")).toBe("360"); expect(localStorage.getItem("sage-research-agent-reader-width")).toBe("62");
    expect(localStorage.length).toBe(2); expect(sessionStorage.length).toBe(0);
  });
  it("supports pointer drag in both panes, clamps bounds and ignores other pointers/cancelled drags", async () => {
    show("/research?project=p1&session=s1&job=j1"); await ready();
    const left = screen.getByRole("separator", { name: "调整左侧栏宽度" }), right = screen.getByRole("separator", { name: "调整右侧报告栏宽度" });
    fireEvent.pointerDown(left, { pointerId: 1, button: 0, clientX: 100 });
    fireEvent.pointerMove(left, { pointerId: 2, clientX: 250 }); expect(left.getAttribute("aria-valuenow")).toBe("260");
    fireEvent.pointerMove(left, { pointerId: 1, clientX: 150 }); expect(left.getAttribute("aria-valuenow")).toBe("310");
    fireEvent.pointerMove(left, { pointerId: 1, clientX: 500 }); expect(left.getAttribute("aria-valuenow")).toBe("360");
    fireEvent.pointerMove(left, { pointerId: 1, clientX: -500 }); expect(left.getAttribute("aria-valuenow")).toBe("184");
    fireEvent.pointerUp(left, { pointerId: 1 }); fireEvent.pointerMove(left, { pointerId: 1, clientX: 150 }); expect(left.getAttribute("aria-valuenow")).toBe("184");
    fireEvent.pointerDown(right, { pointerId: 3, button: 0, clientX: 500 }); fireEvent.pointerMove(right, { pointerId: 3, clientX: 400 }); expect(right.getAttribute("aria-valuenow")).toBe("52");
    fireEvent.pointerMove(right, { pointerId: 3, clientX: 100 }); expect(right.getAttribute("aria-valuenow")).toBe("62");
    fireEvent.pointerMove(right, { pointerId: 3, clientX: 900 }); expect(right.getAttribute("aria-valuenow")).toBe("30");
    fireEvent.pointerCancel(right, { pointerId: 3 }); fireEvent.pointerMove(right, { pointerId: 3, clientX: 400 }); expect(right.getAttribute("aria-valuenow")).toBe("30");
    fireEvent.pointerDown(right, { pointerId: 4, button: 2, clientX: 400 }); fireEvent.pointerMove(right, { pointerId: 4, clientX: 100 }); expect(right.getAttribute("aria-valuenow")).toBe("30");
    for (let i = 0; i < localStorage.length; i++) expect(localStorage.getItem(localStorage.key(i)!)).toMatch(/^\d+$/);
  });
  it("restores just the two width preferences on a fresh mount", async () => {
    localStorage.setItem("sage-research-workspace-width", "280"); localStorage.setItem("sage-research-agent-reader-width", "44");
    show("/research?project=p1&session=s1&job=j1"); await ready();
    expect(screen.getByRole("separator", { name: "调整左侧栏宽度" }).getAttribute("aria-valuenow")).toBe("280"); expect(screen.getByRole("separator", { name: "调整右侧报告栏宽度" }).getAttribute("aria-valuenow")).toBe("44");
  });
  it("retains composer, scroll containers, preview and focus through fullscreen/drawer/mobile switches", async () => {
    show("/research?project=p1&session=s1&job=j1"); await ready(); await screen.findByTitle("当前报告预览");
    const input = composer(), root = currentWorkspace(), history = root.querySelector(".wb-message-history") as HTMLElement, body = root.querySelector(".wb-report-panel-body") as HTMLElement, frame = screen.getByTitle("当前报告预览");
    fireEvent.change(input, { target: { value: "私密未发送草稿不会丢失" } }); input.focus(); history.scrollTop = 123; body.scrollTop = 456;
    fireEvent.click(screen.getByRole("button", { name: "全屏阅读" })); expect(root.getAttribute("data-reader-fullscreen")).toBe("true");
    expect(root.querySelector(".wb-message-history")).toBe(history); expect(root.querySelector(".wb-report-panel-body")).toBe(body); expect(input.isConnected).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "退出全屏" })); expect(root.getAttribute("data-reader-fullscreen")).toBe("false");
    input.focus(); fireEvent.click(within(root.querySelector(".wb-agent-heading") as HTMLElement).getByRole("button", { name: "打开项目与对话" }));
    expect(root.querySelector(".wb-agent-split")?.hasAttribute("inert")).toBe(true);
    const drawer = screen.getByRole("dialog", { name: "项目与对话" }); fireEvent.keyDown(drawer, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "项目与对话" })).toBeNull(); expect(document.activeElement).toBe(input);
    const tabs = root.querySelector(".wb-agent-mobile-tabs") as HTMLElement;
    fireEvent.click(within(tabs).getByRole("button", { name: "成果", hidden: true })); expect(root.getAttribute("data-mobile-pane")).toBe("reader");
    fireEvent.click(within(tabs).getByRole("button", { name: "对话", hidden: true })); expect(root.getAttribute("data-mobile-pane")).toBe("chat");
    fireEvent.click(within(tabs).getByRole("button", { name: "资料", hidden: true }));
    expect(root.getAttribute("data-mobile-pane")).toBe("reader");
    expect(root.querySelector('[role=tab][aria-selected=true]')?.textContent).toBe("项目资料");
    expect(screen.queryByRole("dialog", { name: "项目与对话" })).toBeNull();
    fireEvent.click(within(tabs).getByRole("button", { name: "对话", hidden: true }));
    fireEvent.click(within(tabs).getByRole("button", { name: "成果", hidden: true }));
    fireEvent.click(within(tabs).getByRole("button", { name: "对话", hidden: true }));
    expect(composer()).toBe(input); expect(input.value).toBe("私密未发送草稿不会丢失"); expect(history.scrollTop).toBe(123); expect(body.scrollTop).toBe(456); expect(screen.getByTitle("当前报告预览")).toBe(frame);
    fireEvent.click(screen.getByTitle("收起报告")); await flush(); expect(root.querySelector(".wb-report-panel-body")).toBe(body); expect(frame.isConnected).toBe(true);
    openReportPane(); await flush(); expect(screen.getByTitle("当前报告预览")).toBe(frame); expect(composer()).toBe(input);
  });
  it("traps and restores focus in the memory drawer without discarding the composer", async () => {
    show(); await ready(); const input = composer(); input.focus(); fireEvent.change(input, { target: { value: "记忆抽屉外的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); const dialog = screen.getByRole("dialog", { name: "我的记忆" }); await flush();
    const first = within(dialog).getByRole("button", { name: "关闭我的记忆" }), last = within(dialog).getByRole("button", { name: "回到对话" });
    first.focus(); fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true }); expect(document.activeElement).toBe(last);
    fireEvent.keyDown(dialog, { key: "Tab" }); expect(document.activeElement).toBe(first); fireEvent.keyDown(dialog, { key: "Escape" });
    expect(document.activeElement).toBe(input); expect(input.value).toBe("记忆抽屉外的草稿");
  });
  it("fences old HTML and reloads the retained reader after a same-project thread switch", async () => {
    const pending = deferred<Blob>(); vi.mocked(api.report).mockReturnValueOnce(pending.promise);
    show("/research?project=p1&session=s1&job=j1"); await ready(); expect(vi.mocked(api.report).mock.calls.filter(call => call[2] === "json")).toHaveLength(1);
    const signal = vi.mocked(api.report).mock.calls[0][3];
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush(); expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(await new Response("<h1>保留的报告</h1>").blob()));
    openReportPane(); const frame = await screen.findByTitle("当前报告预览"); expect(vi.mocked(api.report).mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(frame.hasAttribute("src")).toBe(false);
    expect(frame.getAttribute("srcdoc")).toContain("私密报告正文");
    expect(frame.getAttribute("srcdoc")).not.toContain("保留的报告");
  });
  it("stores no messages/drafts/references/memories/citations/report JSON after all private interactions", async () => {
    memories = [memory("privacy-memory", "preference")]; show(); await ready();
    searchMention("报告："); fireEvent.click(screen.getAllByRole("option", { name: "@报告：同名报告" })[0]);
    const channel = await send("PRIVATE_MESSAGE_DO_NOT_PERSIST");
    await emit(channel, "message.delta", { messageId: "privacy-a", text: "PRIVATE_ASSISTANT_DO_NOT_PERSIST" });
    await emit(channel, "citation.attached", { citationId: "private-citation", reportId: "j1", title: "PRIVATE_CITATION_DO_NOT_PERSIST" });
    await emit(channel, "memory.proposed", { proposalId: "privacy-memory", body: "PRIVATE_MEMORY_DO_NOT_PERSIST", memoryType: "preference" });
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    fireEvent.click(screen.getByRole("button", { name: "PRIVATE_CITATION_DO_NOT_PERSIST" })); await screen.findByTitle("当前报告预览");
    fireEvent.change(composer(), { target: { value: "PRIVATE_DRAFT_DO_NOT_PERSIST" } });
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" })); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    fireEvent.change(screen.getByRole("textbox", { name: "研究问题" }), { target: { value: "PRIVATE_RESEARCH_DO_NOT_PERSIST" } });
    fireEvent.keyDown(screen.getByRole("separator", { name: "调整左侧栏宽度" }), { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("separator", { name: "调整右侧报告栏宽度" }), { key: "ArrowLeft" });
    const allowed = ["sage-research-workspace-width", "sage-research-agent-reader-width"];
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!);
    expect(keys.every(key => allowed.includes(key))).toBe(true); expect(keys).toHaveLength(2); expect(sessionStorage.length).toBe(0);
    const serialized = JSON.stringify(keys.map(key => [key, localStorage.getItem(key)])) + JSON.stringify(sessionStorage);
    for (const secret of ["PRIVATE_MESSAGE", "PRIVATE_ASSISTANT", "PRIVATE_CITATION", "PRIVATE_MEMORY", "PRIVATE_DRAFT", "PRIVATE_RESEARCH", "privat", "私密报告正文", "report.json"]) expect(serialized).not.toContain(secret);
    for (const key of keys) expect(localStorage.getItem(key)).toMatch(/^\d+$/); expect(vi.mocked(api.report).mock.calls.every(call => ["html", "json"].includes(call[2]))).toBe(true);
  });
});

describe("auth loss, revocation and complete in-memory cleanup", () => {
  it.each([[401, "authz_stale"], [403, "forbidden"]] as const)("aborts an active SSE and wipes private state on an SSE %s %s event", async (_status, code) => {
    cards = [researchCard()]; memories = [memory("m1")]; const notify = vi.fn();
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer, notifyAuthRejected: notify });
    const channel = await send("AUTH_PRIVATE_MESSAGE"); await emit(channel, "message.delta", { messageId: "a1", text: "AUTH_PRIVATE_ASSISTANT" });
    await emit(channel, "memory.proposed", { proposalId: "m1", body: "AUTH_PRIVATE_MEMORY", memoryType: "hypothesis" });
    act(() => reportSlot!.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "AUTH_PRIVATE_DRAFT" }));
    act(() => reportSlot!.agent.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "AUTH_PRIVATE_RESEARCH" }));
    const signal = calls("/api/agent/turns/t1/events")[0][1]?.signal;
    await emit(channel, "error", { code, message: "权限已失效", retryable: false, traceId: "auth-trace" });
    expect(signal?.aborted).toBe(true); expect(channel.cancel).toHaveBeenCalled(); expect(notify).toHaveBeenCalledTimes(1);
    expect(within(currentWorkspace()).getByRole("status").textContent).toContain("私人工作区已清空"); expect(document.querySelector(".wb-message-history")).toBeNull(); expect(document.querySelector(".wb-agent-composer")).toBeNull();
    expect(document.body.textContent).not.toContain("AUTH_PRIVATE"); expect(document.querySelector("[data-ref-id]")).toBeNull(); expect(document.querySelector(".wb-agent-research-confirmation")).toBeNull();
  });
  it.each([[401, "authz_stale"], [403, "arbitrary_denial"]] as const)("aborts existing streams when a concurrent API call returns %s %s", async (status, code) => {
    const late = deferred<Response>(), denial = deferred<Response>(); const notify = vi.fn();
    show(undefined, { notifyAuthRejected: notify }); const channel = await send(); await emit(channel, "message.delta", { messageId: "a1", text: "API_LOSS_PRIVATE_MESSAGE" });
    intercept = (path, init) => path.endsWith("/settings") && init.method === "PATCH" ? denial.promise
      : path.startsWith("/api/agent/memories?") ? late.promise : undefined;
    await emit(channel, "memory.proposed", { proposalId: "late-memory", body: "API_LOSS_PRIVATE_MEMORY" });
    fireEvent.change(composer(), { target: { value: "API_LOSS_PRIVATE_DRAFT" } });
    fireEvent.click(sourceSwitch("项目报告"));
    fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); await flush();
    await waitFor(() => expect(calls("/api/agent/memories")).toHaveLength(1));
    expect(calls("/api/agent/memories")[0][1]?.signal?.aborted).toBe(false);
    await act(async () => denial.resolve(json({ detail: { code, message: "访问被拒绝" } }, status)));
    await screen.findByText(/工作区.*清空/);
    expect(calls("/api/agent/turns/t1/events")[0][1]?.signal?.aborted).toBe(true); expect(notify).toHaveBeenCalledTimes(1);
    const pendingSignal = calls("/api/agent/memories").at(-1)![1]?.signal; expect(pendingSignal?.aborted).toBe(true);
    await act(async () => late.resolve(json({ items: [memory("late-memory")], limit: 100, offset: 0, hasMore: false })));
    expect(document.body.textContent).not.toContain("API_LOSS_PRIVATE"); expect(document.querySelector(".wb-agent-composer")).toBeNull();
  });
  it.each([401, 403])("clears a running workspace on HTTP %s during SSE reconnection", async status => {
    const retry = deferred<void>(), notify = vi.fn(), client = new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher, sleep: () => retry.promise });
    show(undefined, { streamClient: client, notifyAuthRejected: notify }); const channel = await send(); const signal = calls("/api/agent/turns/t1/events")[0][1]?.signal;
    intercept = path => path.endsWith("/events") ? json({ detail: { code: status === 401 ? "authz_stale" : "forbidden" } }, status) : undefined;
    await act(async () => channel.close()); await screen.findByText(/连接中断，正在按已接收事件恢复当前执行/); await act(async () => retry.resolve());
    await screen.findByText(/工作区.*清空/); expect(signal?.aborted).toBe(true); expect(calls("/api/agent/turns/t1/events")[1][1]?.signal?.aborted).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1); expect(turnPosts()).toHaveLength(1);
  });
  it.each([401, 403])("reader HTTP %s aborts the active SSE and clears private state", async status => {
    show(); const channel = await send(); await emit(channel, "message.delta", { messageId: "a1", text: "READER_PRIVATE_ANSWER" });
    await emit(channel, "citation.attached", { citationId: "reader", reportId: "j1", title: "读取被撤权报告" });
    vi.mocked(api.report).mockRejectedValueOnce(new WorkbenchError("读取权限已更新", status === 401 ? "authz_stale" : "custom_reader_denial", status));
    fireEvent.click(screen.getByRole("button", { name: "读取被撤权报告" })); await screen.findByText(/工作区.*清空/);
    expect(calls("/api/agent/turns/t1/events")[0][1]?.signal?.aborted).toBe(true); expect(document.body.textContent).not.toContain("READER_PRIVATE");
  });
  it("onClearMemory synchronously aborts, clears local research/references and fences all late work", async () => {
    let clear!: () => void; const unsubscribe = vi.fn();
    const view = show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer, onClearMemory: listener => { clear = listener; return unsubscribe; } });
    const channel = await send("LOGOUT_PRIVATE_MESSAGE"); await emit(channel, "message.delta", { messageId: "a1", text: "LOGOUT_PRIVATE_ASSISTANT" });
    const oldCallbacks = reportSlot!.agent; act(() => oldCallbacks.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "LOGOUT_PRIVATE_RESEARCH" }));
    fireEvent.change(composer(), { target: { value: "LOGOUT_PRIVATE_DRAFT" } });
    const signal = calls("/api/agent/turns/t1/events")[0][1]?.signal;
    act(() => { clear(); expect(signal?.aborted).toBe(true); }); expect(document.body.textContent).not.toContain("LOGOUT_PRIVATE");
    act(() => oldCallbacks.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "LOGOUT_PRIVATE_LATE" }));
    expect(document.body.textContent).not.toContain("LOGOUT_PRIVATE"); expect(document.querySelector("[data-ref-id]")).toBeNull(); view.unmount(); expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
  it("logout in the real provider aborts before awaiting the revocation response", async () => {
    showResearch("/research?project=p1&session=s1"); const channel = await send("PROVIDER_PRIVATE_MESSAGE"); await emit(channel, "message.delta", { messageId: "a1", text: "PROVIDER_PRIVATE_ANSWER" });
    const signal = calls("/api/agent/turns/t1/events")[0][1]?.signal, receipt = deferred<Response>();
    intercept = path => path === "/api/session/logout" ? receipt.promise : undefined;
    let logout!: Promise<void>;
    act(() => { logout = sessionState!.logout(false); expect(signal?.aborted).toBe(true); });
    expect(document.body.textContent).not.toContain("PROVIDER_PRIVATE"); expect(document.querySelector(".wb-agent-workspace")).toBeNull();
    await act(async () => { receipt.resolve(json({ ok: true })); await logout; }); expect(channel.cancel).toHaveBeenCalled();
  });
  it("the provider rejects any forwarded 403 and wipes consumers even for an unfamiliar denial code", async () => {
    showResearch("/research?project=p1&session=s1"); await send(); const signal = calls("/api/agent/turns/t1/events")[0][1]?.signal;
    act(() => sessionState!.notifyAuthRejected!(new WorkbenchError("denied", "custom_permission_denial", 403)));
    expect(signal?.aborted).toBe(true); expect(sessionState!.session).toBeUndefined(); expect(document.querySelector(".wb-agent-workspace")).toBeNull();
  });
  it("unmount aborts the stream and unregisters private consumers", async () => {
    const view = show(); const channel = await send(); const signal = calls("/api/agent/turns/t1/events")[0][1]?.signal;
    view.unmount(); expect(signal?.aborted).toBe(true); expect(channel.cancel).toHaveBeenCalled();
  });
});

describe("issue 222 terminal progress cleanup", () => {
  const hit = { resourceId: "saved-source", sourceId: "source1", text: "已完成的检索摘录", title: "已完成的来源", sourcePath: "reports/j1",
    sourceArchived: false, score: 0.8, modelId: null, level: 2 };
  let serverSeq = 0;
  const event = (type: AgentSSEEventType, payload: unknown, seq = ++serverSeq): AgentSSEEvent => {
    serverSeq = Math.max(serverSeq, seq);
    return { id: `t1:${seq}`, v: 1, turnId: "t1", seq, at: stamp, event: type, payload } as AgentSSEEvent;
  };
  function apply(state: AgentWorkspaceState, type: AgentSSEEventType, payload: unknown, seq?: number) {
    return agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event(type, payload, seq) });
  }
  function runningState() {
    // A server journal advances independently of whether the reducer accepts an event.
    serverSeq = 0;
    let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", sessionId: "s1", projectId: "p1" });
    state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: details.s1 });
    return agentWorkspaceReducer(state, { type: "TURN_START", turn: recoveryTurn() });
  }
  function progressState() {
    let state = runningState();
    state = apply(state, "tool.called", { callId: "done", tool: "kb_decision_search", status: "started" });
    state = apply(state, "tool.result", { callId: "done", status: "completed", sourceArchived: false, result: { hits: [hit] } });
    state = apply(state, "tool.called", { callId: "unfinished", tool: "public_daily_search", status: "started" });
    return apply(state, "thinking.delta", { phase: "retrieving", status: "in_progress" });
  }
  function noLiveProgress(state: AgentWorkspaceState) {
    expect(state.activeTurn?.thinkingPhase).toBeUndefined(); expect(state.activeTurn?.thinkingStatus).toBeUndefined();
    expect(state.activeTurn?.toolCalls.some(call => call.status === "started")).toBe(false);
  }
  const statusCard = () => document.querySelector('[data-turn-id="t1"]') as HTMLElement;
  const noThinking = () => expect(document.querySelector(".wb-agent-thinking-card")).toBeNull();
  function observeLiveTurns() {
    const snapshots: AgentWorkspaceState["activeTurn"][] = [], reduce = agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => {
      const next = reduce(state, action); snapshots.push(next.activeTurn); return next;
    });
    return snapshots;
  }

  it.each(["completed", "cancelled", "failed"] as const)("ends %s progress through SSE, a receipt and session hydration", terminal => {
    for (const source of ["sse", "receipt", "hydrate"] as const) {
      let state = progressState();
      const receipt = recoveryTurn({ state: terminal, settlementState: "pending" });
      state = source === "sse" ? apply(state, "turn.completed", { status: terminal, settlementState: "pending" })
        : agentWorkspaceReducer(state, source === "receipt" ? { type: "TURN_STATUS", turn: receipt }
          : { type: "SESSION_DETAIL", detail: { ...details.s1, turns: [receipt] } });
      noLiveProgress(state); expect(state.activeTurn?.terminalStatus).toBe(terminal); expect(state.activeTurn?.settlementState).toBe("pending");
      if (source !== "hydrate") expect(state.activeTurn?.toolCalls[0].hits).toEqual([hit]);
      expect(apply(state, "thinking.delta", { phase: "retrieving", status: "started" })).toBe(state);
      expect(apply(state, "tool.called", { callId: "late", tool: "kb_decision_search", status: "started" })).toBe(state);
      expect(agentWorkspaceReducer(state, { type: "STREAM_STATE", turnId: "t1", streamState: "connected" })).toBe(state);
    }
  });
  it.each(["sse", "http"] as const)("closes progress on %s errors without inventing a server terminal state", source => {
    let state = progressState();
    state = source === "sse" ? apply(state, "error", { code: "tool_failed", message: "工具失败", retryable: false, traceId: "trace" })
      : agentWorkspaceReducer(state, { type: "TURN_FAILURE", turnId: "t1", failure: agentFailure(new AgentApiError("offline", "stream_disconnected", 0)) });
    noLiveProgress(state); expect(state.activeTurn?.terminalStatus).toBeUndefined();
    expect(state.sessionDetail?.turns?.[0].state).toBe("running"); expect(state.activeTurn?.toolCalls[0].hits).toEqual([hit]);
    state = apply(state, "thinking.delta", { phase: "searching", status: "started" });
    expect(state.activeTurn).toMatchObject({ lastSeq: serverSeq, lastEventId: `t1:${serverSeq}`, replayIncomplete: false }); noLiveProgress(state);
    state = apply(state, "tool.called", { callId: "late", tool: "kb_decision_search", status: "started" });
    expect(state.activeTurn).toMatchObject({ lastSeq: serverSeq, lastEventId: `t1:${serverSeq}`, replayIncomplete: false }); noLiveProgress(state);
    expect(agentWorkspaceReducer(state, { type: "STREAM_STATE", turnId: "t1", streamState: "connected" })).toBe(state);
    state = apply(state, "turn.completed", { status: "failed", settlementState: "pending" });
    expect(state.activeTurn?.terminalStatus).toBe("failed"); noLiveProgress(state);
  });
  it("consumes suppressed progress without losing contiguous answer text or citations", () => {
    let state = apply(runningState(), "message.delta", { messageId: "answer", text: "valid prefix" });
    state = apply(state, "error", { code: "tool_failed", message: "工具失败", retryable: false, traceId: "trace" });
    state = apply(state, "thinking.delta", { phase: "retrieving", status: "started" });
    expect(state.activeTurn).toMatchObject({ lastSeq: 3, lastEventId: "t1:3", replayIncomplete: false }); noLiveProgress(state);
    state = apply(state, "message.delta", { messageId: "answer", text: " valid suffix" });
    const citation = { citationId: "kept", resourceId: "saved-source", title: "保留的引用", url: "https://example.org/source" };
    state = apply(state, "citation.attached", citation);
    state = apply(state, "turn.completed", { status: "failed", settlementState: "pending" });
    expect(state.activeTurn).toMatchObject({ lastSeq: 6, lastEventId: "t1:6", replayIncomplete: false,
      streamingBody: "valid prefix valid suffix", citations: [citation], terminalStatus: "failed" });
    expect(state.sessionDetail?.messages.some(message => message.role === "assistant")).toBe(false); noLiveProgress(state);
  });
  it("still marks a real gap at suppressed progress and rejects its answer suffix", () => {
    let state = apply(runningState(), "message.delta", { messageId: "answer", text: "prefix" });
    state = apply(state, "error", { code: "tool_failed", message: "工具失败", retryable: false, traceId: "trace" });
    state = apply(state, "thinking.delta", { phase: "retrieving", status: "started" }, 4); // Server seq 3 really is missing.
    expect(state.activeTurn).toMatchObject({ lastSeq: 4, lastAppliedSeq: 2, lastEventId: "t1:2", replayIncomplete: true, streamingBody: "", citations: [] });
    state = apply(state, "message.delta", { messageId: "answer", text: "incomplete suffix" });
    state = apply(state, "citation.attached", { citationId: "gap", title: "不完整的引用", url: "https://example.org/gap" });
    state = apply(state, "turn.completed", { status: "failed", settlementState: "pending" });
    expect(state.activeTurn).toMatchObject({ lastSeq: 7, replayIncomplete: true, streamingBody: "", citations: [] }); noLiveProgress(state);
  });
  it.each(["transport", "resume_unavailable"] as const)("does not auto-reconnect an unrecoverable %s failure", kind => {
    let state = progressState();
    state = kind === "transport"
      ? agentWorkspaceReducer(state, { type: "TURN_FAILURE", turnId: "t1", failure: agentFailure(new AgentApiError("offline", "stream_disconnected", 0)) })
      : apply(state, "error", { code: "stream_resume_unavailable", message: "无法恢复", retryable: false, traceId: "trace" });
    for (const streamState of ["reconnecting", "connected"] as const) {
      expect(agentWorkspaceReducer(state, { type: "STREAM_STATE", turnId: "t1", streamState })).toBe(state);
    }
    noLiveProgress(state);
  });
  it("keeps a separate research confirmation prompt when the conversational turn ends", () => {
    let state = apply(progressState(), "tool.called", { callId: "confirm", tool: "research_query", status: "pending_confirmation" });
    state = apply(state, "turn.completed", { status: "completed", settlementState: "settled" });
    noLiveProgress(state); expect(state.activeTurn?.toolCalls.find(call => call.callId === "confirm")?.status).toBe("pending_confirmation");
    expect(state.activeTurn?.toolCalls[0].hits).toEqual([hit]);
  });

  it.each(["retrieving", "synthesizing", "finalizing"] as const)("stops %s immediately and keeps completed evidence until authoritative hydration", async phase => {
    show(); const channel = await send();
    await emit(channel, "tool.called", { callId: "done", tool: "kb_decision_search", status: "started" });
    await emit(channel, "tool.result", { callId: "done", status: "completed", sourceArchived: false, result: { hits: [hit] } });
    await emit(channel, "thinking.delta", { phase, status: "in_progress" });
    if (phase !== "retrieving") await emit(channel, "message.delta", { messageId: "answer", text: "正在生成的回答" });
    const detail = deferred<Response>(); intercept = path => path === "/api/agent/sessions/s1" ? detail.promise : undefined;
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await within(statusCard()).findByRole("heading", { name: "已取消" }); noThinking();
    expect(screen.getByLabelText("检索来源").textContent).toContain(hit.text);
    expect(calls("/api/agent/turns/t1/events")[0][1]?.signal?.aborted).toBe(true); expect(channel.cancel).toHaveBeenCalled();
    await act(async () => detail.resolve(json(details.s1))); await flush(); noThinking();
    expect(turnPosts()).toHaveLength(1);
  });
  it.each(["failed", "cancelled"] as const)("renders the same %s request after refresh, conversation/project switches and full hydration", async state => {
    let view = show(); const channel = await send(); await emit(channel, "thinking.delta", { phase: "retrieving", status: "in_progress" });
    Object.assign(turns.t1, { state, errorCode: state === "failed" ? "tool_failed" : "cancelled", settlementState: "pending" });
    const detail = deferred<Response>(); intercept = path => path === "/api/agent/sessions/s1" ? detail.promise : undefined;
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    await within(statusCard()).findByRole("heading", { name: state === "failed" ? "失败" : "已取消" }); noThinking();
    expect(channel.cancel).toHaveBeenCalled(); // The receipt stops the stream even while the detail read is pending.
    await act(async () => detail.resolve(json(details.s1))); await flush(); intercept = undefined;
    expect(channel.cancel).toHaveBeenCalled();
    const snapshot = statusCard().textContent;
    for (const target of ["A 第二对话", "B 对话"]) {
      fireEvent.click(screen.getByRole("button", { name: target })); await flush();
      fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await flush();
      noThinking(); expect(statusCard().textContent).toBe(snapshot);
    }
    view.unmount(); view = show(); await ready(); noThinking(); expect(statusCard().textContent).toBe(snapshot);
    expect(within(statusCard()).getByText("结算确认中")).toBeTruthy(); expect(turnPosts()).toHaveLength(1); view.unmount();
  });
  it("keeps the full answer and citation through an error and suppressed progress in the real SDK", async () => {
    const snapshots = observeLiveTurns(); show(); const channel = await send();
    await emit(channel, "message.delta", { messageId: "answer", text: "valid prefix" });
    await emit(channel, "error", { code: "tool_failed", message: "工具失败", retryable: false, traceId: "trace" });
    await emit(channel, "thinking.delta", { phase: "retrieving", status: "started" }); noThinking();
    expect(snapshots.at(-1)).toMatchObject({ lastSeq: 3, lastEventId: "t1:3", replayIncomplete: false });
    await emit(channel, "message.delta", { messageId: "answer", text: " valid suffix" });
    const citation = { citationId: "kept", title: "保留的引用", url: "https://example.org/source" };
    await emit(channel, "citation.attached", citation);
    expect(screen.getByText("valid prefix valid suffix")).toBeTruthy(); expect(screen.getByRole("link", { name: "保留的引用" })).toBeTruthy();
    const detail = deferred<Response>(); intercept = path => path === "/api/agent/sessions/s1" ? detail.promise : undefined;
    await emit(channel, "turn.completed", { status: "failed", settlementState: "pending" });
    expect(snapshots.at(-1)).toMatchObject({ lastSeq: 6, lastEventId: "t1:6", replayIncomplete: false,
      streamingBody: "valid prefix valid suffix", citations: [citation], terminalStatus: "failed" });
    expect(screen.getByText("valid prefix valid suffix")).toBeTruthy(); expect(screen.getByRole("link", { name: "保留的引用" })).toBeTruthy();
    expect(screen.queryByText("执行状态已恢复，部分过程无法回放")).toBeNull(); noThinking();
    await act(async () => detail.resolve(json(details.s1))); await flush();
  });
  it.each([false, true])("loads a research confirmation arriving after an SSE error (answer already saved: %s)", async savedAnswer => {
    show(); const channel = await send();
    if (savedAnswer) {
      details.s1.messages.push({ messageId: "answer", sessionId: "s1", turnId: "t1", role: "assistant", body: "已形成的回答", sourceRefs: [], createdAt: stamp });
      await emit(channel, "message.delta", { messageId: "answer", text: "已形成的回答" });
      fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
      fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await flush();
    }
    const active = channels.at(-1)!, card = researchCard({ callId: "confirm" }), read = deferred<Response>();
    intercept = path => path === "/api/agent/tool-calls/confirm" ? read.promise : undefined;
    // A new handle replays the same server journal when returning to this conversation.
    if (savedAnswer) await emit(active, "message.delta", { messageId: "answer", text: "已形成的回答" });
    await emit(active, "error", { code: "tool_failed", message: "工具失败", retryable: false, traceId: "trace" });
    await emit(active, "tool.called", { callId: "confirm", tool: "research_query", status: "pending_confirmation" });
    await waitFor(() => expect(calls("/api/agent/tool-calls/confirm")).toHaveLength(1));
    await emit(active, "tool.called", { callId: "confirm", tool: "research_query", status: "pending_confirmation" }, active.seq);
    expect(calls("/api/agent/tool-calls/confirm")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "查看研究请求" })).toBeTruthy();
    if (savedAnswer) expect(screen.getByText("已形成的回答")).toBeTruthy();
    await act(async () => read.resolve(json(card))); await flush();
    const confirmation = await screen.findByRole("region", { name: "深度研究确认" });
    expect(within(confirmation).getByDisplayValue(card.query)).toBeTruthy();
    expect(confirmations()).toHaveLength(0); expect(calls(/\/research-drafts$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(1); noThinking();
  });
  it("recovers activity and answer text after an SSE error, EOF and automatic SDK reconnect", async () => {
    const retry = deferred<void>(), sleep = vi.fn((_milliseconds: number, _signal?: AbortSignal) => retry.promise), snapshots = observeLiveTurns();
    show(undefined, { streamClient: new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher, sleep }) });
    const first = await send(); await emit(first, "thinking.delta", { phase: "retrieving", status: "started" });
    await emit(first, "error", { code: "tool_failed", message: "工具失败", retryable: false, traceId: "trace" }); noThinking();
    expect(snapshots.at(-1)).toMatchObject({ streamState: "failed", lastSeq: 2 });
    await act(async () => first.close()); await waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
    expect(snapshots.at(-1)?.streamState).toBe("reconnecting");
    expect(screen.getByText(/恢复.*重复发送/)).toBeTruthy();
    await act(async () => retry.resolve()); await waitFor(() => expect(channels).toHaveLength(2));
    expect(snapshots.at(-1)?.streamState).toBe("connected");
    expect(new Headers(calls("/api/agent/turns/t1/events")[1][1]?.headers).get("Last-Event-ID")).toBe("t1:2");
    await emit(channels[1], "thinking.delta", { phase: "searching", status: "started" }, 3);
    expect(screen.getByText("搜索相关资料…")).toBeTruthy();
    await emit(channels[1], "message.delta", { messageId: "answer", text: "自动恢复后的完整回答" }, 4);
    expect(screen.getByText("自动恢复后的完整回答")).toBeTruthy();
    expect(snapshots.at(-1)).toMatchObject({ streamState: "connected", lastSeq: 4, lastEventId: "t1:4", replayIncomplete: false, failure: undefined });
    await emit(channels[1], "turn.completed", { status: "completed", settlementState: "settled" }, 5);
    expect(screen.getByText("自动恢复后的完整回答")).toBeTruthy(); noThinking(); expect(turnPosts()).toHaveLength(1);
  });
  it("fences an old generation after reconnecting the same turn, including late research confirmations", async () => {
    const options: AgentStreamOptions[] = [], snapshots = observeLiveTurns();
    const streamTurn = vi.fn((turnId: string, next: Omit<AgentStreamOptions, "turnId"> = {}) => {
      options.push({ ...next, turnId });
      return { abort: vi.fn(), cancelTurn: vi.fn(), getLastEventId: () => null, done: new Promise(() => {}) };
    });
    const notify = (index: number, type: AgentSSEEventType, payload: unknown, seq: number) => act(() => {
      options[index].onEvent!({ id: `t1:${seq}`, v: 1, turnId: "t1", seq, at: stamp, event: type, payload } as AgentSSEEvent);
    });
    show(undefined, { streamClient: { streamTurn, clear: vi.fn() } as unknown as WorkbenchAgentStreamClient });
    await ready(); fireEvent.change(composer(), { target: { value: "同一请求的恢复" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(options).toHaveLength(1));
    notify(0, "thinking.delta", { phase: "retrieving", status: "started" }, 1);
    act(() => options[0].onError!(new AgentApiError("offline", "stream_disconnected", 0))); noThinking();
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(options).toHaveLength(2)); await flush();
    expect(options.map(option => option.turnId)).toEqual(["t1", "t1"]); expect(options[1].lastEventId).toBe("t1:1");
    act(() => options[1].onStateChange!("connected"));
    notify(1, "thinking.delta", { phase: "planning", status: "started" }, 2);
    const currentSnapshot = snapshots.at(-1);
    act(() => { options[0].onStateChange!("reconnecting"); options[0].onStateChange!("connected"); });
    notify(0, "thinking.delta", { phase: "retrieving", status: "started" }, 3);
    notify(0, "tool.called", { callId: "stale-confirm", tool: "research_query", status: "pending_confirmation" }, 4);
    expect(snapshots.at(-1)).toBe(currentSnapshot); expect(calls("/api/agent/tool-calls/stale-confirm")).toHaveLength(0);
    expect(screen.getByText("规划研究步骤…")).toBeTruthy(); expect(screen.queryByText("检索知识来源…")).toBeNull();
    notify(1, "message.delta", { messageId: "answer", text: "同一请求已恢复" }, 3);
    expect(screen.getByText("同一请求已恢复")).toBeTruthy(); expect(snapshots.at(-1)).toMatchObject({ lastSeq: 3, replayIncomplete: false });
    expect(turnPosts()).toHaveLength(1);
  });
  it("cancels a reconnect timer and never brings the old progress into the next request", async () => {
    const retry = deferred<void>(), sleep = vi.fn((_milliseconds: number, _signal?: AbortSignal) => retry.promise);
    show(undefined, { streamClient: new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher, sleep }) });
    const first = await send(); await emit(first, "thinking.delta", { phase: "retrieving", status: "started" });
    await act(async () => first.close()); await waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await within(statusCard()).findByRole("heading", { name: "已取消" }); await flush(); noThinking();
    expect(sleep.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => retry.resolve()); await flush(); expect(calls("/api/agent/turns/t1/events")).toHaveLength(1);
    await send("紧接着的下一轮"); await waitFor(() => expect(channels).toHaveLength(2)); noThinking();
    await emit(channels[1], "thinking.delta", { phase: "planning", status: "started" });
    expect(screen.getByText("规划研究步骤…")).toBeTruthy(); expect(screen.queryByText("检索知识来源…")).toBeNull();
    expect(calls("/api/agent/turns/t1/events")).toHaveLength(1);
  });
  it.each(["cancelled", "failed", "completed"] as const)("fences late callbacks from a %s connection before and after sending the next request", async terminal => {
    const options: AgentStreamOptions[] = [], snapshots = observeLiveTurns();
    const stream = vi.fn((turnId: string, next: Omit<AgentStreamOptions, "turnId"> = {}) => {
      options.push({ ...next, turnId });
      return { abort: vi.fn(), cancelTurn: vi.fn(), getLastEventId: () => null, done: new Promise(() => {}) };
    });
    const notify = (index: number, type: AgentSSEEventType, payload: unknown, seq: number) => act(() => {
      const turnId = options[index].turnId;
      options[index].onEvent!({ id: `${turnId}:${seq}`, v: 1, turnId, seq, at: stamp, event: type, payload } as AgentSSEEvent);
    });
    show(undefined, { streamClient: { streamTurn: stream, clear: vi.fn() } as unknown as WorkbenchAgentStreamClient });
    await ready(); fireEvent.change(composer(), { target: { value: "第一轮" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(options).toHaveLength(1));
    notify(0, "thinking.delta", { phase: "retrieving", status: "started" }, 1);
    Object.assign(turns.t1, { state: terminal, settlementState: "settled" });
    notify(0, "turn.completed", { status: terminal, settlementState: "settled" }, 2); await flush(); noThinking();
    const lateCallbacks = () => {
      notify(0, "thinking.delta", { phase: "retrieving", status: "in_progress" }, 3);
      notify(0, "tool.called", { callId: "late", tool: "kb_decision_search", status: "started" }, 4);
      notify(0, "tool.called", { callId: "stale-confirm", tool: "research_query", status: "pending_confirmation" }, 5);
      act(() => { options[0].onStateChange!("reconnecting"); options[0].onStateChange!("connected"); options[0].onError!(new AgentApiError("late", "stream_disconnected", 0)); });
    };
    const terminalSnapshot = snapshots.at(-1);
    lateCallbacks(); noThinking(); expect(snapshots.at(-1)).toBe(terminalSnapshot);
    fireEvent.change(composer(), { target: { value: "第二轮" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(options).toHaveLength(2)); noThinking();
    notify(1, "thinking.delta", { phase: "planning", status: "started" }, 1);
    const nextSnapshot = snapshots.at(-1); lateCallbacks(); expect(snapshots.at(-1)).toBe(nextSnapshot);
    expect(screen.getByText("规划研究步骤…")).toBeTruthy(); expect(screen.queryByText("检索知识来源…")).toBeNull();
    expect(turnPosts()).toHaveLength(2); expect(options).toHaveLength(2);
    expect(calls("/api/agent/tool-calls/stale-confirm")).toHaveLength(0);
  });
});

describe("state-machine isolation, idempotence and XSS safety", () => {
  function runningState() {
    let state = createInitialAgentWorkspaceState(); state = agentWorkspaceReducer(state, { type: "SELECT_SESSION", sessionId: "s1", projectId: "p1" });
    state = agentWorkspaceReducer(state, { type: "PATCH", patch: { projects, sessions, usage, sessionDetail: { ...thread("s1"), messages: [] } } });
    return agentWorkspaceReducer(state, { type: "TURN_START", turn: { turnId: "t1", sessionId: "s1", state: "running" } });
  }
  const event = (type: AgentSSEEventType, payload: unknown, seq = 1): AgentSSEEvent => ({ id: `t1:${seq}`, v: 1, turnId: "t1", seq, at: stamp, event: type, payload }) as AgentSSEEvent;
  it("preserves source metadata when the old project is deleted and purges drafts with their new owner", () => {
    const composer = { text: "原报告的章节", references: [sectionRef], selectedSkill: "note_lookup" as const };
    const parked = {
      ...createInitialAgentWorkspaceState(),
      parkedDrafts: [
        { projectId: "p1", page: "session:s1", composer },
        { projectId: "p1", page: "project", composer },
        { projectId: "p1", page: "legacy:c1", composer },
      ],
    };
    const moved = agentWorkspaceReducer(parked, { type: "MOVE_SESSION_DRAFT", sessionId: "s1", projectId: "p2" });
    const remaining = agentWorkspaceReducer(moved, { type: "FORGET_DRAFTS", projectId: "p1" });
    expect(remaining.parkedDrafts).toEqual([{ projectId: "p2", page: "session:s1", composer }]);
    expect(agentWorkspaceReducer(remaining, { type: "SELECT_SESSION", sessionId: "s1", projectId: "p2" }).composer).toEqual(composer);
    expect(agentWorkspaceReducer(remaining, { type: "FORGET_DRAFTS", projectId: "p2" }).parkedDrafts).toEqual([]);
    expect(agentWorkspaceReducer(remaining, { type: "FORGET_DRAFTS", sessionId: "s1" }).parkedDrafts).toEqual([]);
  });
  it("RESET_ALL removes every private field from workbench-agent-state", () => {
    let state = runningState(); state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("message.delta", { messageId: "a1", text: "RESET_PRIVATE_ANSWER" }) });
    state = agentWorkspaceReducer(state, { type: "COMPOSER", patch: { text: "RESET_PRIVATE_DRAFT", references: [sectionRef], selectedSkill: "research_query" } });
    state = agentWorkspaceReducer(state, { type: "UPSERT_RESEARCH_CARD", card: researchCard() });
    state = agentWorkspaceReducer(state, { type: "PATCH", patch: { localDraftResearchCard: { projectId: "p1", query: "RESET_PRIVATE_RESEARCH", days: 30 }, projectSettingsById: settings, memoryDrawerOpen: true, searchQuery: "RESET_PRIVATE_SEARCH" } });
    state = agentWorkspaceReducer(state, { type: "READER", patch: { job: report(), knownSections: [sectionRef], projectJobs: jobs, open: true, jobId: "j1" } });
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("memory.proposed", { proposalId: "m1", body: "RESET_PRIVATE_MEMORY" }, 2) });
    const reset = agentWorkspaceReducer(state, { type: "RESET_ALL" }); expect(reset).toEqual(createInitialAgentWorkspaceState()); expect(JSON.stringify(reset)).not.toContain("RESET_PRIVATE");
  });
  it.each(["SELECT_PROJECT", "SELECT_SESSION"] as const)("%s clears project references, messages, research cards, draft and reader context", type => {
    const state: AgentWorkspaceState = { ...runningState(), composer: { text: "private A", references: [sectionRef], selectedSkill: "research_query" }, researchCards: [researchCard()],
      localDraftResearchCard: { projectId: "p1", query: "private A research", days: 30 }, reader: { ...createInitialAgentWorkspaceState().reader, knownSections: [sectionRef], projectJobs: jobs, job: report(), open: true } };
    const next = agentWorkspaceReducer(state, type === "SELECT_SESSION" ? { type, projectId: "p2", sessionId: "s3" } : { type, projectId: "p2" });
    expect(next.composer).toEqual({ text: "", references: [], selectedSkill: null }); expect(next.localDraftResearchCard).toBeNull(); expect(next.researchCards).toEqual([]); expect(next.activeTurn).toBeNull(); expect(next.sessionDetail).toBeNull(); expect(next.reader).toEqual(createInitialAgentWorkspaceState().reader);
    expect(agentWorkspaceReducer(next, { type: "ADD_REFERENCE", reference: sectionRef })).toBe(next);
  });
  it("ignores duplicate/out-of-order/cross-turn events and commits one terminal message", () => {
    let state = runningState(); state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("message.delta", { messageId: "a1", text: "single answer" }) });
    expect(agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("message.delta", { messageId: "a1", text: "duplicate" }) })).toBe(state);
    expect(agentWorkspaceReducer(state, { type: "SSE_EVENT", event: { ...event("message.delta", { messageId: "a1", text: "wrong" }, 2), turnId: "other" } })).toBe(state);
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("turn.completed", { status: "completed", settlementState: "settled" }, 2) });
    expect(state.sessionDetail!.messages.map(message => message.body)).toEqual(["single answer"]);
    expect(agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("turn.completed", { status: "completed", settlementState: "settled" }, 3) })).toBe(state);
  });
  it.each(["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:alert(1)", "//example.org", " https://example.org", "https://example.org\n/x", "https://example.org\\x"])("blocks unsafe citation URL %s", url => {
    expect(isSafeHttpUrl(url)).toBe(false);
    render(<WorkbenchAgentMessage message={{ messageId: "xss", turnId: "t1", sessionId: "s1", role: "assistant", body: "<script>alert(1)</script>", sourceRefs: [], createdAt: stamp,
      citations: [{ citationId: "bad", url, title: "<script>malicious citation</script>" }] }} />);
    expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy(); expect(document.querySelector("script")).toBeNull(); expect(document.querySelector("a")).toBeNull();
  });
  it.each(["https://example.org/paper?q=1#section", "http://example.org/paper"])("allows a validated HTTP citation %s", url => {
    expect(isSafeHttpUrl(url)).toBe(true); render(<WorkbenchAgentMessage message={{ messageId: "safe", turnId: "t1", sessionId: "s1", role: "assistant", body: "safe", sourceRefs: [], createdAt: stamp, citations: [{ url, title: "可信链接" }] }} />);
    const link = screen.getByRole("link", { name: "可信链接" }); expect(link.getAttribute("href")).toBe(url); expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
  it("does not expose redacted message bodies, citations or references", () => {
    render(<WorkbenchAgentMessage message={{ messageId: "redacted", turnId: "t1", sessionId: "s1", role: "assistant", body: "REDACTED_PRIVATE_BODY", sourceRefs: [], createdAt: stamp, sourceRedacted: true, citations: [{ url: "https://example.org", title: "REDACTED_PRIVATE_CITATION" }], references: [sectionRef] }} />);
    expect(screen.getByText(/来源.*隐藏/)).toBeTruthy(); expect(document.body.textContent).not.toContain("REDACTED_PRIVATE"); expect(document.querySelector("[data-ref-id]")).toBeNull();
  });
});

describe("independent adversarial audit regressions", () => {
  it("revokes hidden running chat on a generic legacy archive 403", async () => {
    showResearch("/research?project=p1&session=s1"); const channel = await send("ARCHIVE_PRIVATE");
    vi.mocked(WorkbenchApi.prototype.archives).mockRejectedValueOnce(new WorkbenchError("denied", "forbidden", 403));
    fireEvent.click(screen.getByRole("button", { name: "测试归档" }));
    await waitFor(() => expect(WorkbenchApi.prototype.archives).toHaveBeenCalled());
    await waitFor(() => expect(sessionState!.session).toBeUndefined());
    expect(sessionState!.session).toBeUndefined(); expect(channel.cancel).toHaveBeenCalled();
    expect(calls(/\/events$/)[0][1]?.signal?.aborted).toBe(true); expect(document.body.textContent).not.toContain("ARCHIVE_PRIVATE");
  });
  it("revokes on authz_stale from a session check even when HTTP status is 409", async () => {
    showResearch("/research?project=p1&session=s1"); await send();
    const cleared = vi.fn(); sessionState!.onClearMemory!(cleared);
    intercept = path => path === "/api/session" ? json({ detail: { code: "authz_stale" } }, 409) : undefined;
    await act(async () => sessionState!.checkSession());
    expect(cleared).toHaveBeenCalledTimes(1); expect(sessionState!.session).toBeUndefined(); expect(calls(/\/events$/)[0][1]?.signal?.aborted).toBe(true);
  });
  it("invalidates a pending local login when the legacy rejection callback revokes access", async () => {
    showResearch(); await ready(); const pending = deferred<Session>();
    vi.spyOn(sessionState!.api, "localLogin").mockReturnValueOnce(pending.promise);
    let result!: Promise<unknown>;
    act(() => { result = sessionState!.loginLocal("other", "test-password").catch(error => error); });
    act(() => sessionState!.api.notifySessionRejected(new WorkbenchError("revoked", "member_disabled", 403)));
    await act(async () => pending.resolve(login("other")));
    expect(await result).toMatchObject({ name: "AbortError" }); expect(sessionState!.session).toBeUndefined();
  });
  it.each(["notes", "memory"])("a generic non-authLost 403 from the %s client aborts every stream", async source => {
    let panel!: WorkbenchMemoryPanelProps;
    const notify = vi.fn(); show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer, notifyAuthRejected: notify,
      renderMemoryPanel: props => { panel = props; return <p>Memory slot</p>; } });
    const channel = await send(); fireEvent.click(screen.getByRole("button", { name: "我的记忆" }));
    intercept = path => path.startsWith(source === "notes" ? "/api/notes" : "/api/agent/memories") ? json({ detail: { code: "forbidden" } }, 403) : undefined;
    expect(new AgentApiError("denied", "forbidden", 403).authLost).toBe(false);
    await act(async () => { await (source === "notes" ? reportSlot!.agent.notesApi!.listItems() : panel.memoryApi.listMemories()).catch(() => undefined); });
    expect(channel.cancel).toHaveBeenCalled(); expect(notify).toHaveBeenCalledTimes(1); expect(document.querySelector(".wb-agent-composer")).toBeNull();
  });
  it("a late generic 403 from the previous session stream revokes the current stream", async () => {
    const client = new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher });
    const stream = client.streamTurn.bind(client); let firstOptions: Omit<AgentStreamOptions, "turnId"> | undefined;
    vi.spyOn(client, "streamTurn").mockImplementation((id, options) => { firstOptions ??= options; return stream(id, options); });
    show(undefined, { streamClient: client }); await send();
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); const second = await send("SECOND_PRIVATE");
    act(() => firstOptions!.onError!(new AgentApiError("denied", "forbidden", 403)));
    expect(second.cancel).toHaveBeenCalled(); expect(document.body.textContent).not.toContain("SECOND_PRIVATE");
    expect(document.querySelector(".wb-agent-composer")).toBeNull();
  });
  it("allows Viewer self-privacy cleanup through Track C clients while blocking content writes", async () => {
    let panel!: WorkbenchMemoryPanelProps;
    memories = [memory("reject"), { ...memory("undo"), state: "committed", status: "confirmed" }, { ...memory("delete"), state: "committed", status: "confirmed" }];
    details.s1.memoryMode = "auto_commit_with_undo";
    show("/research?project=p1&session=s1&job=j1", { session: login("viewer", 2, "viewer"), renderReportPanel: reportRenderer,
      renderMemoryPanel: props => { panel = props; return <p>Viewer memory slot</p>; } });
    await screen.findByRole("button", { name: "A 第一对话" }); await flush();
    fireEvent.click(screen.getByRole("button", { name: "我的记忆" }));
    const client = panel.memoryApi;
    const writes = [() => client.confirmMemory("m1"), () => client.editMemory("m1", { body: "changed", version: 1 }),
      () => client.setSessionMemoryMode("s1", { memoryMode: "auto_commit_with_undo", consentVersion: "v1" }),
      () => reportSlot!.agent.notesApi!.upsertItem({ externalNoteId: "n1", sourceApp: "workbench", version: 1, operation: "upsert", visibility: "private",
        createdAt: stamp, updatedAt: stamp, target: { reportId: "j1", sectionId: "s", anchor: "s" }, highlightText: "", noteMarkdown: "blocked", tags: [], color: "none" }, { idempotencyKey: "upsert-note" })];
    const before = fetcher.mock.calls.length;
    for (const write of writes) await expect(write()).rejects.toMatchObject({ code: "readonly" });
    expect(fetcher.mock.calls.slice(before)).toHaveLength(0);
    await expect(client.rejectMemory("reject")).resolves.toMatchObject({ state: "retracted", body: "" });
    await expect(client.undoMemory("undo")).resolves.toMatchObject({ state: "retracted", body: "" });
    await expect(client.deleteMemory("delete")).resolves.toMatchObject({ state: "retracted", body: "", deletedAt: stamp });
    await expect(client.setSessionMemoryMode("s1", { memoryMode: "confirm_first" })).resolves.toMatchObject({ memoryMode: "confirm_first" });
    await expect(reportSlot!.agent.notesApi!.deleteItem({ externalNoteId: "n1", sourceApp: "workbench", version: 2 }, { idempotencyKey: "delete-note" })).resolves.toMatchObject({ status: "deleted" });
    for (const [path, method] of [["/api/agent/memories/reject/reject", "POST"], ["/api/agent/memories/undo/undo", "POST"], ["/api/agent/memories/delete", "DELETE"],
      ["/api/agent/sessions/s1/memory-mode", "PATCH"], ["/api/notes/v1/items/n1", "DELETE"]]) expect(calls(path, method)).toHaveLength(1);
    expect(JSON.parse(String(calls("/api/agent/sessions/s1/memory-mode", "PATCH")[0][1]?.body))).toEqual({ memoryMode: "confirm_first" });
    expect(currentWorkspace()).toBeTruthy();
  });

  it("ignores callbacks from a previous report in the same session", async () => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer }); await ready();
    const previousSlot = reportSlot!, previous = previousSlot.agent; fireEvent.click(screen.getByRole("button", { name: "报告 #2 · 同名报告" })); await flush();
    act(() => {
      previous.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "OLD_REPORT_DRAFT" });
      previous.onDeriveSubResearch!({ projectId: "p1", queryDraft: "OLD_REPORT_RESEARCH" }); previous.onSelectSection!(sectionRef);
      previousSlot.onClose(); previousSlot.onSelect!("j1"); previousSlot.onRetry!();
    });
    expect(composer().value).toBe(""); expect(screen.queryByRole("region", { name: "深度研究确认" })).toBeNull();
    expect(screen.getByTestId("location").textContent).not.toContain("section=");
    expect(screen.getByTestId("location").textContent).toContain("job=j2"); expect(currentWorkspace().getAttribute("data-reader-open")).toBe("true");
  });
  it("restarts pending settings and project report reads after a same-project session switch", async () => {
    const pendingSettings = deferred<Response>(), pendingJobs = deferred<Awaited<ReturnType<WorkbenchApi["jobs"]>>>();
    let settingsReads = 0;
    intercept = path => path === "/api/agent/projects/p1/settings" && ++settingsReads === 1 ? pendingSettings.promise : undefined;
    vi.mocked(api.jobs).mockReturnValueOnce(pendingJobs.promise);
    show(); await ready(); fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    await waitFor(() => expect((sourceSwitch("项目报告") as HTMLButtonElement).disabled).toBe(false));
    await openReportHistory();
    expect(screen.getByRole("button", { name: "报告 #1 · 同名报告" })).toBeTruthy(); expect(settingsReads).toBe(2);
    await act(async () => { pendingSettings.resolve(json({ ...DEFAULT_PROJECT_SETTINGS, use_reports: false })); pendingJobs.resolve({ items: [], total: 0, offset: 0, limit: 20 }); });
    expect(sourceSwitch("项目报告").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: "报告 #1 · 同名报告" })).toBeTruthy();
  });
  it("refreshes usage after settlement without restoring quota cards", async () => {
    const old = deferred<Response>(); let count = 0;
    const newer = { ...usage, track2: { ...usage.track2, used: { ...usage.track2.used, turns: 11 } } };
    intercept = path => path === "/api/agent/usage" ? ++count === 1 ? old.promise : json(newer) : undefined;
    show(); await ready(); const channel = await send();
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    await waitFor(() => expect(count).toBeGreaterThan(1));
    await act(async () => old.resolve(json(usage)));
    expect(screen.queryByRole("region", { name: "研究和 Agent 用量" })).toBeNull();
  });
  it("appends only requested pages, keeps a project once and ignores superseded searches", async () => {
    const late = deferred<Response>(), first = vi.fn(), next = vi.fn();
    intercept = (path, init) => {
      if (path !== "/api/agent/workspace") return;
      const { cursor, search } = JSON.parse(String(init.body || "{}"));
      if (search === "past") { first(); return late.promise; }
      if (search === "other" && !cursor) return json({ projects: [], sessions: [], nextCursor: "search2" });
      if (cursor === "search2") return json({ projects: [project("p3")], sessions: [thread("z", "p3", "other result")], nextCursor: null });
      if (cursor === "more") { next(); return json({ projects, sessions: [sessions[0], thread("z2", "p1", "additional")], nextCursor: "more2" }); }
      return json({ projects, sessions, nextCursor: "more" });
    };
    show(); await ready();
    expect(next).not.toHaveBeenCalled();
    const more = await screen.findByRole("button", { name: "加载更多项目和对话" });
    fireEvent.click(more);
    await screen.findByRole("button", { name: "additional" });
    expect(next).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("button", { name: "A 第一对话" })).toHaveLength(1);
    const input = screen.getByRole("searchbox", { name: "搜索项目和对话名称" });
    fireEvent.change(input, { target: { value: "past" } });
    await waitFor(() => expect(first).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: "other" } });
    await screen.findByRole("button", { name: "other result" });
    await act(async () => late.resolve(json({ projects, sessions: [thread("late", "p1", "other stale")], nextCursor: null })));
    expect(screen.queryByRole("button", { name: "other stale" })).toBeNull();
    fireEvent.change(input, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "additional" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "加载更多项目和对话" })).toBeTruthy();
  });
  it("does not resurrect an old session title from an index read started before rename", async () => {
    show(); const channel = await send(); const old = deferred<Response>();
    const oldSessions = structuredClone(sessions); let hold = true;
    intercept = path => path.startsWith("/api/agent/workspace") && hold ? old.promise : undefined;
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    fireEvent.click(screen.getByRole("button", { name: "对话操作：A 第一对话" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名对话：A 第一对话" }));
    fireEvent.change(screen.getByRole("textbox", { name: "重命名对话" }), { target: { value: "NEW_TITLE" } }); hold = false;
    fireEvent.click(screen.getByRole("button", { name: "保存名称" })); await screen.findByRole("button", { name: "NEW_TITLE" }); await flush();
    await act(async () => old.resolve(json({ projects, sessions: oldSessions, nextCursor: null })));
    expect(screen.getByRole("button", { name: "NEW_TITLE" })).toBeTruthy(); expect(screen.queryByRole("button", { name: "A 第一对话" })).toBeNull();
  });
  it("does not let a refresh snapshot erase messages committed by terminal SSE", async () => {
    show(); const channel = await send(); const snapshot = deferred<Response>();
    intercept = path => path === "/api/agent/sessions/s1" ? snapshot.promise : undefined;
    await emit(channel, "error", { code: "provider_unavailable", message: "refresh offered", retryable: true });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    await emit(channel, "message.delta", { messageId: "a1", text: "TERMINAL_MESSAGE_MUST_SURVIVE" });
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    await act(async () => snapshot.resolve(json(details.s1)));
    expect(screen.getByText("TERMINAL_MESSAGE_MUST_SURVIVE")).toBeTruthy(); expect(screen.getByText("私密用户消息")).toBeTruthy();
  });
  it("does not replace a confirmed research card with a stale pre-confirmation refresh", async () => {
    cards = [researchCard()]; show(); const channel = await send(); const old = deferred<Response>(), oldCard = structuredClone(cards[0]);
    intercept = path => path === "/api/agent/tool-calls/call1" ? old.promise : undefined;
    await emit(channel, "tool.called", { callId: "call1", tool: "research_query", status: "pending_confirmation" });
    fireEvent.click(screen.getByRole("button", { name: "开始研究" })); await screen.findByRole("region", { name: "研究进度" });
    await act(async () => old.resolve(json(oldCard)));
    expect(screen.queryByRole("button", { name: "开始研究" })).toBeNull(); expect(confirmations()).toHaveLength(1);
  });
  it.each(["project=p2&session=s3", "project=p2", "session=s3"])("isolates a foreign owner report under %s and returns to the local list", async query => {
    jobs.push(report("j3", "p2", 3));
    show("/research?" + query + "&job=j1");
    await screen.findByRole("button", { name: "打开生成对话" });
    const panel = within(screen.getByRole("complementary", { name: "报告阅读" }));
    expect(panel.getByText("这份报告不属于当前项目。请从本人报告总览打开。")).toBeTruthy();
    expect(panel.queryByText(/Project B/)).toBeNull();
    expect(panel.queryByRole("option", { name: /报告 #1/ })).toBeNull();
    expect(await panel.findByRole("option", { name: /报告 #3/ })).toBeTruthy();
    expect(api.report).not.toHaveBeenCalled();
    fireEvent.click(panel.getByRole("button", { name: "返回项目报告" }));
    await flush();
    expect(screen.getByTestId("location").textContent).not.toContain("job=");
    expect(screen.getByTestId("location").textContent).toContain(query.includes("session") ? "session=s3" : "project=p2");
  });

  it.each(["p1", "p2"])("checks the explicit project %s before reading while the session is pending", async projectId => {
    const sessionId = projectId === "p1" ? "s1" : "s3";
    const pending = deferred<Response>();
    intercept = path => path === "/api/agent/sessions/" + sessionId ? pending.promise : undefined;
    show(`/research?project=${projectId}&session=${sessionId}&job=j1`);
    await waitFor(() => expect(api.ownerReport).toHaveBeenCalled());
    await flush();
    if (projectId === "p1") {
      await screen.findByTitle("当前报告预览");
      expect(composer().disabled).toBe(true);
      expect(vi.mocked(api.report).mock.calls[0].slice(0, 2)).toEqual(["p1", "j1"]);
    } else {
      expect(api.report).not.toHaveBeenCalled();
      expect(document.querySelector('option[value="j1"]')).toBeNull();
    }
    await act(async () => pending.resolve(json(details[sessionId])));
    await ready();
    if (projectId === "p2") {
      expect(api.report).not.toHaveBeenCalled();
      expect(screen.queryByTitle("当前报告预览")).toBeNull();
    } else expect(screen.getByTitle("当前报告预览")).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });

  it("rejects a listed foreign session before reading an otherwise matching project report", async () => {
    const pending = deferred<Response>();
    intercept = path => path === "/api/agent/sessions/s3" ? pending.promise : undefined;
    show("/research?project=p1&session=s3&job=j1");
    await screen.findByRole("button", { name: "B 对话" });
    await waitFor(() => expect(api.ownerReport).toHaveBeenCalled());
    await flush();
    expect(api.report).not.toHaveBeenCalled();
    expect(document.querySelector('option[value="j1"]')).toBeNull();
    await act(async () => pending.resolve(json(details.s3)));
    expect(api.report).not.toHaveBeenCalled();
    expect(composer().disabled).toBe(true);
  });

  it.each([false, true])("revokes an unknown session reader on conflicting detail (late file %s)", async late => {
    const pending = deferred<Response>(), file = deferred<Blob>();
    intercept = path => path.startsWith("/api/agent/workspace") ? json({ projects, sessions: [], nextCursor: "older" })
      : path === "/api/agent/sessions/s3" ? pending.promise : undefined;
    if (late) vi.mocked(api.report).mockReturnValue(file.promise);
    show("/research?project=p1&session=s3&job=j1", {
      renderReportPanel: props => { reportSlot = props; return <WorkbenchReportPanel {...props} />; },
    });
    await waitFor(() => expect(api.report).toHaveBeenCalled());
    if (!late) await screen.findByTitle("当前报告预览");
    const stale = reportSlot!;
    expect(stale.agent.askDisabled).toBe(true);
    await act(async () => pending.resolve(json(details.s3)));
    await screen.findByRole("button", { name: "重新读取对话" });
    expect(reportSlot!.job).toBeUndefined();
    await act(async () => file.resolve(new Blob(["late private body"])));
    act(() => {
      stale.agent.onTabChange!("outline");
      stale.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "blocked" });
      stale.onSource!();
    });
    await flush();
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s3&job=j1");
    expect(screen.queryByTitle("当前报告预览")).toBeNull();
    expect(document.querySelector(".wb-agent-composer [data-ref-id]")).toBeNull();
    expect(composer().value).toBe("");
    expect(calls("/api/agent/projects/p1/jobs/j1/origin")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0);
  });

  it("retains two rejected report links across back, stale detail and failed reads until a verified move", async () => {
    const first = "/research?project=p1&session=s3&job=j1", second = "/research?project=p2&session=s1&job=j3";
    jobs.push(report("j3", "p2", 3));
    let a = deferred<Response>(), b = deferred<Response>();
    intercept = path => path.startsWith("/api/agent/workspace") ? json({ projects, sessions: [], nextCursor: "older" })
      : path === "/api/agent/sessions/s3" ? a.promise : path === "/api/agent/sessions/s1" ? b.promise : undefined;
    let go!: ReturnType<typeof useNavigate>;
    function App() { go = useNavigate(); return <Harness />; }
    render(<MemoryRouter initialEntries={[first]}><App /></MemoryRouter>);
    const blocked = async () => {
      await flush();
      expect(api.report).not.toHaveBeenCalled();
      expect(screen.queryByTitle("当前报告预览")).toBeNull();
      expect(composer().disabled).toBe(true);
    };
    await screen.findByTitle("当前报告预览");
    await act(async () => a.resolve(json(details.s3)));
    await screen.findByRole("button", { name: "重新读取对话" });
    act(() => go(second));
    await waitFor(() => expect(api.report).toHaveBeenCalledWith("p2", "j3", "json", expect.any(AbortSignal)));
    await act(async () => b.resolve(json(details.s1)));
    await screen.findByRole("button", { name: "重新读取对话" });
    vi.mocked(api.report).mockClear();
    a = deferred<Response>(); b = deferred<Response>();
    act(() => go(-1));
    await waitFor(() => expect(calls("/api/agent/sessions/s3")).toHaveLength(2));
    await blocked();
    act(() => go(second));
    await waitFor(() => expect(calls("/api/agent/sessions/s1")).toHaveLength(2));
    const moved = { ...details.s3, studyId: "p1" };
    await act(async () => a.resolve(json(moved)));
    await act(async () => b.resolve(json({}, 503)));
    await screen.findByRole("button", { name: "重新读取对话" });
    await blocked();
    a = deferred<Response>();
    act(() => go(first));
    await waitFor(() => expect(calls("/api/agent/sessions/s3")).toHaveLength(3));
    await blocked();
    await act(async () => a.resolve(json(moved)));
    await screen.findByTitle("当前报告预览");
    expect(api.report).toHaveBeenCalledWith("p1", "j1", "json", expect.any(AbortSignal));
    vi.mocked(api.report).mockClear();
    b = deferred<Response>();
    act(() => go(second));
    await waitFor(() => expect(calls("/api/agent/sessions/s1")).toHaveLength(3));
    await blocked();
    expect(turnPosts()).toHaveLength(0);
  });

  it.each(["account", "login", "logout", "authorization"])("isolates rejected report links on %s across route remounts", async change => {
    const path = "/research?project=p1&session=s3&job=j1", composerDraftStore = createComposerDraftStore();
    let pending = deferred<Response>(), clear!: () => void;
    const overrides = {
      composerDraftStore, sessionValidation: { loginGeneration: 1, checkGeneration: 1, confirmedGeneration: 1 },
      onClearMemory: (listener: () => void) => { clear = listener; return () => {}; },
    };
    intercept = url => url.startsWith("/api/agent/workspace") ? json({ projects, sessions: [], nextCursor: "older" })
      : url === "/api/agent/sessions/s3" ? pending.promise : undefined;
    const view = show(path, overrides);
    await screen.findByTitle("当前报告预览");
    await act(async () => pending.resolve(json(details.s3)));
    await screen.findByRole("button", { name: "重新读取对话" });
    view.unmount();
    vi.mocked(api.report).mockClear();
    pending = deferred<Response>();
    const reopened = show(path, overrides);
    await waitFor(() => expect(calls("/api/agent/sessions/s3")).toHaveLength(2));
    await flush();
    expect(api.report).not.toHaveBeenCalled();
    expect(screen.queryByTitle("当前报告预览")).toBeNull();
    if (change === "logout") act(() => clear());
    if (change === "login") overrides.sessionValidation = { ...overrides.sessionValidation, loginGeneration: 2 };
    if (change === "account" || change === "authorization") {
      serverSession = change === "account" ? login("owner-b") : login("owner-a", 3);
      api.adoptSession(serverSession);
    }
    if (change === "logout") {
      reopened.unmount();
      show(path, overrides);
    } else {
      reopened.rerender(<MemoryRouter initialEntries={[path]}><Harness overrides={overrides} /></MemoryRouter>);
    }
    await screen.findByTitle("当前报告预览");
    expect(composer().disabled).toBe(true);
  });

  it("waits for the linked session before reading and ignores its late response after a switch", async () => {
    const pending = deferred<Response>();
    intercept = path => path === "/api/agent/sessions/s3" ? pending.promise : undefined;
    let go!: ReturnType<typeof useNavigate>;
    function App() { go = useNavigate(); return <Harness />; }
    render(<MemoryRouter initialEntries={["/research?session=s3&job=j1"]}><App /></MemoryRouter>);
    await waitFor(() => expect(api.ownerReport).toHaveBeenCalled());
    await flush();
    expect(api.report).not.toHaveBeenCalled();
    act(() => go("/research?project=p1&session=s2&job=j1"));
    await ready(); await screen.findByTitle("当前报告预览");
    await act(async () => pending.resolve(json(details.s3)));
    expect(screen.getByTitle("当前报告预览")).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s2&job=j1");
  });

  it("unmounts an open owner report on a same-id project switch and reopens it from the overview", async () => {
    let go!: ReturnType<typeof useNavigate>;
    function App() { go = useNavigate(); return <Harness />; }
    render(<MemoryRouter initialEntries={["/research?project=p1&session=s1&job=j1"]}><App /></MemoryRouter>);
    await screen.findByTitle("当前报告预览");
    const reads = vi.mocked(api.report).mock.calls.length;
    act(() => go("/research?project=p2&session=s3&job=j1"));
    expect(screen.queryByTitle("当前报告预览")).toBeNull();
    await screen.findByText(/这份报告不属于当前项目/);
    expect(api.report).toHaveBeenCalledTimes(reads);
    act(() => go("/research?view=reports&job=j1"));
    await screen.findByTitle("当前报告预览");
    expect(screen.queryByText(/这份报告不属于当前项目/)).toBeNull();
  });

  it.each([[403, /工作区.*清空/], [404, "找不到这条内容，可能已被删除"]] as const)("keeps owner report failure %s distinct from a project mismatch", async (status, message) => {
    vi.mocked(api.ownerReport).mockRejectedValue(new WorkbenchError("denied", "unavailable", status));
    show("/research?project=p2&session=s3&job=j1");
    await screen.findByText(message);
    expect(screen.queryByText(/这份报告不属于/)).toBeNull();
    expect(api.report).not.toHaveBeenCalled();
  });

  it("checks a legacy conversation's project before mounting the owner reader", async () => {
    vi.mocked(api.conversation).mockResolvedValue({ ...project("p2"), id: "c2", projectId: "p2", storageStudyId: "p2", requestCount: 1, legacy: false });
    show("/research?conversation=c2&job=j1");
    await screen.findByText(/这份报告不属于当前项目/);
    expect(api.report).not.toHaveBeenCalled();
  });

  it("keeps the report URL coordinate when switching projects with the same job parameter", async () => {
    let navigate!: ReturnType<typeof useNavigate>;
    function RouteControl() { navigate = useNavigate(); return <Harness overrides={{ renderReportPanel: reportRenderer }} />; }
    render(<MemoryRouter initialEntries={["/research?project=p1&session=s1&job=j1"]}><RouteControl /></MemoryRouter>); await ready();
    act(() => navigate("/research?project=p2&session=s3&job=j1&tab=outline")); await ready();
    expect(reportSlot!.jobId).toBe("j1"); expect(reportSlot!.agent.activeTab).toBe("outline"); expect(currentWorkspace().getAttribute("data-reader-open")).toBe("true");
  });
  it("locks turn submission synchronously and supplies one stable idempotency key", async () => {
    const receipt = deferred<Response>(); intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? receipt.promise : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "DOUBLE_CLICK" } });
    const form = composer().closest("form")!; act(() => { fireEvent.submit(form); fireEvent.submit(form); fireEvent.keyDown(composer(), { key: "Enter", ctrlKey: true }); }); await flush();
    expect(turnPosts()).toHaveLength(1); const key = (turnPosts()[0][1]!.headers as Record<string, string>)["Idempotency-Key"];
    expect(key).toMatch(/^[0-9a-f-]{36}$/); await act(async () => receipt.resolve(json({ turnId: "t1", sessionId: "s1", state: "running" })));
    expect(turnPosts()).toHaveLength(1); expect((turnPosts()[0][1]!.headers as Record<string, string>)["Idempotency-Key"]).toBe(key);
  });
});

describe("additional contract edge cases", () => {
  it("restarts cancelled report metadata reads on a same-project session switch", async () => {
    const pending = deferred<Awaited<ReturnType<WorkbenchApi["ownerReport"]>>>(); vi.mocked(api.ownerReport).mockReturnValueOnce(pending.promise);
    show("/research?project=p1&session=s1&job=j1"); await ready();
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    openReportPane(); await screen.findByTitle("当前报告预览");
    expect(vi.mocked(api.ownerReport).mock.calls.length).toBeGreaterThan(1);
    await act(async () => pending.resolve({ ...report("stale"), conversationId: "c1" }));
    expect(vi.mocked(api.report).mock.calls.every(call => call[1] === "j1")).toBe(true);
  });
  it.each(["account", "authz"])("session polling clears consumers synchronously on %s change", async kind => {
    showResearch("/research?project=p1&session=s1"); await send(); const signal = calls(/\/events$/)[0][1]?.signal;
    const cleared = vi.fn(() => expect(signal?.aborted).toBe(true)); sessionState!.onClearMemory!(cleared);
    serverSession = kind === "account" ? login("other") : login("owner-a", 3);
    await act(async () => sessionState!.checkSession()); expect(cleared).toHaveBeenCalledTimes(1); expect(sessionState!.session).toMatchObject(serverSession!);
  });
});

describe("report isolation and responsive sizing regressions", () => {
  it("rejects a late Notes read and retained client after a report round trip", async () => {
    const pending = deferred<Awaited<ReturnType<NonNullable<WorkbenchAgentReportSlotProps["agent"]["notesApi"]>["listItems"]>>>();
    const notesApi = { listItems: vi.fn(() => pending.promise), getItem: vi.fn(), upsertItem: vi.fn(), deleteItem: vi.fn() };
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer, notesApi }); await ready();
    const stale = reportSlot!, result = stale.agent.notesApi!.listItems().catch(error => error);
    fireEvent.click(screen.getByRole("button", { name: "报告 #2 · 同名报告" })); await flush();
    fireEvent.click(screen.getByRole("button", { name: "报告 #1 · 同名报告" })); await flush();
    await act(async () => pending.resolve({ items: [], nextCursor: null, hasMore: false })); expect(await result).toMatchObject({ name: "AbortError" });
    await expect(stale.agent.notesApi!.listItems()).rejects.toMatchObject({ name: "AbortError" });
    await expect(stale.api.report("p1", "j1", "html")).rejects.toMatchObject({ name: "AbortError" });
    expect(notesApi.listItems).toHaveBeenCalledTimes(1);
  });
});

describe("R1 cross-stack billing and privacy regressions", () => {
  it.each([500, 502, 503, 408])("keeps dispatched HTTP %s turn writes unknown through refresh without a second charge", async status => {
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? json({ detail: { code: "internal_error", message: "persistence failed after reservation" } }, status) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "仅提交一次的研究问题" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    expect(screen.queryByRole("heading", { name: "失败" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^(重新发送|明确重试)$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    expect(composer().disabled).toBe(true); expect(turnPosts()).toHaveLength(1);
    const originalKey = new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key"); expect(originalKey).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy(); expect(turnPosts()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    // Even matching persisted content cannot identify which request owns the key.
    details.s1.messages.push({ messageId: "persisted-user", turnId: "reserved-turn", sessionId: "s1", role: "user", body: "仅提交一次的研究问题", sourceRefs: [], createdAt: stamp });
    turns["reserved-turn"] = recoveryTurn({ turnId: "reserved-turn", sessionId: "s1", state: "completed" });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy(); expect(composer().disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    expect(composer().disabled).toBe(true); expect(composer().value).toBe("仅提交一次的研究问题"); expect(screen.getAllByText("仅提交一次的研究问题").length).toBeGreaterThan(0);
    expect(turnPosts()).toHaveLength(1); expect(new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(originalKey);
    expect(calls("/api/agent/sessions/s1").length).toBeGreaterThanOrEqual(3);
    expect(calls("/api/agent/sessions/s1/research-cards").length).toBeGreaterThanOrEqual(3);
    expect(calls("/api/agent/usage").length).toBeGreaterThanOrEqual(3);
  });
  it("retains an uncertain turn across navigation until authoritative recovery with the original key", async () => {
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? Promise.reject(new TypeError("lost response")) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "uncertain draft" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    const originalKey = new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key");
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await screen.findByRole("heading", { name: "发送结果待确认" }); await flush();
    expect(composer().disabled).toBe(true);
    details.s1.messages.push({ messageId: "recovered", turnId: "recovered", sessionId: "s1", role: "user", body: "uncertain draft", sourceRefs: [], createdAt: stamp });
    turns.recovered = recoveryTurn({ turnId: "recovered", sessionId: "s1", state: "completed" });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull(); expect(composer().disabled).toBe(true);
    intercept = path => path.endsWith("/turn-receipt") ? json(turns.recovered) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" })); await flush();
    expect(channels).toHaveLength(0); // The idempotent receipt is already terminal.
    expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull(); expect(composer().disabled).toBe(false); expect(receiptPosts()).toHaveLength(1); expect(turnPosts()).toHaveLength(1);
    expect(receiptPosts()[0][1]?.body).toBe(turnPosts()[0][1]?.body);
    expect(new Headers(receiptPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(originalKey);
  });
  it("keeps explicit SSE internal_error failures terminal rather than uncertain HTTP writes", async () => {
    show(); const channel = await send();
    await emit(channel, "error", { code: "internal_error", message: "server reported execution failed", retryable: true });
    await emit(channel, "turn.completed", { status: "failed", settlementState: "settled" });
    expect(screen.getByRole("heading", { name: "失败" })).toBeTruthy(); expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull();
    expect(screen.queryByRole("button", { name: "明确重试" })).toBeNull();
  });
  it.each(["confirmed", "rejected", "expired", "deleted", "pending_confirmation", "confirming", "exact-tool-call"] as const)("reconciles a lost research confirmation response: %s", async status => {
    cards = [researchCard()]; show(); await ready(); await screen.findByRole("region", { name: "深度研究确认" });
    intercept = (path, init) => path.endsWith("/confirm") && init.method === "POST" ? Promise.reject(new TypeError("response lost after confirm")) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "开始研究" })); await screen.findByRole("heading", { name: "发送结果待确认" });
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    expect(composer().disabled).toBe(false); expect(screen.queryByRole("button", { name: /^(重新发送|明确重试)$/ })).toBeNull();
    const confirmed = researchCard({ status: "confirmed", jobId: "j-confirmed" });
    cards = status === "exact-tool-call" ? [] : [status === "confirmed" ? confirmed : researchCard({ status, ...(status === "confirming" ? { confirmStartedAt: 1796112000 } : {}) })];
    if (status === "exact-tool-call") intercept = path => path === "/api/agent/tool-calls/call1" ? json(confirmed) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    if (status === "confirming") {
      expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
      expect(screen.getByText("正在确认研究状态")).toBeTruthy();
    } else {
      expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull(); expect(composer().disabled).toBe(false);
      if (status === "pending_confirmation") expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(false);
      else expect(screen.getByRole("region", { name: "研究进度" })).toBeTruthy();
      if (status === "confirmed" || status === "exact-tool-call") expect(screen.getByText("已确认，等待调度")).toBeTruthy();
    }
    expect(confirmations()).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
    expect(calls("/api/agent/sessions/s1/research-cards").length).toBeGreaterThanOrEqual(2);
    expect(calls("/api/agent/usage").length).toBeGreaterThanOrEqual(2);
    if (status === "exact-tool-call") expect(calls("/api/agent/tool-calls/call1")).toHaveLength(1);
  });
  it("lets viewers delete their own memories while hiding write modes", async () => {
    memories = [memory("pending"), { ...memory("undo"), state: "committed", status: "confirmed" }, { ...memory("delete"), state: "committed", status: "confirmed" }];
    details.s1.memoryMode = "auto_commit_with_undo";
    show(undefined, { session: login("viewer", 2, "viewer") }); await screen.findByRole("button", { name: "A 第一对话" }); await flush();
    fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); const drawer = screen.getByRole("dialog", { name: "我的记忆" });
    await within(drawer).findByText("私密记忆 undo");
    expect(within(drawer).queryByText("私密记忆 pending")).toBeNull();
    expect(within(drawer).queryByRole("button", { name: /^(确认|编辑正文|修改正文后确认)$/ })).toBeNull();
    expect(within(drawer).queryByRole("region", { name: "会话记忆写入模式" })).toBeNull();
    for (const id of ["undo", "delete"]) {
      const row = within(drawer).getByText(`私密记忆 ${id}`).closest("article")!;
      fireEvent.click(within(row).getByRole("button", { name: "删除" }));
      fireEvent.click(within(drawer).getByRole("button", { name: "确认删除" }));
      await waitFor(() => expect(within(drawer).queryByText(`私密记忆 ${id}`)).toBeNull());
    }
    expect(calls("/api/agent/memories/pending/reject", "POST")).toHaveLength(0);
    expect(calls("/api/agent/memories/undo", "DELETE")).toHaveLength(1); expect(calls("/api/agent/memories/delete", "DELETE")).toHaveLength(1);
    expect(calls("/api/agent/sessions/s1/memory-mode", "PATCH")).toHaveLength(0);
  });
  it("keeps only the uncertain research call locked while unrelated confirmations and turns remain usable", async () => {
    cards = [researchCard(), researchCard({ callId: "other-call", query: "另一个研究问题" })];
    show(); await ready(); await screen.findAllByRole("region", { name: "深度研究确认" });
    intercept = path => path === "/api/agent/tool-calls/call1/confirm" ? Promise.reject(new TypeError("lost")) : undefined;
    fireEvent.click(screen.getAllByRole("button", { name: "开始研究" })[0]); await screen.findByRole("heading", { name: "发送结果待确认" });
    const buttons = screen.getAllByRole("button", { name: "开始研究" }) as HTMLButtonElement[];
    expect(buttons.map(button => button.disabled)).toEqual([true, false]); fireEvent.click(buttons[1]); await screen.findByRole("region", { name: "研究进度" });
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy(); expect(composer().disabled).toBe(false);
    const channel = await send("继续其他问题"); await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
    cards = cards.map(card => card.callId === "call1" ? { ...card, status: "confirmed", jobId: "j-confirmed" } : card);
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await waitFor(() => expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull());
    expect(composer().disabled).toBe(false); expect(confirmations()).toHaveLength(2); expect(turnPosts()).toHaveLength(1);
  });
  it("keeps a turn unknown when authoritative reconciliation fails", async () => {
    intercept = path => path.endsWith("/turns") ? json({ detail: { code: "internal_error" } }, 500) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "unknown write" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("heading", { name: "发送结果待确认" });
    intercept = path => path === "/api/agent/sessions/s1/research-cards" ? json({ detail: { code: "internal_error" } }, 500) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy(); expect(composer().disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull(); expect(turnPosts()).toHaveLength(1);
  });

  it.each([undefined, "controlled-report-revision-7"])("uses only an authoritative report version (%s), with zero JSON reads", async version => {
    show("/research?project=p1&session=s1&job=j1", { renderReportPanel: reportRenderer }); await ready();
    if (version) { act(() => reportSlot!.agent.onSelectSection!({ ...sectionRef, reportVersion: version })); await flush(); }
    searchMention("报告："); fireEvent.click(screen.getAllByRole("option", { name: "@报告：同名报告" })[0]);
    await send("分析此报告"); const reference = JSON.parse(String(turnPosts()[0][1]?.body)).references[0];
    expect(reference.reportVersion).toBe(version); expect(reference.reportVersion).not.toBe(String(jobs[0].number));
    expect(calls(/\/report\.json$/)).toHaveLength(0); expect(vi.mocked(api.report).mock.calls.filter(call => call[2] === "json")).toHaveLength(0);
  });
  it.each(["ask", "derive"])("exits report overview for %s without sending or confirming", async action => {
    show("/research?view=reports&job=j1&tab=outline&section=stable-section", { renderReportPanel: reportRenderer });
    await screen.findByRole("region", { name: "本人报告总览" }); await waitFor(() => expect(reportSlot?.job?.id).toBe("j1"));
    await screen.findByRole("button", { name: "A 第一对话" }); await flush();
    act(() => action === "ask" ? reportSlot!.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "解释这一节的证据" })
      : reportSlot!.agent.onDeriveSubResearch!({ projectId: "p1", sourceReference: sectionRef, queryDraft: "这一节的衍生研究", days: 90 }));
    await ready(); await waitFor(() => expect(document.activeElement).toBe(composer()));
    const query = new URLSearchParams(screen.getByTestId("location").textContent!.split("?")[1]);
    expect(query.has("view")).toBe(false); expect(query.get("project")).toBe("p1"); expect(query.get("job")).toBe("j1");
    expect(query.get("tab")).toBe("outline"); expect(query.get("section")).toBe("stable-section");
    expect(screen.queryByRole("region", { name: "本人报告总览" })).toBeNull(); expect(screen.getByLabelText("对话记录").hidden).toBe(false);
    expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy(); expect(currentWorkspace().getAttribute("data-reader-open")).toBe("true");
    if (action === "ask") expect(composer().value).toBe("解释这一节的证据");
    else {
      expect(screen.getByRole("region", { name: "深度研究确认" }).textContent).toContain("深度研究");
      expect((screen.getByRole("textbox", { name: "研究问题" }) as HTMLTextAreaElement).value).toBe("这一节的衍生研究");
      expect((screen.getByRole("combobox", { name: "目标项目" }) as HTMLSelectElement).value).toBe("p1");
      expect((screen.getByRole("combobox", { name: "研究时间范围" }) as HTMLSelectElement).value).toBe("90");
    }
    expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0); expect(calls(/\/research-drafts$/, "POST")).toHaveLength(0);
  });
  it.each(["report-project", "standalone"])("validates overview project candidates before prefilling (%s)", async context => {
    if (context === "standalone") jobs = [report("j1", "not-my-project")];
    show("/research?view=reports&job=j1", { renderReportPanel: reportRenderer });
    await screen.findByRole("button", { name: "A 第一对话" }); await waitFor(() => expect(reportSlot?.job?.id).toBe("j1")); await flush();
    act(() => reportSlot!.agent.onDeriveSubResearch!({ projectId: "not-my-project", sourceReference: { ...sectionRef, studyId: "not-my-project" }, queryDraft: "需要验证项目的研究" }));
    await ready(); await waitFor(() => expect(document.activeElement).toBe(composer()));
    const query = new URLSearchParams(screen.getByTestId("location").textContent!.split("?")[1]);
    expect(query.has("view")).toBe(context === "standalone"); expect(calls("/api/agent/sessions", "POST")).toHaveLength(0); expect(query.get("project")).toBe(context === "standalone" ? null : "p1"); expect(query.get("job")).toBe("j1");
    expect((screen.getByRole("combobox", { name: "目标项目" }) as HTMLSelectElement).value).toBe(context === "standalone" ? "" : "p1");
    if (context === "standalone") expect(screen.getByText("请选择报告归属的目标项目。")).toBeTruthy();
    expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
  });
});

describe("R2 independent concurrency and reconciliation regressions", () => {
  async function uncertainTurn() {
    intercept = path => path.endsWith("/turns") ? json({ detail: { code: "internal_error" } }, 500) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "保留我的未确认草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await screen.findByRole("heading", { name: "发送结果待确认" });
  }
  function confirmButton(query: string) {
    const region = screen.getAllByRole("region", { name: "深度研究确认" }).find(card =>
      (within(card).getByRole("textbox", { name: "研究问题" }) as HTMLTextAreaElement).value === query)!;
    return within(region).getByRole("button", { name: "开始研究" }) as HTMLButtonElement;
  }
  it.each(["completed", "running", "prepared", "reserved", "unavailable"] as const)("inspects newly observed turns without using message count: %s", async status => {
    await uncertainTurn();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    details.s1.messages.push({ messageId: "other-tab", turnId: "other-turn", sessionId: "s1", role: "user", body: "另一个标签页的消息", sourceRefs: [], createdAt: stamp });
    turns["other-turn"] = recoveryTurn({ turnId: "other-turn", sessionId: "s1", state: status === "unavailable" ? "completed" : status === "reserved" ? "prepared" : status });
    if (status === "unavailable") intercept = path => path === "/api/agent/turns/other-turn" ? json({ detail: { code: "internal_error" } }, 503) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy(); expect(composer().disabled).toBe(true);
    expect(composer().value).toBe("保留我的未确认草稿"); expect(calls("/api/agent/turns/other-turn")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    if (status === "prepared" || status === "reserved") {
      expect(calls(/\/events$/)).toHaveLength(0);
      expect(screen.getAllByRole("button", { name: "停止生成" }).length).toBeGreaterThan(0);
    }
    if (status === "running") { expect(channels.at(-1)?.turnId).toBe("other-turn"); expect(screen.getAllByRole("button", { name: "停止生成" }).length).toBeGreaterThan(0); }
    expect(turnPosts()).toHaveLength(1);
  });
  it.each(["turn", "research"])("publishes recovery UI for an unexpected transport AbortError on %s", async kind => {
    cards = kind === "research" ? [researchCard()] : [];
    show(); await ready();
    intercept = path => path.endsWith(kind === "turn" ? "/turns" : "/confirm") ? Promise.reject(new DOMException("transport aborted", "AbortError")) : undefined;
    if (kind === "turn") { fireEvent.change(composer(), { target: { value: "中断的请求" } }); fireEvent.click(screen.getByRole("button", { name: "发送" })); }
    else { await screen.findByRole("region", { name: "深度研究确认" }); fireEvent.click(confirmButton(cards[0].query)); }
    await screen.findByRole("heading", { name: "发送结果待确认" }); expect(screen.getByRole("button", { name: "刷新状态" })).toBeTruthy();

    expect(kind === "turn" ? composer().disabled : confirmButton(cards[0].query).disabled).toBe(true);
  });
  it("bounds candidate reads and never unlocks from inspection alone", async () => {
    details.s1.messages = [];
    await uncertainTurn();
    details.s1.messages = Array.from({ length: 8 }, (_, index) => {
      const turnId = `candidate-${index}`; turns[turnId] = recoveryTurn({ turnId, sessionId: "s1", state: "completed" });
      return { messageId: `message-${index}`, turnId, sessionId: "s1", role: "user", body: index === 7 ? "保留我的未确认草稿" : "另一个消息", sourceRefs: [], createdAt: stamp };
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(calls(/\/turns\/candidate-/)).toHaveLength(5); expect(composer().disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(calls(/\/turns\/candidate-/)).toHaveLength(8);
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull(); expect(composer().disabled).toBe(true);
  });
  it("keeps the original request locked after a newly observed running turn finishes", async () => {
    await uncertainTurn();
    details.s1.messages.push({ messageId: "recovered", turnId: "running", sessionId: "s1", role: "user", body: "保留我的未确认草稿", sourceRefs: [], createdAt: stamp });
    turns.running = recoveryTurn({ turnId: "running", sessionId: "s1", state: "running" });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    const channel = channels.at(-1)!; expect(channel.turnId).toBe("running");
    turns.running = { ...turns.running, state: "completed" }; await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    expect(composer().disabled).toBe(true); expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    expect(composer().disabled).toBe(true); expect(composer().value).toBe("保留我的未确认草稿"); expect(turnPosts()).toHaveLength(1);
  });
  it.each([422, 500])("preserves card A's uncertain lock when card B fails with %s, including navigation", async status => {
    cards = [researchCard({ query: "问题甲" }), researchCard({ callId: "call2", query: "问题乙" })];
    show(); await ready(); await screen.findAllByRole("region", { name: "深度研究确认" });
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: path.includes("call2") && status === 422 ? "invalid_request" : "internal_error" } }, path.includes("call2") ? status : 500) : undefined;
    fireEvent.click(confirmButton("问题甲")); await screen.findByRole("heading", { name: "发送结果待确认" });
    fireEvent.click(confirmButton("问题乙")); await flush();
    expect(screen.getAllByRole("heading", { name: "发送结果待确认" })).toHaveLength(status === 500 ? 2 : 1);
    expect(confirmButton("问题甲").disabled).toBe(true); expect(confirmButton("问题乙").disabled).toBe(status === 500);
    if (status === 422) expect(screen.getByRole("heading", { name: "未提交，可重试" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready(); await screen.findAllByRole("region", { name: "深度研究确认" });
    expect(screen.getAllByRole("heading", { name: "发送结果待确认" })).toHaveLength(status === 500 ? 2 : 1);
    expect(confirmButton("问题甲").disabled).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "刷新状态" })[0]); await flush();
    expect(confirmButton("问题甲").disabled).toBe(false); expect(confirmButton("问题乙").disabled).toBe(status === 500);
    expect(screen.queryAllByRole("heading", { name: "发送结果待确认" })).toHaveLength(status === 500 ? 1 : 0);
    expect(confirmations()).toHaveLength(2);
  });
  it("recognizes authoritative rollback with historical confirmStartedAt and allows explicit confirmation of the same call", async () => {
    cards = [researchCard()]; show(); await ready(); await screen.findByRole("region", { name: "深度研究确认" });
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: "internal_error" } }, 500) : undefined;
    fireEvent.click(confirmButton(cards[0].query)); await screen.findByRole("heading", { name: "发送结果待确认" });
    cards = [researchCard({ confirmStartedAt: 1700000000, lastErrorCode: "active_job_limit" })]; intercept = undefined;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull(); expect(confirmButton(cards[0].query).disabled).toBe(false);
    expect(screen.getByText("上次请求未能执行，请核对后重试。")).toBeTruthy();
    fireEvent.click(confirmButton(cards[0].query)); await screen.findByRole("region", { name: "研究进度" });
    expect(confirmations()).toHaveLength(2);
    for (const [, init] of confirmations()) expect(JSON.parse(String(init?.body)).confirmationHash).toBe("confirmation-hash");
    expect(calls("/api/agent/tool-calls/call1/confirm", "POST")).toHaveLength(2);
  });
  it.each([404, 410, 500])("requires manual dismissal only after authoritative missing-card status %s", async status => {
    cards = [researchCard()]; show(); await ready(); await screen.findByRole("region", { name: "深度研究确认" });
    intercept = path => path.endsWith("/confirm") ? json({ detail: { code: "internal_error" } }, 500) : undefined;
    fireEvent.click(confirmButton(cards[0].query)); await screen.findByRole("heading", { name: "发送结果待确认" });
    cards = []; intercept = path => path === "/api/agent/tool-calls/call1" ? json({ detail: { code: status === 404 ? "not_found" : status === 410 ? "content_gone" : "internal_error" } }, status) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
    if (status !== 500) {

      fireEvent.click(screen.getByRole("button", { name: "我已核对并关闭提示" }));
      expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull();
    } else expect(screen.queryByRole("button", { name: "我已核对并关闭提示" })).toBeNull();
    expect(confirmations()).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
  });
  it.each(["ask", "derive"])("prefills standalone overview synchronously with zero writes and keeps subsequent report navigation (%s)", async kind => {
    jobs = [report("j1", "unassigned"), report("j2", "unassigned")];
    show("/research?view=reports&job=j1&tab=outline&section=stable-section", { renderReportPanel: reportRenderer });
    await screen.findByRole("region", { name: "本人报告总览" }); await screen.findByRole("button", { name: "A 第一对话" });
    await waitFor(() => expect(reportSlot?.job?.id).toBe("j1")); await flush();
    const reference = { ...sectionRef, studyId: "unassigned" };
    act(() => kind === "ask" ? reportSlot!.agent.onAskAgentAboutSection!({ reference, promptDraft: "独立报告的问题" })
      : reportSlot!.agent.onDeriveSubResearch!({ projectId: "unassigned", sourceReference: reference, queryDraft: "独立报告的新研究" }));
    expect(screen.queryByRole("region", { name: "本人报告总览" })).toBeNull(); expect(screen.getByLabelText("对话记录").hidden).toBe(false);
    expect(document.querySelector(`[data-ref-id="${reference.id}"]`)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    if (kind === "ask") expect(composer().value).toBe("独立报告的问题");
    else { expect(screen.getByText("请选择报告归属的目标项目。")).toBeTruthy(); expect((screen.getByRole("combobox", { name: "目标项目" }) as HTMLSelectElement).value).toBe(""); }
    act(() => reportSlot!.onSelect!("j2")); await waitFor(() => expect(reportSlot?.job?.id).toBe("j2")); await flush();
    expect(screen.getByTestId("location").textContent).toContain("job=j2"); expect(screen.getByLabelText("对话记录").hidden).toBe(false);
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
    if (kind === "ask") {
      fireEvent.click(screen.getByRole("button", { name: "发送" })); await waitFor(() => expect(turnPosts()).toHaveLength(1)); await flush();
      expect(calls("/api/agent/sessions", "POST")).toHaveLength(1);
      const query = new URLSearchParams(screen.getByTestId("location").textContent!.split("?")[1]);
      expect(query.get("job")).toBe("j2"); expect(query.get("session")).toBe("new1"); expect(query.has("view")).toBe(false);
    } else {
      expect(screen.getByTestId("location").textContent).toContain("job=j2");
    }
  });

});

describe("R3 reservation, supersede and cross-turn privacy regressions", () => {
  async function uncertainRequest(withReference = false, withSkill = false) {
    const create = vi.spyOn(WorkbenchAgentApi.prototype, "createTurn");
    intercept = path => path.endsWith("/turns") ? json({ detail: { code: "internal_error" } }, 500) : undefined;
    show(undefined, { renderReportPanel: reportRenderer }); await ready();
    if (withReference) {
      openReportPane();
      await waitFor(() => expect(reportSlot).toBeDefined());
      act(() => reportSlot!.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "原始请求" }));
    } else fireEvent.change(composer(), { target: { value: "原始请求" } });
    if (withSkill) {
      searchMention("检索笔记"); fireEvent.click(screen.getByRole("option", { name: "@检索笔记" }));
    }
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await screen.findByRole("heading", { name: "发送结果待确认" });
    return create;
  }
  function persisted(turnId: string, body = "原始请求", references: StructuredReferenceChip[] = []) {
    return { messageId: `${turnId}:user`, turnId, sessionId: "s1", role: "user" as const, body, references, sourceRefs: [], createdAt: stamp };
  }
  it.each(["invisible", "unrelated"])("retains the exact payload and key after %s reservation inspection and recovers explicitly", async kind => {
    const create = await uncertainRequest(true, true), original = create.mock.calls[0];
    expect(original[1].references).toEqual([sectionRef]);
    expect(original[1].tool).toBe("note_lookup");
    if (kind === "unrelated") {
      details.s1.messages.push(persisted("tab2", "另一个标签页的消息"));
      turns.tab2 = recoveryTurn({ turnId: "tab2", sessionId: "s1", state: "completed" });
    }
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    expect(composer().disabled).toBe(true); expect(create).toHaveBeenCalledTimes(1);
    intercept = undefined;
    const retry = screen.getByRole("button", { name: "核实原请求" });
    fireEvent.click(retry); fireEvent.click(retry);
    await waitFor(() => expect(channels).toHaveLength(1)); await flush();
    expect(create).toHaveBeenCalledTimes(2); expect(create.mock.calls[1][1]).toBe(original[1]);
    expect(create.mock.calls[1][2]?.idempotencyKey).toBe(original[2]?.idempotencyKey);
    expect(receiptPosts()[0][1]?.body).toBe(turnPosts()[0][1]?.body);
    expect(new Headers(receiptPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key"));
    expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull(); expect(composer().value).toBe("");
    expect(channels[0].turnId).toBe("t1"); expect(screen.getAllByRole("button", { name: "停止生成" }).length).toBeGreaterThan(0);
  });
  it("retains the original key and input when another tab completes an identical request", async () => {
    const uuid = vi.spyOn(crypto, "randomUUID"), create = await uncertainRequest(true), original = create.mock.calls[0];
    const originalKey = original[2]?.idempotencyKey, uuidCalls = uuid.mock.calls.length;
    expect(originalKey).toBeTruthy(); expect(original[1].references).toEqual([sectionRef]);
    details.s1.messages.push(persisted("identical-tab2", original[1].message, original[1].references));
    turns["identical-tab2"] = recoveryTurn({ turnId: "identical-tab2", sessionId: "s1", state: "completed" });
    const usageReads = calls("/api/agent/usage").length, detailReads = calls("/api/agent/sessions/s1").length,
      cardReads = calls("/api/agent/sessions/s1/research-cards").length;
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(calls("/api/agent/turns/identical-tab2")).toHaveLength(1);
    expect(calls("/api/agent/usage").length).toBeGreaterThan(usageReads);
    expect(calls("/api/agent/sessions/s1").length).toBeGreaterThan(detailReads);
    expect(calls("/api/agent/sessions/s1/research-cards").length).toBeGreaterThan(cardReads);
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    expect(composer().disabled).toBe(true); expect(create).toHaveBeenCalledTimes(1);
    intercept = undefined; fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
    await waitFor(() => expect(channels).toHaveLength(1)); await flush();
    expect(create).toHaveBeenCalledTimes(2); expect(create.mock.calls[1][1]).toBe(original[1]);
    expect(create.mock.calls[1][2]?.idempotencyKey).toBe(originalKey);
    expect(receiptPosts()[0][1]?.body).toBe(turnPosts()[0][1]?.body);
    expect(new Headers(receiptPosts()[0][1]?.headers).get("Idempotency-Key")).toBe(originalKey);
    expect(uuid).toHaveBeenCalledTimes(uuidCalls);
    expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull();
    expect(screen.queryByRole("button", { name: "核实原请求" })).toBeNull();
    await emit(channels[0], "turn.completed", { status: "completed", settlementState: "settled" });
    expect(composer().disabled).toBe(false);
  });
  it.each([
    { status: 409, code: "idempotency_conflict" }, { status: 409, code: "stream_conflict" },
    { status: 409, code: "state_conflict" }, { status: 422, code: "idempotency_conflict" },
    { status: 422, code: "stream_conflict" }, { status: 422, code: "stream_resume_unavailable" },
    { status: 425, code: "not_ready" }, { status: 429, code: "rate_limited" },
  ])("keeps conflicted and non-terminal replays locked until a 201 recovery: $status $code", async ({ status, code }) => {
    const uuid = vi.spyOn(crypto, "randomUUID"), create = await uncertainRequest(true, true), original = create.mock.calls[0];
    const originalKey = original[2]?.idempotencyKey, originalPost = turnPosts()[0][1], uuidCalls = uuid.mock.calls.length;
    expect(originalKey).toBeTruthy(); expect(original[1].references).toEqual([sectionRef]); expect(original[1].tool).toBe("note_lookup");
    expect(new Headers(originalPost?.headers).get("Idempotency-Key")).toBe(originalKey);
    expect(composer().disabled).toBe(true);
    intercept = path => path.endsWith("/turn-receipt") ? json({ detail: { code } }, status) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" })); await flush();
    expect(create).toHaveBeenCalledTimes(2); expect(receiptPosts()).toHaveLength(1); expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
    expect(screen.getByRole("alert").getAttribute("data-category")).toBe("status_unknown");
    expect(composer().disabled).toBe(true); expect(composer().value).toBe("原始请求");
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "核实原请求" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "重新发送" })).toBeNull();
    expect(screen.queryByRole("button", { name: "明确重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(composer().disabled).toBe(true); expect(create).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
    const turn: AgentTurn = recoveryTurn({ turnId: "t1", sessionId: "s1", state: "running", eventsUrl: "/api/agent/turns/t1/events" });
    turns.t1 = turn;
    intercept = path => path.endsWith("/turn-receipt") ? json(turn, 201) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
    await waitFor(() => expect(channels).toHaveLength(1)); await flush();
    expect(create).toHaveBeenCalledTimes(3); expect(receiptPosts()).toHaveLength(2); expect(turnPosts()).toHaveLength(1);
    for (const call of create.mock.calls) { expect(call[1]).toBe(original[1]); expect(call[2]?.idempotencyKey).toBe(originalKey); }
    for (const [, init] of [...turnPosts(), ...receiptPosts()]) {
      expect(init?.body).toBe(originalPost?.body); expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(originalKey);
    }
    expect(uuid).toHaveBeenCalledTimes(uuidCalls);
    expect(screen.queryByRole("heading", { name: "发送结果待确认" })).toBeNull();
    expect(screen.queryByRole("button", { name: "核实原请求" })).toBeNull();
    expect(composer().value).toBe(""); expect(channels[0].turnId).toBe("t1");
    expect(calls("/api/agent/turns/t1/events")).toHaveLength(1);
    await emit(channels[0], "message.delta", { messageId: "recovered-message", text: "原请求已恢复执行" });
    expect(screen.getByText("原请求已恢复执行")).toBeTruthy();
    await emit(channels[0], "turn.completed", { status: "completed", settlementState: "settled" });
    expect(composer().disabled).toBe(false); expect(receiptPosts()).toHaveLength(2); expect(turnPosts()).toHaveLength(1);
  });
  it.each(["server", "network", "abort"])("keeps the original key after another uncertain retry: %s", async kind => {
    const create = await uncertainRequest(), original = create.mock.calls[0];
    intercept = path => path.endsWith("/turn-receipt") ? kind === "server" ? json({ detail: { code: "internal_error" } }, 500)
      : Promise.reject(kind === "abort" ? new DOMException("transport aborted", "AbortError") : new TypeError("network lost")) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" })); await flush();
    expect(create).toHaveBeenCalledTimes(2); expect(composer().disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    intercept = undefined; fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
    await waitFor(() => expect(channels).toHaveLength(1));
    expect(create).toHaveBeenCalledTimes(3);
    for (const call of create.mock.calls) { expect(call[1]).toBe(original[1]); expect(call[2]?.idempotencyKey).toBe(original[2]?.idempotencyKey); }
  });
  it.each([400, 404, 422, 429])("keeps the uncertain operation after a receipt lookup error %s", async status => {
    const create = await uncertainRequest();
    intercept = path => path.endsWith("/turn-receipt") ? json({ detail: { code: status === 429 ? "quota_exceeded" : "invalid_request" } }, status) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "核实原请求" })); await flush();
    expect(screen.getByRole("heading", { name: "发送结果待确认" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "核实原请求" })).toBeTruthy();
    expect(composer().disabled).toBe(true); expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][1]).toBe(create.mock.calls[0][1]);
    expect(create.mock.calls[1][2]?.idempotencyKey).toBe(create.mock.calls[0][2]?.idempotencyKey);
    expect(screen.getByRole("alert").getAttribute("data-category")).toBe("status_unknown");
    expect(composer().value).toBe("原始请求"); expect(channels).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(create).toHaveBeenCalledTimes(2); expect(turnPosts()).toHaveLength(1);
    expect(receiptPosts()).toHaveLength(1);
  });
  it.each(["completed", "failed", "cancelled"] as const)("keeps an uncertain request locked after a terminal turn with matching content: %s", async state => {
    await uncertainRequest(); details.s1.messages.push(persisted("matched"));
    turns.matched = recoveryTurn({ turnId: "matched", sessionId: "s1", state });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(composer().disabled).toBe(true);
    expect(within(screen.getByLabelText("对话记录")).getByText("原始请求")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    expect(composer().disabled).toBe(true); expect(composer().value).toBe("原始请求"); expect(turnPosts()).toHaveLength(1);
  });
  it("does not treat a terminal message with different references as the original request", async () => {
    await uncertainRequest(true); details.s1.messages.push(persisted("wrong-reference"));
    turns["wrong-reference"] = recoveryTurn({ turnId: "wrong-reference", sessionId: "s1", state: "completed" });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull(); expect(composer().disabled).toBe(true);
  });
  it.each([undefined, "compare_reports", "note_lookup"])("never unlocks based on message tool metadata: %s", async tool => {
    await uncertainRequest(false, true);
    const message = { ...persisted("with-tool"), tool };
    // Exercise detail receipts with omitted, different, and matching tool metadata.
    vi.spyOn(WorkbenchAgentApi.prototype, "getSession").mockResolvedValue({ ...details.s1, messages: [message] });
    turns["with-tool"] = recoveryTurn({ turnId: "with-tool", sessionId: "s1", state: "completed" });
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.queryByRole("button", { name: /解除锁定/ })).toBeNull();
    expect(composer().disabled).toBe(true); expect(turnPosts()).toHaveLength(1);
  });
  it.each(["confirmed", "confirming", "rejected", "pending_confirmation", "unavailable"] as const)("reconciles a supersede 409 against authoritative state: %s", async status => {
    const old = researchCard({ callId: "old-call" }); cards = [old]; show(); await ready();
    await screen.findByRole("region", { name: "深度研究确认" });
    const authoritative = { ...old, status: status === "unavailable" ? "pending_confirmation" as const : status,
      ...(["confirmed", "confirming"].includes(status) ? { jobId: "j-tab2", progressPhase: "searching" } : {}) };
    intercept = path => path === "/api/agent/tool-calls/old-call/reject" ? json({ detail: { code: status === "confirmed" ? "already_confirmed" : "state_conflict" } }, 409)
      : path === "/api/agent/tool-calls/old-call" ? status === "unavailable" ? json({ detail: { code: "internal_error" } }, 500) : json(authoritative) : undefined;
    fireEvent.change(screen.getByRole("textbox", { name: "研究问题" }), { target: { value: "替代草案的新问题" } });
    fireEvent.click(screen.getByRole("button", { name: "开始研究" })); await flush();
    expect(calls("/api/agent/tool-calls/old-call")).toHaveLength(1); expect(confirmations()).toHaveLength(status === "rejected" ? 1 : 0);
    if (status === "confirmed" || status === "confirming") {
      const progress = screen.getByRole("region", { name: "研究进度" });
      expect(within(progress).getByRole("heading", { name: old.query })).toBeTruthy();
      const current = within(progress).getByRole("listitem", { current: "step" });
      expect(current.textContent).toBe(within(progress).getByRole("status").textContent);
      expect(calls("/api/agent/tool-calls/old-call/confirm")).toHaveLength(0);
      expect(screen.getByRole("alert").textContent).toContain("old-call");
      expect(screen.queryByRole("button", { name: "重新核对研究请求" })).toBeNull();
      // Refresh the retained old card to completion; its report link must use the original job.
      intercept = path => path === "/api/agent/tool-calls/old-call" ? json({ ...authoritative, status: "confirmed", progressPhase: "ready", reportReady: true }) : undefined;
      fireEvent.click(within(progress).getByRole("button", { name: "刷新研究状态" }));
      fireEvent.click(await screen.findByRole("button", { name: "打开报告" }));
      expect(screen.getByTestId("location").textContent).toContain("job=j-tab2");
    } else if (status === "rejected") {
      expect(screen.getByRole("region", { name: "研究进度" })).toBeTruthy(); expect(screen.queryByRole("button", { name: "重新核对研究请求" })).toBeNull();
      expect(screen.queryByRole("region", { name: "深度研究确认" })).toBeNull();
    } else {
      expect(screen.getByRole("button", { name: "重新核对研究请求" })).toBeTruthy();
      expect(screen.getAllByRole("region", { name: "深度研究确认" })).toHaveLength(2);
    }
  });

});

describe("independent card and memory response ordering", () => {
  it("keeps two concurrent research card reads instead of discarding a different call's response", async () => {
    show(); const channel = await send(); const first = deferred<Response>(), second = deferred<Response>();
    intercept = path => path === "/api/agent/tool-calls/call1" ? first.promise : path === "/api/agent/tool-calls/call2" ? second.promise : undefined;
    await emit(channel, "tool.called", { callId: "call1", tool: "research_query", status: "pending_confirmation" });
    await emit(channel, "tool.called", { callId: "call2", tool: "research_query", status: "pending_confirmation" });
    await act(async () => second.resolve(json(researchCard({ callId: "call2" }))));
    await act(async () => first.resolve(json(researchCard())));
    expect(screen.getAllByRole("region", { name: "深度研究确认" })).toHaveLength(2); expect(confirmations()).toHaveLength(0);
  });

});

describe("silent memory stream compatibility", () => {
  it.each(["created", "confirmed", "updated", "retracted"])("keeps a closed drawer quiet after %s", async operation => {
    const renderer = vi.fn(); show(undefined, { renderMemoryProposal: renderer }); const channel = await send();
    await emit(channel, "memory.proposed", { proposalId: "legacy", body: "PRIVATE PROPOSAL" });
    await emit(channel, "memory.updated", { memoryId: "silent", version: 1, operation });
    expect(renderer).not.toHaveBeenCalled(); expect(screen.queryByRole("article", { name: "长期记忆提议" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "我的记忆" })).toBeNull(); expect(document.body.textContent).not.toContain("PRIVATE PROPOSAL");
    expect(calls(/\/api\/agent\/memories/)).toHaveLength(0);
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" }); await screen.findByText("执行已结束");
  });
  it("refreshes an open drawer from a content-free update without extra writes", async () => {
    memories = [{ ...memory("saved", "preference"), state: "committed", status: "confirmed" }];
    show(); const channel = await send(); fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); await screen.findByText("私密记忆 saved");
    const reads = calls("/api/agent/memories", "GET").length;
    memories = [{ ...memories[0], version: 8, body: "新版偏好" }]; await emit(channel, "memory.updated", { memoryId: "saved", version: 8, operation: "updated" });
    await screen.findByText("新版偏好"); expect(calls("/api/agent/memories", "GET").length).toBeGreaterThan(reads); expect(screen.queryByText("私密记忆 saved")).toBeNull();
    expect(calls(/\/api\/agent\/memories/, "POST")).toHaveLength(0); expect(screen.queryByRole("button", { name: "确认" })).toBeNull();
  });
  it("fences a retained drawer client after changing conversations", async () => {
    let panel!: WorkbenchMemoryPanelProps;
    show(undefined, { renderMemoryPanel: props => { panel = props; return <p>我的记忆</p>; } }); await ready();
    fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); const stale = panel;
    act(() => stale.onClose()); fireEvent.click(screen.getByRole("button", { name: "B 对话" })); await ready();
    for (const read of [() => stale.memoryApi.listMemories(), () => stale.memoryApi.editMemory("m1", { body: "unsafe", version: 1 }), () => stale.memoryApi.deleteMemory("m1")]) await expect(read()).rejects.toMatchObject({ name: "AbortError" });
    expect(calls(/\/api\/agent\/memories/)).toHaveLength(0);
  });
});

describe("memory drawer background isolation regression", () => {
  it("opens reauthorized evidence in its source project and closes the memory drawer", async () => {
    jobs.push(report("j3", "p2"));
    memories = [{ ...memory("source-memory", "conclusion"), state: "committed", status: "confirmed", evidenceStatus: "source_supported",
      evidenceSources: [{ reportId: "j3", reportVersion: "1", studyId: "p2", nodeId: "kb:abc123", readableUntil: future }] }];
    intercept = path => path === "/api/agent/memories/source-memory" ? json(memories[0]) : undefined;
    show(undefined, { renderReportPanel: reportRenderer });
    await ready(); fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); await flush();
    fireEvent.click(screen.getByText("来源详情"));
    fireEvent.click(screen.getByRole("button", { name: "查看来源报告" }));
    await flush();
    expect(calls("/api/agent/memories/source-memory", "GET")).toHaveLength(1);
    expect(screen.queryByRole("dialog", { name: "我的记忆" })).toBeNull();
    expect(screen.getByTestId("location").textContent).toContain("project=p2&job=j3&tab=outline&section=kb%3Aabc123");
  });
  it.each([
    { response: "ready", close: "escape" },
    { response: "not_enabled", close: "button" },
    { response: "failed", close: "backdrop" },
  ])
    ("releases the background after $response / $close, including repeated opens", async ({ response, close }) => {
      if (response !== "ready") intercept = path => new URL(path, "https://fixture.test").pathname === "/api/agent/memories"
        ? json({ detail: { code: response === "not_enabled" ? "memory_not_enabled" : "internal_error" } }, response === "not_enabled" ? 503 : 500) : undefined;
      show("/research", {}, true); await ready();
      const root = currentWorkspace(), input = composer();
      const sidebar = root.querySelector(".wb-agent-sidebar") as HTMLElement;
      const split = root.querySelector(".wb-agent-split") as HTMLElement;
      const backdrop = root.querySelector(".wb-agent-memory-backdrop") as HTMLButtonElement;
      fireEvent.change(input, { target: { value: "尚未发送的研究草稿" } });
      for (let cycle = 0; cycle < 2; cycle++) {
        input.focus(); fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); await flush();
        const dialog = screen.getByRole("dialog", { name: "我的记忆" });
        expect(root.getAttribute("data-memory-open")).toBe("true");
        expect(sidebar.hasAttribute("inert")).toBe(true); expect(split.hasAttribute("inert")).toBe(true);
        if (response !== "ready") expect(within(dialog).getByRole("alert").textContent).toMatch(/\S/);
        expect(within(dialog).queryByText("助手暂未提供自动记忆，后续版本开放。")).toBeNull();
        if (close === "button") fireEvent.click(within(dialog).getByRole("button", { name: "关闭我的记忆" }));
        else if (close === "backdrop") {
          // fireEvent does not implement native inert hit testing: check the entire ancestry first.
          expect(backdrop.closest("[inert], [aria-hidden=\"true\"]")).toBeNull();
          fireEvent.click(backdrop);
        } else fireEvent.keyDown(dialog, { key: "Escape" });
        await flush();
        expect(root.getAttribute("data-memory-open")).toBe("false");
        expect(screen.queryByRole("dialog", { name: "我的记忆" })).toBeNull();
        expect(sidebar.hasAttribute("inert")).toBe(false); expect(split.hasAttribute("inert")).toBe(false);
        expect(sidebar.getAttribute("aria-hidden")).toBeNull(); expect(split.getAttribute("aria-hidden")).toBeNull();
        expect(document.activeElement).toBe(input); expect(input.value).toBe("尚未发送的研究草稿");
      }
      expect(turnPosts()).toHaveLength(0);
    });

  it.each([[390, 390], [1440, 390], [390, 1440], [1440, 1100]])
    ("keeps viewport-owned locks after resizing %i -> %i while memory is open", async (start, end) => {
      vi.stubGlobal("innerWidth", start);
      show("/research"); await ready();
      const root = currentWorkspace(), input = composer();
      const sidebar = root.querySelector(".wb-agent-sidebar") as HTMLElement;
      const split = root.querySelector(".wb-agent-split") as HTMLElement;
      const main = root.querySelector(".wb-agent-main") as HTMLElement;
      fireEvent.change(input, { target: { value: "缩放前的草稿" } });
      for (let cycle = 0; cycle < 2; cycle++) {
        if (sidebar.hasAttribute("inert")) fireEvent.click(within(root.querySelector(".wb-agent-heading") as HTMLElement)
          .getByRole("button", { name: "打开项目与对话", hidden: true }));
        fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); await flush();
        act(() => { vi.stubGlobal("innerWidth", end); window.dispatchEvent(new Event("resize")); }); await flush();
        expect(sidebar.hasAttribute("inert")).toBe(true); expect(split.hasAttribute("inert")).toBe(true);
        fireEvent.keyDown(screen.getByRole("dialog", { name: "我的记忆" }), { key: "Escape" }); await flush();
        const readerDrawer = root.getAttribute("data-reader-open") === "true" && end < 1280;
        expect(sidebar.hasAttribute("inert")).toBe(end < 1024 || readerDrawer);
        expect(split.hasAttribute("inert")).toBe(false); expect(main.hasAttribute("inert")).toBe(readerDrawer);
        expect(input.value).toBe("缩放前的草稿");
        if (readerDrawer) {
          fireEvent.click(screen.getByRole("button", { name: "关闭报告栏" })); await flush();
          expect(main.hasAttribute("inert")).toBe(false); expect(sidebar.hasAttribute("inert")).toBe(end < 1024);
        }
        fireEvent.click(within(root.querySelector(".wb-agent-heading") as HTMLElement)
          .getByRole("button", { name: "打开项目与对话", hidden: true }));
        expect(split.hasAttribute("inert")).toBe(true);
        fireEvent.keyDown(screen.getByRole("dialog", { name: "项目与对话" }), { key: "Escape" }); await flush();
        expect(split.hasAttribute("inert")).toBe(false);
      }
      expect(turnPosts()).toHaveLength(0);
    });
});

describe("memory drawer focus return", () => {
  it.each([1440, 390])("returns focus to an available control at width %i", async width => {
    vi.stubGlobal("innerWidth", width); show("/research"); await ready();
    const root = currentWorkspace(), input = composer();
    if (width < 1024) fireEvent.click(within(root.querySelector(".wb-agent-heading") as HTMLElement)
      .getByRole("button", { name: "打开项目与对话" }));
    const opener = screen.getByRole("button", { name: "我的记忆" }); opener.focus(); fireEvent.click(opener); await flush();
    const dialog = await screen.findByRole("dialog", { name: "我的记忆" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭我的记忆" })); await flush();
    expect(document.activeElement).toBe(width < 1024 ? input : opener);
    expect(document.activeElement?.closest("[inert], [hidden]")).toBeNull();
  });
});

it("restores focus to a visible reader control when memory closes after a desktop resize", async () => {
  show("/research"); await ready();
  const root = currentWorkspace(), reader = root.querySelector("#wb-agent-reader") as HTMLElement;
  // At 1100px the reader is a drawer, while its mobile tab strip is CSS-hidden.
  for (const button of reader.querySelectorAll(".wb-agent-mobile-tabs button"))
    Object.defineProperty(button, "checkVisibility", { configurable: true, value: () => false });
  fireEvent.click(screen.getByRole("button", { name: "我的记忆" })); await flush();
  act(() => { vi.stubGlobal("innerWidth", 1100); window.dispatchEvent(new Event("resize")); }); await flush();
  fireEvent.keyDown(screen.getByRole("dialog", { name: "我的记忆" }), { key: "Escape" }); await flush();
  expect(reader.contains(document.activeElement)).toBe(true);
  expect(document.activeElement?.closest(".wb-agent-mobile-tabs, [inert], [hidden]")).toBeNull();
  expect(within(reader).getByRole("tab", { name: "当前成果" })).toBe(document.activeElement);
});

describe("Issue 190 immutable selected skill badges", () => {
  const userRow = (id: string) => document.querySelector(`[data-message-id="${id}:user"]`) as HTMLElement;
  function chooseSkill(label: string) {
    searchMention(label);
    fireEvent.click(screen.getByRole("option", { name: `@${label}` }));
  }
  function seedSkill(state: AgentTurn["state"], requestedSkill: AgentTurn["requestedSkill"] = "note_lookup", orphan = false) {
    const turn = recoveryTurn({ turnId: "skill-history", requestedSkill, state, settlementState: state === "running" || state === "prepared" ? "pending" : "settled" });
    turns[turn.turnId] = turn;
    details.s1 = { ...details.s1, turns: [turn], messages: orphan ? [] : [{ messageId: turn.userMessageId!, turnId: turn.turnId,
      sessionId: "s1", role: "user", body: "持久技能问题", sourceRefs: [], createdAt: stamp }] };
    return turn;
  }

  it.each([["note_lookup", AGENT_SKILL_LABELS.note_lookup]] as const)("renders the Chinese label for registered %s and hides it on assistant messages", (skill, label) => {
    const message = { messageId: "m", turnId: "t", sessionId: "s1", role: "user" as const, body: "问题", sourceRefs: [], createdAt: stamp, requestedSkill: skill as AgentTurn["requestedSkill"] };
    const view = render(<WorkbenchAgentMessage message={message} />);
    expect(screen.getByLabelText(`技能：${label}`).textContent).toBe(`@${label}`);
    view.rerender(<WorkbenchAgentMessage message={{ ...message, role: "assistant" }} />);
    expect(screen.queryByLabelText(`技能：${label}`)).toBeNull();
    view.rerender(<WorkbenchAgentMessage message={{ ...message, sourceRedacted: true }} />);
    expect(screen.queryByLabelText(`技能：${label}`)).toBeNull();
  });
  it.each(["拆解报告"])("shows %s immediately and keeps it when the composer switches and the turn fails", async label => {
    show(); await ready(); chooseSkill(label); const channel = await send("发送技能问题");
    expect(within(userRow("t1")).getByLabelText(`技能：${label}`)).toBeTruthy();
    chooseSkill(label === "检索笔记" ? "拆解报告" : "检索笔记");
    expect(within(userRow("t1")).getByLabelText(`技能：${label}`)).toBeTruthy();
    await emit(channel, "turn.completed", { status: "failed", settlementState: "settled" });
    await screen.findByRole("heading", { name: "失败" });
    expect(within(userRow("t1")).getByLabelText(`技能：${label}`)).toBeTruthy();
  });
  it("shows no badge for a plain send even when retrieval runs and the next draft selects a skill", async () => {
    show(); const channel = await send("普通问题"); chooseSkill("检索笔记");
    await emit(channel, "tool.called", { callId: "lookup", tool: "kb_decision_search", status: "started" });
    expect(within(userRow("t1")).queryByLabelText(/^技能：/)).toBeNull();
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    expect(within(userRow("t1")).queryByLabelText(/^技能：/)).toBeNull();
  });
  it.each(["not_sent", "status_unknown"] as const)("keeps the frozen skill on a %s failure before receiving a turn ID", async category => {
    intercept = (path, init) => {
      if (!path.endsWith("/turns") || init.method !== "POST") return;
      if (category === "not_sent") return json({ detail: { code: "invalid_request" } }, 400);
      seedSkill("prepared", "note_lookup");
      return Promise.reject(new TypeError("Disconnected before receipt"));
    };
    const view = show(); await ready(); chooseSkill("检索笔记");
    fireEvent.change(composer(), { target: { value: "持久技能问题" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    const heading = await screen.findByRole("heading", { name: category === "not_sent" ? "未提交，可重试" : "发送结果待确认" });
    const card = heading.closest(".wb-agent-failure-card") as HTMLElement;
    expect(within(card).getByLabelText("技能：检索笔记")).toBeTruthy();
    if (category === "not_sent") chooseSkill("拆解报告");
    else expect((screen.getByRole("button", { name: "选择技能与引用" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(card).getByLabelText("技能：检索笔记")).toBeTruthy();
    if (category === "status_unknown") {
      view.unmount(); intercept = undefined; show(); await ready();
      expect(within(userRow("skill-history")).getByLabelText("技能：检索笔记")).toBeTruthy(); expect(turnPosts()).toHaveLength(1);
    }
  });
  it.each(["running", "completed"] as const)("restores %s skill from turns[] through session/project navigation and full remount", async state => {
    seedSkill(state); let view = show(); await ready();
    expect(within(userRow("skill-history")).getByLabelText("技能：检索笔记")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
    expect(screen.queryByLabelText("技能：检索笔记")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    await waitFor(() => expect(within(userRow("skill-history")).getByLabelText("技能：检索笔记")).toBeTruthy());
    view.unmount(); view = show("/research?project=p2&session=s3"); await flush();
    expect(screen.queryByLabelText("技能：检索笔记")).toBeNull(); view.unmount();
    view = show(); await ready();
    expect(within(userRow("skill-history")).getByLabelText("技能：检索笔记")).toBeTruthy(); expect(turnPosts()).toHaveLength(0);
    view.unmount();
  });
  it.each(["running", "failed"] as const)("keeps a badge on an orphaned %s status card", async state => {
    seedSkill(state, "research_query", true); show(); await ready();
    const card = document.querySelector('[data-turn-id="skill-history"]') as HTMLElement;
    expect(within(card).getByLabelText("技能：深度研究")).toBeTruthy();
  });
  it("retains an older message's persistent skill when its turn is outside the first recovery page", async () => {
    seedSkill("completed"); details.s1.turns = [];
    details.s1.messages[0].requestedSkill = "compare_reports"; show(); await ready();
    expect(within(userRow("skill-history")).getByLabelText("技能：跨报告对比")).toBeTruthy();
  });
  it.each(["failed", "cancelled"] as const)("preserves the original %s skill in safe retry", async state => {
    const turn = seedSkill(state, "decompose_report");
    Object.assign(turn, { retryable: true, retryInput: { message: "持久技能问题", tool: "decompose_report", references: [] } });
    show(); await ready(); chooseSkill("检索笔记"); fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).tool).toBe("decompose_report");
    expect(within(userRow("skill-history")).getByLabelText("技能：拆解报告")).toBeTruthy();
  });
  it("restores the original skill when re-editing a non-retryable cancelled request", async () => {
    const label = AGENT_SKILL_LABELS.decompose_report;
    seedSkill("cancelled", "decompose_report"); show(); await ready(); chooseSkill("检索笔记");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "重新编辑" }));
    expect(composer().value).toBe("持久技能问题"); expect(screen.getByRole("button", { name: `移除技能：${label}` })).toBeTruthy();
    expect(within(userRow("skill-history")).getByLabelText(`技能：${label}`)).toBeTruthy(); expect(turnPosts()).toHaveLength(0);
  });
  it("warns before re-editing a failed request would replace another draft (#176)", async () => {
    const turn = seedSkill("failed", "decompose_report");
    turn.references = [sectionRef];
    show(); await ready(); chooseSkill("检索笔记");
    fireEvent.change(composer(), { target: { value: "刚写好的另一个问题" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const edit = screen.getByRole("button", { name: "重新编辑" });
    fireEvent.click(edit);
    expect(composer().value).toBe("刚写好的另一个问题"); expect(confirm).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "移除技能：检索笔记" })).toBeTruthy();
    confirm.mockReturnValue(true); fireEvent.click(edit);
    expect(composer().value).toBe("持久技能问题");
    expect(screen.getByRole("button", { name: "移除技能：拆解报告" })).toBeTruthy();
    expect(document.querySelector(`.wb-agent-composer [data-ref-id="${sectionRef.id}"]`)).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
});

describe("F2 durable per-request recovery and safe retries", () => {
  function seed(patch: Partial<AgentTurn> = {}, referenced = false) {
    const refs = referenced ? [{ ...sectionRef }] : [];
    const turn = recoveryTurn({ turnId: "durable", lastEventId: "durable:99", references: refs, ...patch });
    turns[turn.turnId] = turn;
    details.s1 = { ...details.s1, turns: [turn], turnsNextCursor: null, messages: [{ messageId: turn.userMessageId!, turnId: turn.turnId,
      sessionId: "s1", role: "user", body: "恢复原问题", sourceRefs: [], createdAt: stamp, references: refs }] };
    return turn;
  }
  const budgetPath = "/api/agent/turns/durable/charge-receipt";
  const budget = { version: 1, turnId: "durable", status: "charged", amountNusd: "1" };
  it.each([false, true])("reads the model budget once on a visible failed card, floating=%s", async floating => {
    seed({ state: "failed", settlementState: "settled", retryable: false });
    vi.stubGlobal("innerWidth", 320);
    intercept = path => path === budgetPath ? json({ ...budget, amountNusd: "9223372036854775807" }) : undefined;
    show(undefined, { floating }, true);
    const label = await screen.findByText(/模型预算已扣 9223372036\.854775807 USD/);
    expect(label.style.overflowWrap).toBe("anywhere");
    fireEvent.change(composer(), { target: { value: "草稿" } });
    await flush();
    expect(calls(budgetPath)).toHaveLength(1);
    expect(calls(budgetPath)[0][1]).toMatchObject({ method: "GET", cache: "no-store", body: undefined });
    expect(turnPosts()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("reads one budget receipt after a real SSE interruption and terminal replay", async () => {
    const retry = deferred<void>();
    const streamClient = new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher, sleep: () => retry.promise });
    const path = "/api/agent/turns/t1/charge-receipt";
    intercept = url => url === path ? json({ ...budget, turnId: "t1" }) : undefined;
    show(undefined, { streamClient });
    const channel = await send();
    await emit(channel, "turn.started", { sessionId: "s1" });
    await act(async () => channel.close());
    await screen.findByText(/连接中断，正在按已接收事件恢复当前执行/);
    expect(calls(path)).toHaveLength(0);
    await act(async () => retry.resolve());
    await waitFor(() => expect(channels).toHaveLength(2));
    await emit(channels[1], "turn.completed", { status: "failed", settlementState: "settled" }, 2);
    await screen.findByText(/0\.000000001 USD/); await flush();
    expect(calls(path, "GET")).toHaveLength(1);
    expect(calls(path, "POST")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(1);
    // The existing stream SDK subscribes by POST on both connections.
    const subscriptions = calls("/api/agent/turns/t1/events", "POST");
    expect(subscriptions).toHaveLength(2);
    expect(new Headers(subscriptions[1][1]?.headers).get("Last-Event-ID")).toBe("t1:1");
  });

  it.each(["pending", "unavailable", "mismatched"])("never shows zero for a %s budget response", async status => {
    seed({ state: "failed", settlementState: "settled", retryable: false });
    intercept = path => path === budgetPath ? json(status === "mismatched"
      ? { ...budget, turnId: "another", status: "not_charged", amountNusd: "0" }
      : { ...budget, status, amountNusd: null }) : undefined;
    show();
    await screen.findByText(status === "pending" ? /模型预算待核对/ : /模型预算金额未提供/);
    expect(screen.queryByText(/未扣费|模型预算已扣/)).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(calls(budgetPath)).toHaveLength(1);
    expect(turnPosts()).toHaveLength(0);
  });

  it("keeps adjacent history receipts separate and skips denied and explicit skill turns", async () => {
    const turn = seed({ state: "failed", settlementState: "settled" });
    details.s1.turns = [turn, ...["second", "denied", "skill"].map(turnId => ({
      ...recoveryTurn({ turnId, state: "failed", settlementState: "settled" }), userMessageId: null, referencesUnavailable: turnId === "denied",
      requestedSkill: turnId === "skill" ? "public_daily_search" as const : null,
    }))];
    intercept = path => path === budgetPath ? json(budget)
      : path.endsWith("/second/charge-receipt") ? json({ ...budget, turnId: "second", status: "not_charged", amountNusd: "0" }) : undefined;
    show();
    await screen.findByText(/模型预算未扣费/);
    expect(within(statusCard()).getByText(/0\.000000001 USD/)).toBeTruthy();
    expect(within(statusCard("second")).getByText(/模型预算未扣费/)).toBeTruthy();
    expect(calls(/\/charge-receipt$/)).toHaveLength(2);
    expect(turnPosts()).toHaveLength(0);
  });

  it("reads a recovered failed turn after settlement without executing it again", async () => {
    const turn = seed({ state: "failed", settlementState: "pending", errorCode: "usage_pending" });
    intercept = path => path === budgetPath ? json({ ...budget, status: "not_charged", amountNusd: "0" }) : undefined;
    show(); await screen.findByText("结算确认中");
    expect(calls(budgetPath)).toHaveLength(0);
    turn.settlementState = "settled";
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    await screen.findByText(/模型预算未扣费/);
    expect(calls(budgetPath)).toHaveLength(1);
    expect(turnPosts()).toHaveLength(0);
    expect(calls(/\/events$/)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("keeps a missing endpoint unknown and rereads only on explicit refresh", async () => {
    seed({ state: "failed", settlementState: "settled" });
    intercept = path => path === budgetPath ? json({}, 404) : undefined;
    show(); await screen.findByText(/模型预算金额未提供/);
    expect(screen.queryByText(/未扣费/)).toBeNull();
    expect(calls(budgetPath)).toHaveLength(1);
    intercept = path => path === budgetPath ? json(budget) : undefined;
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    await screen.findByText(/0\.000000001 USD/);
    expect(calls(budgetPath, "GET")).toHaveLength(2);
    expect(turnPosts()).toHaveLength(0);
  });

  it("integrates charge-read authorization failure by clearing the prior private content", async () => {
    seed({ state: "failed", settlementState: "settled" });
    intercept = path => path === budgetPath ? json(budget) : undefined;
    show(); await screen.findByText(/0\.000000001 USD/);
    expect(screen.getByText("恢复原问题")).toBeTruthy();
    intercept = path => path === budgetPath ? json({ detail: { code: "unauthenticated" } }, 401) : undefined;
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(screen.queryByText("恢复原问题")).toBeNull());
    expect(screen.queryByText(/模型预算已扣/)).toBeNull(); expect(turnPosts()).toHaveLength(0);
  });

  it.each(["session", "project", "viewer", "account", "revoked"])("drops late budget replies after %s changes", async change => {
    const turn = seed({ state: "failed", settlementState: "settled" });
    const late = deferred<Response>();
    intercept = path => path === budgetPath ? late.promise : undefined;
    const view = show();
    await waitFor(() => expect(calls(budgetPath)).toHaveLength(1));
    const signal = calls(budgetPath)[0][1]?.signal;
    if (change === "viewer" || change === "account") {
      serverSession = change === "viewer" ? login("owner-a", 3, "viewer") : login("owner-b");
      api.adoptSession(serverSession);
      details.s1 = { ...details.s1, turns: [], messages: [] };
      view.rerender(<MemoryRouter><Harness /></MemoryRouter>);
    } else if (change === "revoked") {
      turn.referencesUnavailable = true;
      fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    } else {
      fireEvent.click(screen.getByRole("button", { name: change === "session" ? "A 第二对话" : "B 对话" }));
    }
    await flush();
    expect(signal?.aborted).toBe(true);
    late.resolve(json(budget)); await flush();
    expect(screen.queryByText(/模型预算已扣/)).toBeNull();
    expect(turnPosts()).toHaveLength(0);
  });

  it("restores a paused response once without submitting a second turn", async () => {
    seed();
    const tree = (available: boolean) => <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ available }} /></MemoryRouter>;
    const view = render(tree(true));
    await flush();
    const channel = channels[0];
    await emit(channel, "message.delta", { messageId: "a1", text: "第一段" });
    view.rerender(tree(false));
    await emit(channel, "message.delta", { messageId: "a1", text: "第二段" });
    expect(screen.queryByText("第一段第二段")).toBeNull();
    view.rerender(tree(true));
    await flush();
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" });
    await waitFor(() => expect(screen.getAllByText("第一段第二段")).toHaveLength(1));
    expect(turnPosts()).toHaveLength(0);
  });

  it.each(["message", "receipt"])("keeps a %s denial through paging, missing rows and unmarked refreshes until context reset", kind => {
    const turn = seed({ state: "completed" });
    savedAnswer(turn.turnId, "旧轮受限答案");
    const detail = details.s1;
    const page = { ...detail, turnsNextCursor: "next" };
    let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", sessionId: "s1", projectId: "p1" });
    state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: page });
    const denial = structuredClone(page);
    if (kind === "message") {
      denial.messages[1].sourceRedacted = true;
      denial.turns = [];
    } else denial.turns![0].referencesUnavailable = true;
    state = agentWorkspaceReducer(state, { type: "SESSION_TURNS_PAGE", detail: denial, cursor: "next" });
    state = agentWorkspaceReducer(state, { type: "SESSION_TURNS_PAGE", detail: page, cursor: "next" });
    expect(state.sessionDetail!.turns![0].referencesUnavailable).toBe(kind === "receipt");
    if (kind === "message") expect(state.sessionDetail!.messages[0].body).toBe("恢复原问题");
    state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: { ...detail, turns: [], messages: [] } });
    state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail });
    state = agentWorkspaceReducer(state, { type: "TURN_STATUS", turn });
    expect(state.sessionDetail!.messages[1]).toMatchObject({ body: "", sourceRedacted: true });
    expect(state.sessionDetail!.turns![0]).toMatchObject({ referencesUnavailable: kind === "receipt", retryable: false, retryInput: null });
    expect(agentWorkspaceReducer(state, { type: "RESET_ALL" }).turnDenials.size).toBe(0);
    state = agentWorkspaceReducer(state, { type: "SELECT_SESSION", sessionId: "s2", projectId: "p1" });
    expect(state.turnDenials.size).toBe(0);
  });

  it("merges independent message pages around a pinned turn, preserving ties and sub-milliseconds", () => {
    const turn = seed({ state: "completed" });
    savedAnswer(turn.turnId);
    const [question, answer] = details.s1.messages;
    const stampAt = (us: number) => `2026-12-01T00:00:00.000${us}Z`;
    const newest = { ...details.s1, turnsNextCursor: "next", messages: [
      { ...question, createdAt: stampAt(105) }, { ...answer, createdAt: stampAt(105) },
    ] };
    const older = { ...turn, turnId: "older", userMessageId: "older-user" };
    const pinned = { ...turn, turnId: "pinned", userMessageId: "pinned-user" };
    newest.turns = [turn, pinned];
    newest.messages.unshift({ ...question, turnId: "pinned", messageId: "pinned-user", createdAt: stampAt(100) });
    const page = { ...details.s1, turns: [older, pinned], messages: [
      newest.messages[0],
      { ...question, turnId: "older", messageId: "older-user", createdAt: stampAt(102) },
      { ...answer, turnId: "older", messageId: "older-answer", createdAt: stampAt(103) },
      { ...answer, sessionId: "s2", turnId: "older", messageId: "other-session" },
    ] };
    let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", sessionId: "s1", projectId: "p1" });
    state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: newest });
    state = agentWorkspaceReducer(state, { type: "SESSION_TURNS_PAGE", detail: page, cursor: "next" });
    expect(state.sessionDetail!.messages.map(m => m.messageId))
      .toEqual(["pinned-user", "older-user", "older-answer", question.messageId, answer.messageId]);
    expect(state.sessionDetail!.turns).toHaveLength(3);
  });

  function lateQuestionPage() {
    seed({ state: "cancelled", settlementState: "settled", referencesUnavailable: true,
      retryable: true, retryInput: { message: "不应重试", references: [sectionRef] } }, true);
    savedAnswer("durable", "受限助手正文");
    return structuredClone(details.s1);
  }

  describe.each([true, false])("late receipt with referencesUnavailable=%s", referencesUnavailable => {
    it.each(["visible", "priorRedaction", "pageRedaction", "wrongId", "missingUser", "missingReceipt",
      "receiptSession", "receiptTurn", "receiptUserId", "messageSession", "messageTurn", "wrongRole"])(
      "restores only a matching visible question after a missing detail and late page: %s", mode => {
        const page = lateQuestionPage();
        const initial = structuredClone(page);
        if (mode === "priorRedaction") initial.messages[0].sourceRedacted = true;
        let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", sessionId: "s1", projectId: "p1" });
        state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: initial });
        state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: { ...page, messages: [], turns: [] } });
        state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: { ...page, turns: [], turnsNextCursor: "next" } });
        expect(state.sessionDetail!.messages[0].body).toBe("");
        expect(state.sessionDetail!.messages[1].body).toBe("");
        const receipt = page.turns![0];
        receipt.referencesUnavailable = referencesUnavailable;
        if (mode === "receiptSession") receipt.sessionId = "s2";
        if (mode === "receiptTurn") receipt.turnId = "other-turn";
        if (mode === "receiptUserId") receipt.userMessageId = "other-id";
        if (mode === "messageSession") page.messages[0].sessionId = "s2";
        if (mode === "messageTurn") page.messages[0].turnId = "other-turn";
        if (mode === "wrongRole") page.messages[0].role = "assistant";
        if (mode === "pageRedaction") page.messages[0].sourceRedacted = true;
        if (mode === "wrongId") page.messages[0].messageId = "other-user-message";
        if (mode === "missingUser") page.messages.shift();
        if (mode === "missingReceipt") page.turns = [];
        state = agentWorkspaceReducer(state, { type: "SESSION_TURNS_PAGE", detail: page, cursor: "next" });
        const [question, answer] = state.sessionDetail!.messages;
        if (mode === "visible") expect(question).toMatchObject({ body: "恢复原问题", sourceRedacted: false, references: [], sourceRefs: [] });
        else expect(question).toMatchObject({ body: "", sourceRedacted: true });
        if (mode !== "missingReceipt" && mode !== "receiptTurn") expect(state.sessionDetail!.turns![0]).toMatchObject({
          referencesUnavailable: true, retryable: false, retryInput: null, references: [],
        });
        expect(answer).toMatchObject({ body: "", sourceRedacted: true });
        expect(turnPosts()).toHaveLength(0);
      });

    it("edits only the original question after its unavailable receipt arrives on a late page", async () => {
      const page = lateQuestionPage();
      const anchor = recoveryTurn({ turnId: "other", state: "cancelled", settlementState: "settled" });
      turns.other = anchor;
      const get = vi.spyOn(WorkbenchAgentApi.prototype, "getSession")
        .mockResolvedValueOnce({ ...page, turns: [anchor, ...page.turns!] })
        .mockResolvedValueOnce({ ...page, turns: [anchor], messages: [] })
        .mockResolvedValueOnce({ ...page, turns: [anchor], turnsNextCursor: "next" })
        .mockResolvedValueOnce({ ...page, turns: page.turns!.map(turn => ({ ...turn, referencesUnavailable })) });
      show(); await ready();
      for (let i = 0; i < 2; i++) {
        fireEvent.click(within(statusCard("other")).getByRole("button", { name: "刷新状态" }));
        await flush();
        expect(screen.queryByText("受限助手正文")).toBeNull();
      }
      fireEvent.click(await screen.findByRole("button", { name: "加载更早请求状态" }));
      await waitFor(() => expect(statusCard()).toBeTruthy());
      expect(get).toHaveBeenCalledTimes(4);
      expect(screen.queryByText("受限助手正文")).toBeNull();
      expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
      fireEvent.click(within(statusCard()).getByRole("button", { name: "重新编辑" }));
      expect(composer().value).toBe("恢复原问题");
      expect(screen.queryByText("受限助手正文")).toBeNull();
      expect(document.querySelector("[data-ref-id]")).toBeNull();
      expect(turnPosts()).toHaveLength(0);
    });
  });

  it("checks the original turn after a header timeout during login revalidation", async () => {
    const turn = seed();
    const path = "/api/agent/turns/durable";
    const tree = (available: boolean) => <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ available }} /></MemoryRouter>;
    intercept = (url, init) => url === path + "/events" ? new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("offline", "AbortError")));
    }) : undefined;
    vi.useFakeTimers();
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await flush(); };
    await advance(19049);
    const view = render(tree(true)); await advance(0);
    expect(screen.getByText("正在连接助手…")).toBeTruthy();
    await advance(27514 - 19049); view.rerender(tree(false));
    await advance(34049 - 27514);
    expect(screen.queryByText("正在连接助手…")).toBeNull();
    expect(calls(path)).toHaveLength(0);
    await advance(37865 - 34049); view.rerender(tree(true)); await advance(0);
    expect(calls(path)).toHaveLength(1);
    await advance(60000 - 37865);
    Object.assign(turn, { state: "cancelled", settlementState: "settled" });
    await advance(865);
    expect(within(statusCard()).getByText("已取消")).toBeTruthy();
    const reads = calls(path).length;
    await advance(60000);
    expect(calls(path)).toHaveLength(reads);
    expect(calls(path + "/events")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(0);
    expect(fetcher.mock.calls.filter(([url]) => String(url).startsWith("/api/agent/workspace"))).toHaveLength(1);
  });

  it.each(["account", "unmount"])("discards late verification on %s", async action => {
    seed();
    const path = "/api/agent/turns/durable";
    const pending = deferred<Response>();
    let clear = () => {};
    let signal: AbortSignal | undefined;
    const connect = vi.fn((_id: string, _options: Omit<AgentStreamOptions, "turnId"> = {}) => ({
      abort: vi.fn(), cancelTurn: vi.fn(), getLastEventId: () => null, done: new Promise(() => {}),
    }));
    const options = { streamClient: { streamTurn: connect, clear: vi.fn() } as unknown as WorkbenchAgentStreamClient,
      onClearMemory: (fn: () => void) => { clear = fn; return () => {}; } };
    const view = show(undefined, options);
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    intercept = (url, init) => { if (url === path) { signal = init.signal!; return pending.promise; } };
    act(() => connect.mock.calls[0][1]!.onError!(new AgentApiError("offline", "stream_disconnected", 0)));
    await flush();
    expect(signal?.aborted).toBe(false);
    if (action === "logout") act(() => clear());
    if (action === "unmount") view.unmount();
    if (action === "account") {
      const session = login(); session.member.user_id = "other";
      view.rerender(<MemoryRouter><Harness overrides={{ ...options, session }} /></MemoryRouter>);
    }
    if (action === "session") fireEvent.click(screen.getByRole("button", { name: "A 第二对话" }));
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(json({ ...turns.durable, state: "cancelled" })));
    await flush();
    expect(screen.queryByText("已取消")).toBeNull();
    expect(turnPosts()).toHaveLength(0);
  });

  it("coalesces three pending index reads and sends from a new session without relisting", async () => {
    const pending = deferred<Response>();
    const tree = (available: boolean) => <MemoryRouter initialEntries={["/research"]}><Harness overrides={{ available }} /></MemoryRouter>;
    intercept = url => url.startsWith("/api/agent/workspace") ? pending.promise : undefined;
    const view = render(tree(true)); await flush();
    for (let i = 0; i < 2; i++) { view.rerender(tree(false)); view.rerender(tree(true)); await flush(); }
    await act(async () => pending.resolve(json({ projects, sessions, nextCursor: null })));
    await send();
    expect(fetcher.mock.calls.filter(([url]) => String(url).startsWith("/api/agent/workspace"))).toHaveLength(1);
    expect(api.studies).not.toHaveBeenCalled();
    expect(turnPosts()).toHaveLength(1);
    expect(nextSession).toBe(1);
  });

  function savedAnswer(turnId: string, body = "服务端保存的完整回答") {
    details.s1.messages.push({ messageId: `${turnId}:answer`, turnId, sessionId: "s1", role: "assistant", body, sourceRefs: [], createdAt: stamp });
  }
  const statusCard = (turnId = "durable") => document.querySelector(`[data-turn-id="${turnId}"]`) as HTMLElement;

  it("keeps the saved question, interrupted answer and evidence when revisiting a shortened replay window", async () => {
    const turn = seed({ state: "failed", errorCode: "answer_timeout", completedAt: stamp });
    savedAnswer(turn.turnId, "未完成草稿（流式中断，不可作为最终结论）\n\n已生成的半段回答");
    for (const message of details.s1.messages) message.sourceRedacted = false;
    show();
    await ready();
    expect(screen.getByText(/已生成的半段回答/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" }));
    await ready();
    expect(screen.queryByText(/已生成的半段回答/)).toBeNull();
    turn.replayStartSeq = 37;
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" }));
    await ready();
    expect(screen.getByText("恢复原问题")).toBeTruthy();
    expect(screen.getByText(/已生成的半段回答/).textContent).toContain("未完成草稿");
    expect(screen.getByText("查看本次依据")).toBeTruthy();
    expect(screen.queryByText(/正文已隐藏/)).toBeNull();
    expect(turnPosts()).toHaveLength(0);
    expect(channels).toHaveLength(0);
  });

  it.each(["prepared", "running", "failed", "cancelled", "completed"] as const)("recovers %s after a full reload, with and without a chapter reference", async state => {
    for (const referenced of [false, true]) {
      seed({ state, settlementState: state === "prepared" || state === "running" ? "pending" : "settled",
        errorCode: state === "failed" ? "stream_start_timeout" : null }, referenced);
      if (state === "completed") savedAnswer("durable");
      cards = [researchCard({ status: "confirmed", progressPhase: "ready", reportReady: true, jobId: "j1",
        qualityStatus: "sufficient", bodyProduced: true,
        evidence: { papersRetrieved: 2, papersRead: 1, directSources: 1, relatedSources: 0 },
        missingRequirements: [], reasonCodes: [], nextActions: [] })];
      const view = show(); await flush(); await screen.findByText("恢复原问题");
      expect(turnPosts()).toHaveLength(0);
      if (state === "prepared") {
        expect(calls(/\/events$/)).toHaveLength(0);
        expect(within(statusCard()).getByText(/尚未启动/)).toBeTruthy();
        expect(statusCard().dataset.state).toBe(state); expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
      } else if (state === "running") {
        await waitFor(() => expect(channels.at(-1)?.turnId).toBe("durable"));
        const request = calls("/api/agent/turns/durable/events").at(-1)![1]!;
        expect(request.method).toBe("POST"); expect(new Headers(request.headers).has("Last-Event-ID")).toBe(false);
        expect(statusCard().dataset.state).toBe(state); expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
      } else if (state === "completed") {
        expect(screen.getByText("服务端保存的完整回答")).toBeTruthy(); expect(statusCard()).toBeNull();
      } else {
        expect(statusCard().dataset.state).toBe(state);
        expect(within(statusCard()).getByText("已结算")).toBeTruthy();
        expect(within(statusCard()).getByRole("button", { name: "重新编辑" })).toBeTruthy();
      }
      expect(!!document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBe(referenced);
      const progress = screen.getByRole("region", { name: "研究进度" });
      expect(progress.getAttribute("data-quality")).toBe("sufficient");
      expect(within(progress).getByRole("status").textContent).toBe("研究完成，可打开报告");
      expect(within(progress).getByRole("button", { name: "打开报告" })).toBeTruthy();
      if (state !== "prepared" && state !== "running") expect(calls("/api/agent/turns/durable/events")).toHaveLength(0);
      view.unmount(); channels = []; fetcher.mockClear();
    }
  });

  it("replays the journal from the beginning, then reconnects with only the browser's applied seq", async () => {
    seed({ state: "running" }); show(); await waitFor(() => expect(channels).toHaveLength(1));
    const first = channels[0];
    await emit(first, "turn.started", { sessionId: "s1", messageId: "answer", reservationId: "reservation" }, 1);
    await emit(first, "message.delta", { messageId: "answer", text: "完整前半段" }, 2);
    await emit(first, "message.delta", { messageId: "answer", text: "重复不显示" }, 2);
    expect(screen.getByText("完整前半段")).toBeTruthy(); expect(screen.queryByText(/重复不显示/)).toBeNull();
    await act(async () => first.close()); await waitFor(() => expect(channels).toHaveLength(2));
    const requests = calls("/api/agent/turns/durable/events");
    expect(new Headers(requests[0][1]?.headers).get("Last-Event-ID")).toBeNull();
    expect(new Headers(requests[1][1]?.headers).get("Last-Event-ID")).toBe("durable:2");
    await emit(channels[1], "message.delta", { messageId: "answer", text: "与后半段" }, 3);
    await emit(channels[1], "turn.completed", { status: "completed", settlementState: "settled" }, 4);
    await screen.findByText("完整前半段与后半段"); expect(screen.getAllByText("完整前半段与后半段")).toHaveLength(1);
    expect(calls("/api/agent/sessions/s1").length).toBeGreaterThanOrEqual(2); expect(turnPosts()).toHaveLength(0);
  });

  it("freezes the resume cursor on 1, 2, duplicate 2, 4 and verifies once", async () => {
    seed(); show(); await waitFor(() => expect(channels).toHaveLength(1));
    const first = channels[0];
    await emit(first, "turn.started", { sessionId: "s1", messageId: "answer", reservationId: "reservation" }, 1);
    await emit(first, "message.delta", { messageId: "answer", text: "前缀", paragraphIndex: 0 }, 2);
    await emit(first, "message.delta", { messageId: "answer", text: "重复", paragraphIndex: 0 }, 2);
    await emit(first, "message.delta", { messageId: "answer", text: "后缀", paragraphIndex: 1 }, 4);
    expect(screen.queryByText(/前缀|后缀/)).toBeNull();
    await act(async () => first.close()); await waitFor(() => expect(channels).toHaveLength(2));
    const requests = calls("/api/agent/turns/durable/events");
    expect(new Headers(requests[1][1]?.headers).get("Last-Event-ID")).toBe("durable:2");
    savedAnswer("durable");
    await emit(channels[1], "turn.completed", { status: "completed", settlementState: "settled" }, 5);
    await screen.findByText("服务端保存的完整回答");
    expect(calls("/api/agent/turns/durable")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(0);
  });

  it.each(["window", "gap"] as const)("hides a truncated %s suffix and loads the authoritative answer at completion", async mode => {
    seed({ replayStartSeq: mode === "window" ? 5 : 1 }); show(); await waitFor(() => expect(channels).toHaveLength(1));
    if (mode === "window") expect(screen.getByText("执行状态已恢复，部分过程无法回放")).toBeTruthy();
    await emit(channels[0], "message.delta", { messageId: "answer", text: "绝不能冒充正文的后缀" }, 5);
    expect(screen.getByText("执行状态已恢复，部分过程无法回放")).toBeTruthy(); expect(screen.queryByText("绝不能冒充正文的后缀")).toBeNull();
    savedAnswer("durable");
    await emit(channels[0], "turn.completed", { status: "completed", settlementState: "settled" }, 6);
    await screen.findByText("服务端保存的完整回答"); expect(screen.queryByText("绝不能冒充正文的后缀")).toBeNull(); expect(turnPosts()).toHaveLength(0);
  });

  it("keeps unavailable replay visible and refreshes a terminal result from another tab", async () => {
    const turn = seed();
    intercept = path => path === turn.eventsUrl ? json({ detail: { code: "stream_resume_unavailable" } }, 409) : undefined;
    show(); await screen.findByText("执行状态已恢复，部分过程无法回放");
    Object.assign(turn, { state: "completed", settlementState: "settled" }); savedAnswer(turn.turnId);
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" })); await screen.findByText("服务端保存的完整回答");
    expect(turnPosts()).toHaveLength(0); expect(calls(turn.eventsUrl)).toHaveLength(1);
  });

  it.each(["stream_resume_unavailable", "rate_limited", "stream_disconnected"] as const)(
    "recovers cancellation after a previous %s without splicing or repeating a stream", async code => {
      const turn = seed();
      const path = "/api/agent/turns/durable";
      const connect = vi.fn((_id: string, _options: Omit<AgentStreamOptions, "turnId"> = {}) => ({
        abort: vi.fn(), cancelTurn: vi.fn(), getLastEventId: () => null, done: new Promise(() => {}),
      }));
      show(undefined, { streamClient: { streamTurn: connect, clear: vi.fn() } as unknown as WorkbenchAgentStreamClient });
      await waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
      act(() => connect.mock.calls[0][1]!.onError!(new AgentApiError("offline", code, code === "rate_limited" ? 429 : 409)));
      await flush();
      const stop = screen.getByRole("button", { name: "停止生成" });
      await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
      let reads = 0;
      intercept = url => {
        if (url === path + "/cancel") return json({}, 503);
        if (url !== path) return;
        reads++;
        if (code === "stream_disconnected") return json({}, 503);
        const response = json(turn);
        if (reads === 4) {
          Object.assign(turn, {state:"completed",settlementState:"settled"});
          savedAnswer(turn.turnId);
        }
        return response;
      };
      vi.useFakeTimers();
      fireEvent.click(stop);
      await flush();
      expect(screen.queryByText(/已提交，正在确认/)).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
      expect(reads).toBe(4);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(turnPosts()).toHaveLength(0);
      expect(screen.queryByText(/已提交，正在确认/)).toBeNull();
      if (code === "stream_disconnected") {
        expect(screen.getByText(/暂时无法核实取消结果/)).toBeTruthy();
      } else {
        expect(screen.getByText("服务端保存的完整回答")).toBeTruthy();
        expect(screen.queryByText(/取消尚未确认/)).toBeNull();
      }
    });

  it("keeps the saved failed draft on cancellation after the replay window expires", async () => {
    const turn = seed({replayStartSeq: 14});
    show();
    await waitFor(() => expect(channels).toHaveLength(1));
    intercept = path => {
      if (path === "/api/agent/turns/durable/cancel") return json({}, 502);
      if (path === "/api/agent/turns/durable") {
        Object.assign(turn,{state:"failed",errorCode:"answer_timeout",settlementState:"settled"});
        savedAnswer(turn.turnId, "未完成草稿（流式中断，不可作为最终结论）\n\n核实后保存的草稿");
        return json(turn);
      }
    };
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await screen.findByText(/核实后保存的草稿/);
    expect(screen.getByText("恢复原问题")).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
    expect(channels).toHaveLength(1);
  });

  it("refreshes a known active turn after a connection failure without creating a request", async () => {
    const turn = seed({ state: "running" }); let rejectConnection = true;
    intercept = path => path === turn.eventsUrl && rejectConnection ? json({ detail: { code: "stream_conflict" } }, 409) : undefined;
    show(); await screen.findByRole("heading", { name: "发送结果待确认" });
    fireEvent.change(composer(), { target: { value: "不得另建请求" } }); expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
    rejectConnection = false; fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(channels).toHaveLength(1)); expect(channels[0].turnId).toBe(turn.turnId);
    expect(calls(`/api/agent/turns/${turn.turnId}`)).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
  });

  it("fences callbacks from an old connection when refreshing the same turn", async () => {
    seed(); const options: AgentStreamOptions[] = [], aborts: ReturnType<typeof vi.fn>[] = [];
    const stream = vi.fn((turnId: string, next: Omit<AgentStreamOptions, "turnId"> = {}) => {
      options.push({ ...next, turnId }); const abort = vi.fn(); aborts.push(abort);
      return { abort, cancelTurn: vi.fn(), getLastEventId: () => null, done: new Promise(() => {}) };
    });
    show(undefined, { streamClient: { streamTurn: stream, clear: vi.fn() } as unknown as WorkbenchAgentStreamClient });
    await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
    act(() => options[0].onError!(new AgentApiError("unknown", "stream_disconnected", 0, { failureCategory: "status_unknown" })));
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" })); await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
    const event = (text: string): AgentSSEEvent => ({ id: "durable:1", v: 1, turnId: "durable", seq: 1, at: stamp, event: "message.delta", payload: { messageId: "answer", text } });
    act(() => options[0].onEvent!(event("OLD_CONNECTION_PRIVATE")));
    act(() => options[1].onEvent!(event("新连接回答")));
    expect(screen.queryByText("OLD_CONNECTION_PRIVATE")).toBeNull(); expect(screen.getByText("新连接回答")).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });

  const syncing = "正在同步本对话的资料，完成后可手动重试。";
  it.each(["failed", "cancelled"] as const)("waits for retry materials before offering a settled %s turn", async state => {
    for (const automatic of [false, true]) for (const referenced of [false, true]) {
      const message = " 原问题保持原样 ", references = referenced ? [sectionRef] : [];
      const retryInput = automatic
        ? { message, references, tool: "auto_retrieval" as const, arguments: { query: message, automatic: true } }
        : { message, references, tool: "decompose_report" as const, arguments: { reportId: "j1", includeContext: false } };
      const name = automatic ? "重试上次问题" : "重试";
      seed({ state, settlementState: "settled", errorCode: "provider_unavailable", retryable: true, retryInput }, referenced);
      const hold = deferred<Response>();
      intercept = path => path.endsWith("/s1/materials") ? hold.promise : undefined;
      const view = show();
      await waitFor(() => expect(calls("/api/agent/sessions/s1/materials", "GET").length).toBeGreaterThan(0));
      expect(screen.queryByRole("button", { name })).toBeNull();
      expect(within(statusCard()).getByText(syncing)).toBeTruthy();
      await act(async () => hold.resolve(json({ studyId: "p1", references: [], pending: false })));
      const retry = await screen.findByRole("button", { name });
      expect(screen.queryByText(syncing)).toBeNull();
      expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
      fireEvent.click(retry);
      await waitFor(() => expect(turnPosts()).toHaveLength(1));
      expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(retryInput);
      expect(new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
      await waitFor(() => expect(channels).toHaveLength(1));
      expect(channels[0].turnId).not.toBe("durable");
      expect(calls("/api/agent/turns/durable/events")).toHaveLength(0);
      view.unmount(); channels = []; fetcher.mockClear();
    }
  });

  it("waits for retry materials to finish saving without sending the draft", async () => {
    const retryInput = { message: "恢复原问题", tool: "decompose_report" as const, arguments: { reportId: "j1" }, references: [sectionRef] };
    seed({ state: "failed", settlementState: "settled", retryable: true, retryInput }, true);
    savedMaterials.s1 = [sectionRef];
    const hold = deferred<Response>();
    intercept = (path, init) => path.endsWith("/s1/materials") && init.method === "PATCH" ? hold.promise : undefined;
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "当前草稿" } });
    fireEvent.click(screen.getByRole("button", { name: /^移除引用：/ }));
    await waitFor(() => expect(calls("/api/agent/sessions/s1/materials", "PATCH")).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(within(statusCard()).getByText(syncing)).toBeTruthy();
    savedMaterials.s1 = [];
    await act(async () => hold.resolve(json({ studyId: "p1", references: [], pending: false })));
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(composer().value).toBe("当前草稿");
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    fireEvent.click(retry);
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(retryInput);
  });

  it.each(["project", "account"])("discards late retry materials after changing %s", async target => {
    seed({ state: "failed", settlementState: "settled", retryable: true,
      retryInput: { message: "恢复原问题", tool: "decompose_report", references: [sectionRef] } }, true);
    const hold = deferred<Response>();
    intercept = path => path.endsWith("/s1/materials") ? hold.promise : undefined;
    const view = show();
    await waitFor(() => expect(calls("/api/agent/sessions/s1/materials", "GET").length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    if (target === "project") fireEvent.click(await screen.findByRole("button", { name: "B 对话" }));
    else {
      details.s1 = { ...details.s1, turns: [], messages: [] };
      intercept = undefined; serverSession = login("owner-b"); api.adoptSession(serverSession);
      view.rerender(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness /></MemoryRouter>);
    }
    await flush();
    await act(async () => hold.resolve(json({ studyId: "p1", references: [sectionRef], pending: false })));
    await flush();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
  });

  it.each(["failed", "cancelled"] as const)("retries a settled %s only on a click with the revalidated question, tool, arguments and references", async state => {
    for (const referenced of [false, true]) {
      const retryInput = { message: " 原问题保持原样 ", tool: "decompose_report" as const, arguments: { reportId: "j1", includeContext: false }, references: referenced ? [sectionRef] : [] };
      seed({ state, settlementState: "settled", errorCode: "provider_unavailable", retryable: true, retryInput }, referenced);
      const view = show(); await screen.findByRole("button", { name: "重试" }); expect(turnPosts()).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "重试" })); await waitFor(() => expect(turnPosts()).toHaveLength(1));
      expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(retryInput);
      expect(new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
      await waitFor(() => expect(channels).toHaveLength(1)); expect(channels[0].turnId).not.toBe("durable");
      expect(calls("/api/agent/turns/durable/events")).toHaveLength(0);
      view.unmount(); channels = []; fetcher.mockClear();
    }
  });

  it("blocks a settled retry while a material conflict is unresolved", async () => {
    seed({ state: "failed", settlementState: "settled", errorCode: "provider_unavailable", retryable: true,
      retryInput: { message: "恢复原问题", tool: "decompose_report", references: [sectionRef] } }, true);
    savedMaterials.s1 = [sectionRef];
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "当前草稿" } });
    savedMaterials.s1 = [];
    fireEvent.focus(window);
    await screen.findByText("检测到会话资料已在其他位置更新");
    expect(screen.getByText("请确认本次选择后再发送。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" })); await flush();
    expect(turnPosts()).toHaveLength(0);
    expect(composer().value).toBe("当前草稿");
    expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy();
  });

  it("uses the revalidated automatic question only after an explicit settled retry", async () => {
    const query = "给出容量算式";
    const retryInput = { message: query, references: [], tool: "auto_retrieval" as const, arguments: { query, automatic: true } };
    const turn = seed({ state: "failed", settlementState: "pending", retryable: false, retryInput: null });
    show(); await screen.findByText("结算确认中");
    expect(screen.queryByRole("button", { name: "重试上次问题" })).toBeNull();
    Object.assign(turn, { settlementState: "settled", retryable: true, retryInput });
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" }));
    const retry = await screen.findByRole("button", { name: "重试上次问题" });
    expect(turnPosts()).toHaveLength(0);
    fireEvent.click(retry);
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(retryInput);
  });

  it("generates a new key for a same-page terminal retry and never reruns the old turn", async () => {
    show(); const channel = await send("同页失败原问题"); const oldKey = new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key");
    Object.assign(turns.t1, { retryable: true, retryInput: { message: "同页失败原问题", references: [] }, errorCode: "tool_failed" });
    await emit(channel, "turn.completed", { status: "failed", settlementState: "settled" });
    await screen.findByRole("button", { name: "重试" }); expect(turnPosts()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "重试" })); await waitFor(() => expect(turnPosts()).toHaveLength(2));
    expect(new Headers(turnPosts()[1][1]?.headers).get("Idempotency-Key")).not.toBe(oldKey);
    expect(calls("/api/agent/turns/t1/events")).toHaveLength(1);
  });

  it.each(["failed", "cancelled"] as const)("offers local recovery and status refresh without billable retry while %s settlement is pending", async state => {
    const turn = seed({ state, settlementState: "pending", retryable: true, retryInput: { message: "恢复原问题", references: [] } });
    show(); await screen.findByText("结算确认中");
    expect(within(statusCard()).getAllByRole("button")).toHaveLength(4);
    expect(within(statusCard()).getAllByRole("button").map(button => button.textContent)).toEqual(["恢复问题到输入框", "新建对话继续提问", "刷新状态", "复制反馈信息"]);
    expect(within(statusCard()).queryByRole("button", { name: /^重试/ })).toBeNull();
    expect(within(statusCard()).queryByRole("button", { name: "重新编辑" })).toBeNull();
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" })); await flush(); expect(turnPosts()).toHaveLength(0);
    Object.assign(turn, { settlementState: "settled" });
    fireEvent.click(within(statusCard()).getByRole("button", { name: "刷新状态" })); await screen.findByRole("button", { name: "重试" });
    expect(turnPosts()).toHaveLength(0);
  });

  it("never restores invalid reference labels and safely edits a draft without replacing the report version", async () => {
    const stale = { ...sectionRef, label: "EXPIRED_PRIVATE_LABEL" };
    seed({ state: "cancelled", settlementState: "settled", referencesUnavailable: true, retryable: true,
      retryInput: { message: "恢复原问题", references: [stale] } });
    details.s1.messages[0].references = [stale];
    show(); await screen.findByText("部分引用已不可用，请重新选择资料。");
    expect(document.body.textContent).not.toContain("EXPIRED_PRIVATE_LABEL"); expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新编辑" })); expect(composer().value).toBe("恢复原问题");
    expect(document.querySelector("[data-ref-id]")).toBeNull(); expect(turnPosts()).toHaveLength(0);
    for (const storage of [localStorage, sessionStorage]) for (let i = 0; i < storage.length; i++) expect(storage.getItem(storage.key(i)!)).not.toMatch(/恢复原问题|EXPIRED_PRIVATE_LABEL|version-7/);
  });

  it.each(["completed", "failed"] as const)("never opens events when POST returns an already %s receipt", async state => {
    const turn = seed({ state, settlementState: "settled" }); if (state === "completed") savedAnswer(turn.turnId);
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? json(turn) : undefined;
    show(); await ready(); fireEvent.change(composer(), { target: { value: "恢复原问题" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1)); await flush(); expect(calls(turn.eventsUrl)).toHaveLength(0);
    expect(document.querySelectorAll(`[data-message-id="${turn.userMessageId}"]`)).toHaveLength(1);
    if (state === "completed") expect(screen.getByText("服务端保存的完整回答")).toBeTruthy();
    else expect(statusCard().getAttribute("data-state")).toBe(state);
  });

  it("discards terminal streaming text that is absent from the authoritative history", async () => {
    let model = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", sessionId: "s1", projectId: "p1" });
    model = agentWorkspaceReducer(model, { type: "SESSION_DETAIL", detail: details.s1 });
    model = agentWorkspaceReducer(model, { type: "TURN_START", turn: recoveryTurn() });
    model = agentWorkspaceReducer(model, { type: "SSE_EVENT", event: { id: "t1:1", v: 1, turnId: "t1", seq: 1, at: stamp, event: "message.delta", payload: { messageId: "gone", text: "REMOVED_PRIVATE_ANSWER" } } });
    model = agentWorkspaceReducer(model, { type: "SSE_EVENT", event: { id: "t1:2", v: 1, turnId: "t1", seq: 2, at: stamp, event: "turn.completed", payload: { status: "completed", settlementState: "settled" } } });
    model = agentWorkspaceReducer(model, { type: "SESSION_DETAIL", detail: { ...details.s1, messages: [], turns: [recoveryTurn({ state: "completed" })] } });
    expect(JSON.stringify(model)).not.toContain("REMOVED_PRIVATE_ANSWER"); expect(model.sessionDetail?.messages).toEqual([]);
  });

  function paginatedHistory(count: number) {
    const history = Array.from({ length: count }, (_, index) => {
      const turn = recoveryTurn({ turnId: `page-${index}`, state: index % 2 ? "cancelled" : "failed", settlementState: "settled",
        errorCode: index % 2 ? "cancelled" : "provider_unavailable", retryable: index % 2 === 0,
        retryInput: index % 2 ? null : { message: `分页原问题 ${index}`, references: [] } });
      turns[turn.turnId] = turn;
      return turn;
    }).reverse();
    details.s1.messages = history.map(turn => ({ messageId: turn.userMessageId!, sessionId: "s1", turnId: turn.turnId,
      role: "user", body: `分页原问题 ${turn.turnId.slice(5)}`, sourceRefs: [], createdAt: stamp }));
    const page = (path: string) => {
      const url = new URL(path, "https://fixture.test"), limit = Number(url.searchParams.get("turns_limit") || 50);
      const offset = Number(url.searchParams.get("turns_cursor") || 0);
      expect(limit).toBeGreaterThan(0); expect(limit).toBeLessThanOrEqual(100);
      return { ...details.s1, turns: history.slice(offset, offset + limit), turnsNextCursor: offset + limit < count ? String(offset + limit) : null };
    };
    intercept = (path, init) => new URL(path, "https://fixture.test").pathname === "/api/agent/sessions/s1" && (init.method || "GET") === "GET" ? json(page(path)) : undefined;
    return page;
  }
  const pageCard = (id: number) => document.querySelector<HTMLElement>(`[data-turn-id="page-${id}"]`)!;

  // Full pagination and 101 card interactions share this budget on 2-vCPU CI runners.
  it.each([101])("loads all %s status cards by cursor and refreshes, edits and retries older requests", async count => {
    paginatedHistory(count); show(); await ready();
    expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(50); expect(pageCard(0)).toBeNull();
    for (let loaded = 50; loaded < count; loaded += 50) {
      const button = screen.getByRole("button", { name: "加载更早请求状态" });
      fireEvent.click(button); fireEvent.click(button);
      await waitFor(() => expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(Math.min(loaded + 50, count)));
    }
    expect(screen.queryByRole("button", { name: "加载更早请求状态" })).toBeNull();
    expect(new Set([...document.querySelectorAll("[data-turn-id]")].map(card => card.getAttribute("data-turn-id"))).size).toBe(count);
    expect(calls("/api/agent/sessions/s1")).toHaveLength(Math.ceil(count / 50));
    expect(calls("/api/agent/sessions/s1").slice(1).map(([path]) => new URL(String(path), "https://fixture.test").searchParams.get("turns_cursor")))
      .toEqual(Array.from({ length: Math.ceil(count / 50) - 1 }, (_, index) => String((index + 1) * 50)));
    Object.assign(turns["page-1"], { errorCode: "tool_failed" });
    fireEvent.click(within(pageCard(1)).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(calls("/api/agent/turns/page-1")).toHaveLength(1)); await flush();
    expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(count);
    expect(screen.queryByRole("button", { name: "加载更早请求状态" })).toBeNull();
    fireEvent.click(within(pageCard(1)).getByRole("button", { name: "重新编辑" }));
    expect(composer().value).toBe("分页原问题 1"); expect(turnPosts()).toHaveLength(0);
    fireEvent.click(within(pageCard(0)).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual({ message: "分页原问题 0", references: [] });
    expect(calls("/api/agent/turns/page-0/events")).toHaveLength(0);
    for (const storage of [localStorage, sessionStorage]) for (const value of Object.values(storage)) expect(value).not.toContain("分页原问题");
  }, 15_000);

  async function refreshExpandedHistory(removeOldest: boolean) {
    const history = Array.from({ length: 100 }, (_, index) => recoveryTurn({ turnId: `page-${100 - index}`,
      state: "cancelled", settlementState: "settled", errorCode: "cancelled" }));
    for (const turn of history) turns[turn.turnId] = turn;
    intercept = (path, init) => {
      const url = new URL(path, "https://fixture.test");
      if (url.pathname !== "/api/agent/sessions/s1" || (init.method || "GET") !== "GET") return undefined;
      const limit = Number(url.searchParams.get("turns_limit") || 50), offset = Number(url.searchParams.get("turns_cursor") || 0);
      expect(limit).toBe(50);
      return json({ ...details.s1, turns: history.slice(offset, offset + limit),
        turnsNextCursor: offset + limit < history.length ? String(offset + limit) : null });
    };
    show(); await ready();
    fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" }));
    await waitFor(() => expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(100));
    expect(pageCard(1)).toBeTruthy();
    if (removeOldest) { history.pop(); delete turns["page-1"]; }
    const newest = recoveryTurn({ turnId: "page-101", state: "cancelled", settlementState: "settled", errorCode: "cancelled" });
    history.unshift(newest); turns[newest.turnId] = newest;
    // A changed server DTO proves that refresh did not keep the client's old card.
    Object.assign(turns["page-2"], { errorCode: "tool_failed" });
    fireEvent.click(within(pageCard(100)).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(pageCard(2).textContent).toContain(SAFE_ERROR_MESSAGES.tool_failed));
    await flush();
    const visibleIds = [...document.querySelectorAll("[data-turn-id]")].map(card => card.getAttribute("data-turn-id"));
    expect(visibleIds.sort()).toEqual(history.map(turn => turn.turnId).sort());
    expect(new Set(visibleIds).size).toBe(history.length);
    expect(screen.queryByRole("button", { name: "加载更早请求状态" })).toBeNull();
    expect(calls("/api/agent/sessions/s1").slice(2).map(([path]) => new URL(String(path), "https://fixture.test").searchParams.get("turns_cursor")))
      .toEqual(removeOldest ? [null, "50"] : [null, "50", "100"]);
  }

  it("does not revive a deleted earliest card from cached history during refresh", async () => {
    await refreshExpandedHistory(true);
    expect(pageCard(1)).toBeNull();
    expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(100);
  });

  function serveRefreshHistory(history: AgentTurn[], pinned?: AgentTurn, omitCreatedAt = false) {
    for (const turn of [...history, ...(pinned ? [pinned] : [])]) turns[turn.turnId] = turn;
    intercept = (path, init) => {
      const url = new URL(path, "https://fixture.test");
      if (url.pathname !== "/api/agent/sessions/s1" || (init.method || "GET") !== "GET") return undefined;
      const cursor = url.searchParams.get("turns_cursor"), offset = Number(cursor || 0);
      const limit = Number(url.searchParams.get("turns_limit") || 50), pin = !cursor && pinned ? [pinned] : [];
      const end = offset + limit - pin.length;
      return json({ ...details.s1, turns: [...pin, ...history.slice(offset, end)]
        .map(turn => omitCreatedAt ? { ...turn, createdAt: undefined } : turn),
        turnsNextCursor: end < history.length ? String(end) : null });
    };
  }
  const refreshHistoryTurn = (id: number) => recoveryTurn({ turnId: `page-${String(id).padStart(3, "0")}`,
    state: "cancelled", settlementState: "settled", errorCode: "cancelled" });

  it.each(["equal timestamps", "sub-millisecond timestamps"])("stops past the expanded sort boundary after deletion with %s without fetching all older history", async timestampCase => {
    // Equal timestamps require the server's turnId tie-break; the old active turn is pinned, not a boundary.
    const history = Array.from({ length: 300 }, (_, index) => refreshHistoryTurn(300 - index));
    if (timestampCase === "sub-millisecond timestamps") for (const turn of history) turn.createdAt = "2026-12-01T08:00:00.000001Z";
    const pinned = recoveryTurn({ turnId: "page-pinned", createdAt: "2020-01-01T00:00:00Z" });
    serveRefreshHistory(history, pinned);
    show(); await ready(); fireEvent.click(earlierPageButton());
    await waitFor(() => expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(100));
    const previousIds = [...document.querySelectorAll("[data-turn-id]")].map(card => card.getAttribute("data-turn-id")!);
    history.splice(history.findIndex(turn => turn.turnId === "page-202"), 1); delete turns["page-202"];
    const newest = timestampCase === "sub-millisecond timestamps"
      ? { ...refreshHistoryTurn(301), turnId: "newest-turn", eventsUrl: "/api/agent/turns/newest-turn/events", createdAt: "2026-12-01T08:00:00.000002Z" } : refreshHistoryTurn(301);
    history.unshift(newest); turns[newest.turnId] = newest;
    const readsBefore = calls("/api/agent/sessions/s1").length;
    fireEvent.click(within(pageCard(300)).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(document.querySelector(`[data-turn-id="${newest.turnId}"]`)).toBeTruthy()); await flush();
    // The previous window fits a single refresh request. Only the deleted
    // entry forces one continuation to establish that the boundary was passed.
    const refresh = calls("/api/agent/sessions/s1").slice(readsBefore)
      .map(([path]) => new URL(String(path), "https://fixture.test").searchParams);
    expect(refresh).toHaveLength(2);
    expect(Number(refresh[0].get("turns_limit"))).toBe(previousIds.length);
    expect(Number(refresh[1].get("turns_cursor"))).toBe(previousIds.length - 1);
    expect(pageCard(202)).toBeNull(); expect(pageCard(151)).toBeNull();
    for (const id of previousIds.filter(id => id !== "page-202")) expect(document.querySelector(`[data-turn-id="${id}"]`)).toBeTruthy();
    expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(150);
    const loadEarlier = earlierPageButton();
    expect((loadEarlier as HTMLButtonElement).disabled).toBe(false); fireEvent.click(loadEarlier);
    await waitFor(() => expect(pageCard(151)).toBeTruthy());
    expect(new URL(String(calls("/api/agent/sessions/s1").at(-1)![0]), "https://fixture.test").searchParams.get("turns_cursor")).toBe("149");
  });

  function earlierPageButton() {
    // Use the same name algorithm as Testing Library (0.5.16 lacks an ESM types export).
    const { computeAccessibleName }: { computeAccessibleName(element: Element): string } = createRequire(import.meta.url)("dom-accessibility-api");
    const name = "加载更早请求状态";
    // Avoid computing styles for hundreds of unrelated plain-text card actions.
    // Keep the whole document in scope, including controls named by other elements.
    const matches = screen.getAllByRole("button", { hidden: true }).filter(button => {
      if (button instanceof HTMLButtonElement && !button.childElementCount
        && !button.matches("[id], [aria-label], [aria-labelledby], [aria-owns], [title], label *")
        && button.textContent?.trim() !== name) return false;
      return computeAccessibleName(button) === name && !isInaccessible(button);
    });
    expect(matches).toHaveLength(1);
    return matches[0];
  }

  it("caps refresh pages after a burst of new turns with missing timestamps and keeps the cursor usable", async () => {
    const history = Array.from({ length: 100 }, (_, index) => refreshHistoryTurn(100 - index));
    serveRefreshHistory(history, undefined, true);
    show(); await ready(); fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" }));
    await waitFor(() => expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(100));
    const newest = Array.from({ length: 250 }, (_, index) => refreshHistoryTurn(350 - index));
    history.unshift(...newest); for (const turn of newest) turns[turn.turnId] = turn;
    const readsBefore = calls("/api/agent/sessions/s1").length;
    fireEvent.click(within(pageCard(100)).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(pageCard(350)).toBeTruthy()); await flush();
    // Two previously expanded pages + two spare pages = four, including the initial refresh page.
    expect(calls("/api/agent/sessions/s1").slice(readsBefore).map(([path]) => new URL(String(path), "https://fixture.test").searchParams.get("turns_cursor")))
      .toEqual([null, "50", "100", "150"]);
    expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(200); expect(pageCard(100)).toBeNull();
    const loadEarlier = earlierPageButton();
    expect((loadEarlier as HTMLButtonElement).disabled).toBe(false); fireEvent.click(loadEarlier);
    await waitFor(() => expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(250));
    expect(new URL(String(calls("/api/agent/sessions/s1").at(-1)![0]), "https://fixture.test").searchParams.get("turns_cursor")).toBe("200");
  });

  it("merges repeated turn ids and keeps memoized historical bodies unread during pagination", async () => {
    let reads = 0;
    const messages: AgentMessage[] = Array.from({ length: 200 }, (_, index) => {
      const message: AgentMessage = { messageId: `memo-page-${index}`, sessionId: "s1", turnId: "history", role: "assistant", body: "", sourceRefs: [], createdAt: stamp };
      Object.defineProperty(message, "body", { enumerable: true, get: () => { reads++; return `历史正文 ${index}`; } }); return message;
    });
    const first = recoveryTurn({ turnId: "page-first", state: "failed" }), older = recoveryTurn({ turnId: "page-older", state: "cancelled" });
    const getSession = vi.spyOn(WorkbenchAgentApi.prototype, "getSession").mockResolvedValueOnce({ ...details.s1, messages, turns: [first], turnsNextCursor: "older" })
      .mockResolvedValueOnce({ ...details.s1, messages: [], turns: [first, older], turnsNextCursor: null });
    show(); await ready(); reads = 0;
    fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" }));
    await waitFor(() => expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(2));
    expect(getSession).toHaveBeenCalledTimes(2); expect(reads).toBe(0);
  });

  it.each(["session", "account", "authz"] as const)("discards a late page that ignores abort after %s changes", async change => {
    paginatedHistory(51);
    const pending = deferred<AgentSessionDetail>(); let pageSignal: AbortSignal | undefined;
    const original = WorkbenchAgentApi.prototype.getSession;
    vi.spyOn(WorkbenchAgentApi.prototype, "getSession").mockImplementation(function(this: WorkbenchAgentApi, id, signal, params) {
      if (params?.turnsCursor) { pageSignal = signal; return pending.promise; }
      return original.call(this, id, signal, params);
    });
    const view = show(); await ready(); fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" })); await flush();
    if (change === "session") fireEvent.click(screen.getByRole("button", { name: "A 第二对话" }));
    else {
      serverSession = login(change === "account" ? "owner-b" : "owner-a", change === "authz" ? 3 : 2); api.adoptSession(serverSession);
      view.rerender(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness /></MemoryRouter>);
    }
    await flush(); expect(pageSignal?.aborted).toBe(true);
    await act(async () => pending.resolve({ ...details.s1, turns: [turns["page-0"]], turnsNextCursor: null })); await flush();
    expect(pageCard(0)).toBeNull();
    if (change === "session") expect(screen.queryByText("分页原问题 0")).toBeNull();
  });

  it.each([401, 403])("clears private state when an older page returns %s", async status => {
    const page = paginatedHistory(51);
    intercept = (path, init) => {
      const url = new URL(path, "https://fixture.test");
      return url.pathname === "/api/agent/sessions/s1" && (init.method || "GET") === "GET"
        ? url.searchParams.has("turns_cursor") ? json({ detail: { code: status === 401 ? "unauthenticated" : "forbidden" } }, status) : json(page(path)) : undefined;
    };
    show(); await ready(); fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" }));
    await screen.findByText(/工作区.*清空/);
    expect(document.querySelector(".wb-message-history")).toBeNull(); expect(document.body.textContent).not.toContain("分页原问题");
    expect(turnPosts()).toHaveLength(0);
  });

  it("discards an older page when an authoritative refresh finishes first", async () => {
    paginatedHistory(51);
    const pending = deferred<AgentSessionDetail>(), original = WorkbenchAgentApi.prototype.getSession;
    vi.spyOn(WorkbenchAgentApi.prototype, "getSession").mockImplementation(function(this: WorkbenchAgentApi, id, signal, params) {
      return params?.turnsCursor ? pending.promise : original.call(this, id, signal, params);
    });
    show(); await ready(); fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" })); await flush();
    fireEvent.click(within(pageCard(50)).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(calls("/api/agent/sessions/s1")).toHaveLength(2)); await flush();
    await act(async () => pending.resolve({ ...details.s1, turns: [turns["page-0"]], turnsNextCursor: null })); await flush();
    expect(pageCard(0)).toBeNull(); expect(document.querySelectorAll("[data-turn-id]")).toHaveLength(50);
    expect((screen.getByRole("button", { name: "加载更早请求状态" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([401, 403])("clears private memory on SSE %s, then restores DTOs only after same-owner reauthentication", async status => {
    const turn = seed({ state: "running" }, true); let denied = true;
    intercept = path => path === turn.eventsUrl && denied ? json({ detail: { code: status === 401 ? "unauthenticated" : "forbidden" } }, status) : undefined;
    showResearch("/research?project=p1&session=s1");
    await waitFor(() => expect(sessionState?.session).toBeUndefined()); await flush();
    expect(document.querySelector(".wb-agent-workspace")).toBeNull(); expect(document.body.textContent).not.toContain("恢复原问题");
    const count = calls(turn.eventsUrl).length; expect(count).toBe(1); await flush(); expect(calls(turn.eventsUrl)).toHaveLength(count);
    denied = false; serverSession = login();
    await act(async () => { await sessionState!.checkSession(); });
    await screen.findByText("恢复原问题"); await waitFor(() => expect(channels).toHaveLength(1));
    expect(sessionState?.session?.member.user_id).toBe("owner-a"); expect(turnPosts()).toHaveLength(0);
    expect(new Headers(calls(turn.eventsUrl).at(-1)![1]?.headers).has("Last-Event-ID")).toBe(false);
  });
});

describe("conversation project movement", () => {
  function transfer() {
    const data = new Map<string, string>();
    return { setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) ?? "", effectAllowed: "", dropEffect: "" };
  }
  it("drags an ungrouped conversation into a project and persists the target", async () => {
    show(); await ready(); const dataTransfer = transfer();
    const row = screen.getByRole("button", { name: "独立对话" }).closest("li")!;
    const target = screen.getByRole("button", { name: "Project B" }).closest(".wb-agent-project-heading")!;
    fireEvent.dragStart(row, { dataTransfer }); fireEvent.dragOver(target, { dataTransfer });
    expect(target.getAttribute("data-drop-target")).toBe("true"); fireEvent.drop(target, { dataTransfer });
    await waitFor(() => expect(calls("/api/agent/sessions/solo/project", "PATCH")).toHaveLength(1));
    expect(JSON.parse(String(calls("/api/agent/sessions/solo/project", "PATCH")[0][1]?.body))).toEqual({ studyId: "p2", expectedStudyId: null });
    await waitFor(() => expect(screen.getByRole("button", { name: "独立对话" }).closest(".wb-agent-project")?.textContent).toContain("Project B"));
    expect(screen.getByRole("button", { name: "A 第一对话" }).getAttribute("aria-current")).toBe("page");
  });
  it("offers keyboard movement and preserves the original group when the server rejects it", async () => {
    show(); await ready();
    intercept = (path, init) => path === "/api/agent/sessions/solo/project" && init.method === "PATCH" ? json({ detail: { code: "state_conflict", message: "请等待当前回答完成" } }, 409) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "对话操作：独立对话" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：独立对话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p2" } });
    fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
    await waitFor(() => expect(calls("/api/agent/sessions/solo/project", "PATCH")).toHaveLength(1)); await flush();
    expect(screen.getByRole("button", { name: "独立对话" }).closest(".wb-agent-standalone")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain("项目归属已变更");
  });
  it.each(["/research?project=p1&session=s1", "/research?session=s1"])("moves the active conversation out of a project and reloads %s without losing the draft", async path => {
    show(path); await ready(); fireEvent.change(composer(), { target: { value: "还没有发送的问题" } });
    const before = calls("/api/agent/sessions/s1", "GET").length;
    const dataTransfer = transfer(); const row = screen.getByRole("button", { name: "A 第一对话" }).closest("li")!;
    fireEvent.dragStart(row, { dataTransfer }); fireEvent.drop(document.querySelector(".wb-agent-standalone")!, { dataTransfer });
    await waitFor(() => expect(calls("/api/agent/sessions/s1/project", "PATCH")).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "A 第一对话" }).closest(".wb-agent-standalone")).toBeTruthy());
    await waitFor(() => expect(composer().disabled).toBe(false)); expect(composer().value).toBe("还没有发送的问题");
    expect(calls("/api/agent/sessions/s1", "GET")).toHaveLength(before + 1);
    expect(JSON.parse(String(calls("/api/agent/sessions/s1/project", "PATCH")[0][1]?.body))).toEqual({ studyId: null, expectedStudyId: "p1" });
  });
  it("ignores external drag payloads and shows only one sidebar closing control", async () => {
    show(); await ready(); const dataTransfer = transfer(); dataTransfer.setData("application/x-workbench-session", "solo");
    fireEvent.drop(screen.getByRole("button", { name: "Project B" }).closest(".wb-agent-project-heading")!, { dataTransfer });
    expect(calls("/api/agent/sessions/solo/project", "PATCH")).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: /折叠侧栏|关闭项目栏/ })).toHaveLength(1);
  });
});
describe("local file composer integration", () => {
  const sample = (state: LocalFileRecord["state"]): LocalFileRecord => ({ fileId: "f1", filename: "无敏感延迟样例.txt", format: "txt", byteLength: 70, state, phase: state === "processing" ? "queued" : "complete", parseVersion: state === "processing" ? null : "v1", error: null, bindings: [{ bindingId: "b1", scope: "session", sessionId: "s1" }], coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] }, createdAt: 0, updatedAt: 0 });
  it("allows unrelated questions while a file is processing", async () => {
    localFileFixtures = [sample("processing")]; show(); await ready(); await screen.findByLabelText("本轮略过");
    fireEvent.change(composer(), { target: { value: "这轮先问其他资料" } }); fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(turnPosts()).toHaveLength(1);
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).references).toEqual([]);
  });
  it("keeps an explicit skip for the entire turn even if parsing finishes", async () => {
    localFileFixtures = [sample("processing")]; show(); await ready(); await screen.findByLabelText("本轮略过");
    fireEvent.change(composer(), { target: { value: "查找其他资料" } });
    fireEvent.click(screen.getByLabelText("本轮略过"));
    localFileFixtures = [sample("ready")]; fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ excludedFileIds: ["f1"], references: [] });
  });
  it("lets a ready local file and an existing report share one normal message", async () => {
    localFileFixtures = [sample("ready")]; show(); await ready();
    searchMention("文件：");
    fireEvent.click(await screen.findByRole("option", { name: "@文件：无敏感延迟样例.txt" }));
    searchMention("报告：");
    const option = screen.getAllByRole("option").find(item => item.textContent?.includes("@报告："))!; fireEvent.click(option);
    await send("对照报告与本地文件");
    const body = JSON.parse(String(turnPosts()[0][1]?.body)); expect(body.references.map((ref: StructuredReferenceChip) => ref.kind).sort()).toEqual(["local_file", "report"]);
  });
  it("reuses a lost file-session receipt after a route exit and isolates a different editor", async () => {
    const composerDraftStore = createComposerDraftStore();
    const keys: string[] = [];
    intercept = (path, init) => {
      if (path !== "/api/agent/sessions" || init.method !== "POST") return;
      keys.push(JSON.parse(String(init.body)).draftId);
      if (keys.length === 1) return Promise.reject(new TypeError("lost"));
    };
    const upload = () => fireEvent.click(screen.getByRole("button", { name: "上传文献" }));
    const view = show("/research", { composerDraftStore });
    await ready(); upload();
    await waitFor(() => expect(keys.length).toBe(1));
    expect(keys[0]).toBeTruthy();
    view.unmount();
    const retry = show("/research", { composerDraftStore });
    await ready(); upload();
    await screen.findByRole("dialog", { name: "上传文献" });
    expect(keys[1]).toBe(keys[0]);
    retry.unmount();
    show("/research", { composerDraftStore: createComposerDraftStore() });
    await ready(); upload();
    await screen.findByRole("dialog", { name: "上传文献" });
    expect(keys[2]).toBeTruthy();
    expect(keys[2]).not.toBe(keys[0]);
  });
  it("creates a real session before presenting the upload target for a new conversation", async () => {
    show("/research"); await ready(); fireEvent.click(screen.getByRole("button", { name: "上传文献" }));
    await screen.findByRole("dialog", { name: "上传文献" }); expect(calls("/api/agent/sessions", "POST")).toHaveLength(1);
    await waitFor(() => expect(fetcher.mock.calls.some(call => new URL(String(call[0]), "https://fixture.test").searchParams.get("sessionId") === "new1")).toBe(true));
  });
});

it("opens upload after leaving a project without retaining an old session loading flag", async () => {
  let go!: (path: string) => void;
  function NavigationHarness() { go = useNavigate(); return <Harness />; }
  render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><NavigationHarness /></MemoryRouter>);
  await ready(); act(() => go("/research"));
  fireEvent.click(await screen.findByRole("button", { name: "上传文献" }));
  await screen.findByRole("dialog", { name: "上传文献" });
  fireEvent.click(screen.getByRole("button", { name: "关闭上传文献" }));
  await waitFor(() => expect(composer().disabled).toBe(false));
  expect(calls("/api/agent/sessions", "POST")).toHaveLength(1);
});

it("shows a completed turn's deletion notice without retaining the answer excerpt", async () => {
  const gone = recoveryTurn({ state: "completed", settlementState: "settled", sourceNotices: [{ fileId: "f1", sourceState: "deleted", message: "来源已删除" }] });
  details.s1 = { ...details.s1, turns: [gone], messages: [{ messageId: gone.userMessageId!, turnId: gone.turnId, sessionId: "s1", role: "user", body: "核对来源", sourceRefs: [], createdAt: stamp }, { messageId: "deleted-answer", turnId: gone.turnId, sessionId: "s1", role: "assistant", body: "OLD EXCERPT", sourceRefs: [], sourceRedacted: true, createdAt: stamp }] };
  show(); await ready(); expect(screen.getByText("来源已删除")).toBeTruthy(); expect(screen.queryByText("OLD EXCERPT")).toBeNull();
});

describe("separate upload and management routes", () => {
  const sample: LocalFileRecord = { fileId: "ui1", filename: "已有文献.txt", format: "txt", byteLength: 42, state: "ready", phase: "complete", parseVersion: "v1", error: null,
    bindings: [{ bindingId: "b1", scope: "session", sessionId: "s1" }], coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] }, createdAt: 0, updatedAt: 0 };
  function localApi() {
    const records = new Map<string, LocalFileRecord>();
    const client = {
      clear: vi.fn(), quota: vi.fn().mockResolvedValue({ limits: { singleFileBytes: { pdf: 20971520, txt: 2097152, md: 2097152, html: 2097152 }, accountBytes: 209715200, accountFiles: 100 }, usage: { bytes: 0, files: 0 }, remaining: { bytes: 209715200, files: 100 } }),
      list: vi.fn().mockImplementation(async () => ({ files: localFileFixtures, total: localFileFixtures.length })),
      composerFiles: vi.fn().mockImplementation(async () => localFileFixtures),
      upload: vi.fn<WorkbenchLocalFilesApi["upload"]>().mockImplementation(async (file, target, _key, _progress, _signal, referenceSession) => {
        const record: LocalFileRecord = { ...sample, filename: file.name, fileId: file.name, state: "processing", phase: "queued", parseVersion: null,
          bindings: target.studyId ? [{ bindingId: file.name, scope: "study", studyId: target.studyId }] : [{ bindingId: file.name, scope: "session", sessionId: target.sessionId }] };
        if (referenceSession) {
          const saved = savedMaterials[referenceSession] ??= [];
          if (!saved.some(ref => ref.fileId === record.fileId)) saved.push({
            id: "local:" + record.fileId, kind: "local_file", fileId: record.fileId, label: file.name, parseVersion: "v1" });
        }
        records.set(record.fileId, record); return { file: record, reused: false };
      }),
      detail: vi.fn().mockImplementation(async (id: string) => ({ ...records.get(id)!, state: "ready", phase: "complete", parseVersion: "v1" })),
    };
    return client;
  }

  it("keeps focus in the upload dialog, skips the hidden file input, and closes with Escape", async () => {
    localFileFixtures = [sample]; show(); await ready();
    const trigger = screen.getByRole("button", { name: "上传文献" }); trigger.focus(); fireEvent.click(trigger);
    await act(async () => { await import("./WorkbenchLocalFileUploadPanel"); });
    const dialog = await screen.findByRole("dialog", { name: "上传文献" });
    await within(dialog).findByText(/TXT 2.0 MiB/);
    expect(dialog.contains(document.activeElement)).toBe(true); expect(document.activeElement).not.toBe(within(dialog).getByLabelText("选择本地文献文件"));
    expect(within(dialog).queryByRole("article", { name: sample.filename })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /返回/ })).toBeNull();
    const last = within(dialog).getByRole("button", { name: "上传并引用" }), first = within(dialog).getByRole("button", { name: "关闭上传文献" });
    last.focus(); fireEvent.keyDown(last, { key: "Tab" }); expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true }); expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Escape" }); await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("uses the same upload flow from management, keeps the selected scope, and returns focus to management", async () => {
    const files = localApi(); localFileFixtures = [sample];
    show(undefined, { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    const trigger = screen.getByRole("button", { name: "使用范围" }); trigger.focus(); openSources(); fireEvent.click(screen.getByRole("button", { name: "文件管理" }));
    // The dialog shell appears before its lazy panels are ready.
    await act(async () => { await import("./WorkbenchLocalFilesPanel"); });
    const manager = await screen.findByRole("dialog", { name: "文件管理" });
    const card = await within(manager).findByRole("article", { name: sample.filename });
    expect(within(card).queryByRole("button", { name: "删除文件" })).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: /展开/ }));
    expect(within(card).getByRole("button", { name: "引用本文件" })).toBeTruthy();
    const upload = within(manager).getByRole("button", { name: "上传文献" }); upload.focus(); fireEvent.click(upload);
    await act(async () => { await import("./WorkbenchLocalFileUploadPanel"); });
    let dialog = await screen.findByRole("dialog", { name: "上传文献" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect((within(dialog).getByRole("combobox", { name: "上传目标" }) as HTMLSelectElement).value).toBe("study");
    dialog = await screen.findByRole("dialog", { name: "上传文献" }); await within(dialog).findByText(/TXT 2.0 MiB/);
    fireEvent.change(within(dialog).getByLabelText("选择本地文献文件"), { target: { files: [new File(["sample"], "项目文献.txt")] } });
    await within(dialog).findByText("解析已完成，可以在问答中引用。");
    expect(files.upload.mock.calls[0][1]).toEqual({ studyId: "p1" });
    expect((within(dialog).getByRole("combobox", { name: "上传目标" }) as HTMLSelectElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "返回文件管理" }));
    const returned = await screen.findByRole("dialog", { name: "文件管理" });
    expect(returned.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" }); await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("opens a project-scoped upload from the materials panel without creating a session", async () => {
    const evidence = deferred<Response>();
    intercept = path => path.split("?")[0].endsWith("/projects/p1/evidence") ? evidence.promise : undefined;
    const files = localApi(); show("/research?project=p1", { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    openReportPane();
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const panel = within(screen.getByRole("tabpanel", { name: "项目资料" }));
    fireEvent.click(await panel.findByText("添加资料"));
    const upload = () => panel.getByRole("button", { name: "上传文献" }) as HTMLButtonElement;
    await waitFor(() => expect(upload().disabled).toBe(true));
    await act(async () => evidence.resolve(json({ items: [], nextCursor: null })));
    await waitFor(() => expect(upload().disabled).toBe(false));
    fireEvent.click(upload());
    const dialog = within(await screen.findByRole("dialog", { name: "上传文献" }));
    await dialog.findByText("本项目的对话可用 · Project A");
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
  });
  it("uploads project material to the project without creating a conversation", async () => {
    const files = localApi(); show("/research?project=p1", { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    openSources(); fireEvent.click(screen.getByRole("button", { name: "项目资料" }));
    const project = await screen.findByRole("dialog", { name: "项目资料" });
    fireEvent.click(await within(project).findByRole("button", { name: "上传文献" }));
    const dialog = await screen.findByRole("dialog", { name: "上传文献" }); await within(dialog).findByText(/TXT 2.0 MiB/);
    expect(within(dialog).getByText("本项目的对话可用 · Project A")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("选择本地文献文件"), { target: { files: [new File(["project"], "项目资料.txt")] } });
    await within(dialog).findByText("解析已完成，可以在问答中引用。");
    expect(files.upload.mock.calls[0][1]).toEqual({ studyId: "p1" }); expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(within(dialog).queryByRole("button", { name: "加入已选资料" })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    const returned = await screen.findByRole("dialog", { name: "项目资料" }); expect(returned.contains(document.activeElement)).toBe(true);
  });

  it("defaults management uploads to an empty project's scope and creates a conversation only when selected", async () => {
    const files = localApi(); show("/research?project=p1", { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    openSources(); fireEvent.click(screen.getByRole("button", { name: "文件管理" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "文件管理" })).getByRole("button", { name: "上传文献" }));
    const dialog = await screen.findByRole("dialog", { name: "上传文献" });
    expect((within(dialog).getByRole("combobox", { name: "上传目标" }) as HTMLSelectElement).value).toBe("study");
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "上传目标" }), { target: { value: "session" } });
    await waitFor(() => expect((screen.getByRole("combobox", { name: "上传目标" }) as HTMLSelectElement).value).toBe("session"));
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("session=new1"));
    expect(screen.getByRole("dialog", { name: "上传文献" }).contains(document.activeElement)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "返回文件管理" }));
    const manager = await screen.findByRole("dialog", { name: "文件管理" }); expect(manager.contains(document.activeElement)).toBe(true);
  });

  it("defaults management uploads to the verified project while session details load", async () => {
    let go!: (path: string) => void;
    function NavigationHarness() { go = useNavigate(); return <Harness />; }
    render(<MemoryRouter initialEntries={["/research?session=solo"]}><NavigationHarness /></MemoryRouter>); await ready();
    const detail = deferred<Response>();
    intercept = path => new URL(path, "https://fixture.test").pathname === "/api/agent/sessions/s3" ? detail.promise : undefined;
    act(() => go("/research?project=p2&session=s3"));
    await waitFor(() => expect(composer().disabled).toBe(true));
    openSources(); fireEvent.click(screen.getByRole("button", { name: "文件管理" }));
    const manager = await screen.findByRole("dialog", { name: "文件管理" });
    const upload = within(manager).getByRole("button", { name: "上传文献" }) as HTMLButtonElement;
    expect(upload.disabled).toBe(false); fireEvent.click(upload);
    const dialog = await screen.findByRole("dialog", { name: "上传文献" });
    expect(within(dialog).getByRole("combobox", { name: "上传目标" })).toHaveProperty("value", "study");
    await act(async () => detail.resolve(json(details.s3)));
    expect(within(dialog).getByText("仅此对话 · B 对话")).toBeTruthy();
    expect(screen.queryByText(/请先重新读取并确认当前项目的对话/)).toBeNull();
    expect(calls("/api/agent/sessions/s3", "GET")).toHaveLength(1); expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
  });

  it("allows a verified project upload while its conversation details are still loading", async () => {
    let go!: (path: string) => void;
    function NavigationHarness() { go = useNavigate(); return <Harness />; }
    render(<MemoryRouter initialEntries={["/research?session=solo"]}><NavigationHarness /></MemoryRouter>); await ready();
    const detail = deferred<Response>();
    intercept = path => new URL(path, "https://fixture.test").pathname === "/api/agent/sessions/s3" ? detail.promise : undefined;
    act(() => go("/research?project=p2&session=s3"));
    await waitFor(() => expect(composer().disabled).toBe(true));
    openSources(); fireEvent.click(screen.getByRole("button", { name: "项目资料" }));
    const project = await screen.findByRole("dialog", { name: "项目资料" });
    const upload = within(project).getByRole("button", { name: "上传文献" }) as HTMLButtonElement;
    expect(upload.disabled).toBe(false); fireEvent.click(upload);
    const dialog = await screen.findByRole("dialog", { name: "上传文献" });
    expect(within(dialog).getByText("本项目的对话可用 · Project B")).toBeTruthy();
    await act(async () => detail.resolve(json(details.s3)));
    expect(screen.getByRole("dialog", { name: "上传文献" })).toBeTruthy();
    expect(screen.queryByText(/请先重新读取并确认当前项目的对话/)).toBeNull();
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
  });

  it("does not reload conversation history for every uploaded or processed file", async () => {
    const files = localApi(); show(undefined, { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    fireEvent.click(screen.getByRole("button", { name: "上传文献" }));
    const dialog = await screen.findByRole("dialog", { name: "上传文献" }); await within(dialog).findByText(/TXT 2.0 MiB/);
    const before = calls("/api/agent/sessions/s1", "GET").length;
    fireEvent.change(within(dialog).getByLabelText("选择本地文献文件"), { target: { files: ["a", "b", "c"].map(name => new File([name], `${name}.txt`)) } });
    await waitFor(() => expect(within(dialog).getAllByText("解析已完成，可以在问答中引用。")).toHaveLength(3));
    const choices = within(dialog).getAllByRole("checkbox", { name: /已选资料/ });
    await waitFor(() => expect(choices.map(item => (item as HTMLInputElement).checked)).toEqual([true, true, true]));
    fireEvent.click(choices[1]);
    expect(document.querySelector('[data-ref-id="local:b.txt"]')).toBeNull();
    expect(files.upload).toHaveBeenCalledTimes(3); expect(files.detail).toHaveBeenCalledTimes(3);
    expect(calls("/api/agent/sessions/s1", "GET")).toHaveLength(before);
    expect(files.upload.mock.calls.every(call => call[1].studyId === "p1" && !call[1].sessionId)).toBe(true);
  });

  async function readyUpload(name: string) {
    fireEvent.click(screen.getByRole("button", { name: "上传文献" }));
    const dialog = await screen.findByRole("dialog", { name: "上传文献" });
    await within(dialog).findByText(/TXT 2.0 MiB/);
    fireEvent.change(within(dialog).getByLabelText("选择本地文献文件"), { target: { files: [new File(["sample"], name)] } });
    await within(dialog).findByText("解析已完成，可以在问答中引用。");
    return dialog;
  }

  it("keeps verified upload separate from a conflicting external chapter version", async () => {
    const files = localApi();
    savedMaterials.s1 = [sectionRef];
    show(undefined, { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    fireEvent.change(composer(), { target: { value: "保留原章节" } });
    const dialog = await readyUpload("new.txt");
    savedMaterials.s1 = savedMaterials.s1.map(ref => ref.id === sectionRef.id ? { ...ref, reportVersion: "external" } : ref);
    const before = calls(/s1\/materials$/, "PATCH").length;
    files.detail.mockResolvedValueOnce({ ...sample, fileId: "new.txt", filename: "new.txt", parseVersion: "real-v8" });
    fireEvent.click(within(dialog).getByRole("button", { name: "加入已选资料" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByText("检测到会话资料已在其他位置更新");
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(turnPosts()).toHaveLength(0);
    expect(calls(/s1\/materials$/, "PATCH")).toHaveLength(before);
    expect(composer().value).toBe("保留原章节");
    expect(document.querySelectorAll('[data-ref-id="local:new.txt"]')).toHaveLength(1);
    expect(document.querySelector(`[data-ref-id="${sectionRef.id}"]`)).toBeTruthy();
  });

  it("adds the freshly verified upload version, preserves draft and other references, deduplicates, and waits for Send", async () => {
    const files = localApi(); show(undefined, { localFilesApi: files as unknown as WorkbenchLocalFilesApi,
      initialSelection: { id: "keep-selection", reference: sectionRef, quote: "保留选文" } }); await ready();
    fireEvent.change(composer(), { target: { value: "还没有发送的草稿" } });
    let dialog = await readyUpload("new.txt");
    files.detail.mockResolvedValueOnce({ ...sample, fileId: "new.txt", filename: "new.txt", parseVersion: "real-v7" });
    fireEvent.click(within(dialog).getByRole("button", { name: "加入已选资料" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(composer().value).toBe("还没有发送的草稿"); await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(document.querySelectorAll('[data-ref-id="local:new.txt"]')).toHaveLength(1);
    expect(document.querySelectorAll(`[data-ref-id="${sectionRef.id}"]`)).toHaveLength(1);
    expect(files.detail).toHaveBeenLastCalledWith("new.txt", { sessionId: "s1" }, expect.any(AbortSignal));
    expect(turnPosts()).toHaveLength(0);
    dialog = await readyUpload("new.txt");
    files.detail.mockResolvedValueOnce({ ...sample, fileId: "new.txt", filename: "new.txt", parseVersion: "real-v8" });
    fireEvent.click(within(dialog).getByRole("button", { name: "加入已选资料" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.querySelectorAll('[data-ref-id="local:new.txt"]')).toHaveLength(1);
    expect(composer().value).toBe("还没有发送的草稿"); expect(turnPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ message: "还没有发送的草稿", references: [sectionRef,
      { id: "local:new.txt", kind: "local_file", label: "new.txt", fileId: "new.txt", parseVersion: "real-v8" }] });
  });

  it("explicit upload selection cancels only that file's skip, retaining other skipped files", async () => {
    const files = localApi();
    localFileFixtures = ["new.txt", "other.txt"].map(id => ({ ...sample, fileId: id, filename: id, state: "processing", phase: "queued", parseVersion: null }));
    show(undefined, { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    for (const box of await screen.findAllByLabelText("本轮略过")) fireEvent.click(box);
    localFileFixtures = localFileFixtures.map(record => record.fileId === "new.txt" ? { ...record, state: "ready", phase: "complete", parseVersion: "v1" } : record);
    const dialog = await readyUpload("new.txt"); fireEvent.click(within(dialog).getByRole("button", { name: "加入已选资料" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByLabelText("本轮略过") as HTMLInputElement).checked).toBe(true); expect(turnPosts()).toHaveLength(0);
    await send("只引用明确选择的文件");
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ excludedFileIds: ["other.txt"], references: [{ fileId: "new.txt", parseVersion: "v1" }] });
  });

  it("verifies a project upload against the current conversation without adding or changing bindings", async () => {
    const files = localApi(); show(undefined, { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    openSources(); fireEvent.click(screen.getByRole("button", { name: "项目资料" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "项目资料" })).getByRole("button", { name: "上传文献" }));
    const dialog = await screen.findByRole("dialog", { name: "上传文献" }); await within(dialog).findByText(/TXT 2.0 MiB/);
    fireEvent.change(within(dialog).getByLabelText("选择本地文献文件"), { target: { files: [new File(["project"], "project.txt")] } });
    fireEvent.click(await within(dialog).findByRole("button", { name: "加入已选资料" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(files.upload.mock.calls[0][1]).toEqual({ studyId: "p1" });
    expect(files.detail).toHaveBeenLastCalledWith("project.txt", { sessionId: "s1" }, expect.any(AbortSignal));
    expect(calls(/\/bindings/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
    expect(document.querySelectorAll('[data-ref-id="local:project.txt"]')).toHaveLength(1);
  });

  it.each(["processing", "failed", "deleted", "no-version", "revoked"])("does not cite a formerly ready upload after fresh check returns %s", async state => {
    const files = localApi(); show(undefined, { localFilesApi: files as unknown as WorkbenchLocalFilesApi }); await ready();
    fireEvent.change(composer(), { target: { value: "保留草稿" } });
    const dialog = await readyUpload("new.txt");
    if (state === "revoked") files.detail.mockRejectedValueOnce(new AgentApiError("范围已撤销", "file_scope_unavailable", 403));
    else files.detail.mockResolvedValueOnce({ ...sample, fileId: "new.txt", state: state === "no-version" ? "ready" : state, parseVersion: state === "no-version" ? null : "v1" });
    fireEvent.click(within(dialog).getByRole("button", { name: "加入已选资料" }));
    await within(dialog).findByRole("alert");
    expect(screen.getByRole("dialog", { name: "上传文献" })).toBeTruthy();
    expect(document.querySelectorAll('[data-ref-id="local:new.txt"]')).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭上传文献" }));
    await waitFor(() => expect(composer().value).toBe("保留草稿"));
  });

  it("ignores a late scope verification after switching conversations", async () => {
    const files = localApi(); let go!: (path: string) => void;
    function NavigationHarness() { go = useNavigate(); return <Harness overrides={{ localFilesApi: files as unknown as WorkbenchLocalFilesApi }} />; }
    render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><NavigationHarness /></MemoryRouter>); await ready();
    fireEvent.change(composer(), { target: { value: "A 的未发送草稿" } });
    const dialog = await readyUpload("new.txt"), verification = deferred<LocalFileRecord>();
    files.detail.mockReturnValueOnce(verification.promise);
    fireEvent.click(within(dialog).getByRole("button", { name: "加入已选资料" }));
    act(() => go("/research?project=p2&session=s3")); await waitFor(() => expect(composer().disabled).toBe(false));
    await act(async () => verification.resolve({ ...sample, fileId: "new.txt", filename: "new.txt" }));
    expect(document.querySelectorAll('[data-ref-id="local:new.txt"]')).toHaveLength(0); expect(composer().value).toBe("");
    act(() => go("/research?project=p1&session=s1")); await waitFor(() => expect(composer().value).toBe("A 的未发送草稿"));
    // The upload itself was linked to A by the server before navigation.
    expect(document.querySelectorAll('[data-ref-id="local:new.txt"]')).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
  });

  it("retains the local literature citation route after separating upload", async () => {
    localFileFixtures = [sample]; show(); await ready();
    openSources(); fireEvent.click(screen.getByRole("button", { name: "本地文献与笔记" }));
    const dialog = await screen.findByRole("dialog", { name: "本地文献与引用" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /展开/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "引用本文件" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await send("引用这份文献");
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).references).toEqual([{ id: "local:ui1", kind: "local_file", label: sample.filename, fileId: "ui1", parseVersion: "v1" }]);
  });
});

describe("answer outcome display and reload (#238)", () => {
  const warning = "未生成综合回答，以下仅为检索材料。";
  it.each(["synthesized", "retrieval_only"] as const)("renders %s during streaming and after a fresh mount", async answerKind => {
    const first = show();
    const channel = await send();
    const body = "资料中提到 CitationError。";
    const message = { role: "assistant" as const, messageId: "a1", turnId: "t1", sessionId: "s1", body, sourceRefs: [], createdAt: stamp, answerKind };
    await emit(channel, "message.delta", { messageId: "a1", text: body,
      ...(answerKind === "retrieval_only" ? { answerKind } : {}) }, 1);
    const assertOutcome = () => {
      expect(screen.getByText(body)).toBeTruthy();
      expect(!!screen.queryByText(warning)).toBe(answerKind === "retrieval_only");
      expect(!!screen.queryByText(/核对本次用量后/)).toBe(answerKind === "retrieval_only");
    };
    assertOutcome();
    if (answerKind === "synthesized") await emit(channel, "message.delta", { messageId: "a1", text: "", answerKind }, 2);
    details.s1.messages.push(message);
    Object.assign(turns.t1, { state: "completed", settlementState: "settled" });
    await emit(channel, "turn.completed", { status: "completed", settlementState: "settled" }, answerKind === "synthesized" ? 3 : 2);
    assertOutcome();
    first.unmount();
    const reads = calls("/api/agent/sessions/s1", "GET").length;
    show(); await ready(); await screen.findByText(body);
    assertOutcome();
    expect(calls("/api/agent/sessions/s1", "GET").length).toBeGreaterThan(reads);
    expect(turnPosts()).toHaveLength(1);
    expect(channels).toHaveLength(1);
  });
  it.each(["synthesized", "retrieval_only"] as const)("keeps %s in indexed answers without resending or exposing revoked content", async answerKind => {
    const first = show();
    const channel = await send();
    const body = "分段材料";
    const message = {role:"assistant" as const, messageId:"a1", turnId:"t1",sessionId:"s1",body,sourceRefs:[],createdAt:stamp,
      paragraphs:[{text:body,citations:[]}], answerKind};
    await emit(channel, "message.delta", {messageId:"a1", text:body, paragraphIndex:0}, 1);
    await emit(channel, "message.delta", {messageId:"a1", text:"",answerKind}, 2);
    const check = () => {
      expect(screen.getByText(body).closest("[data-paragraph-index]")).toBeTruthy();
      expect(screen.queryAllByText(warning)).toHaveLength(answerKind === "retrieval_only" ? 1 : 0);
    };
    check();
    details.s1.messages.push(message);
    Object.assign(turns.t1,{state:"completed",settlementState:"settled"});
    await emit(channel,"turn.completed",{status:"completed",settlementState:"settled"},3);
    check();
    first.unmount();
    const reopened = show(); await ready(); check(); reopened.unmount();
    Object.assign(message,{sourceRedacted:true,body:"",paragraphs:[]});
    show(); await ready();
    expect(screen.queryByText(body)).toBeNull();
    expect(screen.queryByText(warning)).toBeNull();
    expect(turnPosts()).toHaveLength(1);
    expect(channels).toHaveLength(1);
  });
  it("does not infer a downgrade for a legacy answer or a plain failure", async () => {
    const bodies = ["历史检索材料", "服务暂不可用"];
    details.s1.messages = bodies.map((body,i) => ({
      role:"assistant" as const, messageId:"legacy"+i, turnId:"older"+i,sessionId:"s1",body,sourceRefs:[],createdAt:stamp,
    }));
    show(); await ready();
    for (const body of bodies) expect(screen.getByText(body)).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
    expect(turnPosts()).toHaveLength(0);
  });
  it("keeps an interrupted partial answer failed and never retries it on reopen", async () => {
    const first = show();
    const channel = await send();
    await emit(channel, "message.delta", { messageId: "a1", text: "部分比较" }, 1);
    Object.assign(turns.t1, { state: "failed", errorCode: "provider_unavailable", settlementState: "pending" });
    await emit(channel, "turn.completed", { status: "failed", settlementState: "pending" }, 2);
    expect(await screen.findByRole("heading", { name: "失败" })).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
    first.unmount();
    show(); await ready();
    expect(await screen.findByRole("heading", { name: "失败" })).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.getByText(/手动重试/)).toBeTruthy();
    expect(turnPosts()).toHaveLength(1);
    expect(channels).toHaveLength(1);
  });
});

describe("issue 242 project report synchronization", () => {
  it.each([false, true])("publishes a materials-only report after polling and shares the pending read on return (existing=%s)", async existing => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    jobs = existing ? [{ ...report("old"), query: "旧报告" }] : [];
    cards = [researchCard({ status: "confirmed", progressPhase: "searching", jobId: "fresh", reportReady: false })];
    show(); await ready();
    const list = vi.mocked(api.jobs);
    expect(list).toHaveBeenCalledTimes(1);
    const pending = deferred<Awaited<ReturnType<WorkbenchApi["jobs"]>>>();
    list.mockImplementationOnce(() => pending.promise);
    jobs.push({ ...report("fresh", "p1", 2), query: "新材料报告" });
    cards = [researchCard({ status: "confirmed", progressPhase: "ready", jobId: "fresh", reportReady: true,
      qualityStatus: "unavailable", bodyProduced: false,
      evidence: { papersRetrieved: 0, papersRead: 0, directSources: 0, relatedSources: 0 },
      reasonCodes: ["empty_synthesis"], missingRequirements: [], nextActions: [] })];
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    const open = await screen.findByRole("button", { name: "查看已有材料" });
    expect(screen.getByText("本次未形成有证据支持的实质正文。")).toBeTruthy();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    fireEvent.click(open); await flush();
    expect(screen.getByRole("option", { name: /新材料报告/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回项目报告" })); await flush();
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("尚未生成报告")).toBeNull();
    if (existing) expect(screen.getByRole("button", { name: /报告 #1 · 旧报告/ })).toBeTruthy();
    await act(async () => pending.resolve({ items: jobs, total: jobs.length, offset: 0, limit: 20 }));
    expect(await screen.findByRole("button", { name: /报告 #2 · 新材料报告/ })).toBeTruthy();
    if (existing) expect(screen.getByRole("button", { name: /报告 #1 · 旧报告/ })).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
    expect(turnPosts()).toHaveLength(0);
    expect(confirmations()).toHaveLength(0);
  });

  it("shows new reports without opening the reader and coalesces cards that finish during the initial read", async () => {
    const stale = deferred<Awaited<ReturnType<WorkbenchApi["jobs"]>>>();
    vi.mocked(api.jobs).mockImplementationOnce(() => stale.promise);
    jobs = [report("one"), report("two", "p1", 2)];
    cards = jobs.map(job => researchCard({ callId: job.id, jobId: job.id, status: "confirmed", reportReady: true }));
    show(); await ready();
    expect(vi.mocked(api.jobs)).toHaveBeenCalledTimes(1);
    await act(async () => stale.resolve({ items: [{ ...jobs[0], status: "queued" }], total: 1, offset: 0, limit: 20 }));
    await openReportHistory();
    expect(await screen.findByRole("button", { name: /报告 #1 · 同名报告/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /报告 #2 · 同名报告/ })).toBeTruthy();
    expect(vi.mocked(api.jobs)).toHaveBeenCalledTimes(2);
    expect(api.ownerReport).not.toHaveBeenCalled();
  });

  it("revalidates on return without a card event and retries a failed read while retaining old reports", async () => {
    jobs = [{ ...report(), query: "旧报告" }];
    show("/research?project=p1&session=s1&job=j1"); await ready();
    jobs.push({ ...report("later", "p1", 2), query: "稍后生成的报告" });
    vi.mocked(api.jobs).mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "返回项目报告" })); await flush();
    expect(await screen.findByRole("button", { name: "重试同步" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /报告 #1 · 旧报告/ })).toBeTruthy();
    expect(screen.queryByText("尚未生成报告")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试同步" })); await flush();
    expect(screen.getByRole("button", { name: /报告 #2 · 稍后生成的报告/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试同步" })).toBeNull();
    expect(vi.mocked(api.jobs)).toHaveBeenCalledTimes(3);
  });

  it("catches up when a direct reader returns during an older list request", async () => {
    const stale = deferred<Awaited<ReturnType<WorkbenchApi["jobs"]>>>();
    vi.mocked(api.jobs).mockImplementationOnce(() => stale.promise);
    jobs = [{ ...report("fresh"), query: "刚生成的报告" }];
    show("/research?project=p1&session=s1&job=fresh"); await ready();
    await screen.findByRole("option", { name: /刚生成的报告/ });
    fireEvent.click(screen.getByRole("button", { name: "返回项目报告" })); await flush();
    expect(vi.mocked(api.jobs)).toHaveBeenCalledTimes(1);
    await act(async () => stale.resolve({ items: [], total: 0, offset: 0, limit: 20 }));
    expect(await screen.findByRole("button", { name: /报告 #1 · 刚生成的报告/ })).toBeTruthy();
    expect(vi.mocked(api.jobs)).toHaveBeenCalledTimes(2);
  });

  it("ignores a late synchronization reply after switching to another project", async () => {
    jobs = [report(), { ...report("b", "p2"), query: "B 的报告" }];
    show("/research?project=p1&session=s1&job=j1"); await ready();
    const late = deferred<Awaited<ReturnType<WorkbenchApi["jobs"]>>>();
    vi.mocked(api.jobs).mockImplementationOnce(() => late.promise);
    fireEvent.click(screen.getByRole("button", { name: "返回项目报告" })); await flush();
    const oldSignal = vi.mocked(api.jobs).mock.calls.at(-1)![2];
    fireEvent.click(screen.getByRole("button", { name: "B 对话" })); await flush();
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => late.resolve({ items: [report("late")], total: 1, offset: 0, limit: 20 }));
    await openReportHistory();
    expect(screen.getByRole("button", { name: /报告 #1 · B 的报告/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /报告 #1 · 同名报告/ })).toBeNull();
  });

  it("keeps archived and deleted jobs out of the paginated online list", async () => {
    const first = report("r1");
    const second = report("r2", "p1", 2);
    const gone = { ...report("gone", "p1", 3), deleteState: "complete" as const };
    const archived = { ...report("arch", "p1", 4), reportExpired: true };
    vi.mocked(api.archives).mockResolvedValue({ items: [
      { reportId: "arch", studyId: "p1", studyName: "Project A", number: 4, userReadableUntil: stamp, archivedAt: stamp, deleteState: "none" },
      { reportId: "gone", studyId: "p1", number: 3, userReadableUntil: stamp, archivedAt: stamp, deleteState: "complete" },
    ] });
    vi.mocked(api.jobs).mockImplementation(async (_id, offset = 0) => ({
      items: offset === 0 ? [first, gone] : [gone, second, archived], total: 4, offset, limit: 3,
    }));
    show(); await ready();
    expect(vi.mocked(api.jobs).mock.calls.map(call => call[1])).toEqual([0, 2]);
    await openReportHistory();
    const list = within(document.querySelector(".wb-project-report-list") as HTMLElement);
    expect(list.getAllByRole("button")).toHaveLength(2);
    expect(list.getByRole("button", { name: /报告 #1/ })).toBeTruthy();
    expect(list.getByRole("button", { name: /报告 #2/ })).toBeTruthy();
    const search = screen.getByRole("searchbox", { name: "搜索报告名称" });
    fireEvent.change(search, { target: { value: "不存在的题目" } });
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(list.getAllByRole("button")).toHaveLength(2);
    fireEvent.change(search, { target: { value: "同名" } });
    fireEvent.click(screen.getByRole("button", { name: "已归档" }));
    const archivedRow = await screen.findByTestId("archive-arch");
    expect(screen.queryByTestId("archive-gone")).toBeNull();
    expect(screen.getByRole("searchbox", { name: "搜索项目或报告编号" })).toHaveProperty("value", "");
    fireEvent.click(within(archivedRow).getByText(/Project A/));
    expect(within(archivedRow).getByRole("button", { name: /删除归档报告 #4/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "在线" }));
    expect(screen.getByRole("searchbox", { name: "搜索报告名称" })).toHaveProperty("value", "同名");
  });

  it("ignores a late terminal research card after leaving its project", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    jobs = [{ ...report("b", "p2"), query: "B 的报告" }];
    cards = [researchCard({ status: "confirmed", progressPhase: "searching", jobId: "a" })];
    show(); await ready();
    const late = deferred<Response>();
    intercept = path => path === "/api/agent/sessions/s1/research-cards" ? late.promise : undefined;
    const previousReads = calls("/api/agent/sessions/s1/research-cards").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(calls("/api/agent/sessions/s1/research-cards")).toHaveLength(previousReads + 1);
    fireEvent.click(screen.getByRole("button", { name: "B 对话" })); await flush();
    const finished = researchCard({ status: "confirmed", progressPhase: "ready", jobId: "a", reportReady: true, query: "A 的迟到材料" });
    await act(async () => late.resolve(json({ sessionId: "s1", cards: [finished] })));
    expect(screen.queryByText("A 的迟到材料")).toBeNull();
    await openReportHistory();
    expect(screen.getByRole("button", { name: /报告 #1 · B 的报告/ })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "研究进度" })).toBeNull();
  });
});

describe("report origin navigation", () => {
  it("restores both drafts and navigates to the exact generating call", async () => {
    jobs[0] = { ...jobs[0], deleteState: "none" };
    cards = [researchCard({ status: "confirmed", jobId: "j1", jobStatus: "complete", reportReady: true })];
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin"
      ? json({ source: { sessionId: "s1", projectId: "p1", callId: "call1" } }) : undefined;
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "origin draft" } });
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    fireEvent.change(composer(), { target: { value: "current draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Project A" })); await flush();
    // Use the actual project report list and its open action.
    openReportPane();
    await openReportHistory();
    const reportList = await screen.findByRole("button", { name: "报告 #1 · 同名报告" });
    fireEvent.click(reportList);
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s1"));
    await ready();
    expect(composer().value).toBe("origin draft");
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[data-call-id="call1"]')));
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    expect(composer().value).toBe("current draft");
    expect(turnPosts()).toHaveLength(0);
  });
  it("Fix4 opens a verified report source with its cards already loaded after a delayed source read", async () => {
    const sourceCards = deferred<Response>();
    cards = [researchCard({ status: "confirmed", jobId: "j1", jobStatus: "complete", reportReady: true })];
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin"
      ? json({ source: { sessionId: "s1", projectId: "p1", callId: "call1" } })
      : path === "/api/agent/sessions/s1/research-cards" ? sourceCards.promise : undefined;
    show("/research?project=p1&job=j1"); await ready();
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    await waitFor(() => expect(calls("/api/agent/sessions/s1/research-cards")).toHaveLength(1));
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&job=j1");
    await act(async () => sourceCards.resolve(json({ sessionId: "s1", cards })));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s1"));
    expect(screen.getByRole("region", { name: "研究进度" })).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
  it.each(["/research?project=p1&job=j1", "/research?project=p1&session=s1&job=j1"])("opens the source from %s", async path => {
    cards = [researchCard({ status: "confirmed", jobId: "j1", jobStatus: "complete", reportReady: true })];
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin"
      ? json({ source: { sessionId: "s1", projectId: "p1", callId: "call1" } }) : undefined;
    show(path); await ready();
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s1"));
    await screen.findByRole("region", { name: "研究进度" });
  });
  it("opens the generating conversation in its current project after reassignment", async () => {
    sessions = sessions.map(item => item.sessionId === "s1" ? { ...item, studyId: "p2" } : item);
    details.s1 = { ...details.s1, studyId: "p2" };
    cards = [researchCard({ status: "confirmed", jobId: "j1", jobStatus: "complete", reportReady: true })];
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin"
      ? json({ source: { sessionId: "s1", projectId: "p2", callId: "call1" } }) : undefined;
    show("/research?project=p1&session=s2&job=j1");
    await ready();
    fireEvent.change(composer(), { target: { value: "project A draft" } });
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p2&session=s1"));
    await screen.findByRole("region", { name: "研究进度" });
    expect(composer().value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" }));
    await ready();
    expect(composer().value).toBe("project A draft");
  });

  it("keeps each project's references with its own draft when opening an origin", async () => {
    jobs.push(report("j3", "p2", 3));
    const otherReference = { ...sectionRef, id: "section:j3:other", reportId: "j3", studyId: "p2" };
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin"
      ? json({ source: { sessionId: "s1", projectId: "p1", callId: "call1" } }) : undefined;
    let navigate!: ReturnType<typeof useNavigate>;
    function RouteControl() { navigate = useNavigate(); return <Harness overrides={{ renderReportPanel: reportRenderer }} />; }
    render(<MemoryRouter initialEntries={["/research?project=p1&session=s1&job=j1"]}><RouteControl /></MemoryRouter>);
    await ready();
    await waitFor(() => expect(reportSlot?.job?.id).toBe("j1"));
    act(() => reportSlot!.agent.onAskAgentAboutSection!({ reference: sectionRef, promptDraft: "project A draft" }));
    expect(document.querySelector('[data-ref-id="section:j1:version-7:stable-section"]')).toBeTruthy();

    act(() => navigate("/research?project=p2&session=s3&job=j3"));
    await ready();
    await waitFor(() => expect(reportSlot?.job?.id).toBe("j3"));
    act(() => reportSlot!.agent.onAskAgentAboutSection!({ reference: otherReference, promptDraft: "project B draft" }));
    expect(document.querySelector('[data-ref-id="section:j3:other"]')).toBeTruthy();
    act(() => navigate("/research?project=p2&session=s3&job=j1"));
    await waitFor(() => expect(reportSlot?.job?.id).toBe("j1"));
    await act(async () => reportSlot!.onSource!());
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s1"));
    expect(composer().value).toBe("project A draft");
    expect(document.querySelector('[data-ref-id="section:j1:version-7:stable-section"]')).toBeTruthy();
    expect(document.querySelector('[data-ref-id="section:j3:other"]')).toBeNull();
    act(() => navigate("/research?project=p2&session=s3"));
    await ready();
    expect(composer().value).toBe("project B draft");
    expect(document.querySelector('[data-ref-id="section:j3:other"]')).toBeTruthy();
    expect(document.querySelector('[data-ref-id="section:j1:version-7:stable-section"]')).toBeNull();
  });

  it("closes independently and ignores a late lookup after a different report opens", async () => {
    const origin = deferred<Awaited<ReturnType<WorkbenchAgentApi["getReportOrigin"]>>>();
    const lookup = vi.spyOn(WorkbenchAgentApi.prototype, "getReportOrigin").mockReturnValueOnce(origin.promise);
    const verifySession = vi.spyOn(WorkbenchAgentApi.prototype, "getSession");
    show("/research?project=p1&session=s2&job=j1"); await ready();
    fireEvent.change(composer(), { target: { value: "unsent while reading" } });
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    expect(lookup.mock.calls[0]?.slice(0, 2)).toEqual(["p1", "j1"]);
    fireEvent.click(screen.getByTitle("收起报告"));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s2"));
    openReportPane();
    fireEvent.change(await screen.findByRole("combobox", { name: "项目报告" }), { target: { value: "j2" } });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toContain("job=j2"));
    await act(async () => origin.resolve({ sessionId: "s1", projectId: "p1", callId: "call1" }));
    expect(verifySession.mock.calls.some(([id]) => id === "s1")).toBe(false);
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s2&job=j2&tab=original");
    expect(composer().value).toBe("unsent while reading");
  });

  it("stays on the report when the source is deleted between lookup and session verification", async () => {
    intercept = path => {
      if (path === "/api/agent/projects/p1/jobs/j1/origin") return json({ source: { sessionId: "s1", projectId: "p1", callId: "call1" } });
      if (path === "/api/agent/sessions/s1") return json({ detail: { code: "not_found" } }, 404);
    };
    show("/research?project=p1&session=s2&job=j1"); await ready();
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    await screen.findByRole("button", { name: "在项目中新追问" });
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s2&job=j1");
  });

  it("opens a new question from a project report overview link", async () => {
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin" ? json({ source: null }) : undefined;
    show("/research?project=p1&job=j1&view=reports");
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    fireEvent.click(await screen.findByRole("button", { name: "在项目中新追问" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1"));
    expect(composer().value).toBe("");
  });

  it("offers a new question when the source is gone without changing the draft", async () => {
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin" ? json({ source: null }) : undefined;
    show("/research?project=p1&session=s2&job=j1"); await ready();
    fireEvent.change(composer(), { target: { value: "unsent current question" } });
    fireEvent.click(await screen.findByRole("button", { name: "打开生成对话" }));
    fireEvent.click(await screen.findByRole("button", { name: "在项目中新追问" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1"));
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    expect(composer().value).toBe("unsent current question");
    expect(turnPosts()).toHaveLength(0);

  });
});

describe("cancel acknowledgement recovery", () => {
  const turnPath = "/api/agent/turns/t1";
  const cancelPath = turnPath + "/cancel";
  const stop = () => fireEvent.click(screen.getAllByRole("button", { name: "停止生成" })[0]);
  it.each([
    ["prepared", "cancelled", "settled", "已取消"],
    ["running", "cancelled", "pending", "已取消"],
    ["running", "completed", "settled", "执行已结束"],
    ["running", "failed", "pending", "失败"],
  ] as const)("reconciles %s to the server's %s / %s receipt", async (before, terminal, settlement, title) => {
    const transport = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (input, init) => {
      const response = await transport(input, init);
      if (String(input) === "/api/agent/sessions/s1/turns" && init?.method === "POST") {
        turns.t1.state = before;
        return json(turns.t1, response.status);
      }
      return response;
    });
    show();
    const channel = await send();
    const reply = deferred<Response>();
    intercept = path => {
      if (path === cancelPath) {
        Object.assign(turns.t1, { state: terminal, settlementState: settlement });
        return json({}, 502);
      }
      if (path === turnPath) return reply.promise;
    };
    expect(screen.getByLabelText("请求状态").getAttribute("data-state")).toBe(before);
    const button = screen.getAllByRole("button", { name: "停止生成" })[0];
    fireEvent.click(button); fireEvent.click(button);
    await screen.findByText("取消结果尚未确认，正在核实执行状态…");
    expect(channel.cancel).toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/避免重复计费|已提交，正在确认|等待连接助手/);
    await act(async () => reply.resolve(json(turns.t1)));
    await screen.findByText(title);
    if (terminal !== "completed") expect(screen.getByText(settlement === "settled" ? "已结算" : "结算确认中")).toBeTruthy();
    expect(calls(cancelPath, "POST")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });
  it.each(["running", "unavailable"] as const)("bounds verification when status stays %s", async result => {
    show(); await send();
    intercept = path => {
      if (path === cancelPath) return json({}, 502);
      if (path === turnPath) return result === "running" ? json({ ...turns.t1, state: "running" }) : json({}, 503);
    };
    vi.useFakeTimers();
    stop(); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(calls(turnPath, "GET")).toHaveLength(4);
    expect(screen.getByText(result === "running" ? /最近一次核实显示任务仍在运行/ : /暂时无法核实取消结果/)).toBeTruthy();
    expect(calls(turnPath + "/events")).toHaveLength(result === "running" ? 2 : 1);
    expect(screen.queryByText("已取消")).toBeNull();
    expect(turnPosts()).toHaveLength(1);
    expect(calls(cancelPath, "POST")).toHaveLength(1);
  });
  it("recovers a timed-out write after a failed read and ignores a mismatched receipt", async () => {
    show(); await send();
    const pending = deferred<Response>();
    let reads = 0;
    intercept = path => {
      if (path === cancelPath) return pending.promise;
      if (path === turnPath) {
        reads++;
        if (reads === 1) return json({}, 503);
        if (reads === 2) return json({ ...turns.t1, turnId: "other", state: "completed" });
        Object.assign(turns.t1, { state: "cancelled", settlementState: "settled" });
        return json(turns.t1);
      }
    };
    vi.useFakeTimers(); stop(); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(8600); });
    expect(reads).toBe(2);
    expect(screen.queryByText("回答完成")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(screen.getByText("已取消")).toBeTruthy();
    await act(async () => pending.resolve(json({ ...turns.t1, state: "running" })));
    expect(screen.getByText("已取消")).toBeTruthy();
    expect(calls(cancelPath, "POST")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });
  it("keeps the verified terminal state when the session history still reports running", async () => {
    show(); await send();
    intercept = path => path === cancelPath ? json({}, 502) : path === turnPath
      ? json({ ...turns.t1, state: "cancelled", settlementState: "pending" }) : undefined;
    stop(); await screen.findByText("已取消"); await flush();
    expect(document.querySelector('[data-turn-id="t1"][data-state="cancelled"]')).toBeTruthy();
    expect(screen.getByText("结算确认中")).toBeTruthy();
    expect(screen.queryByText(/助手正在回答/)).toBeNull();
  });
  it("resumes the same turn from its last event and receives the eventual answer after cancel did not land", async () => {
    show(); const original = await send();
    await emit(original, "message.delta", { messageId: "a1", text: "已有片段" }, 1);
    intercept = path => path === cancelPath ? json({}, 502) : undefined;
    vi.useFakeTimers();
    stop(); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(original.cancel).toHaveBeenCalled();
    expect(channels).toHaveLength(2);
    expect(calls(turnPath + "/events")[1][1]?.headers).toMatchObject({ "Last-Event-ID": "t1:1" });
    const resumed = channels[1];
    await emit(resumed, "message.delta", { messageId: "a1", text: "后续回答" }, 2);
    await emit(resumed, "turn.completed", { status: "completed", settlementState: "settled" }, 3);
    expect(screen.getByText("已有片段后续回答")).toBeTruthy();
    expect(screen.getByText("回答完成")).toBeTruthy();
    expect(screen.queryByText(/取消尚未确认/)).toBeNull();
    expect(calls(cancelPath, "POST")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });
  it("ignores the old verification even when it arrives after navigating away and back to the same session", async () => {
    show(); await send();
    const delayed = deferred<Response>();
    const obsoleteReceipt = { ...turns.t1, state: "running" };
    intercept = path => path === cancelPath ? json({}, 502) : path === turnPath ? delayed.promise : undefined;
    stop(); await screen.findByText(/取消结果尚未确认/);
    expect(calls(turnPath, "GET")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
    Object.assign(turns.t1, { state: "cancelled", settlementState: "settled" });
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" }));
    await screen.findByText("已取消");
    await act(async () => delayed.resolve(json(obsoleteReceipt))); await flush();
    expect(screen.getByText("已取消")).toBeTruthy();
    expect(screen.queryByText(/正在核实取消结果|助手正在回答/)).toBeNull();
    expect(calls(turnPath + "/events")).toHaveLength(1);
    expect(calls(cancelPath, "POST")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });
  it.each([
    ["settled", "pending", "已结算"],
    ["pending", "settled", "已结算"],
  ] as const)("merges a cancelled receipt with %s settlement and a history snapshot with %s settlement", async (receipt, history, expected) => {
    show(); await send();
    intercept = path => {
      if (path === cancelPath) {
        Object.assign(turns.t1, { state: "cancelled", settlementState: history });
        return json({}, 502);
      }
      if (path === turnPath) return json({ ...turns.t1, settlementState: receipt });
    };
    stop(); await screen.findByText("已取消"); await flush();
    expect(screen.getByText(expected)).toBeTruthy();
    expect(turnPosts()).toHaveLength(1);
  });
  it.each(["cancelled", "running"] as const)("recovers after four unavailable reads when the next explicit status check returns %s", async result => {
    show(); await send(); vi.useFakeTimers();
    intercept = path => path === cancelPath ? json({}, 502) : path === turnPath ? json({}, 503) : undefined;
    stop(); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(screen.getByText(/暂时无法核实取消结果/)).toBeTruthy();
    expect(calls(turnPath, "GET")).toHaveLength(4);
    // Single-turn read is current; the session snapshot still contains the original running turn.
    intercept = path => path === turnPath ? json({ ...turns.t1, state: result,
      settlementState: result === "cancelled" ? "settled" : "pending" }) : undefined;
    fireEvent.click(within(screen.getByLabelText("请求状态")).getByRole("button", { name: "刷新状态" }));
    await flush();
    if (result === "cancelled") {
      expect(screen.getByText("已取消")).toBeTruthy();
      expect(screen.getByText("已结算")).toBeTruthy();
      expect(calls(turnPath + "/events")).toHaveLength(1);
    } else {
      expect(screen.queryByText(/暂时无法核实取消结果/)).toBeNull();
      expect(screen.getByText(/仍在运行|助手正在回答/)).toBeTruthy();
      expect(calls(turnPath + "/events")).toHaveLength(2);
    }
    expect(calls(cancelPath, "POST")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });
  it.each(["cancel write", "verification read"] as const)("fences a late %s reply after logout", async stage => {
    showResearch("/research?project=p1&session=s1");
    await send("私有取消测试消息");
    const pending = deferred<Response>();
    intercept = path => {
      if (path === cancelPath) return stage === "cancel write" ? pending.promise : json({}, 502);
      if (path === turnPath) return pending.promise;
    };
    vi.useFakeTimers(); stop(); await flush();
    const target = stage === "cancel write" ? cancelPath : turnPath;
    const signal = calls(target)[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => { await sessionState!.logout(false); });
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(json({ ...turns.t1, state: "cancelled", settlementState: "settled" })));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.queryByText("私有取消测试消息")).toBeNull();
    expect(document.querySelector(".wb-agent-workspace")).toBeNull();
    expect(calls(turnPath, "GET")).toHaveLength(stage === "cancel write" ? 0 : 1);
    expect(turnPosts()).toHaveLength(1);
  });
  it("does not reopen a cancelled turn when both later status reads lag behind its receipt", async () => {
    show(); await send();
    intercept = path => path === cancelPath ? json({ ...turns.t1, state: "cancelled", settlementState: "settled" }) : undefined;
    stop(); await screen.findByText("已取消"); await flush();
    fireEvent.click(within(screen.getByLabelText("请求状态")).getByRole("button", { name: "刷新状态" }));
    await flush();
    expect(screen.getByText("已取消")).toBeTruthy();
    expect(screen.getByText("已结算")).toBeTruthy();
    expect(calls(turnPath + "/events")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });
  it.each(["full history", "older page"] as const)("keeps newer reference visibility when merging a lagging %s turn", source => {
    const cancelled = recoveryTurn({ state: "cancelled", settlementState: "settled", references: [sectionRef] });
    let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", sessionId: "s1", projectId: "p1" });
    state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: { ...details.s1, turns: [cancelled], turnsNextCursor: "older" } });
    const stale = { ...cancelled, state: "running" as const, settlementState: "pending" as const, referencesUnavailable: true, references: [] };
    const detail = { ...details.s1, turns: [stale, recoveryTurn({ turnId: "t2" })] };
    state = agentWorkspaceReducer(state, source === "older page"
      ? { type: "SESSION_TURNS_PAGE", cursor: "older", detail } : { type: "SESSION_DETAIL", detail });
    expect(state.sessionDetail?.turns?.find(turn => turn.turnId === "t1")).toMatchObject({
      state: "cancelled", settlementState: "settled", referencesUnavailable: true, references: [],
    });
    expect(state.sessionDetail?.turns?.find(turn => turn.turnId === "t2")).toMatchObject({ state: "running", settlementState: "pending" });
  });
  it("abandons a previous session's delayed read and hydrates its real state on return", async () => {
    show(); await send();
    const pending = deferred<Response>();
    intercept = path => path === cancelPath ? json({}, 502) : path === turnPath ? pending.promise : undefined;
    stop(); await screen.findByText(/取消结果尚未确认/);
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
    Object.assign(turns.t1, { state: "cancelled", settlementState: "settled" });
    await act(async () => pending.resolve(json(turns.t1)));
    expect(screen.queryByText("已取消")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" }));
    await screen.findByText("已取消");
    expect(turnPosts()).toHaveLength(1);
  });

  it.each([["cancelled", "已取消"], ["completed", "执行已结束"], ["failed", "失败"]] as const)(
    "accepts a direct %s cancellation receipt without polling or resending", async (state, title) => {
      show(); await send();
      intercept = path => {
        if (path !== cancelPath) return;
        Object.assign(turns.t1, { state, settlementState: "settled" });
        return json(turns.t1);
      };
      stop(); await screen.findByText(title); await flush();
      expect(calls(turnPath, "GET")).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "停止生成" })).toBeNull();
      expect(calls(cancelPath, "POST")).toHaveLength(1);
      expect(turnPosts()).toHaveLength(1);
    });

  it.each(["prepared", "running"] as const)("retains the %s cancel acknowledgement when every verification read times out", async state => {
    const seeded = recoveryTurn({ state });
    turns.t1 = seeded; details.s1.turns = [seeded];
    show(); await waitFor(() => expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy()); await flush();
    expect(channels).toHaveLength(state === "running" ? 1 : 0);
    const never = deferred<Response>();
    intercept = path => path === cancelPath ? json(turns.t1, 202) : path === turnPath ? never.promise : undefined;
    vi.useFakeTimers(); stop(); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(calls(turnPath, "GET")).toHaveLength(4);
    expect(calls(turnPath, "GET").every(([, init]) => init?.signal?.aborted)).toBe(true);
    expect(screen.getByText(state === "running" ? /最近一次核实显示任务仍在运行/ : /最近一次核实显示任务仍在等待执行/)).toBeTruthy();
    expect(channels).toHaveLength(state === "running" ? 2 : 0);
    await act(async () => never.resolve(json({ ...seeded, state: "cancelled" })));
    expect(screen.queryByText("已取消")).toBeNull();
    expect(calls(cancelPath, "POST")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(0);
  });

  it.each(["missing body", "wrong session"] as const)("verifies a %s cancel acknowledgement before accepting a terminal result", async kind => {
    show(); await send(); const real = deferred<Response>();
    intercept = path => {
      if (path === cancelPath) return kind === "missing body" ? new Response(null, { status: 204 })
        : json({ ...turns.t1, sessionId: "s2", state: "completed" });
      if (path === turnPath) return real.promise;
    };
    stop(); await screen.findByText(/取消结果尚未确认/);
    expect(screen.queryByText("回答完成")).toBeNull();
    Object.assign(turns.t1, { state: "cancelled", settlementState: "settled" });
    await act(async () => real.resolve(json(turns.t1))); await screen.findByText("已取消");
    expect(calls(turnPath, "GET")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });

  it("accepts a fresh explicit cancellation after exhaustion without a stream handle", async () => {
    show(); await send(); vi.useFakeTimers();
    intercept = path => path === cancelPath || path === turnPath ? json({}, 503) : undefined;
    stop(); await flush(); await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(calls(cancelPath, "POST")).toHaveLength(1); expect(channels).toHaveLength(1);
    intercept = undefined;
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await flush(); expect(screen.getByText("已取消")).toBeTruthy();
    expect(calls(cancelPath, "POST")).toHaveLength(2);
    expect(turnPosts()).toHaveLength(1);
  });

  it("aborts cancellation checks when the open report reader loses access", async () => {
    show();
    const channel = await send("旧取消消息");
    await emit(channel, "citation.attached", { citationId: "reader", reportId: "j1", title: "待核权报告" });
    const report = deferred<void>();
    vi.mocked(api.report).mockImplementationOnce(async () => {
      await report.promise;
      throw new WorkbenchError("读取权限已更新", "custom_reader_denial", 403);
    });
    fireEvent.click(screen.getByRole("button", { name: "待核权报告" }));
    await flush();
    const pending = deferred<Response>();
    intercept = path => path === cancelPath ? json({}, 503) : path === turnPath ? pending.promise : undefined;
    stop(); await flush();
    const signal = calls(turnPath, "GET")[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(async () => report.resolve());
    await screen.findByText(/工作区.*清空/);
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(json({ ...turns.t1, state: "cancelled", settlementState: "settled" })));
    expect(document.body.textContent).not.toContain("旧取消消息");
    expect(screen.queryByText("已取消")).toBeNull();
    expect(calls(turnPath, "GET")).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1);
  });

  it.each(["account", "reader rejection"] as const)("fences cancel recovery across %s", async change => {
    showResearch("/research?project=p1&session=s1");
    await send("旧取消消息");
    const pending = deferred<Response>();
    intercept = path => path === cancelPath ? json({},502) : path === turnPath ? pending.promise : undefined;
    stop(); await flush();
    const signal = calls(turnPath, "GET")[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    if (change === "account") {
      // The second account must not be served the first account's fixture.
      const other = {...details.s1, messages:[], turns:[]};
      intercept = path => path === "/api/agent/sessions/s1" ? json(other) : undefined;
      serverSession = login("owner-b");
      act(() => sessionState!.acceptSession(serverSession!));
    } else {
      vi.mocked(WorkbenchApi.prototype.archives).mockRejectedValueOnce(new WorkbenchError("denied", "forbidden", 403));
      fireEvent.click(screen.getByRole("button", { name: "测试归档" }));
    }
    await flush();
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(json({ ...turns.t1, state: "cancelled", settlementState: "settled" })));
    expect(document.body.textContent).not.toContain("旧取消消息");
    expect(screen.queryByText("已取消")).toBeNull();
    expect(turnPosts()).toHaveLength(1);
  });
  it.each([false,true])("merges retry eligibility and input together, revoked=%s", revoked => {
    const retryInput = {message:"原问题",references:[]};
    const turn = recoveryTurn({state:"cancelled",settlementState:"settled",retryable:true,retryInput});
    let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), {type:"SELECT_SESSION",sessionId:"s1",projectId:"p1"});
    state = agentWorkspaceReducer(state,{type:"SESSION_DETAIL",detail:{...details.s1,turns:[turn]}});
    for (const referencesUnavailable of [revoked,false]) {
      state = agentWorkspaceReducer(state,{type:"TURN_STATUS",turn: recoveryTurn({referencesUnavailable})});
      expect(state.sessionDetail?.turns?.[0]).toMatchObject({state:"cancelled",settlementState:"settled",
        retryable: !revoked, retryInput:revoked ? null : retryInput});
    }
  });
  it.each([["POST",401],["GET",403]] as const)("stops all recovery on an authentication denial during %s (%s)", async (stage,status) => {
    const notify = vi.fn(); show(undefined, { notifyAuthRejected: notify }); await send("权限边界测试");
    intercept = path => {
      if (path === cancelPath && stage === "GET") return json({}, 502);
      if (path === cancelPath || path === turnPath) return json({ detail: { code: status === 403 ? "forbidden" : "unauthenticated" } }, status);
    };
    vi.useFakeTimers(); stop(); await flush(); await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("权限边界测试");
    expect(calls(turnPath, "GET")).toHaveLength(stage === "POST" ? 0 : 1);
    expect(turnPosts()).toHaveLength(1);
  });

  it("ignores old stream callbacks and extra stop clicks while verification is pending", async () => {
    const client = new WorkbenchAgentStreamClient(api, { fetchImpl: fetcher });
    const stream = vi.spyOn(client, "streamTurn");
    show(undefined, { streamClient: client }); await send();
    const callbacks = stream.mock.calls[0][1]!;
    const reply = deferred<Response>();
    intercept = path => path === cancelPath ? json({}, 502) : path === turnPath ? reply.promise : undefined;
    stop(); await screen.findByText(/取消结果尚未确认/);
    const button = screen.getByRole("button", { name: "停止生成" });
    fireEvent.click(button);
    act(() => { callbacks.onEvent!({ id: "t1:1", seq: 1, turnId: "t1", v: 1, at: stamp,
      event: "turn.completed", payload: { status: "completed", settlementState: "settled" } }); });
    expect(screen.queryByText("回答完成")).toBeNull();
    Object.assign(turns.t1, { state: "cancelled", settlementState: "pending" });
    await act(async () => reply.resolve(json(turns.t1))); await screen.findByText("已取消");
    expect(calls(cancelPath, "POST")).toHaveLength(1); expect(turnPosts()).toHaveLength(1);
  });

  it("abandons a scheduled retry when the user switches session during backoff", async () => {
    show(); await send(); vi.useFakeTimers();
    intercept = path => path === cancelPath || path === turnPath ? json({}, 502) : undefined;
    stop(); await flush(); expect(calls(turnPath, "GET")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(calls(turnPath, "GET")).toHaveLength(1);
    expect(screen.queryByText(/取消结果尚未确认/)).toBeNull(); expect(turnPosts()).toHaveLength(1);
  });
  it("follows prepared to running to terminal despite one older prepared observation in between", async () => {
    const seeded = recoveryTurn({ state: "prepared" }); turns.t1 = seeded; details.s1.turns = [seeded];
    show(); await waitFor(() => expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy()); await flush(); expect(channels).toHaveLength(0);
    let reads = 0;
    intercept = path => {
      if (path === cancelPath) return json(seeded, 202);
      if (path !== turnPath) return;
      reads++;
      if (reads < 3) return json({ ...seeded, state: reads === 1 ? "running" : "prepared" });
      Object.assign(seeded, { state: "cancelled", settlementState: "settled" }); return json(seeded);
    };
    vi.useFakeTimers(); stop(); await flush();
    expect(screen.getByText(/任务仍在运行/)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.getByText(/任务仍在运行/)).toBeTruthy();
    expect(document.querySelector('[data-turn-id="t1"]')?.getAttribute("data-state")).toBe("running");
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(screen.getByText("已取消")).toBeTruthy(); expect(reads).toBe(3);
    expect(calls(cancelPath, "POST")).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
  });
  it("keeps an unknown outcome if the later explicit check also cannot read the turn or session", async () => {
    show(); await send(); vi.useFakeTimers();
    intercept = path => path === cancelPath || path === turnPath || path.startsWith("/api/agent/sessions/s1?")
      || path === "/api/agent/sessions/s1" ? json({}, 503) : undefined;
    stop(); await flush(); await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    fireEvent.click(within(screen.getByLabelText("请求状态")).getByRole("button", { name: "刷新状态" }));
    await flush(); await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText(/暂时无法核实取消结果/)).toBeTruthy();
    expect(calls(turnPath, "GET")).toHaveLength(5);
    expect(calls(cancelPath, "POST")).toHaveLength(1); expect(turnPosts()).toHaveLength(1);
  });
  it.each(["receipt", "history", "page"] as const)("checks the execution and settlement matrix at the %s entry", source => {
    const states = ["prepared", "running", "completed", "failed", "cancelled"] as const;
    const settlements = ["pending", "settled"] as const;
    // Independent oracle: observations from the same turn lie on one legal path;
    // competing terminal outcomes cannot both be true for the same execution.
    const phase = { prepared: 0, running: 1, completed: 2, failed: 2, cancelled: 2 };
    let checked = 0;
    for (const prev of states) for (const next of states) {
      if (phase[prev] === 2 && phase[next] === 2 && prev !== next) continue;
      for (const previousSettlement of settlements) for (const nextSettlement of settlements) {
        const known = recoveryTurn({ state: prev, settlementState: previousSettlement });
        const receipt = recoveryTurn({ state: next, settlementState: nextSettlement });
        const initial = { ...createInitialAgentWorkspaceState(), activeSessionId: "s1", activeProjectId: "p1",
          sessionDetail: { ...details.s1, turns: [known], turnsNextCursor: "next" } };
        const detail = { ...details.s1, turns: [receipt] };
        const result = agentWorkspaceReducer(initial, source === "receipt" ? { type: "TURN_STATUS", turn: receipt }
          : source === "page" ? { type: "SESSION_TURNS_PAGE", detail, cursor: "next" } : { type: "SESSION_DETAIL", detail });
        expect(result.sessionDetail?.turns?.[0], [prev, previousSettlement, next, nextSettlement].join(" / ")).toMatchObject({
          state: phase[prev] > phase[next] ? prev : next,
          settlementState: previousSettlement === "settled" || nextSettlement === "settled" ? "settled" : "pending",
        });
        checked++;
      }
    }
    expect(checked).toBe(76);
  });
});

describe("paragraph sources in the normal workspace", () => {
  const citation = { citationId: "part-source", url: "https://example.org/paper", title: "Backend source title" };
  const paper: LocalFileRecord = { fileId: "raw-paper", filename: "Selected paper.txt", format: "txt", byteLength: 80, state: "ready", phase: "complete", parseVersion: "v1", error: null,
    bindings: [{ bindingId: "bind", scope: "session", sessionId: "s1" }], coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] }, createdAt: 0, updatedAt: 0 };
  async function selectPaper() {
    localFileFixtures = [paper]; await ready();
    searchMention("文件：");fireEvent.click(await screen.findByRole("option", { name: "@文件：Selected paper.txt" }));
  }
  it("streams paragraph sources, hides round evidence and tool output, and keeps the same display through switching and remount", async () => {
    const view=show();const channel=await send("A normal question without source instructions.");
    await emit(channel,"tool.called",{callId:"paragraph-search",tool:"kb_decision_search",status:"started"});
    await emit(channel,"tool.result",{callId:"paragraph-search",status:"completed",sourceArchived:false,result:{summary:"DO_NOT_REPEAT_TOOL_RESULT",hits:[]}});
    await emit(channel,"message.delta",{messageId:"paragraph-answer",text:"An introduction without a source.",paragraphIndex:0});
    expect(screen.queryByText("DO_NOT_REPEAT_TOOL_RESULT")).toBeNull();
    await emit(channel,"message.delta",{messageId:"paragraph-answer",text:"\n\nAn evidence-backed paragraph.",paragraphIndex:1});
    await emit(channel,"citation.attached",{...citation,paragraphIndex:1});
    await emit(channel,"message.delta",{messageId:"paragraph-answer",text:"\n\nAnother paragraph reusing evidence.",paragraphIndex:2});
    await emit(channel,"citation.attached",{...citation,citationId:"cross-paragraph",paragraphIndex:2});
    expect(screen.getAllByRole("link",{name:"来源 1"})).toHaveLength(2);expect(screen.queryByLabelText("第 1 段来源")).toBeNull();
    await emit(channel,"turn.completed",{status:"completed",settlementState:"settled"});await flush();
    expect(screen.getAllByRole("link",{name:"来源 1"})).toHaveLength(2);expect(screen.getByText("查看本次依据")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"A 第二对话"}));await ready();expect(screen.queryByText("An evidence-backed paragraph.")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"A 第一对话"}));await screen.findByText("An evidence-backed paragraph.");
    expect(screen.getAllByRole("link",{name:"来源 1"})).toHaveLength(2);view.unmount();show();await ready();expect(screen.getAllByRole("link",{name:"来源 1"})).toHaveLength(2);expect(turnPosts()).toHaveLength(1);
  });
  it("keeps the original question and selected file after pre-acceptance capacity rejection", async () => {
    localFileFixtures=[paper];show();await selectPaper();const question="  KIVI 是怎么量化 KV 缓存的？\n";
    intercept=(path,init)=>init?.method==="POST"&&path.endsWith("/turns")?json({detail:{code:"local_file_context_too_large",message:"Backend diagnostic",retryable:false}},413):undefined;
    fireEvent.change(composer(),{target:{value:question}});fireEvent.click(screen.getByRole("button",{name:"发送"}));
    await screen.findByText("所选内容超出本轮可处理范围，请缩小页码或问题范围；如勾选了多份文件，可适当减少选中文件。");
    expect(composer().value).toBe(question);expect(document.querySelector('[data-ref-id="local:raw-paper"]')).toBeTruthy();
    const posted=JSON.parse(String(turnPosts()[0][1]?.body));expect(posted.message).toBe(question);expect(posted.arguments.query).toBe(question);
    expect(posted.references).toEqual([{id:"local:raw-paper",kind:"local_file",label:paper.filename,fileId:paper.fileId,parseVersion:"v1"}]);
    expect(turnPosts()).toHaveLength(1);await waitFor(()=>expect(composer().disabled).toBe(false));
  });
  it("restores the submitted question and selection when capacity feedback arrives on the accepted turn stream", async () => {
    const streamStart=vi.spyOn(WorkbenchAgentStreamClient.prototype,"streamTurn");
    localFileFixtures=[paper];show();await selectPaper();const channel=await send("KIVI is the unchanged question.");
    expect(streamStart).toHaveBeenLastCalledWith(expect.any(String),expect.objectContaining({initialConnectTimeoutMs:60_000}));streamStart.mockRestore();expect(composer().value).toBe("");
    await emit(channel,"error",{code:"local_file_context_too_large",message:"Backend diagnostic",retryable:false,traceId:"trace"});
    expect(composer().value).toBe("KIVI is the unchanged question.");expect(document.querySelector('[data-ref-id="local:raw-paper"]')).toBeTruthy();
    await emit(channel,"turn.completed",{status:"failed",settlementState:"settled"});await flush();
    expect(composer().value).toBe("KIVI is the unchanged question.");expect(turnPosts()).toHaveLength(1);
  });
});
function searchMention(keyword: string) {
  const input = composer();
  const value = input.value.replace(/(?:^|\s)@[^\s@]*$/u, "");
  fireEvent.change(input, { target: { value: `@${keyword}${value}`, selectionStart: keyword.length + 1 } });
}

it("keeps an unassigned research question and guides the user to a project", async () => {
  show("/research?session=solo"); await ready();
  const value = "@精读论文 哪些假设需要检验？";
  fireEvent.change(composer(), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(await screen.findByRole("region", { name: "选择项目保存本次成果" })).toBeTruthy();
  expect(composer().value).toBe(value);
  expect(turnPosts()).toHaveLength(0);
});

const inlinePaper: LocalFileRecord = { fileId: "inline-paper", filename: "项目选择样例.txt", format: "txt", byteLength: 42,
  state: "ready", phase: "complete", parseVersion: "v1", error: null,
  bindings: [{ bindingId: "inline-binding", scope: "session", sessionId: "solo" }],
  coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] }, createdAt: 0, updatedAt: 0 };
function chooseNatureSkill() {
  fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
  fireEvent.click(screen.getByRole("option", { name: "@精读论文" }));
}
const projectGuide = () => screen.getByRole("region", { name: "选择项目保存本次成果" });
function chooseInlineProject(id = "p2") {
  fireEvent.change(within(projectGuide()).getByRole("combobox"), { target: { value: id } });
  fireEvent.click(within(projectGuide()).getByRole("button", { name: "使用该项目" }));
}
function inlinePreview(path: string, init: RequestInit) {
  if (!path.endsWith("/research-materials/preview")) return;
  const body = JSON.parse(String(init.body)), sessionId = path.split("/")[4];
  const view = structuredClone(readableManifestFixture);
  view.projectId = view.manifest!.projectId = body.projectId;
  view.sessionId = view.manifest!.sessionId = sessionId;
  view.manifest!.query = body.query;
  view.manifest!.materials = [{ ...view.manifest!.materials.at(-1)!, sourceKey: "local_file:inline-paper", pinnedRevision: "v1",
    locator: { page: null, section: null, locationId: null, parseVersion: "v1" } }];
  return json({ view, workflowVersion: "research-v2", manifestId: view.id, scopeDigest: view.manifest!.digest,
    revision: 1, estimatedMaxCalls: 3, expiresAt: 1234567890, files: [{ fileId: "inline-paper", filename: inlinePaper.filename,
      totalPages: 0, textPages: 0, parseVersion: "v1", locationId: null, selectedRanges: [], visualPendingPages: [], estimatedPages: [], unreadablePages: [] }] }, 201);
}
describe("item 339 clean entry and inline project assignment", () => {
  it("opens an empty ordinary composer without selecting a project or posting a task", async () => {
    show("/research"); await ready();
    expect(composer().value).toBe(""); expect(screen.queryByRole("button", { name: /^移除技能：/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "选择项目保存本次成果" })).toBeNull();
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
  it("shows an explicit empty picker after choosing a skill and allows cancelling the mode", async () => {
    show("/research"); await ready(); chooseNatureSkill();
    expect((within(projectGuide()).getByRole("combobox") as HTMLSelectElement).value).toBe("");
    expect(within(projectGuide()).getByRole("button", { name: "使用该项目" }).hasAttribute("disabled")).toBe(true);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "移除技能：精读论文" }));
    expect(screen.queryByRole("region", { name: "选择项目保存本次成果" })).toBeNull();
  });
  it("cleans a mode-only new conversation while keeping the current project inheritance", async () => {
    show("/research?draft=new"); await ready(); chooseNatureSkill();
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect(screen.queryByRole("button", { name: "移除技能：精读论文" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Project B" })); await ready();
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    expect(screen.getByTestId("location").textContent).toContain("project=p2&draft=new");
  });
  it.each(["empty", "text", "attachment"])("handles a persisted pageshow without deleting a real draft: %s", async content => {
    show("/research", content === "attachment" ? { initialSelection: { id: "inline-selection", quote: "", reference: {
      id: "local:inline-paper", kind: "local_file", label: inlinePaper.filename, fileId: "inline-paper", parseVersion: "v1" } } } : {});
    await ready(); chooseNatureSkill();
    if (content === "text") fireEvent.change(composer(), { target: { value: "必须保留的问题" } });
    const event = new Event("pageshow"); Object.defineProperty(event, "persisted", { value: true });
    act(() => window.dispatchEvent(event)); await flush();
    expect(!!screen.queryByRole("button", { name: "移除技能：精读论文" })).toBe(content !== "empty");
    if (content === "text") expect(composer().value).toBe("必须保留的问题");
    if (content === "attachment") expect(document.querySelector('[data-ref-id="local:inline-paper"]')).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
  it("transfers a local text and attachment draft to project B and only prepares material confirmation", async () => {
    intercept = inlinePreview;
    show("/research", { initialSelection: { id: "local-draft-selection", quote: "", reference: {
      id: "local:inline-paper", kind: "local_file", label: inlinePaper.filename, fileId: "inline-paper", parseVersion: "v1" } } });
    await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "只核对当前附件中的方法" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0);
    chooseInlineProject();
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(composer().value).toBe("只核对当前附件中的方法");
    expect(screen.getByRole("button", { name: "移除技能：精读论文" })).toBeTruthy();
    expect(document.querySelector('[data-ref-id="local:inline-paper"]')).toBeTruthy();
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(1);
    expect(JSON.parse(String(calls("/api/agent/sessions", "POST")[0][1]?.body)).studyId).toBe("p2");
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(1);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  it("moves an existing standalone session once, keeps attachments, and retains the file binding confirmation", async () => {
    localFileFixtures = [inlinePaper];
    savedMaterials.solo = [{ id: "local:inline-paper", kind: "local_file", label: inlinePaper.filename, fileId: "inline-paper", parseVersion: "v1" }];
    let allowBinding = false;
    const pending = deferred<Response>();
    intercept = (path, init) => {
      if (path.endsWith("/solo/project") && init.method === "PATCH") return pending.promise;
      if (path.endsWith("/inline-paper/bindings") && init.method === "POST") { allowBinding = true; return json({ file: inlinePaper }, 201); }
      if (path.endsWith("/research-materials/preview")) return allowBinding ? inlinePreview(path, init)
        : json({ detail: { code: "binding_missing", fileId: "inline-paper" } }, 404);
    };
    show("/research?session=solo"); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "核对移动前的附件" } });
    fireEvent.change(within(projectGuide()).getByRole("combobox"), { target: { value: "p2" } });
    const submit = within(projectGuide()).getByRole("button", { name: "使用该项目" });
    fireEvent.click(submit); fireEvent.click(submit);
    expect(calls("/api/agent/sessions/solo/project", "PATCH")).toHaveLength(1);
    sessions = sessions.map(item => item.sessionId === "solo" ? { ...item, studyId: "p2" } : item);
    details.solo = { ...details.solo, studyId: "p2" };
    await act(async () => pending.resolve(json(sessions.find(item => item.sessionId === "solo"))));
    await screen.findByRole("button", { name: "加入本项目并重新检查" });
    expect(composer().value).toBe("核对移动前的附件");
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(calls(/bindings$/, "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "加入本项目并重新检查" }));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(calls(/bindings$/, "POST")).toHaveLength(1);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  it("creates a project once, transfers the local draft and still stops at material confirmation", async () => {
    intercept = inlinePreview;
    const pending = deferred<Study>();
    const create = vi.mocked(WorkbenchApi.prototype.createStudy).mockImplementation(() => pending.promise);
    show("/research", { initialSelection: { id: "new-project-selection", quote: "", reference: {
      id: "local:inline-paper", kind: "local_file", label: inlinePaper.filename, fileId: "inline-paper", parseVersion: "v1" } } });
    await ready(); chooseNatureSkill(); fireEvent.change(composer(), { target: { value: "新项目里的问题" } });
    fireEvent.click(within(projectGuide()).getByRole("button", { name: "新建项目" }));
    fireEvent.change(within(projectGuide()).getByRole("textbox", { name: "新项目名称" }), { target: { value: "新的成果项目" } });
    const submit = within(projectGuide()).getByRole("button", { name: "新建并继续" });
    fireEvent.click(submit); fireEvent.click(submit); expect(create).toHaveBeenCalledTimes(1);
    const created = project("p3", "新的成果项目"); projects.push(created);
    await act(async () => pending.resolve(created));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(composer().value).toBe("新项目里的问题");
    expect(screen.getByTestId("location").textContent).toContain("project=p3");
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(1);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  it("selects a project without a question or session creation, then focuses the unchanged skill", async () => {
    show("/research"); await ready(); chooseNatureSkill(); chooseInlineProject(); await flush();
    expect(screen.getByTestId("location").textContent).toContain("project=p2&draft=new");
    expect(screen.getByRole("button", { name: "移除技能：精读论文" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
  it("ignores an old project creation after switching context and keeps the source draft parked", async () => {
    const pending = deferred<Study>(); vi.mocked(WorkbenchApi.prototype.createStudy).mockImplementation(() => pending.promise);
    const composerDraftStore = createComposerDraftStore(), view = show("/research", { composerDraftStore });
    await ready(); chooseNatureSkill(); fireEvent.change(composer(), { target: { value: "原始草稿" } });
    fireEvent.click(within(projectGuide()).getByRole("button", { name: "新建项目" }));
    fireEvent.change(within(projectGuide()).getByRole("textbox", { name: "新项目名称" }), { target: { value: "旧请求" } });
    fireEvent.click(within(projectGuide()).getByRole("button", { name: "新建并继续" }));
    fireEvent.click(screen.getByRole("button", { name: "Project B" })); await flush();
    await act(async () => pending.resolve(project("p3", "旧请求")));
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p2");
    expect(composer().value).toBe(""); expect(turnPosts()).toHaveLength(0);
    view.unmount(); show("/research", { composerDraftStore }); await ready();
    expect(composer().value).toBe("原始草稿");
    expect(screen.getByRole("button", { name: "移除技能：精读论文" })).toBeTruthy();
  });
  it("filters mode-only store snapshots but retains unresolved operation drafts and real content", () => {
    const store = createComposerDraftStore(), composer = { text: "  ", selectedSkill: "paper_reading" as const, references: [] };
    const snapshot = { parkedDrafts: [{ projectId: null, page: "project", composer }, { projectId: null, page: "session:solo", composer },
      { projectId: "p2", page: "new", composer: { ...composer, text: "真实草稿" } }], pendingTurns: new Map(), pendingNature: new Map(),
      unresolved: new Map([["solo", { failure: { key: "failure", code: "status_unknown", retryable: false, category: "status_unknown" as const, message: "待核实", canResendDraft: false } }]]), researchSources: {} };
    store.save(store.epoch(), snapshot);
    expect(store.claim().snapshot!.parkedDrafts.map(item => item.page)).toEqual(["session:solo", "new"]);
  });
});

describe("PR487 Fix1 synchronization and move recovery", () => {
  const reference: StructuredReferenceChip = { id: "local:inline-paper", kind: "local_file", label: inlinePaper.filename,
    fileId: "inline-paper", parseVersion: "v1" };
  const previewPosts = () => calls(/research-materials\/preview$/, "POST");
  const paidPosts = () => calls(/confirm-and-start$/, "POST");
  async function standalone() {
    localFileFixtures = [inlinePaper]; savedMaterials.solo = [reference];
    show("/research?session=solo"); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "等待资料核实后再分析" } });
  }
  const materialsResponse = (pending = false) => json({ studyId: "p2", references: [reference], pending });
  it.each(["delayed GET", "failed GET", "pending GET"])("waits for target materials before preview: %s", async mode => {
    await standalone();
    const read = deferred<Response>(); let phase = "blocked";
    intercept = (path, init) => path.endsWith("/solo/materials") && (init.method ?? "GET") === "GET" && details.solo.studyId === "p2"
      ? phase === "ready" ? materialsResponse() : mode === "delayed GET" ? read.promise
        : mode === "failed GET" ? json({ detail: { code: "unavailable" } }, 500) : materialsResponse(true)
      : inlinePreview(path, init);
    chooseInlineProject();
    await waitFor(() => expect(calls("/api/agent/sessions/solo/materials", "GET").length).toBeGreaterThan(1)); await flush();
    expect(previewPosts()).toHaveLength(0); expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    if (mode === "failed GET") await screen.findByText("无法恢复已选资料，请重试。");
    phase = "ready";
    if (mode === "delayed GET") await act(async () => read.resolve(materialsResponse()));
    else if (mode === "failed GET") fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" }));
    else act(() => window.dispatchEvent(new Event("focus")));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(previewPosts()).toHaveLength(1); expect(paidPosts()).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  it("locks a material confirmation on read failure and releases it after a matching retry without reusing an unsafe click", async () => {
    await standalone(); intercept = inlinePreview; chooseInlineProject();
    await screen.findByRole("region", { name: "材料确认清单" });
    const originalConfirm = screen.getByRole("button", { name: "确认并开始分析" });
    intercept = (path, init) => path.endsWith("/solo/materials") ? json({ detail: { code: "unavailable" } }, 500) : inlinePreview(path, init);
    act(() => window.dispatchEvent(new Event("focus")));
    await screen.findByText("无法恢复已选资料，请重试。");
    expect((screen.getByRole("button", { name: "确认并开始分析" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(originalConfirm); expect(paidPosts()).toHaveLength(0);
    intercept = inlinePreview; fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "确认并开始分析" }) as HTMLButtonElement).disabled).toBe(false)); await flush();
    expect(previewPosts()).toHaveLength(1); expect(paidPosts()).toHaveLength(0);
  });
  it("does not resume an obsolete question after a failed materials read", async () => {
    await standalone();
    intercept = (path, init) => path.endsWith("/solo/materials") && details.solo.studyId === "p2"
      ? json({ detail: { code: "unavailable" } }, 500) : inlinePreview(path, init);
    chooseInlineProject(); await screen.findByText("无法恢复已选资料，请重试。");
    fireEvent.change(composer(), { target: { value: "改为新的问题" } });
    intercept = inlinePreview; fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" })); await flush();
    expect(previewPosts()).toHaveLength(0); expect(paidPosts()).toHaveLength(0);
  });
  it("creates the target session, waits for the seed PATCH and a confirming GET before local attachment preview", async () => {
    const patch = deferred<Response>(); let body: { add: StructuredReferenceChip[] } | undefined, released = false;
    intercept = (path, init) => {
      if (path.endsWith("/new1/materials") && init.method === "PATCH") { body = JSON.parse(String(init.body)); return patch.promise; }
      return inlinePreview(path, init);
    };
    show("/research", { initialSelection: { id: "fix1-seed", quote: "", reference } }); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "只分析当前附件" } }); chooseInlineProject();
    await waitFor(() => expect(calls("/api/agent/sessions/new1/materials", "PATCH")).toHaveLength(1)); await flush();
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(1); expect(previewPosts()).toHaveLength(0);
    expect(calls("/api/agent/sessions/new1/materials", "GET")).toHaveLength(1);
    savedMaterials.new1 = body!.add; released = true;
    await act(async () => patch.resolve(json({ studyId: "p2", references: body!.add, pending: false })));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(released).toBe(true); expect(calls("/api/agent/sessions/new1/materials", "GET")).toHaveLength(2);
    expect(calls("/api/agent/sessions/new1/materials").map(([, init]) => init?.method || "GET")).toEqual(["GET", "PATCH", "GET"]);
    expect(previewPosts()).toHaveLength(1); expect(paidPosts()).toHaveLength(0);
  });
  it.each(["wrong-owner", "pending", "error"])("Fix4 never seeds a newly created session after an unverified first read: %s", async mode => {
    const first = deferred<Response>(); let valid = false;
    localFileFixtures = [inlinePaper];
    intercept = (path, init) => path.endsWith("/new1/materials") && init.method !== "PATCH" && !valid ? first.promise : inlinePreview(path, init);
    show("/research", { initialSelection: { id: `fix4-seed-${mode}`, quote: "", reference } }); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "先核对材料再写入" } }); chooseInlineProject();
    await waitFor(() => expect(calls("/api/agent/sessions/new1/materials", "GET")).toHaveLength(1));
    expect(calls("/api/agent/sessions/new1/materials", "PATCH")).toHaveLength(0);
    await act(async () => first.resolve(mode === "error" ? json({ detail: { code: "unavailable" } }, 500)
      : json({ studyId: mode === "wrong-owner" ? "p1" : "p2", references: [], pending: mode === "pending" })));
    await flush(); expect(calls("/api/agent/sessions/new1/materials", "PATCH")).toHaveLength(0);
    expect(previewPosts()).toHaveLength(0); expect(paidPosts()).toHaveLength(0);
    valid = true;
    if (mode === "pending") act(() => window.dispatchEvent(new Event("focus")));
    else fireEvent.click(await screen.findByRole("button", { name: "重试恢复已选资料" }));
    await screen.findByText("检测到会话资料已在其他位置更新");
    expect(calls("/api/agent/sessions/new1/materials", "PATCH")).toHaveLength(0);
    expect(previewPosts()).toHaveLength(0); expect(paidPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "合并双方资料" }));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(calls("/api/agent/sessions/new1/materials", "PATCH")).toHaveLength(1);
    expect(calls("/api/agent/sessions/new1/materials").map(([, init]) => init?.method || "GET")).toEqual(["GET", "GET", "GET", "PATCH", "GET"]);
    expect(paidPosts()).toHaveLength(0);
  });
  it.each(["inline", "original"])("recovers a late committed move after returning through the sidebar: %s", async entry => {
    const patch = deferred<Response>();
    show("/research?session=solo"); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "找回迁移前的文字" } });
    intercept = (path, init) => path.endsWith("/solo/project") && init.method === "PATCH" ? patch.promise : undefined;
    if (entry === "inline") chooseInlineProject();
    else {
      fireEvent.click(screen.getByRole("button", { name: "对话操作：独立对话" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：独立对话" }));
      fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p2" } });
      fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
    }
    await waitFor(() => expect(calls("/api/agent/sessions/solo/project", "PATCH")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    sessions = sessions.map(item => item.sessionId === "solo" ? { ...item, studyId: "p2" } : item);
    details.solo = { ...details.solo, studyId: "p2" };
    await act(async () => patch.resolve(json(sessions.find(item => item.sessionId === "solo"))));
    expect(screen.getByTestId("location").textContent).toContain("session=s1"); expect(composer().value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "独立对话" }));
    await waitFor(() => expect(composer().value).toBe("找回迁移前的文字")); await ready();
    expect(paidPosts()).toHaveLength(0); expect(previewPosts()).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  it("keeps both drafts when the confirmed destination bucket already has one", async () => {
    const composerDraftStore = createComposerDraftStore(), patch = deferred<Response>();
    composerDraftStore.save(composerDraftStore.epoch(), { parkedDrafts: [{ projectId: "p2", page: "session:solo",
      composer: { text: "目标桶已有问题", selectedSkill: null, references: [] } }], pendingTurns: new Map(), pendingNature: new Map(), unresolved: new Map(), researchSources: {} });
    show("/research?session=solo", { composerDraftStore }); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "原始无项目问题" } });
    intercept = (path, init) => path.endsWith("/solo/project") && init.method === "PATCH" ? patch.promise : undefined;
    chooseInlineProject(); fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    sessions = sessions.map(item => item.sessionId === "solo" ? { ...item, studyId: "p2" } : item); details.solo = { ...details.solo, studyId: "p2" };
    await act(async () => patch.resolve(json(sessions.find(item => item.sessionId === "solo"))));
    fireEvent.click(screen.getByRole("button", { name: "独立对话" })); await ready();
    expect(composer().value).toBe("目标桶已有问题");
    fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" })); expect(composer().value).toBe("原始无项目问题");
    fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" })); expect(composer().value).toBe("目标桶已有问题");
    expect(previewPosts()).toHaveLength(0); expect(paidPosts()).toHaveLength(0);
  });
  it.each(["account", "authz"])("clears a pending move and its draft on %s change", async kind => {
    const patch = deferred<Response>(); showResearch("/research?session=solo"); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "不能串号的迁移草稿" } });
    intercept = (path, init) => path.endsWith("/solo/project") && init.method === "PATCH" ? patch.promise : undefined;
    chooseInlineProject();
    const next = kind === "account" ? login("owner-b") : login("owner-a", 3); serverSession = next;
    act(() => sessionState!.acceptSession(next)); await ready();
    sessions = sessions.map(item => item.sessionId === "solo" ? { ...item, studyId: "p2" } : item); details.solo = { ...details.solo, studyId: "p2" };
    await act(async () => patch.resolve(json(sessions.find(item => item.sessionId === "solo"))));
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    fireEvent.click(screen.getByRole("button", { name: "独立对话" })); await ready();
    expect(composer().value).toBe(""); expect(screen.queryByRole("button", { name: "切换保留草稿" })).toBeNull();
    expect(document.body.textContent).not.toContain("不能串号的迁移草稿"); expect(paidPosts()).toHaveLength(0);
  });
  it("does not attach a stale bucket after an external move without a local move record", async () => {
    show("/research?session=solo"); await ready(); fireEvent.change(composer(), { target: { value: "外部变更前草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    details.solo = { ...details.solo, studyId: "p2" };
    fireEvent.click(screen.getByRole("button", { name: "独立对话" })); await ready();
    expect(composer().value).toBe(""); expect(screen.queryByRole("button", { name: "切换保留草稿" })).toBeNull();
  });
  it("resets the picker, create form and error after cancelling and reselecting the skill", async () => {
    show("/research"); await ready(); chooseNatureSkill();
    fireEvent.change(within(projectGuide()).getByRole("combobox"), { target: { value: "p2" } });
    fireEvent.click(screen.getByRole("button", { name: "移除技能：精读论文" })); chooseNatureSkill();
    expect((within(projectGuide()).getByRole("combobox") as HTMLSelectElement).value).toBe("");
    expect(within(projectGuide()).getByRole("button", { name: "使用该项目" }).hasAttribute("disabled")).toBe(true);
    vi.mocked(WorkbenchApi.prototype.createStudy).mockRejectedValue(new Error("项目创建暂时失败"));
    fireEvent.click(within(projectGuide()).getByRole("button", { name: "新建项目" }));
    fireEvent.change(within(projectGuide()).getByRole("textbox", { name: "新项目名称" }), { target: { value: "不能残留的名称" } });
    fireEvent.click(within(projectGuide()).getByRole("button", { name: "新建并继续" })); await screen.findByText("项目创建暂时失败");
    fireEvent.click(screen.getByRole("button", { name: "移除技能：精读论文" })); chooseNatureSkill();
    expect(screen.queryByText("项目创建暂时失败")).toBeNull(); expect(within(projectGuide()).queryByRole("textbox")).toBeNull();
    expect((within(projectGuide()).getByRole("combobox") as HTMLSelectElement).value).toBe("");
    fireEvent.click(within(projectGuide()).getByRole("button", { name: "新建项目" }));
    expect((within(projectGuide()).getByRole("textbox", { name: "新项目名称" }) as HTMLInputElement).value).toBe("");
  });
});

describe("PR487 Fix2 move conflicts, creation failures and access fences", () => {
  const reference: StructuredReferenceChip = { id: "local:inline-paper", kind: "local_file", fileId: "inline-paper", parseVersion: "v1", label: inlinePaper.filename };
  const previews = () => calls(/research-materials\/preview$/, "POST");
  const paid = () => calls(/confirm-and-start$/, "POST");
  async function card(provider = false) {
    localFileFixtures = [inlinePaper]; savedMaterials.solo = [reference]; intercept = inlinePreview;
    const view = provider ? showResearch("/research?session=solo") : show("/research?session=solo");
    await ready(); chooseNatureSkill(); fireEvent.change(composer(), { target: { value: "PRIVATE_FIX2_QUESTION" } });
    chooseInlineProject(); await screen.findByRole("region", { name: "材料确认清单" });
    return view;
  }
  it("preserves both drafts on a normal move and through another move, then rechecks the chosen draft", async () => {
    const store = createComposerDraftStore();
    store.save(store.epoch(), { parkedDrafts: [{ projectId: "p2", page: "session:solo", composer: { text: "目标稿", selectedSkill: null, references: [] } }],
      pendingTurns: new Map(), pendingNature: new Map(), unresolved: new Map(), researchSources: {} });
    savedMaterials.solo = [reference]; localFileFixtures = [inlinePaper]; intercept = inlinePreview;
    show("/research?session=solo", { composerDraftStore: store }); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "来源稿" } }); chooseInlineProject(); await ready();
    expect(composer().value).toBe("目标稿"); expect(previews()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" })); await ready(); expect(composer().value).toBe("来源稿");
    fireEvent.change(composer(), { target: { value: "来源稿编辑后" } });
    fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" })); await ready(); expect(composer().value).toBe("目标稿");
    fireEvent.click(screen.getByRole("button", { name: "对话操作：独立对话" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：独立对话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("button", { name: "确认移入" })); await ready();
    expect(composer().value).toBe("目标稿"); expect(previews()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" })); await ready(); expect(composer().value).toBe("来源稿编辑后");
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await screen.findByRole("region", { name: "材料确认清单" });
    expect(previews()).toHaveLength(1); expect(paid()).toHaveLength(0);
  });
  it.each(["500", "network"])("stops session creation after one attempt and keeps the original identity for explicit retries: %s", async failure => {
    let failing = true;
    intercept = (path, init) => path === "/api/agent/sessions" && init.method === "POST" && failing
      ? failure === "500" ? json({ detail: { code: "unavailable" } }, 500) : Promise.reject(new TypeError("offline")) : inlinePreview(path, init);
    show("/research", { initialSelection: { id: "fix2-create", quote: "", reference } }); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "保留创建失败的原稿" } }); chooseInlineProject();
    await screen.findByRole("button", { name: "重试创建对话" }); await flush(); await flush();
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(1);
    const key = JSON.parse(String(calls("/api/agent/sessions", "POST")[0][1]?.body)).draftId;
    expect(key).toBeTruthy(); expect(composer().value).toBe("保留创建失败的原稿");
    expect(document.querySelector('[data-ref-id="local:inline-paper"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试创建对话" }));
    await waitFor(() => expect(calls("/api/agent/sessions", "POST")).toHaveLength(2)); await flush(); await flush();
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(2); expect(previews()).toHaveLength(0);
    failing = false; fireEvent.click(await screen.findByRole("button", { name: "重试创建对话" }));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(3);
    expect(calls("/api/agent/sessions", "POST").map(([, init]) => JSON.parse(String(init?.body)).draftId)).toEqual([key, key, key]);
    expect(previews()).toHaveLength(1); expect(paid()).toHaveLength(0);
  });
  it.each([false, true])("clears private content and confirmations on a current materials 403 (provider=%s)", async provider => {
    await card(provider);
    intercept = (path, init) => path.endsWith("/solo/materials") ? json({ detail: { code: "forbidden" } }, 403) : inlinePreview(path, init);
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull());
    expect(document.body.textContent).not.toContain("PRIVATE_FIX2_QUESTION"); expect(document.body.textContent).not.toContain(inlinePaper.filename);
    expect(screen.queryByRole("button", { name: "重试创建对话" })).toBeNull(); expect(screen.queryByRole("button", { name: "切换保留草稿" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull(); expect(paid()).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  it("ignores an old account materials 403 after the new account starts a private draft", async () => {
    await card(true); const old = deferred<Response>();
    intercept = (path, init) => path.endsWith("/solo/materials") ? old.promise : inlinePreview(path, init);
    const before = calls("/api/agent/sessions/solo/materials", "GET").length;
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(calls("/api/agent/sessions/solo/materials", "GET").length).toBeGreaterThan(before));
    intercept = inlinePreview; serverSession = login("owner-b"); act(() => sessionState!.acceptSession(serverSession!)); await ready();
    fireEvent.change(composer(), { target: { value: "新账号自己的草稿" } });
    await act(async () => old.resolve(json({ detail: { code: "forbidden" } }, 403)));
    expect(composer().value).toBe("新账号自己的草稿"); expect(paid()).toHaveLength(0);
  });
  it("fences a focus event and confirmation click in the same task", async () => {
    await card(); const read = deferred<Response>();
    intercept = (path, init) => path.endsWith("/solo/materials") ? read.promise : inlinePreview(path, init);
    const confirm = screen.getByRole("button", { name: "确认并开始分析" });
    act(() => { window.dispatchEvent(new Event("focus")); fireEvent.click(confirm); });
    await flush(); expect(paid()).toHaveLength(0);
    await act(async () => read.resolve(json({ studyId: "p2", references: [reference], pending: false })));
    await waitFor(() => expect((screen.getByRole("button", { name: "确认并开始分析" }) as HTMLButtonElement).disabled).toBe(false));
    expect(paid()).toHaveLength(0);
  });
  it("clears pending move records and parked private drafts when materials revocation resets the workspace", async () => {
    let captured = createInitialAgentWorkspaceState();
    const original = workspaceState.agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => {
      const next = original(state, action); captured = next; return next;
    });
    await card();
    // Record a real pending move, switch away, then revoke the active materials.
    const patch = deferred<Response>();
    intercept = (path, init) => path.endsWith("/solo/project") && init.method === "PATCH" ? patch.promise : inlinePreview(path, init);
    fireEvent.click(screen.getByRole("button", { name: "对话操作：独立对话" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：独立对话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
    expect(captured.pendingSessionMoves.solo).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    intercept = path => path.endsWith("/s1/materials") ? json({ detail: { code: "forbidden" } }, 403) : undefined;
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(captured.authClearedNotice).toBeTruthy());
    expect(captured.pendingSessionMoves).toEqual({}); expect(captured.parkedDrafts).toEqual([]); expect(captured.composer.references).toEqual([]);
    await act(async () => patch.resolve(json({ ...details.solo, studyId: "p1" })));
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull(); expect(paid()).toHaveLength(0);
  });
});

describe("PR487 Fix3 confirmed drafts are independent of move attempts", () => {
  const files = [inlinePaper, { ...inlinePaper, fileId: "fix3-second", filename: "Fix3 第二份.txt" },
    { ...inlinePaper, fileId: "fix3-third", filename: "Fix3 第三份.txt" }];
  const refs = files.map(file => ({ id: `local:${file.fileId}`, kind: "local_file" as const, label: file.filename, fileId: file.fileId, parseVersion: "v1" }));
  const primary = { text: "目标稿", selectedSkill: "review_diagnosis" as const, references: [refs[0]] };
  const third = { text: "A 原有第三稿", selectedSkill: "problem_definition" as const, references: [refs[2]] };
  async function start() {
    const store = createComposerDraftStore();
    store.save(store.epoch(), { parkedDrafts: [{ projectId: "p2", page: "session:solo", composer: primary },
      { projectId: "p1", page: "session:solo", composer: third }], pendingTurns: new Map(), pendingNature: new Map(), unresolved: new Map(), researchSources: {} });
    localFileFixtures = files; savedMaterials.solo = [refs[0]];
    const view = show("/research?session=solo", { composerDraftStore: store }); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "来源稿" } }); chooseInlineProject(); await ready();
    expect(composer().value).toBe(primary.text); await rotate(); expect(composer().value).toBe("来源稿");
    fireEvent.change(composer(), { target: { value: "来源稿编辑后" } });
    fireEvent.click(screen.getByRole("button", { name: "移除技能：精读论文" }));
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    fireEvent.click(screen.getByRole("option", { name: "@设计方法" }));
    searchMention("文件："); fireEvent.click(await screen.findByRole("option", { name: "@文件：Fix3 第二份.txt" }));
    await waitFor(() => expect(savedMaterials.solo).toHaveLength(2)); await rotate();
    await waitFor(() => expect(savedMaterials.solo).toHaveLength(1));
    return { store, view };
  }
  async function rotate() { fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" })); await ready(); }
  function assertDraft(text: string) {
    expect(composer().value).toBe(text);
    const label = text.startsWith(primary.text) ? "审稿诊断" : text === third.text ? "定义问题" : "设计方法";
    expect(screen.getByRole("button", { name: `移除技能：${label}` })).toBeTruthy();
    const selected = text.startsWith(primary.text) ? [refs[0]] : text === third.text ? [refs[2]] : [refs[0], refs[1]];
    expect([...document.querySelectorAll(".wb-agent-reference-chip")].map(item => item.getAttribute("data-ref-id")).sort()).toEqual(selected.map(ref => ref.id).sort());
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  }
  function requestMove() {
    fireEvent.click(screen.getByRole("button", { name: "对话操作：独立对话" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：独立对话" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
  }
  async function failMove(status: number | "network") {
    intercept = (path, init) => path.endsWith("/solo/project") && init.method === "PATCH"
      ? status === "network" ? Promise.reject(new TypeError("offline")) : json({ detail: { code: "move_failed" } }, status) : undefined;
    requestMove(); await waitFor(() => expect((screen.getByRole("button", { name: "取消移动" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "取消移动" })); await ready();
  }
  it.each([400, 404, 409])("retains the edited alternate after a definite second move failure and a remount: %s", async status => {
    const { store, view } = await start(); await failMove(status);
    assertDraft(primary.text); await rotate(); assertDraft("来源稿编辑后"); await rotate();
    view.unmount();
    const saved = store.read(store.epoch())!;
    expect(saved.pendingSessionMoves?.solo).toBeUndefined();
    expect(saved.retainedSessionDrafts?.solo.projectId).toBe("p2");
    show("/research?project=p2&session=solo", { composerDraftStore: store }); await ready();
    assertDraft(primary.text); await rotate(); assertDraft("来源稿编辑后");
  });
  it.each([[500, "p2"], ["network", "p2"], [500, "p1"], ["network", "p1"]] as const)("retains confirmed drafts while an unknown move is reconciled to %s / %s", async (status, owner) => {
    const { store, view } = await start(); await failMove(status);
    assertDraft(primary.text); await rotate(); assertDraft("来源稿编辑后"); await rotate();
    if (owner === "p1") fireEvent.change(composer(), { target: { value: "目标稿在结果未知时继续编辑" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0);
    view.unmount(); expect(store.read(store.epoch())!.pendingSessionMoves?.solo.phase).toBe("unknown");
    sessions = sessions.map(item => item.sessionId === "solo" ? { ...item, studyId: owner } : item); details.solo = { ...details.solo, studyId: owner };
    show(`/research?project=${owner}&session=solo`, { composerDraftStore: store }); await ready();
    if (owner === "p2") { assertDraft(primary.text); await rotate(); assertDraft("来源稿编辑后"); }
    else { assertDraft(third.text); await rotate(); assertDraft("目标稿在结果未知时继续编辑"); await rotate(); assertDraft("来源稿编辑后"); await rotate(); assertDraft(third.text); }
  });
  it.each([409, 500])("can explicitly retry a failed second move and cycle all three complete drafts: %s", async status => {
    const { store, view } = await start(); await failMove(status); intercept = undefined;
    requestMove(); await waitFor(() => expect(screen.queryByRole("dialog", { name: "移入项目" })).toBeNull()); await ready();
    assertDraft(third.text); await rotate(); assertDraft(primary.text); await rotate(); assertDraft("来源稿编辑后");
    fireEvent.change(composer(), { target: { value: "来源稿编辑后再编辑" } }); await rotate(); assertDraft(third.text);
    view.unmount(); show("/research?project=p1&session=solo", { composerDraftStore: store }); await ready();
    assertDraft(third.text); await rotate(); assertDraft(primary.text); await rotate(); assertDraft("来源稿编辑后再编辑");
  });
  it.each([401, 403])("clears both confirmed drafts and an in-flight attempt on real access loss: %s", async status => {
    let captured = createInitialAgentWorkspaceState(); const reducer = workspaceState.agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => { const next = reducer(state, action); captured = next; return next; });
    await start(); const patch = deferred<Response>();
    intercept = (path, init) => path.endsWith("/solo/project") && init.method === "PATCH" ? patch.promise : undefined;
    requestMove(); expect(captured.retainedSessionDrafts.solo.drafts).toHaveLength(1); expect(captured.pendingSessionMoves.solo).toBeTruthy();
    intercept = (path, init) => path.endsWith("/solo/materials") ? json({ detail: { code: status === 401 ? "unauthenticated" : "forbidden" } }, status)
      : path.endsWith("/solo/project") && init.method === "PATCH" ? patch.promise : undefined;
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(captured.authClearedNotice).toBeTruthy());
    expect(captured.retainedSessionDrafts).toEqual({}); expect(captured.pendingSessionMoves).toEqual({}); expect(captured.parkedDrafts).toEqual([]);
    await act(async () => patch.resolve(json({ ...details.solo, studyId: "p1" })));
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull(); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each(["added-third", "only-second"].flatMap(server => ["merge", "server", "replace"].map(choice => [server, choice])))
    ("Fix4 passively restores without writes, then explicitly resolves %s / %s", async (server, choice) => {
    const { store, view } = await start(); view.unmount();
    savedMaterials.solo = server === "added-third" ? [refs[0], refs[2]] : [refs[1]];
    const authoritative = [...savedMaterials.solo], before = calls(/solo\/materials$/, "PATCH").length;
    show("/research?project=p2&session=solo", { composerDraftStore: store }); await ready();
    expect(screen.getByText("检测到会话资料已在其他位置更新")).toBeTruthy();
    assertDraft(primary.text); expect(savedMaterials.solo).toEqual(authoritative);
    expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: choice === "merge" ? "合并双方资料" : choice === "server" ? "使用服务端当前资料" : "替换为本草稿所选资料" }));
    await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
    const expected = choice === "server" ? authoritative : choice === "replace" ? [refs[0]]
      : [...authoritative, ...[refs[0]].filter(ref => !authoritative.some(item => item.id === ref.id))];
    expect(savedMaterials.solo).toEqual(expected); expect(composer().value).toBe(primary.text);
    await waitFor(() => expect([...document.querySelectorAll(".wb-agent-reference-chip")].map(item => item.getAttribute("data-ref-id")).sort()).toEqual(expected.map(ref => ref.id).sort()));
    const writes = calls(/solo\/materials$/, "PATCH").slice(before);
    expect(writes).toHaveLength(choice === "server" || choice === "merge" && server === "added-third" ? 0 : 1);
    if (choice === "merge" && writes.length) expect(JSON.parse(String(writes[0][1]?.body)).remove).toEqual([]);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
    await rotate(); assertDraft("来源稿编辑后");
  });
  it("Fix4 can resolve a passive conflict after retrying a transient materials read failure", async () => {
    const { store, view } = await start(); view.unmount(); savedMaterials.solo = [refs[0], refs[2]];
    const before = calls(/solo\/materials$/, "PATCH").length;
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method !== "PATCH" ? json({ detail: { code: "unavailable" } }, 500) : undefined;
    show("/research?project=p2&session=solo", { composerDraftStore: store }); await ready();
    expect(screen.getByRole("button", { name: "重试恢复已选资料" })).toBeTruthy();
    expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
    intercept = undefined; fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "合并双方资料" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("button", { name: "重试恢复已选资料" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "合并双方资料" }));
    await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
    expect(savedMaterials.solo).toEqual([refs[0], refs[2]]); expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
  });
  it("Fix4 detects external additions before an explicit draft switch and never removes them implicitly", async () => {
    await start(); const before = calls(/solo\/materials$/, "PATCH").length;
    savedMaterials.solo = [refs[0], refs[2]]; await rotate();
    assertDraft("来源稿编辑后"); expect(savedMaterials.solo).toEqual([refs[0], refs[2]]);
    expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
    expect(screen.getByText("检测到会话资料已在其他位置更新")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "合并双方资料" }));
    await waitFor(() => expect(savedMaterials.solo).toHaveLength(3));
    expect(JSON.parse(String(calls(/solo\/materials$/, "PATCH").at(-1)?.[1]?.body)).remove).toEqual([]);
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each(["wrong-owner", "pending"])("Fix4 refuses every material write after an unverified first read: %s", async mode => {
    const { store, view } = await start(); view.unmount();
    const before = calls(/solo\/materials$/, "PATCH").length;
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method !== "PATCH"
      ? json({ studyId: mode === "wrong-owner" ? "p1" : "p2", references: [refs[2]], pending: mode === "pending" }) : undefined;
    show("/research?project=p2&session=solo", { composerDraftStore: store }); await ready();
    assertDraft(primary.text); await rotate(); assertDraft("来源稿编辑后");
    expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it("Fix4 keeps unknown-move draft rotations in memory until authoritative reentry", async () => {
    const { store, view } = await start(); await failMove(500);
    const before = calls(/solo\/materials$/, "PATCH").length;
    await rotate(); assertDraft("来源稿编辑后"); await rotate(); assertDraft(primary.text);
    expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
    view.unmount(); intercept = undefined;
    show("/research?project=p2&session=solo", { composerDraftStore: store }); await ready();
    await rotate(); assertDraft("来源稿编辑后");
    await waitFor(() => expect(savedMaterials.solo).toEqual([refs[0], refs[1]]));
  });
  it("Fix4 waits for a completed first read before an explicit attachment change may write", async () => {
    const { store, view } = await start(); view.unmount();
    const get = deferred<Response>(), before = calls(/solo\/materials$/, "PATCH").length;
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method !== "PATCH" ? get.promise : undefined;
    show("/research?project=p2&session=solo", { composerDraftStore: store }); await flush();
    expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
    await act(async () => get.resolve(json({ studyId: "p2", references: [refs[2]], pending: false })));
    await ready(); expect(calls(/solo\/materials$/, "PATCH")).toHaveLength(before);
    expect(screen.getByText("检测到会话资料已在其他位置更新")).toBeTruthy();
  });
  it("bounds scoped draft cleanup and ignores an obsolete move failure", () => {
    let state: AgentWorkspaceState = { ...createInitialAgentWorkspaceState(), retainedSessionDrafts: {
      solo: { projectId: "p2", drafts: [{ composer: primary }] }, s3: { projectId: "p2", drafts: [{ composer: third }] },
    } };
    state = agentWorkspaceReducer(state, { type: "PATCH", patch: { activeSessionId: "s3", activeProjectId: "p2", composer: third } });
    state = agentWorkspaceReducer(state, { type: "RECORD_SESSION_MOVE", sessionId: "s3", sourceProjectId: "p2", targetProjectId: "p1", attemptId: "new-attempt" });
    state = agentWorkspaceReducer(state, { type: "CLEAR_SESSION_MOVE", sessionId: "s3", attemptId: "old-attempt" });
    expect(state.pendingSessionMoves.s3.attemptId).toBe("new-attempt");
    state = agentWorkspaceReducer(state, { type: "FORGET_DRAFTS", projectId: "p2", pages: new Set(["session:solo"]) });
    expect(state.retainedSessionDrafts.solo).toBeUndefined(); expect(state.retainedSessionDrafts.s3.drafts[0].composer).toBe(third);
    expect(state.pendingSessionMoves.s3.attemptId).toBe("new-attempt");
    state = agentWorkspaceReducer(state, { type: "RECONCILE_SESSION_MOVE", sessionId: "s3", projectId: "p1" });
    state = agentWorkspaceReducer(state, { type: "SESSION_MOVE_UNKNOWN", sessionId: "s3", attemptId: "new-attempt" });
    expect(state.pendingSessionMoves.s3.phase).toBe("confirmed");
  });
});

describe("PR487 Fix5 one-shot writes, authorization priority and cancelled origins", () => {
  const files = [inlinePaper, { ...inlinePaper, fileId: "fix5-second", filename: "Fix5 second.txt" },
    { ...inlinePaper, fileId: "fix5-third", filename: "Fix5 third.txt" }];
  const refs: StructuredReferenceChip[] = files.map(file => ({ id: `local:${file.fileId}`, kind: "local_file", fileId: file.fileId, label: file.filename, parseVersion: "v1" }));
  function preview(path: string, init: RequestInit) {
    const response = inlinePreview(path, init); if (!response) return;
    const selected = JSON.parse(String(init.body)).files as { fileId: string }[];
    return response.json().then(payload => {
      const material = payload.view.manifest.materials[0], file = payload.files[0];
      payload.view.manifest.materials = selected.map(({ fileId }) => ({ ...material, sourceKey: `local_file:${fileId}` }));
      payload.files = selected.map(({ fileId }) => ({ ...file, fileId, filename: files.find(item => item.fileId === fileId)!.filename }));
      return json(payload, 201);
    });
  }
  const writes = () => calls(/solo\/materials$/, "PATCH");
  const reads = () => calls(/solo\/materials$/, "GET");
  const choiceName = (kind: string) => kind === "replace" ? "替换为本草稿所选资料" : "合并双方资料";
  function noExecution() { expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0); }
  async function conflict(provider = false) {
    sessions = sessions.map(item => item.sessionId === "solo" ? { ...item, studyId: "p2" } : item); details.solo = { ...details.solo, studyId: "p2" };
    localFileFixtures = files;
    const store = createComposerDraftStore();
    store.save(store.epoch(), { parkedDrafts: [{ projectId: "p2", page: "session:solo", composer: { text: "PRIVATE_FIX5", selectedSkill: "paper_reading", references: [refs[0]] } }],
      retainedSessionDrafts: { solo: { projectId: "p2", drafts: [{ composer: { text: "PRIVATE_FIX5_BACKUP", selectedSkill: "method_design", references: [refs[1]] } }] } },
      pendingTurns: new Map(), pendingNature: new Map(), unresolved: new Map(), researchSources: {} });
    savedMaterials.solo = provider ? [refs[0]] : [refs[1]];
    const view = provider ? showResearch("/research?project=p2&session=solo") : show("/research?project=p2&session=solo", { composerDraftStore: store });
    await ready();
    if (provider) {
      fireEvent.change(composer(), { target: { value: "PRIVATE_FIX5" } }); chooseNatureSkill();
      savedMaterials.solo = [refs[1]]; act(() => window.dispatchEvent(new Event("focus")));
    }
    await screen.findByText("检测到会话资料已在其他位置更新");
    return { store, view };
  }
  it.each(["switch", "remount", "focus"])("drops a queued conflict send across %s during verification", async boundary => {
    const { view, store } = await conflict();
    const read = deferred<Response>();
    let held = false;
    intercept = (path, init) => {
      if (!held && path.endsWith("/solo/materials") && init.method !== "PATCH" && writes().length) {
        held = true; return read.promise;
      }
      return preview(path, init);
    };
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expect(writes()).toHaveLength(0); noExecution();
    fireEvent.click(screen.getByRole("button", { name: choiceName("replace") }));
    await waitFor(() => expect(held).toBe(true)); noExecution();
    if (boundary === "switch") {
      fireEvent.click(screen.getByRole("button", { name: "A 第一对话" }));
      await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s1"));
    } else if (boundary === "remount") {
      view.unmount();
      show("/research?project=p2&session=solo", { composerDraftStore: store }); await ready();
    } else {
      act(() => window.dispatchEvent(new Event("focus"))); await flush();
    }
    await act(async () => read.resolve(json({ studyId: "p2", references: [refs[0]], pending: false })));
    await flush(); expect(writes()).toHaveLength(1); noExecution();
  });
  it.each(["replace", "merge"])("never replays a failed %s on focus or the read-only retry", async kind => {
    await conflict();
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method === "PATCH" ? json({ detail: { code: "unavailable" } }, 500) : undefined;
    fireEvent.click(screen.getByRole("button", { name: choiceName(kind) }));
    await screen.findByRole("button", { name: "重试恢复已选资料" }); expect(writes()).toHaveLength(1);
    savedMaterials.solo = [refs[1], refs[2]]; const before = reads().length;
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(reads().length).toBeGreaterThan(before)); await flush();
    expect(writes()).toHaveLength(1); expect(savedMaterials.solo).toEqual([refs[1], refs[2]]);
    expect(screen.getByText(/当前会话资料：.*Fix5 third/)).toBeTruthy();
    // A later ordinary read failure exposes the same strictly read-only retry.
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method !== "PATCH" ? json({ detail: { code: "unavailable" } }, 500) : undefined;
    act(() => window.dispatchEvent(new Event("focus")));
    await screen.findByRole("button", { name: "重试恢复已选资料" }); intercept = undefined;
    fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" })); await flush();
    expect(writes()).toHaveLength(1); expect(savedMaterials.solo).toEqual([refs[1], refs[2]]); noExecution();
  });
  it("never replays a failed explicit draft-switch synchronization on focus", async () => {
    await conflict(); fireEvent.click(screen.getByRole("button", { name: choiceName("replace") }));
    await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
    expect(writes()).toHaveLength(1);
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method === "PATCH" ? json({ detail: { code: "unavailable" } }, 500) : undefined;
    fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" }));
    await screen.findByRole("button", { name: "重试恢复已选资料" }); expect(writes()).toHaveLength(2);
    savedMaterials.solo = [refs[0], refs[2]];
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    expect(writes()).toHaveLength(2); expect(savedMaterials.solo).toEqual([refs[0], refs[2]]);
    expect(composer().value).toBe("PRIVATE_FIX5_BACKUP"); expect(screen.getByText(/当前会话资料：.*Fix5 third/)).toBeTruthy(); noExecution();
  });
  it.each(["replace", "merge"])("verifies an applied %s with a lost PATCH receipt without another write", async kind => {
    await conflict();
    intercept = (path, init) => {
      if (path.endsWith("/solo/materials") && init.method === "PATCH") {
        savedMaterials.solo = kind === "replace" ? [refs[0]] : [refs[1], refs[0]];
        return json({ detail: { code: "unavailable" } }, 500);
      }
    };
    fireEvent.click(screen.getByRole("button", { name: choiceName(kind) }));
    await screen.findByRole("button", { name: "重试恢复已选资料" });
    fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" }));
    await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
    await waitFor(() => expect(document.querySelectorAll(".wb-agent-reference-chip")).toHaveLength(kind === "merge" ? 2 : 1));
    await ready(); expect(writes()).toHaveLength(1); noExecution();
    intercept = preview; fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("region", { name: "材料确认清单" }); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each(["replace", "merge"])("binds the %s click to the displayed server baseline", async kind => {
    await conflict(); const fresh = deferred<Response>();
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method !== "PATCH" ? fresh.promise : undefined;
    fireEvent.click(screen.getByRole("button", { name: choiceName(kind) })); await flush();
    savedMaterials.solo = [refs[1], refs[2]];
    await act(async () => fresh.resolve(json({ studyId: "p2", references: savedMaterials.solo, pending: false })));
    expect(writes()).toHaveLength(0); expect(savedMaterials.solo).toEqual([refs[1], refs[2]]);
    expect(screen.getByText(/当前会话资料：.*Fix5 third/)).toBeTruthy(); noExecution();
    intercept = undefined; fireEvent.click(screen.getByRole("button", { name: choiceName(kind) }));
    await waitFor(() => expect(writes()).toHaveLength(1)); await flush();
    expect(savedMaterials.solo).toEqual(kind === "replace" ? [refs[0]] : [refs[1], refs[2], refs[0]]); noExecution();
  });
  it.each([500, "network"] as const)("only verifies an uncertain PATCH receipt after its confirmation GET fails: %s", async failure => {
    await conflict(); let patched = false, failRead = true;
    intercept = (path, init) => {
      if (!path.endsWith("/solo/materials")) return;
      if (init.method === "PATCH") { savedMaterials.solo = [refs[0]]; patched = true; return json({ studyId: "p2", references: savedMaterials.solo, pending: false }); }
      if (patched && failRead) return failure === "network" ? Promise.reject(new TypeError("offline")) : json({ detail: { code: "unavailable" } }, failure);
    };
    fireEvent.click(screen.getByRole("button", { name: choiceName("replace") }));
    await screen.findByRole("button", { name: "重试恢复已选资料" }); failRead = false;
    fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" }));
    await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
    expect(writes()).toHaveLength(1); expect(savedMaterials.solo).toEqual([refs[0]]); noExecution();
    intercept = preview; fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("region", { name: "材料确认清单" }); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each(["replace", "merge"].flatMap(kind => [401, 403].flatMap(status => ["success", "forbidden"].map(after => [kind, status, after] as const))))
    ("prioritizes the first %s PATCH revocation %s over a queued focus (%s)", async (kind, status, after) => {
    let captured = createInitialAgentWorkspaceState(); const reducer = workspaceState.agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => { const next = reducer(state, action); captured = next; return next; });
    await conflict(); const patch = deferred<Response>(); let count = 0;
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method === "PATCH"
      ? ++count === 1 ? patch.promise : after === "forbidden" ? json({ detail: { code: "forbidden" } }, 403) : undefined : undefined;
    fireEvent.click(screen.getByRole("button", { name: choiceName(kind) })); await waitFor(() => expect(writes()).toHaveLength(1));
    const before = reads().length; act(() => window.dispatchEvent(new Event("focus"))); await flush();
    await act(async () => patch.resolve(json({ detail: { code: status === 401 ? "unauthenticated" : "forbidden" } }, status)));
    await waitFor(() => expect(captured.authClearedNotice).toBeTruthy());
    expect(captured.composer.text).toBe(""); expect(captured.retainedSessionDrafts).toEqual({}); expect(captured.pendingSessionMoves).toEqual({}); expect(captured.parkedDrafts).toEqual([]);
    expect(document.body.textContent).not.toContain("PRIVATE_FIX5"); expect(writes()).toHaveLength(1); expect(reads()).toHaveLength(before); noExecution();
  });
  it.each([401, 403])("does not swallow a superseded same-authorization GET revocation: %s", async status => {
    await conflict(); const get = deferred<Response>();
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method !== "PATCH" ? get.promise : undefined;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    await act(async () => get.resolve(json({ detail: { code: status === 401 ? "unauthenticated" : "forbidden" } }, status)));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull());
    expect(document.body.textContent).not.toContain("PRIVATE_FIX5"); expect(writes()).toHaveLength(0); noExecution();
  });
  it.each(["account", "logout", "authz"])("isolates the old PATCH 403 after %s while keeping the next account's draft", async mode => {
    await conflict(true); const patch = deferred<Response>();
    intercept = (path, init) => path.endsWith("/solo/materials") && init.method === "PATCH" ? patch.promise : undefined;
    fireEvent.click(screen.getByRole("button", { name: choiceName("replace") })); await waitFor(() => expect(writes()).toHaveLength(1));
    if (mode === "logout") await act(async () => { await sessionState!.logout(false); });
    serverSession = mode === "authz" ? login("owner-a", 3) : login("owner-b"); act(() => sessionState!.acceptSession(serverSession!)); await ready();
    fireEvent.change(composer(), { target: { value: "NEXT_ACCOUNT_FIX5" } });
    await act(async () => patch.resolve(json({ detail: { code: "forbidden" } }, 403)));
    expect(composer().value).toBe("NEXT_ACCOUNT_FIX5"); expect(document.body.textContent).not.toContain("PRIVATE_FIX5"); expect(writes()).toHaveLength(1); noExecution();
  });
  it("leaves the current reader and cards intact when a cross-project origin switch is cancelled, then permits confirmation", async () => {
    const scoped = await import("./workbench/useScopedLocalFiles"), original = scoped.useScopedLocalFiles;
    vi.spyOn(scoped, "useScopedLocalFiles").mockImplementation((...args) => ({ ...original(...args), pending: 1 }));
    let captured = createInitialAgentWorkspaceState(); const reducer = workspaceState.agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => { const next = reducer(state, action); captured = next; return next; });
    sessions = sessions.map(item => item.sessionId === "s1" ? { ...item, studyId: "p2" } : item); details.s1 = { ...details.s1, studyId: "p2" };
    cards = [researchCard({ projectId: "p2", status: "confirmed", jobId: "j1", jobStatus: "complete", reportReady: true })];
    intercept = path => path === "/api/agent/projects/p1/jobs/j1/origin" ? json({ source: { sessionId: "s1", projectId: "p2", callId: "call1" } }) : undefined;
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    show("/research?project=p1&session=s2&job=j1"); await ready();
    const open = await screen.findByRole("button", { name: "打开生成对话" }), reader = captured.reader;
    fireEvent.click(open); await waitFor(() => expect(confirm).toHaveBeenCalledOnce()); await flush();
    expect(captured.activeSessionId).toBe("s2"); expect(captured.activeProjectId).toBe("p1"); expect(captured.researchCards).toEqual([]); expect(captured.reader).toBe(reader);
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&session=s2&job=j1"); expect(screen.queryByRole("region", { name: "研究进度" })).toBeNull(); noExecution();
    confirm.mockReturnValue(true); fireEvent.click(screen.getByRole("button", { name: "打开生成对话" }));
    await screen.findByRole("region", { name: "研究进度" }); expect(captured.activeSessionId).toBe("s1"); expect(captured.activeProjectId).toBe("p2"); expect(turnPosts()).toHaveLength(0);
  });
});

describe("PR487 Fix6 verifies the desired material set on every confirmation", () => {
  const files = [inlinePaper, { ...inlinePaper, fileId: "fix5-second", filename: "Fix6 second.txt" },
    { ...inlinePaper, fileId: "fix5-third", filename: "Fix6 third.txt" }];
  const refs: StructuredReferenceChip[] = files.map(file => ({ id: `local:${file.fileId}`, kind: "local_file", fileId: file.fileId, label: file.filename, parseVersion: "v1" }));
  const writes = () => calls(/\/materials$/, "PATCH");
  const previews = () => calls(/research-materials\/preview$/, "POST");
  function preview(path: string, init: RequestInit) {
    const response = inlinePreview(path, init); if (!response) return;
    const selected = JSON.parse(String(init.body)).files as { fileId: string }[];
    return response.json().then(payload => {
      const material = payload.view.manifest.materials[0], file = payload.files[0];
      payload.view.manifest.materials = selected.map(({ fileId }) => ({ ...material, sourceKey: `local_file:${fileId}` }));
      payload.files = selected.map(({ fileId }) => ({ ...file, fileId, filename: files.find(item => item.fileId === fileId)!.filename }));
      return json(payload, 201);
    });
  }
  async function setup(local = [refs[0]], server = [refs[1]]) {
    sessions = sessions.map(item => item.sessionId === "solo" ? { ...item, studyId: "p2" } : item); details.solo = { ...details.solo, studyId: "p2" };
    localFileFixtures = files; savedMaterials.solo = server;
    const store = createComposerDraftStore();
    store.save(store.epoch(), { parkedDrafts: [{ projectId: "p2", page: "session:solo", composer: { text: "PRIVATE_FIX6", selectedSkill: "paper_reading", references: local } }],
      retainedSessionDrafts: { solo: { projectId: "p2", drafts: [{ composer: { text: "PRIVATE_FIX6_BACKUP", selectedSkill: "method_design", references: [refs[1]] } }] } },
      pendingTurns: new Map(), pendingNature: new Map(), unresolved: new Map(), researchSources: {} });
    show("/research?project=p2&session=solo", { composerDraftStore: store }); await ready();
  }
  function expectLocal(expected: StructuredReferenceChip[], text = "PRIVATE_FIX6", skill = "精读论文") {
    expect(composer().value).toBe(text); expect(screen.getByRole("button", { name: `移除技能：${skill}` })).toBeTruthy();
    expect([...document.querySelectorAll(".wb-agent-reference-chip")].map(item => item.getAttribute("data-ref-id")).sort()).toEqual(expected.map(ref => ref.id).sort());
  }
  async function locked(expected: StructuredReferenceChip[], text = "PRIVATE_FIX6", skill = "精读论文") {
    await screen.findByText("检测到会话资料已在其他位置更新"); expectLocal(expected, text, skill);
    const count = writes().length;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    expectLocal(expected, text, skill); expect(writes()).toHaveLength(count);
    expect(screen.getByText("检测到会话资料已在其他位置更新")).toBeTruthy();
    expect(previews()).toHaveLength(0); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  }
  function changeOnConfirmation(actual: StructuredReferenceChip[]) {
    let patched = false, changed = false;
    intercept = (path, init) => {
      if (path.endsWith("/solo/materials")) {
        if (init.method === "PATCH") patched = true;
        else if (patched && !changed) { savedMaterials.solo = actual; changed = true; }
      }
      return preview(path, init);
    };
  }
  it.each(["resolved", "focus", "edit", "changed server", "lost receipt", "revoked", "changed selection"] as const)(
    "binds a send during a visible conflict to one explicit resolution: %s", async mode => {
      await setup();
      await screen.findByText("检测到会话资料已在其他位置更新");
      const read = deferred<Response>();
      let hold = true;
      intercept = (path, init) => {
        if (path.endsWith("/solo/materials") && init.method !== "PATCH" && writes().length && hold) {
          hold = false;
          return read.promise;
        }
        return preview(path, init);
      };
      fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
      expect(writes()).toHaveLength(0); expect(previews()).toHaveLength(0);
      if (mode === "focus") {
        savedMaterials.solo = [refs[0]];
        act(() => window.dispatchEvent(new Event("focus"))); await flush();
      } else if (mode === "changed selection") {
        fireEvent.click(screen.getByRole("button", { name: "使用服务端当前资料" })); await flush();
        expectLocal([refs[1]]);
      } else {
        if (mode === "changed server") savedMaterials.solo = [refs[2]];
        const replace = () => fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
        replace();
        if (mode === "changed server") {
          await screen.findByText(/当前会话资料：.*Fix6 third/);
          expect(writes()).toHaveLength(0); replace();
        }
        await waitFor(() => expect(hold).toBe(false));
        expect(previews()).toHaveLength(0);
        if (mode === "edit") {
          fireEvent.change(composer(), { target: { value: "Edited question" } });
          expect(composer().value).toBe("Edited question");
          fireEvent.change(composer(), { target: { value: "PRIVATE_FIX6" } });
        }
        await act(async () => read.resolve(mode === "lost receipt" ? json({ detail: { code: "unavailable" } }, 500)
          : mode === "revoked" ? json({ detail: { code: "forbidden" } }, 403)
          : json({ studyId: "p2", references: [refs[0]], pending: false })));
        if (mode === "lost receipt") fireEvent.click(await screen.findByRole("button", { name: "重试恢复已选资料" }));
        if (mode === "revoked") expect(document.body.textContent).not.toContain("PRIVATE_FIX6");
      }
      if (mode === "resolved") await screen.findByRole("region", { name: "材料确认清单" });
      else if (mode !== "revoked") await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
      await flush();
      expect(writes()).toHaveLength(mode === "focus" || mode === "changed selection" ? 0 : 1);
      expect(previews()).toHaveLength(mode === "resolved" ? 1 : 0);
      expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
    },
  );
  it.each(["preflight", "write", "reread", "different choice", "retry"] as const)(
    "preserves the first explicit material choice during a duplicate click: %s", async stage => {
      await setup(); await screen.findByText("检测到会话资料已在其他位置更新");
      const gate = deferred<Response>();
      const reads = () => calls(/solo\/materials$/, "GET").length;
      const before = reads();
      let held = false;
      intercept = (path, init) => {
        if (!held && path.endsWith("/solo/materials") && (stage === "write" ? init.method === "PATCH"
          : init.method !== "PATCH" && (stage !== "reread" || writes().length))) {
          held = true; return gate.promise;
        }
        return preview(path, init);
      };
      const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
      const replace = () => click("替换为本草稿所选资料");
      click("发送"); await flush(); replace();
      await waitFor(() => expect(held).toBe(true));
      expect(writes()).toHaveLength(stage === "write" || stage === "reread" ? 1 : 0);
      if (stage === "different choice") click("使用服务端当前资料");
      else replace();
      expect(previews()).toHaveLength(0);
      if (stage === "write") savedMaterials.solo = [refs[0]];
      await act(async () => gate.resolve(stage === "retry" ? json({ detail: { code: "unavailable" } }, 503)
        : json({ studyId: "p2", references: savedMaterials.solo, pending: false })));
      if (stage === "retry") {
        click("重试恢复已选资料"); await flush();
        expect(writes()).toHaveLength(0); expect(previews()).toHaveLength(0);
        replace();
      }
      await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
      const resume = stage !== "different choice" && stage !== "retry";
      if (resume) await screen.findByRole("region", { name: "材料确认清单" });
      await flush();
      expectLocal([stage === "different choice" ? refs[1] : refs[0]]);
      expect(reads() - before).toBe(stage === "retry" ? 4 : 2);
      expect(writes()).toHaveLength(stage === "different choice" ? 0 : 1);
      expect(previews()).toHaveLength(resume ? 1 : 0);
      expect(screen.queryAllByRole("region", { name: "材料确认清单" })).toHaveLength(resume ? 1 : 0);
      expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
      expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
    },
  );
  it("does not let a retained choice resolve a new conflict with the same label", async () => {
    const hooks = await import("./workbench/useConversationMaterials");
    const useMaterials = hooks.useConversationMaterials;
    let first: ReturnType<typeof useMaterials> | undefined;
    vi.spyOn(hooks, "useConversationMaterials").mockImplementation(function useObservedMaterials(options) {
      const materials = useMaterials(options);
      if (materials.conflict) first ??= materials;
      return materials;
    });
    await setup(); await screen.findByText("检测到会话资料已在其他位置更新");
    expect(first?.serverReferences[0].parseVersion).toBe("v1");
    savedMaterials.solo = [{ ...refs[1], parseVersion: "v2" }];
    intercept = preview;
    act(() => window.dispatchEvent(new Event("focus"))); await flush();
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await flush();
    const before = calls(/solo\/materials$/, "GET").length;
    act(() => first!.resolve("replace")); await flush();
    expect(calls(/solo\/materials$/, "GET")).toHaveLength(before);
    expect(writes()).toHaveLength(0); expect(previews()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(writes()).toHaveLength(1); expect(previews()).toHaveLength(1);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  it.each(["preflight", "write", "reread", "manual", "same text", "edit only"] as const)(
    "requires a fresh send after editing during a material choice: %s", async stage => {
      await setup(); await screen.findByText("检测到会话资料已在其他位置更新");
      const gate = deferred<Response>();
      let held = false;
      intercept = (path, init) => {
        if (!held && path.endsWith("/solo/materials") && (stage === "write" ? init.method === "PATCH"
          : init.method !== "PATCH" && (stage !== "reread" || writes().length))) {
          held = true; return gate.promise;
        }
        return preview(path, init);
      };
      const send = () => fireEvent.click(screen.getByRole("button", { name: "发送" }));
      if (stage !== "manual") send();
      fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
      await waitFor(() => expect(held).toBe(true));
      fireEvent.change(composer(), { target: { value: "New question" } });
      if (stage === "same text") fireEvent.change(composer(), { target: { value: "PRIVATE_FIX6" } });
      const draft = stage === "same text" ? "PRIVATE_FIX6" : "New question";
      expect(composer().value).toBe(draft);
      expect(screen.getByText(/草稿已保留。请在资料处理完成后重新发送/)).toBeTruthy();
      if (stage !== "edit only") send();
      expect(previews()).toHaveLength(0);
      if (stage === "write") savedMaterials.solo = [refs[0]];
      await act(async () => gate.resolve(json({ studyId: "p2", references: savedMaterials.solo, pending: false })));
      await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
      await flush(); expectLocal([refs[0]], draft);
      expect(screen.getByText("资料已就绪，请重新发送草稿。")).toBeTruthy();
      expect(previews()).toHaveLength(0); expect(writes()).toHaveLength(1);
      send(); await screen.findByRole("region", { name: "材料确认清单" });
      expect(previews()).toHaveLength(1); expect(writes()).toHaveLength(1);
      expect(JSON.parse(String(previews()[0][1]?.body)).query).toBe(draft);
      expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
      expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
    },
  );
  it("rejects the previous send's choice even for identical text and the same conflict", async () => {
    const hooks = await import("./workbench/useConversationMaterials");
    const useMaterials = hooks.useConversationMaterials;
    let latest!: ReturnType<typeof useMaterials>;
    vi.spyOn(hooks, "useConversationMaterials").mockImplementation(function useObservedMaterials(options) {
      latest = useMaterials(options);
      return latest;
    });
    await setup(); await screen.findByText("检测到会话资料已在其他位置更新");
    intercept = preview;
    const send = () => fireEvent.click(screen.getByRole("button", { name: "发送" }));
    send(); await flush(); const old = latest;
    send(); await flush();
    expect(latest.conflictEpoch).toBe(old.conflictEpoch);
    const reads = calls(/solo\/materials$/, "GET").length;
    act(() => old.resolve("replace")); await flush();
    expect(calls(/solo\/materials$/, "GET")).toHaveLength(reads);
    expect(writes()).toHaveLength(0); expect(previews()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(writes()).toHaveLength(1); expect(previews()).toHaveLength(1);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0); expect(confirmations()).toHaveLength(0);
  });
  it.each(["merge", "replace"])("preserves the draft when the successful %s confirmation reads a third attachment", async kind => {
    await setup(); changeOnConfirmation([refs[2]]);
    fireEvent.click(screen.getByRole("button", { name: kind === "merge" ? "合并双方资料" : "替换为本草稿所选资料" }));
    await waitFor(() => expect(writes()).toHaveLength(1)); await flush();
    expect(screen.getByText(/当前会话资料：.*Fix6 third/)).toBeTruthy();
    await locked([refs[0]]); expect(savedMaterials.solo).toEqual([refs[2]]);
    fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(savedMaterials.solo).toEqual([refs[0]]); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each(["deletion", "addition"])("rejects an external %s from a two-file confirmation", async kind => {
    await setup([refs[0], refs[1]], [refs[2]]);
    changeOnConfirmation(kind === "deletion" ? [refs[0]] : refs);
    fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
    await waitFor(() => expect(writes()).toHaveLength(1)); await flush();
    await locked([refs[0], refs[1]]); expect(writes()).toHaveLength(1);
  });
  it("keeps the confirmation conflict locked when an incomplete merge happens to equal the original draft", async () => {
    await setup(); changeOnConfirmation([refs[0]]);
    fireEvent.click(screen.getByRole("button", { name: "合并双方资料" }));
    await waitFor(() => expect(writes()).toHaveLength(1)); await flush();
    await locked([refs[0]]); expect(writes()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "使用服务端当前资料" }));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(writes()).toHaveLength(1); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each(["patch", "confirmation"].flatMap(stage => ["merge", "replace"].map(kind => [stage, kind])))
    ("uses the same mismatch check after a lost %s receipt for %s", async (stage, kind) => {
    await setup(); let patched = false, fail = true;
    intercept = (path, init) => {
      if (path.endsWith("/solo/materials")) {
        if (init.method === "PATCH") { patched = true; if (stage === "patch") return json({ detail: { code: "unavailable" } }, 500); }
        else if (patched && fail) return json({ detail: { code: "unavailable" } }, 500);
      }
      return preview(path, init);
    };
    fireEvent.click(screen.getByRole("button", { name: kind === "merge" ? "合并双方资料" : "替换为本草稿所选资料" }));
    await screen.findByRole("button", { name: "重试恢复已选资料" }); savedMaterials.solo = [refs[2]]; fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" })); await flush();
    await locked([refs[0]]); expect(writes()).toHaveLength(1);
  });
  it.each(["success", "lost-receipt"])("accepts reordered and normalized metadata on a %s confirmation", async mode => {
    await setup([refs[0], refs[1]], [refs[2]]); let patched = false;
    const normalized = [refs[1], refs[0]].map(ref => ({ ...ref, label: `Normalized ${ref.fileId}`, sectionTitle: "Normalized title", summary: "Display metadata" }));
    intercept = (path, init) => {
      if (path.endsWith("/solo/materials")) {
        if (init.method === "PATCH") { patched = true; if (mode === "lost-receipt") { savedMaterials.solo = normalized; return json({ detail: { code: "unavailable" } }, 500); } }
        else if (patched) { savedMaterials.solo = normalized; return json({ studyId: "p2", references: normalized, pending: false }); }
      }
      return preview(path, init);
    };
    fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
    if (mode === "lost-receipt") { await screen.findByRole("button", { name: "重试恢复已选资料" }); fireEvent.click(screen.getByRole("button", { name: "重试恢复已选资料" })); }
    await waitFor(() => expect(screen.queryByText("检测到会话资料已在其他位置更新")).toBeNull());
    expectLocal([refs[0], refs[1]]); await ready(); expect(writes()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "发送" })); await screen.findByRole("region", { name: "材料确认清单" });
    expect(previews()).toHaveLength(1); expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each(["parseVersion", "locationId"] as const)("does not treat a changed %s as display normalization", async field => {
    await setup(); changeOnConfirmation([{ ...refs[0], [field]: "changed-v2" }]);
    fireEvent.click(screen.getByRole("button", { name: "替换为本草稿所选资料" }));
    await waitFor(() => expect(writes()).toHaveLength(1)); await flush(); await locked([refs[0]]);
  });
  it("verifies the desired set after an explicit draft-switch PATCH", async () => {
    await setup([refs[0]], [refs[0]]); changeOnConfirmation([refs[2]]);
    fireEvent.click(screen.getByRole("button", { name: "切换保留草稿" }));
    await waitFor(() => expect(writes()).toHaveLength(1)); await flush();
    await locked([refs[1]], "PRIVATE_FIX6_BACKUP", "设计方法"); expect(writes()).toHaveLength(1);
  });
  it("verifies the desired set after a newly created session's seed PATCH", async () => {
    localFileFixtures = files; let patched = false, changed = false;
    intercept = (path, init) => {
      if (path.endsWith("/new1/materials")) {
        if (init.method === "PATCH") patched = true;
        else if (patched && !changed) { savedMaterials.new1 = [refs[2]]; changed = true; }
      }
      return preview(path, init);
    };
    show("/research", { initialSelection: { id: "fix6-seed", quote: "", reference: refs[0] } }); await ready(); chooseNatureSkill();
    fireEvent.change(composer(), { target: { value: "PRIVATE_FIX6" } }); chooseInlineProject();
    await waitFor(() => expect(writes()).toHaveLength(1)); await ready();
    await locked([refs[0]]); expect(writes()).toHaveLength(1); expect(savedMaterials.new1).toEqual([refs[2]]);
  });
});

describe("issue 494 ordinary QA local recovery and PR487 clean entry", () => {
  function seedFailure(patch: Partial<AgentTurn> = {}) {
    const turn = recoveryTurn({ turnId: "qa-recovery", state: "failed", errorCode: "provider_unavailable", completedAt: stamp, ...patch });
    turns[turn.turnId] = turn;
    details.s1 = { ...details.s1, turns: [turn], turnsNextCursor: null, messages: [{ messageId: turn.userMessageId!, turnId: turn.turnId,
      sessionId: "s1", role: "user", body: "  原问题逐字恢复\n保留第二行  ", sourceRefs: [], createdAt: stamp }] };
    return turn;
  }
  it.each([
    [false, "failed", "provider_unavailable"], [true, "failed", "provider_unavailable"],
    [false, "cancelled", "cancelled"], [true, "cancelled", "cancelled"],
    [false, "failed", "usage_pending"], [true, "failed", "usage_pending"],
    [false, "failed", "tool_failed"],
  ] as const)("starts a clean conversation in the same project without sending (floating=%s, state=%s, code=%s)", async (floating, state, errorCode) => {
    seedFailure({ state, errorCode, ...(errorCode === "tool_failed" ? { settlementState: "settled" } : {}) });
    show(undefined, { floating });
    const action = await screen.findByRole("button", { name: "新建对话继续提问" });
    await chatReady();
    fireEvent.click(action); await flush();
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&draft=new");
    expect(composer().value).toBe("");
    expect(screen.queryByRole("button", { name: /^移除技能：/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "选择项目保存本次成果" })).toBeNull();
    expect(turnPosts()).toHaveLength(0); expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it.each([
    ["failed", "pending"], ["cancelled", "pending"], ["failed", "settled"],
  ] as const)("restores only the question locally with no request for %s + %s", async (state, settlementState) => {
    seedFailure({ state, settlementState, retryable: false, retryInput: null });
    show(); await ready(); fetcher.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "恢复问题到输入框" }));
    await flush();
    expect(composer().value).toBe("  原问题逐字恢复\n保留第二行  ");
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(fetcher).not.toHaveBeenCalled(); expect(turnPosts()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^重试(上次问题)?$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^移除技能：/ })).toBeNull();
    expect(document.querySelector(".wb-agent-composer [data-ref-id]")).toBeNull();
  });
  it("keeps a typed draft in the paused session without blocking a different conversation", async () => {
    seedFailure({ settlementState: "pending" });
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "独立手填问题" } });
    fireEvent.keyDown(composer(), { key: "Enter" }); await flush();
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    expect(composer().value).toBe("独立手填问题");
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await ready();
    expect(composer().value).toBe("");
    fireEvent.change(composer(), { target: { value: "另一个会话" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(calls("/api/agent/sessions/s2/turns", "POST")).toHaveLength(1));
    expect(turnPosts()).toHaveLength(1);
  });
  it("allows explicit follow-up after a completed answer with optional fees still pending", async () => {
    const turn = seedFailure({ state: "completed", settlementState: "pending", errorCode: null });
    show(); await ready();
    expect(screen.getByText(/前置费用核对中/)).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
    fireEvent.change(composer(), { target: { value: "继续" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(turn.settlementState).toBe("pending");
  });
  it("stops repeated sends after usage_pending from a stale page", async () => {
    intercept = path => path.endsWith("/turns") ? json({ detail: { code: "usage_pending" } }, 409) : undefined;
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "first draft" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await screen.findByText(SAFE_ERROR_MESSAGES.usage_pending);
    fireEvent.change(composer(), { target: { value: "second draft" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await flush();
    expect(composer().value).toBe("second draft");
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" })); await flush();
    // An empty refresh cannot prove that a previous paid call settled.
    fireEvent.keyDown(composer(), { key: "Enter" }); await flush();
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    expect(screen.getByRole("button", { name: "新建对话继续提问" })).toBeTruthy();
  });
  it.each(["failed", "cancelled"] as const)("pauses restored ordinary sends until settlement: %s", async state => {
    const turn = seedFailure({ state, settlementState: "pending" });
    show(); await ready();
    fireEvent.click(screen.getByRole("button", { name: "恢复问题到输入框" }));
    fireEvent.keyDown(composer(), { key: "Enter" });
    await flush();
    expect(turnPosts()).toHaveLength(0);
    expect(composer().value).toBe("  原问题逐字恢复\n保留第二行  ");
    expect(screen.queryByText(/尚未发送/)).toBeNull();
    fireEvent.change(composer(), { target: { value: "edited" } });
    const send = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send); await flush();
    expect(screen.getByText(/当前对话已暂停/)).toBeTruthy();
    expect(composer().value).toBe("edited");
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    Object.assign(turn, { settlementState: "settled" });
    fireEvent.click(within(document.querySelector('[data-turn-id="qa-recovery"]') as HTMLElement).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(send.disabled).toBe(false));
    expect(turnPosts()).toHaveLength(0);
    fireEvent.click(send); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body)).message).toBe("edited");
    expect(screen.queryByText(/尚未发送/)).toBeNull();
  });
  it("preserves an unsent draft and restores the original only after the user clears it", async () => {
    seedFailure(); show(); await ready();
    fireEvent.change(composer(), { target: { value: "必须保留的未发新草稿" } }); fetcher.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "恢复问题到输入框" })); await flush();
    expect(composer().value).toBe("必须保留的未发新草稿");
    expect(screen.getByText("输入框已有草稿，已保留。请先保存或清空后再恢复原问题。")).toBeTruthy();
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.change(composer(), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "恢复问题到输入框" })); await flush();
    expect(composer().value).toBe("  原问题逐字恢复\n保留第二行  "); expect(fetcher).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /^重试(上次问题)?$/ })).toBeNull();
  });
  it("labels the first empty material read as loading the list and keeps it read-only", async () => {
    const response = deferred<Response>();
    intercept = (path, init) => path === "/api/agent/sessions/s1/materials" && init.method !== "PATCH" ? response.promise : undefined;
    show(); await screen.findByText("正在加载资料清单…");
    expect(screen.queryByText("正在恢复已选资料…")).toBeNull();
    expect(calls(/\/materials$/, "PATCH")).toHaveLength(0);
    await act(async () => response.resolve(json({ studyId: "p1", references: [], pending: false }))); await ready();
    expect(screen.queryByText("正在加载资料清单…")).toBeNull();
    expect(calls(/\/materials$/, "PATCH")).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
  });
  const retryQuestion = "按原范围重试";
  const originalInput = { message: retryQuestion, tool: "auto_retrieval" as const,
    arguments: { query: retryQuestion, automatic: true }, references: [] };
  const retryCard = () => within(document.querySelector('[data-turn-id="qa-recovery"]') as HTMLElement);
  function seedRetry(usageBlocked?: boolean, paged = false) {
    seedFailure({ settlementState: "settled", retryable: true, retryInput: originalInput });
    const old = recoveryTurn({ turnId: "old", state: "failed", errorCode: "provider_unavailable", completedAt: stamp });
    turns.old = old;
    details.s1.usageBlocked = usageBlocked;
    if (paged) details.s1.turnsNextCursor = "older";
    else details.s1.turns!.push(old);
    return old;
  }

  it.each([true, false, undefined])("checks session usage separately from individual retry grants (%s)", async blocked => {
    const old = seedRetry(blocked);
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "保留本对话草稿" } });
    const retry = () => retryCard().getByRole("button", { name: "重试上次问题" }) as HTMLButtonElement;
    expect(retry().disabled).toBe(blocked !== false);
    expect(screen.getAllByRole("button", { name: "重试上次问题" })).toHaveLength(1);
    if (blocked !== false) {
      expect(retryCard().getByText(/本对话仍有费用待核/)).toBeTruthy();
      fireEvent.click(retry()); fireEvent.keyDown(composer(), { key: "Enter" }); await flush();
      expect(composer().value).toBe("保留本对话草稿");
      expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
      if (blocked === undefined) old.settlementState = "settled";
      else details.s1.usageBlocked = false;
      fireEvent.click(retryCard().getByRole("button", { name: "刷新状态" }));
      await waitFor(() => expect(retry().disabled).toBe(false));
    }
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    fireEvent.click(retry()); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(originalInput);
    expect(composer().value).toBe("保留本对话草稿");
    expect(settings.p1).toEqual(DEFAULT_PROJECT_SETTINGS);
  });

  it("prioritizes pending usage while retry materials sync and rechecks both before sending", async () => {
    seedRetry(true);
    const hold = deferred<Response>();
    intercept = path => path.endsWith("/s1/materials") ? hold.promise : undefined;
    show();
    await screen.findByText(/本对话仍有费用待核/);
    expect(retryCard().queryByText(/正在同步本对话的资料/)).toBeNull();
    expect(retryCard().queryByRole("button", { name: "重试上次问题" })).toBeNull();
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    await act(async () => hold.resolve(json({ studyId: "p1", references: [], pending: false })));
    const retry = await retryCard().findByRole("button", { name: "重试上次问题" });
    expect((retry as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(retry); await flush();
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    details.s1.usageBlocked = false;
    fireEvent.click(retryCard().getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    fireEvent.click(retry); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(originalInput);
    await waitFor(() => expect(channels).toHaveLength(1));
    expect(turnPosts()).toHaveLength(1);
  });

  it("keeps a blocker outside the visible page local to its session", async () => {
    seedRetry(true, true);
    show(); await ready();
    const retry = retryCard().getByRole("button", { name: "重试上次问题" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(true); fireEvent.click(retry);
    fireEvent.click(screen.getByRole("button", { name: "B 对话" })); await ready();
    expect(screen.queryByText(/本对话仍有费用待核/)).toBeNull();
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    fireEvent.change(composer(), { target: { value: "另一个项目" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => expect(calls("/api/agent/sessions/s3/turns", "POST")).toHaveLength(1));
  });

  it("does not let a late history page clear a newer session denial", async () => {
    seedRetry(false, true);
    const older = deferred<Response>();
    intercept = path => path.includes("turns_cursor=") ? older.promise
      : path.endsWith("/turns") ? json({ detail: { code: "usage_pending" } }, 409) : undefined;
    show(); await ready();
    fireEvent.change(composer(), { target: { value: "等待核对" } });
    fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" }));
    await waitFor(() => expect(fetcher.mock.calls.filter(([input]) => String(input).includes("turns_cursor="))).toHaveLength(1));
    fireEvent.click(retryCard().getByRole("button", { name: "重试上次问题" }));
    await screen.findByText(SAFE_ERROR_MESSAGES.usage_pending);
    await act(async () => older.resolve(json({ ...details.s1, turns: [], messages: [], turnsNextCursor: null })));
    const retry = () => retryCard().getByRole("button", { name: "重试上次问题" }) as HTMLButtonElement;
    expect(retry().disabled).toBe(true);
    details.s1.usageBlocked = true;
    fireEvent.click(retryCard().getByRole("button", { name: "刷新状态" })); await flush();
    fireEvent.click(retry()); fireEvent.keyDown(composer(), { key: "Enter" }); await flush();
    expect(retry().disabled).toBe(true);
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    expect(composer().value).toBe("等待核对");
    details.s1.usageBlocked = false;
    fireEvent.click(retryCard().getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(retry().disabled).toBe(false));
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
  });

  it("invalidates a clear usage snapshot when a new stream fails pending", async () => {
    seedRetry(false, true);
    show(); await ready();
    const channel = await send("后续问题");
    const refresh = deferred<Response>();
    intercept = path => path.startsWith("/api/agent/sessions/s1?") || path === "/api/agent/sessions/s1"
      ? refresh.promise : undefined;
    Object.assign(turns[channel.turnId], { state: "failed", settlementState: "pending", errorCode: "provider_unavailable" });
    await emit(channel, "turn.completed", { status: "failed", settlementState: "pending" });
    const retry = () => retryCard().getByRole("button", { name: "重试上次问题" }) as HTMLButtonElement;
    expect(retry().disabled).toBe(true);
    fireEvent.click(retry()); await flush();
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(1);
    await act(async () => refresh.resolve(json({ ...details.s1, usageBlocked: true })));
    await flush();
    expect(retry().disabled).toBe(true);
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(1);
  });

  it.each(["session", "account"])("ignores a late session blocker after changing %s", async change => {
    seedRetry(true, true);
    const snapshot = structuredClone(details.s1), late = deferred<Response>();
    let started = false;
    intercept = path => {
      if (path.split("?")[0] !== "/api/agent/sessions/s1") return undefined;
      started = true;
      return late.promise;
    };
    const view = show(); await waitFor(() => expect(started).toBe(true));
    intercept = undefined;
    if (change === "session") fireEvent.click(await screen.findByRole("button", { name: "B 对话" }));
    else {
      details.s1 = { ...details.s1, usageBlocked: false, turns: [], messages: [], turnsNextCursor: null };
      serverSession = login("owner-b"); api.adoptSession(serverSession);
      view.rerender(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness /></MemoryRouter>);
    }
    await ready(); fireEvent.change(composer(), { target: { value: "新会话草稿" } });
    await act(async () => late.resolve(json(snapshot))); await flush();
    expect(screen.queryByText(/本对话仍有费用待核/)).toBeNull();
    expect(screen.queryByRole("button", { name: "重试上次问题" })).toBeNull();
    expect(composer().value).toBe("新会话草稿");
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
  });

  it.each([undefined, "false", null])("keeps a denial on incomplete legacy refresh (%s)", async value => {
    seedRetry(undefined, true);
    Object.assign(details.s1, { usageBlocked: value });
    intercept = path => path.endsWith("/turns") ? json({ detail: { code: "usage_pending" } }, 409) : undefined;
    show(); await ready();
    const retry = () => retryCard().getByRole("button", { name: "重试上次问题" }) as HTMLButtonElement;
    fireEvent.click(retry()); await screen.findByText(SAFE_ERROR_MESSAGES.usage_pending);
    fireEvent.click(retryCard().getByRole("button", { name: "刷新状态" })); await flush();
    expect(retry().disabled).toBe(true); fireEvent.click(retry()); await flush();
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
  });

  it.each([true, false])("keeps manual entry and retry consistent after paging (blocked=%s)", async blocked => {
    const old = seedRetry(blocked, true);
    intercept = path => path.includes("turns_cursor=")
      ? json({ ...details.s1, usageBlocked: !blocked, turns: [old], messages: [], turnsNextCursor: null }) : undefined;
    show(); await ready();
    fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" }));
    await waitFor(() => expect(document.querySelector('[data-turn-id="old"]')).toBeTruthy());
    const retry = retryCard().getByRole("button", { name: "重试上次问题" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(blocked);
    expect(screen.getAllByRole("button", { name: "重试上次问题" })).toHaveLength(1);
    expect(channels).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
    fireEvent.change(composer(), { target: { value: "分页后手动发送" } });
    fireEvent.keyDown(composer(), { key: "Enter" }); await flush();
    if (blocked) {
      expect(composer().value).toBe("分页后手动发送");
      expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    } else {
      await waitFor(() => expect(channels).toHaveLength(1));
      expect(turnPosts()).toHaveLength(1);
      expect(JSON.parse(String(turnPosts()[0][1]?.body)).message).toBe("分页后手动发送");
    }
  });

  it("permits exactly one explicit retry only after a refreshed settled grant and keeps the original default range", async () => {
    const first = seedRetry(true);
    const latest = turns["qa-recovery"];
    Object.assign(latest, { settlementState: "pending", retryable: false, retryInput: null });
    show(); await ready();
    const retry = () => retryCard().getByRole("button", { name: "重试上次问题" }) as HTMLButtonElement;
    const refresh = () => fireEvent.click(retryCard().getByRole("button", { name: "刷新状态" }));
    expect(retryCard().queryByRole("button", { name: /^重试/ })).toBeNull();
    Object.assign(latest, { settlementState: "settled", retryable: true, retryInput: originalInput });
    refresh();
    const blocked = await retryCard().findByRole("button", { name: "重试上次问题" });
    expect((blocked as HTMLButtonElement).disabled).toBe(true);
    expect(retryCard().getByText(/本对话仍有费用待核/)).toBeTruthy();
    fireEvent.click(blocked); await flush();
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    expect(settings.p1).toEqual(DEFAULT_PROJECT_SETTINGS);
    first.settlementState = "settled";
    details.s1.usageBlocked = false;
    refresh();
    await waitFor(() => expect(retry().disabled).toBe(false));
    expect(channels).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
    const enabled = await retryCard().findByRole("button", { name: "重试上次问题" });
    fireEvent.click(enabled); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(originalInput);
    expect(new Headers(turnPosts()[0][1]?.headers).get("Idempotency-Key")).toBeTruthy();
    await waitFor(() => expect(channels).toHaveLength(1));
    expect(turnPosts()).toHaveLength(1);
    expect(settings.p1).toEqual(DEFAULT_PROJECT_SETTINGS);
    expect(screen.queryByText(/本对话仍有费用待核/)).toBeNull();
    expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
  });

  it("keeps a completed answer and pending fees visible through refresh", async () => {
    const turn = seedFailure({ state: "completed", errorCode: null });
    details.s1.messages.push({ messageId: "qa-answer", turnId: turn.turnId, sessionId: "s1", role: "assistant", body: "已完成的实质回答", sourceRefs: [], createdAt: stamp });
    show(); await ready();
    const status = () => document.querySelector(`[data-turn-id="${turn.turnId}"]`) as HTMLElement;
    expect(screen.getByText("已完成的实质回答")).toBeTruthy();
    expect(within(status()).getByRole("heading", { name: "回答已完成" })).toBeTruthy();
    expect(within(status()).getByText(/前置费用核对中/)).toBeTruthy();
    const response = deferred<Response>(); intercept = path => path === `/api/agent/turns/${turn.turnId}` ? response.promise : undefined;
    const refresh = within(status()).getByRole("button", { name: "刷新状态" }); fireEvent.click(refresh); fireEvent.click(refresh);
    await flush(); expect(calls(`/api/agent/turns/${turn.turnId}`)).toHaveLength(1);
    expect((within(status()).getByRole("button", { name: "刷新状态" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("已完成的实质回答")).toBeTruthy();
    Object.assign(turn, { settlementState: "settled" });
    await act(async () => response.resolve(json(turn))); await flush();
    expect(screen.queryByText(/前置费用核对中/)).toBeNull(); expect(screen.getByText("已完成的实质回答")).toBeTruthy();
    expect(turnPosts()).toHaveLength(0);
  });
});

import * as fix1Conversation from "./WorkbenchAgentConversation";
describe("issue 494 consecutive ordinary QA failures", () => {
  const question = "对比 PagedAttention 与 RadixAttention 在 KV cache 管理上的机制差异、适用场景和已知局限，请给出可核查的引用来源，并区分论文事实与你的推测。";
  function seedConsecutive() {
    const history = ["qa-first", "qa-latest"].map((turnId, index) => recoveryTurn({ turnId, state: "failed",
      createdAt: `2026-12-01T07:0${index}:00Z`, completedAt: stamp, errorCode: "provider_unavailable", traceId: "trace-safe" }));
    history.forEach(turn => { turns[turn.turnId] = turn; });
    details.s1 = { ...details.s1, turns: history.slice().reverse(), messages: history.map(turn => ({
      messageId: turn.userMessageId!, turnId: turn.turnId, sessionId: "s1", role: "user", body: question, sourceRefs: [], createdAt: turn.createdAt,
    })) };
    return history[1];
  }
  const latestCard = () => document.querySelector('[data-turn-id="qa-latest"]') as HTMLElement;

  it.each(["public_daily_search", "research_query"] as const)("integrates contradictory %s metadata as a boundary before details and pages erase it", async skill => {
    const latest = seedConsecutive(), first = turns["qa-first"];
    Object.assign(first, { settlementState: "settled", requestedSkill: null });
    details.s1.messages[0].requestedSkill = skill;
    const path = `/api/agent/turns/${first.turnId}/charge-receipt`;
    intercept = url => url === path ? json({ version: 1, turnId: first.turnId, status: "charged", amountNusd: "1" }) : undefined;
    const assertBoundary = () => {
      expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
      expect(calls(path)).toHaveLength(0); expect(turnPosts()).toHaveLength(0);
    };
    const view = show(); await ready(); assertBoundary(); view.unmount();
    let paged = false;
    intercept = (url, init) => {
      if (url === path) return json({ version: 1, turnId: first.turnId, status: "charged", amountNusd: "1" });
      const parsed = new URL(url, "https://fixture.test");
      if (parsed.pathname !== "/api/agent/sessions/s1" || (init.method || "GET") !== "GET") return;
      if (parsed.searchParams.get("turns_cursor") === "contradictory") {
        paged = true;
        return json({ ...details.s1, turns: [first], messages: details.s1.messages.slice(0, 1), turnsNextCursor: null });
      }
      return json(paged ? details.s1 : { ...details.s1, turns: [latest], messages: details.s1.messages.slice(1), turnsNextCursor: "contradictory" });
    };
    show(); await ready();
    fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" })); await flush(); assertBoundary();
    details.s1.messages[0].requestedSkill = null;
    fireEvent.click(within(document.querySelector('[data-turn-id="qa-first"]') as HTMLElement).getByRole("button", { name: "刷新状态" }));
    await flush(); assertBoundary();
  });

  it.each(["public_daily_search", "research_query", "unknown"] as const)("integrates denied or unknown %s classification without an ordinary charge read", async skill => {
    seedConsecutive();
    const first = turns["qa-first"], path = `/api/agent/turns/${first.turnId}/charge-receipt`;
    Object.assign(first, { state: "failed", settlementState: "settled", errorCode: "not_found",
      requestedSkill: skill === "unknown" ? undefined : skill });
    intercept = url => url === path ? json({ version: 1, turnId: first.turnId, status: "not_charged", amountNusd: "0" }) : undefined;
    show(); await ready();
    expect(calls(path)).toHaveLength(0); expect(screen.queryByText(/模型预算未扣费/)).toBeNull();
    expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull(); expect(turnPosts()).toHaveLength(0);
  });

  it.each(["public_daily_search", "research_query"].flatMap(skill => ["not_found", "source_revoked"].map(code => [skill, code] as const)))
    ("keeps explicit %s outside ordinary failure counts through denied details, pages and refresh (%s)", async (skill, code) => {
    const latest = seedConsecutive(), first = turns["qa-first"];
    Object.assign(first, { requestedSkill: skill, errorCode: code, referencesUnavailable: code === "source_revoked",
      references: [{ ...sectionRef, label: "REVOKED_LABEL" }] });
    Object.assign(details.s1.messages[0], { requestedSkill: skill, sourceRedacted: true, body: "REVOKED_BODY" });
    const snapshots: AgentWorkspaceState[] = [], reducer = agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => {
      const next = reducer(state, action); snapshots.push(next); return next;
    });
    const assertBoundary = () => {
      expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
      const stored = snapshots.at(-1)?.sessionDetail?.turns?.find(turn => turn.turnId === first.turnId);
      expect(stored).toMatchObject({ requestedSkill: null, retryInput: null, references: [], retryable: false });
      expect(agentTurnRequestCategory(stored!)).toBe("skill");
      expect(JSON.stringify(snapshots.at(-1)?.sessionDetail)).not.toMatch(/REVOKED_LABEL|REVOKED_BODY|public_daily_search|research_query/);
    };
    const view = show(); await ready(); assertBoundary();
    // A later server view may already have erased the skill name. It cannot turn it into ordinary QA.
    first.requestedSkill = null;
    fireEvent.click(within(document.querySelector('[data-turn-id="qa-first"]') as HTMLElement).getByRole("button", { name: "刷新状态" }));
    await flush(); assertBoundary(); expect(turnPosts()).toHaveLength(0);
    view.unmount();

    first.requestedSkill = skill as AgentTurn["requestedSkill"];
    let paged = false;
    intercept = (path, init) => {
      const url = new URL(path, "https://fixture.test");
      if (url.pathname !== "/api/agent/sessions/s1" || (init.method || "GET") !== "GET") return;
      if (url.searchParams.get("turns_cursor") === "older-skill") {
        paged = true;
        return json({ ...details.s1, turns: [first], messages: details.s1.messages.slice(0, 1), turnsNextCursor: null });
      }
      return json(paged ? details.s1 : { ...details.s1, turns: [latest], messages: details.s1.messages.slice(1), turnsNextCursor: "older-skill" });
    };
    show(); await ready();
    expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "加载更早请求状态" })); await flush(); assertBoundary();
    first.requestedSkill = null;
    fireEvent.click(within(document.querySelector('[data-turn-id="qa-first"]') as HTMLElement).getByRole("button", { name: "刷新状态" }));
    await flush(); assertBoundary(); expect(turnPosts()).toHaveLength(0);
  });

  it.each(["missing", "redacted"])("breaks the failure sequence when the original request category is %s", async kind => {
    seedConsecutive();
    Object.assign(turns["qa-first"], { requestedSkill: kind === "missing" ? undefined : null,
      errorCode: kind === "missing" ? "not_found" : "source_revoked", referencesUnavailable: kind === "redacted" });
    details.s1.messages[0] = { ...details.s1.messages[0], sourceRedacted: true, requestedSkill: null, body: "REVOKED_BODY" };
    show(); await ready();
    expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
    expect(document.body.textContent).not.toContain("REVOKED_BODY"); expect(turnPosts()).toHaveLength(0);
  });

  it("keeps ordinary not_found question recovery and session isolation through a real detail refresh", async () => {
    const latest = seedConsecutive(); latest.errorCode = "not_found";
    show(); await ready();
    expect(screen.getAllByRole("status", { name: "连续问答失败" })).toHaveLength(1);
    fireEvent.click(within(latestCard()).getByRole("button", { name: "刷新状态" })); await flush();
    fireEvent.click(within(latestCard()).getByRole("button", { name: "恢复问题到输入框" })); await flush();
    expect(composer().value).toBe(question); expect(turnPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "A 第二对话" })); await flush();
    expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "A 第一对话" })); await ready();
    expect(screen.getAllByRole("status", { name: "连续问答失败" })).toHaveLength(1); expect(turnPosts()).toHaveLength(0);
  });

  it.each([false, true])("keeps recovery, read-only refresh and sanitized feedback available across reload with unknown fees (floating=%s)", async floating => {
    seedConsecutive();
    const view = show(undefined, { floating }); await chatReady();
    expect(screen.getAllByRole("status", { name: "连续问答失败" })).toHaveLength(1);
    expect(screen.queryByText("回答完成")).toBeNull();
    expect(within(latestCard()).queryByRole("button", { name: /^重试/ })).toBeNull();
    fetcher.mockClear();
    fireEvent.click(within(latestCard()).getByRole("button", { name: "恢复问题到输入框" })); await flush();
    expect(composer().value).toBe(question); expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(within(latestCard()).getByRole("button", { name: "刷新状态" })); await flush();
    expect(calls("/api/agent/turns/qa-latest")).toHaveLength(1);
    // The workspace list uses a read-only POST query; no execution or data write is allowed.
    expect(fetcher.mock.calls.filter(([path, init]) => init?.method && init.method !== "GET" && String(path) !== "/api/agent/workspace")
      .map(([path, init]) => [String(path), init?.method])).toEqual([]);
    expect(turnPosts()).toHaveLength(0); expect(composer().value).toBe(question);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    fireEvent.click(within(latestCard()).getByRole("button", { name: "复制反馈信息" })); await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("code=provider_unavailable\nturnId=qa-latest\ntraceId=trace-safe");
    expect(within(latestCard()).getByRole("link", { name: /反馈此故障/ }).getAttribute("href")).not.toContain(question);
    Reflect.deleteProperty(navigator, "clipboard");
    view.unmount(); show(undefined, { floating }); await chatReady();
    expect(screen.getAllByRole("status", { name: "连续问答失败" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^重试/ })).toBeNull(); expect(turnPosts()).toHaveLength(0);
    expect(settings.p1).toEqual(DEFAULT_PROJECT_SETTINGS);
    expect(calls(/\/settings$/, "PATCH")).toHaveLength(0);
  });

  it("permits exactly one explicit retry only after a refreshed settled grant and keeps the original default range", async () => {
    const turn = seedConsecutive(); show(); await ready();
    expect(within(latestCard()).queryByRole("button", { name: /^重试/ })).toBeNull();
    const retryInput = { message: question, tool: "auto_retrieval" as const, arguments: { query: question, automatic: true }, references: [] };
    Object.assign(turn, { settlementState: "settled", retryable: true, retryInput });
    fireEvent.click(within(latestCard()).getByRole("button", { name: "刷新状态" }));
    const retry = await within(latestCard()).findByRole("button", { name: "重试上次问题" });
    expect(turnPosts()).toHaveLength(0);
    expect((retry as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(retry); await flush();
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    expect(screen.getAllByRole("status", { name: "连续问答失败" })).toHaveLength(1);
    turns["qa-first"].settlementState = "settled";
    details.s1.usageBlocked = false;
    fireEvent.click(within(latestCard()).getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
    expect(turnPosts()).toHaveLength(0); expect(channels).toHaveLength(0);
    fireEvent.click(retry); await waitFor(() => expect(turnPosts()).toHaveLength(1));
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toEqual(retryInput);
    expect(settings.p1).toEqual(DEFAULT_PROJECT_SETTINGS);
    expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
  });

  it("recognizes a second live failure with the default four sources and recovers the notice on refresh", async () => {
    const turn = recoveryTurn({ turnId: "qa-first", state: "failed", settlementState: "settled", errorCode: "provider_unavailable",
      createdAt: "2026-12-01T07:00:00Z" });
    turns[turn.turnId] = turn; details.s1.turns = [turn];
    show(); await ready(); expect(screen.queryByRole("status", { name: "连续问答失败" })).toBeNull();
    const channel = await send(question);
    expect(JSON.parse(String(turnPosts()[0][1]?.body))).toMatchObject({ message: question, tool: "auto_retrieval", arguments: { automatic: true }, references: [] });
    expect(settings.p1).toEqual(DEFAULT_PROJECT_SETTINGS);
    await emit(channel, "error", { code: "provider_unavailable", message: "PRIVATE_PROVIDER_DIAGNOSTIC", retryable: false });
    await emit(channel, "turn.completed", { status: "failed", settlementState: "pending" });
    const notice = await screen.findByRole("status", { name: "连续问答失败" });
    expect(notice.closest("[data-turn-id]")?.getAttribute("data-turn-id")).toBe(channel.turnId);
    expect(screen.queryByText("回答完成")).toBeNull(); expect(document.body.textContent).not.toContain("PRIVATE_PROVIDER_DIAGNOSTIC");
    fireEvent.click(within(notice.closest("section")!).getByRole("button", { name: "刷新状态" })); await flush();
    expect(screen.getAllByRole("status", { name: "连续问答失败" })).toHaveLength(1);
    expect(turnPosts()).toHaveLength(1); expect(calls(/\/settings$/, "PATCH")).toHaveLength(0);
  });

  it("fences retained recovery callbacks after the question is redacted, even with an inconsistent retry grant", async () => {
    const turn = seedConsecutive();
    Object.assign(turn, { settlementState: "settled", retryable: true, retryInput: { message: question, references: [] } });
    let callbacks: Parameters<typeof fix1Conversation.default>[0] | undefined;
    const component = fix1Conversation.default;
    vi.spyOn(fix1Conversation, "default").mockImplementation(props => { callbacks = props; return component(props); });
    show(); await ready(); const retained = callbacks!;
    details.s1.messages.forEach(message => { message.sourceRedacted = true; message.body = ""; });
    fireEvent.click(within(latestCard()).getByRole("button", { name: "刷新状态" })); await flush();
    expect(within(latestCard()).queryByRole("button", { name: /重试|重新编辑|恢复问题/ })).toBeNull();
    fetcher.mockClear();
    await act(async () => { retained.onRestoreTurnQuestion?.(turn.turnId); retained.onEditTurn?.(turn.turnId); retained.onRetryTurn?.(turn.turnId); });
    await flush(); expect(composer().value).toBe(""); expect(fetcher).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(question);
  });
});

describe("PR499 Fix1 HTTP 409 recovery and immutable retry denial", () => {
  it.each([false, true])("preserves the POST draft and offers shared safe recovery (floating=%s)", async floating => {
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST"
      ? json({ detail: { code: "usage_pending", message: "RAW_DIAGNOSTIC", retryable: false, traceId: "/synthetic/path" } }, 409) : undefined;
    show(undefined, { floating }); await chatReady();
    fireEvent.change(composer(), { target: { value: "  保留 409 原草稿\n第二行  " } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByText(SAFE_ERROR_MESSAGES.usage_pending);
    const failure = screen.getByText(SAFE_ERROR_MESSAGES.usage_pending).closest(".wb-agent-failure-card") as HTMLElement;
    await waitFor(() => expect((within(failure).getByRole("button", { name: "新建对话继续提问" }) as HTMLButtonElement).disabled).toBe(false));
    expect(composer().value).toBe("  保留 409 原草稿\n第二行  ");
    expect(within(failure).getByText("usage_pending")).toBeTruthy(); expect(within(failure).queryByText(/任务编号|追踪编号|synthetic/)).toBeNull();
    expect(within(failure).getByRole("button", { name: "刷新状态" }).textContent).toBe("刷新状态");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    fireEvent.click(within(failure).getByRole("button", { name: "复制反馈信息" })); await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("code=usage_pending");
    expect(screen.queryByRole("button", { name: /^(明确重试|重新发送|重试)$/ })).toBeNull();
    const hold = deferred<Response>(); intercept = path => path === "/api/agent/sessions/s1" ? hold.promise : undefined;
    const refresh = within(failure).getByRole("button", { name: "刷新状态" }); const before = calls("/api/agent/sessions/s1").length;
    fireEvent.click(refresh); fireEvent.click(refresh); await flush();
    expect(calls("/api/agent/sessions/s1")).toHaveLength(before + 1);
    expect((refresh as HTMLButtonElement).disabled).toBe(true);
    await act(async () => hold.resolve(json(details.s1))); await flush();
    // A fresh rejection remains local; no accepted turn or automatic replay exists.
    expect(turnPosts()).toHaveLength(1); expect(channels).toHaveLength(0);
    intercept = (path, init) => path.endsWith("/turns") && init.method === "POST" ? json({ detail: { code: "usage_pending" } }, 409) : undefined;
    if (!screen.queryByRole("button", { name: "新建对话继续提问" })) {
      fireEvent.click(screen.getByRole("button", { name: "发送" })); await screen.findByText(SAFE_ERROR_MESSAGES.usage_pending);
    }
    const action = screen.getByRole("button", { name: "新建对话继续提问" }); fireEvent.click(action); fireEvent.click(action); await flush();
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&draft=new");
    expect(composer().value).toBe(""); expect(screen.queryByRole("region", { name: "选择项目保存本次成果" })).toBeNull();
    expect(calls("/api/agent/sessions", "POST")).toHaveLength(0);
    Reflect.deleteProperty(navigator, "clipboard");
  });
  it.each([false, true])("keeps the accepted turn locked and the events-409 cause visible (floating=%s)", async floating => {
    intercept = path => path.endsWith("/events") ? json({ detail: { code: "usage_pending", message: "RAW_DIAGNOSTIC", retryable: false, traceId: "Bearer:synthetic-canary" } }, 409) : undefined;
    const snapshots: AgentWorkspaceState[] = [], original = agentWorkspaceReducer;
    vi.spyOn(workspaceState, "agentWorkspaceReducer").mockImplementation((state, action) => { const next = original(state, action); snapshots.push(next); return next; });
    show(undefined, { floating }); await chatReady();
    fireEvent.change(composer(), { target: { value: "已受理的原问题" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByText(SAFE_ERROR_MESSAGES.usage_pending);
    await waitFor(() => expect(calls("/api/agent/turns/t1").length).toBeGreaterThan(0));
    const failure = screen.getByText(SAFE_ERROR_MESSAGES.usage_pending).closest(".wb-agent-failure-card") as HTMLElement;
    expect(snapshots.at(-1)?.activeTurn?.failure).toMatchObject({ code: "usage_pending", category: "execution_failed", awaitingVerification: true, retryable: false, canResendDraft: false });
    expect(turns.t1.state).toBe("running"); expect(composer().disabled).toBe(true);
    expect(screen.queryByText("回答完成")).toBeNull(); expect(failure.textContent).not.toMatch(/Bearer|synthetic|RAW_DIAGNOSTIC/);
    expect(within(failure).getByText("t1")).toBeTruthy();
    expect(within(failure).getByRole("button", { name: "刷新状态" }).textContent).toBe("刷新状态");
    const writeText = vi.fn().mockResolvedValue(undefined); Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    fireEvent.click(within(failure).getByRole("button", { name: "复制反馈信息" })); await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("code=usage_pending\nturnId=t1");
    expect(turnPosts()).toHaveLength(1); expect(screen.queryByRole("button", { name: /^(重试|明确重试|重新发送)$/ })).toBeNull();
    const action = within(failure).getByRole("button", { name: "新建对话继续提问" }); await waitFor(() => expect((action as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(action); fireEvent.click(action); await flush();
    expect(screen.getByTestId("location").textContent).toBe("/research?project=p1&draft=new"); expect(composer().value).toBe("");
    expect(screen.queryByRole("region", { name: "选择项目保存本次成果" })).toBeNull(); expect(turnPosts()).toHaveLength(1);
    Reflect.deleteProperty(navigator, "clipboard");
  });
  it.each([false, true])("rejects contradictory refreshed retry grants even when an injected API bypasses normalization: %s", async injected => {
    const turn = recoveryTurn({ turnId: "fix1-retry", state: "failed", settlementState: "settled", errorCode: "usage_pending" });
    turns[turn.turnId] = turn; details.s1.turns = [turn];
    details.s1.messages = [{ messageId: turn.userMessageId!, turnId: turn.turnId, sessionId: "s1", role: "user", body: "不应重发的问题", sourceRefs: [], createdAt: stamp }];
    let retry: ((turnId: string) => void) | undefined;
    const component = fix1Conversation.default;
    vi.spyOn(fix1Conversation, "default").mockImplementation(props => { retry = props.onRetryTurn; return component(props); });
    show(); await ready();
    Object.assign(turn, { retryable: true, retryInput: { message: "不应重发的问题", references: [] } });
    if (injected) vi.spyOn(WorkbenchAgentApi.prototype, "getTurn").mockResolvedValue(turn);
    const status = document.querySelector(`[data-turn-id="${turn.turnId}"]`) as HTMLElement;
    fireEvent.click(within(status).getByRole("button", { name: "刷新状态" })); await flush();
    expect(within(status).queryByRole("button", { name: /^重试/ })).toBeNull();
    expect(retry).toBeTypeOf("function"); await act(async () => retry!(turn.turnId)); await flush();
    expect(turnPosts()).toHaveLength(0);
  });
});

describe("managed document citation scope", () => {
  // Only the canvas is stubbed. The reader loads parsed content through the real file client.
  beforeAll(() => { vi.doMock("./WorkbenchLocalPdfPage", () => ({ default: () => null })); });
  afterAll(() => { vi.doUnmock("./WorkbenchLocalPdfPage"); });
  const file = { ...inlinePaper, filename: "scope.pdf", format: "pdf", totalPages: 1,
    coverage: { totalPages: 1, usablePages: [1], missing: [], issues: [] } };
  const page = { fileId: file.fileId, parseVersion: "v1", page: 1, total: 1, offset: 0, limit: 100,
    segments: [{ fileId: file.fileId, parseVersion: "v1", locationId: "loc", representation: "native",
      text: "SCOPED_PARAGRAPH", location: { kind: "pdf", page: 1 } }] };
  async function read(binding: LocalFileRecord["bindings"][number], { floating = false, pending, revoke = false }:
    { floating?: boolean; pending?: Promise<Response>; revoke?: boolean } = {}) {
    intercept = (path, init) => {
      const url = new URL(path, "https://fixture.test");
      if (url.pathname === "/api/agent/local-files" && !url.searchParams.has("sessionId") && !url.searchParams.has("studyId"))
        return json({ files: [{ ...file, bindings: [binding] }], total: 1, offset: 0, limit: 20 });
      if (url.pathname === "/api/notes/v1/items") return json({ items: [], hasMore: false, nextCursor: null });
      if (url.pathname.endsWith("/inline-paper/reader")) return json({ file });
      if (url.pathname.endsWith("/inline-paper/content")) return pending ?? json(page);
      if (revoke && url.pathname.endsWith("/materials") && init.method === "PATCH")
        return json({ detail: { code: "file_scope_unavailable" } }, 403);
      if (url.pathname.endsWith("/research-materials/preview")) return inlinePreview(path, init)!.json().then(result => {
        result.view.manifest.materials[0].locator = { page: 1, locationId: "loc", section: null, parseVersion: "v1" };
        Object.assign(result.files[0], { filename: file.filename, locationId: "loc", totalPages: 1, textPages: 1 });
        return json(result, 201);
      });
    };
    if (pending || revoke) showResearch("/research?project=p1&session=s1");
    else show(undefined, { floating });
    if (floating) await chatReady(); else await ready();
    fireEvent.change(composer(), { target: { value: "保留我的问题" } });
    openSources();
    fireEvent.click(screen.getByRole("button", { name: "文件管理" }));
    const manager = await screen.findByRole("dialog", { name: "文件管理" });
    const card = await within(manager).findByRole("article", { name: file.filename });
    const whole = within(card).getByRole("button", { name: "引用本文件" }) as HTMLButtonElement;
    if (whole.disabled) fireEvent.click(whole);
    fireEvent.click(within(card).getByRole("button", { name: /展开/ }));
    fireEvent.click(within(card).getByRole("button", { name: "阅读原文与笔记" }));
    fireEvent.click(await screen.findByText("查看解析内容"));
    await waitFor(() => expect(calls(/inline-paper\/content$/)).toHaveLength(1));
    const [url, init] = calls(/inline-paper\/content$/)[0];
    const readingSession = new URL(String(url), "https://fixture.test").searchParams.get("sessionId");
    expect(readingSession).toBe(binding.studyId === "p2" ? null : binding.sessionId ?? "s1");
    return { whole, signal: init?.signal };
  }
  function noSubmission() {
    expect(calls(/\/materials$/, "PATCH")).toHaveLength(0);
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0);
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  }
  it.each(["s2", "s3"])("keeps a document bound only to %s readable without attaching it to s1", async sessionId => {
    const { whole } = await read({ bindingId: "b", scope: "session", sessionId });
    expect(whole.disabled).toBe(true);
    await screen.findByText("SCOPED_PARAGRAPH");
    fireEvent.click(screen.getByRole("button", { name: "笔记" }));
    await waitFor(() => expect(calls("/api/notes/v1/items", "GET").some(([input]) => {
      const query = new URL(String(input), "https://fixture.test").searchParams;
      return query.get("fileId") === file.fileId && query.get("sessionId") === sessionId;
    })).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "关闭笔记面板" }));
    expect(screen.queryByRole("button", { name: "引用此段" })).toBeNull();
    expect(screen.getByText(/切回.*对话/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "文件管理" }));
    fireEvent.keyDown(document, { key: "Escape" }); await flush();
    expect(composer().value).toBe("保留我的问题");
    expect(screen.queryByRole("button", { name: /移除引用：scope/ })).toBeNull();
    noSubmission();
  });
  it("keeps management-only access separate from the active project", async () => {
    const { whole } = await read({ bindingId: "b", scope: "study", studyId: "p2" });
    expect(whole.disabled).toBe(true);
    await screen.findByText("SCOPED_PARAGRAPH");
    expect(screen.queryByRole("button", { name: "引用此段" })).toBeNull();
    noSubmission();
  });
  it.each(["session", "study", "global"] as const)("keeps the %s grant usable from s1", async scope => {
    const { whole } = await read({ bindingId: "b", scope, ...(scope === "session" ? { sessionId: "s1" } : scope === "study" ? { studyId: "p1" } : {}) });
    expect(whole.disabled).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "引用此段" }));
    await waitFor(() => expect(calls(/s1\/materials$/, "PATCH")).toHaveLength(1));
    await chatReady();
    expect(composer().value).toBe("保留我的问题");
    expect(savedMaterials.s1).toMatchObject([{ fileId: file.fileId, page: 1, locationId: "loc", parseVersion: "v1" }]);
    chooseNatureSkill();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(calls(/s1\/research-materials\/preview$/, "POST")).toHaveLength(1));
    await screen.findByRole("region", { name: "材料确认清单" });
    const [, request] = calls(/s1\/research-materials\/preview$/, "POST")[0];
    expect(JSON.parse(String(request?.body))).toMatchObject({ projectId: "p1", files: [{ fileId: file.fileId, locationId: "loc", parseVersion: "v1" }] });
    expect(calls(/confirm-and-start$/, "POST")).toHaveLength(0);
  });
  it("still clears the workspace when an allowed file loses its grant on PATCH", async () => {
    await read({ bindingId: "b", scope: "session", sessionId: "s1" }, { revoke: true });
    fireEvent.click(await screen.findByRole("button", { name: "引用此段" }));
    await waitFor(() => expect(calls(/s1\/materials$/, "PATCH")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull());
    expect(document.body.textContent).not.toContain("保留我的问题");
    expect(document.body.textContent).not.toContain(file.filename);
    expect(calls(/research-materials\/preview$/, "POST")).toHaveLength(0);
  });
  it("keeps the floating reader free of segment actions", async () => {
    await read({ bindingId: "b", scope: "session", sessionId: "s1" }, { floating: true });
    await screen.findByText("SCOPED_PARAGRAPH");
    expect(screen.queryByRole("button", { name: "引用此段" })).toBeNull();
    noSubmission();
  });
  it.each(["session", "project", "account"])("discards a late paragraph on %s change", async boundary => {
    const pending = deferred<Response>();
    const { signal } = await read({ bindingId: "b", scope: "session", sessionId: "s1" }, { pending: pending.promise });
    if (boundary === "account") {
      serverSession = login("owner-b"); act(() => sessionState!.acceptSession(serverSession!));
    } else act(() => sessionState!.openResearch(boundary === "session" ? "/research?project=p1&session=s2" : "/research?project=p2&session=s3"));
    await flush();
    await act(async () => pending.resolve(json(page)));
    expect(signal?.aborted).toBe(true);
    expect(document.body.textContent).not.toContain(file.filename);
    expect(document.body.textContent).not.toContain("SCOPED_PARAGRAPH");
    noSubmission();
  });
});

// Reachable public-only history contract. JSON is checked against real ASGI GETs
// in server/tests/test_deep_material_history.py, with synthetic ID normalization.
describe("deep material history reopen through the workspace", () => {
  function historyServer() {
    const bound = historyManifest.confirmed;
    cards = [researchCard({ status: "confirmed", privateContext: "not_sent",
      manifestId: bound.id, manifestRevision: bound.revision, manifestDigest: bound.manifest.digest,
      query: bound.manifest.query, days: bound.manifest.days as 30,
      draft: { projectId: bound.projectId, query: bound.manifest.query, days: 30 } })];
    let result: unknown = bound, status = 200;
    intercept = path => path === "/api/agent/material-manifests/m1" ? json(result, status) : undefined;
    return { revoke: () => { result = historyManifest.revoked; },
      deny: (code: 401 | 403) => { result = { detail: { code: code === 401 ? "unauthenticated" : "forbidden" } }; status = code; } };
  }
  function noResearchWrites() {
    expect(confirmations()).toHaveLength(0);
    expect(turnPosts()).toHaveLength(0);
    // Workspace search uses the established read-only POST transport.
    expect(fetcher.mock.calls.filter(([input, init]) => init?.method && init.method !== "GET"
      && new URL(String(input), "https://fixture.test").pathname !== "/api/agent/workspace")).toHaveLength(0);
  }
  async function initialReceipt() {
    await screen.findByRole("region", { name: "研究进度" });
    const panel = screen.getByRole("region", { name: "深研材料回执" });
    await within(panel).findByText(/selected-note.*未发送.*当前研究引擎不支持私有材料/);
    expect(within(panel).getByText(/excluded-note.*未发送.*用户排除/)).toBeTruthy();
    expect(panel.textContent).not.toMatch(/已接收|已消费|消费尚未核实/);
    return panel;
  }
  it("reopens confirmed history into progress and refreshes only the real initial GET shape", async () => {
    historyServer();
    const first = show(); await ready();
    let panel = await initialReceipt();
    expect(calls("/api/agent/sessions/s1/research-cards")).toHaveLength(1);
    expect(calls("/api/agent/material-manifests/m1")).toHaveLength(1);
    fireEvent.click(within(panel).getByRole("button", { name: "刷新材料回执" }));
    await waitFor(() => expect(calls("/api/agent/material-manifests/m1")).toHaveLength(2));
    await initialReceipt(); noResearchWrites();
    first.unmount(); show(); await ready(); panel = await initialReceipt();
    expect(calls("/api/agent/sessions/s1/research-cards")).toHaveLength(2);
    expect(calls("/api/agent/material-manifests/m1")).toHaveLength(3);
    expect(within(panel).queryByText(/已消费/)).toBeNull(); noResearchWrites();
  });
  it("clears the old material scope on source revocation and keeps it hidden on reopen", async () => {
    const server = historyServer(), first = show(); await ready();
    const panel = await initialReceipt(); server.revoke();
    fireEvent.click(within(panel).getByRole("button", { name: "刷新材料回执" }));
    await within(panel).findByText("材料已失效，无法显示当前回执。");
    expect(panel.textContent).not.toMatch(/selected-note|excluded-note|已消费|清单版本/);
    first.unmount(); show(); await ready();
    const reopened = await screen.findByRole("region", { name: "深研材料回执" });
    await within(reopened).findByText("材料已失效，无法显示当前回执。");
    expect(reopened.textContent).not.toMatch(/selected-note|excluded-note|已消费|清单版本/); noResearchWrites();
  });
  it.each([401, 403] as const)("does not retain the old receipt after authorization denial %s", async code => {
    const server = historyServer(); show(); await ready();
    const panel = await initialReceipt(); server.deny(code);
    fireEvent.click(within(panel).getByRole("button", { name: "刷新材料回执" }));
    await waitFor(() => {
      expect(screen.queryByText(/selected-note/)).toBeNull();
      expect(screen.queryByText(/excluded-note/)).toBeNull();
    });
    await flush(); noResearchWrites();
  });
});
