// @vitest-environment jsdom
import { createHash } from "node:crypto";
import * as materialHooks from "./workbench/useConversationMaterials";
import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as conversation from "./WorkbenchAgentConversation";
import WorkbenchAgentWorkspace from "./WorkbenchAgentWorkspace";
import { createComposerDraftStore } from "./workbench-composer-drafts";
import { sessionActionsBlocked } from "./workbench-session-access";
import { WorkbenchSessionProvider, useWorkbenchSession } from "./WorkbenchSession";
import type { WorkbenchAgentReportSlotProps, WorkbenchAgentWorkspaceProps } from "./WorkbenchAgentWorkspace";
import { WorkbenchApi, WorkbenchError, type Session } from "./workbench-api";
import { DEFAULT_PROJECT_SETTINGS, type AgentWorkspaceState } from "./workbench-agent-state";
import { useWorkbenchNatureSkills } from "./workbench-nature-skills";
import { NATURE_SKILLS } from "./workbench-agent-skills";
import { readableManifestFixture, researchArtifactsFixture, skillRunPartialFixture, skillRunCompletedFixture, skillRunArtifactFixture, encodeSkillRunEvent, skillRunEventFixture } from "./workbench-skill-runs-fixtures";
import type { ProjectEvidenceItem, SkillRunView } from "./workbench-research-contracts";
import { privateResearchCardFixture } from "./workbench-private-research-fixtures";
import { materialManifestFixture } from "./workbench-material-manifest-fixtures";
import { publicCardCatalog } from "../features/reader/public-card-evidence";
import { ACLGRAPH_PROBLEMS } from "./aclgraph-problems";
import { pdProblems } from "./pd-disaggregation-data";

const stamp = "2026-12-10T00:00:00Z";
const login: Session = { authenticated: true, csrf_token: "offline-csrf", expires_at: "2099-01-01T00:00:00Z", member: {
  user_id: "owner-A", username: "owner-A", display_name: "Owner", auth_provider: "local", github_id: null, github_login: null,
  is_admin: false, status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2,
} };
const sessions = ["p1", "p2"].map((studyId, i) => ({ sessionId: `s${i + 1}`, studyId, title: `会话 ${studyId}`, memoryMode: "confirm_first", createdAt: stamp }));
const projects = ["p1", "p2"].map(id => ({ id, name: `项目 ${id}`, description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 }));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>, closed = false;
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel() { closed = true; } }), { headers: { "Content-Type": "text/event-stream" } });
  return { response, send(frame: string) { if (!closed) controller.enqueue(new TextEncoder().encode(frame)); }, get closed() { return closed; } };
}
let api: WorkbenchApi, fetcher: ReturnType<typeof vi.fn<typeof fetch>>, run: SkillRunView;
let streams: ReturnType<typeof openStream>[], interceptor: ((path: string, init: RequestInit) => Response | Promise<Response> | undefined) | undefined;
let clearPrivate: (() => void) | undefined;
const registerClear = (listener: () => void) => { clearPrivate = listener; return () => undefined; };
let evidence = structuredClone(researchArtifactsFixture.evidence);
let judgments = structuredClone(researchArtifactsFixture.judgments);
const selected = { id: "paper-selection", quote: "", reference: { id: "local:private-pdf", kind: "local_file" as const, fileId: "private-pdf", parseVersion: "parse-v1", label: "paper.pdf" } };
function previewResponse(body: { files: { fileId: string; parseVersion: string; locationId?: string }[]; evidenceIds: string[]; query: string }, id = "m1", workflowVersion?: "research-v2") {
  const view = structuredClone(readableManifestFixture);
  view.id = view.manifest!.id = id;
  view.manifest!.query = body.query;
  const original = view.manifest!.materials.at(-1)!;
  view.manifest!.materials = [...body.files.map(file => ({ ...original, sourceKey: "local_file:" + file.fileId,
    pinnedRevision: file.parseVersion, locator: { ...original.locator, locationId: file.locationId ?? null, page: null, parseVersion: file.parseVersion } })),
    ...body.evidenceIds.map((evidenceId): typeof original => {
      const item = evidence.find(entry => entry.id === evidenceId);
      if (!item) throw new Error("Missing preview evidence: " + evidenceId);
      return { ...original, evidenceId, sourceKey: item.sourceKey, pinnedRevision: item.pinnedRevision, locator: item.locator,
        expectedUse: item.kind === "local_file" || item.kind === "report_excerpt" ? "private_context" : "public_lookup" };
    })];
  return json({ view, workflowVersion, manifestId: id, scopeDigest: view.manifest!.digest, revision: 1, estimatedMaxCalls: 3, expiresAt: 1234567890,
    files: view.manifest!.materials.filter(m => m.sourceKey.startsWith("local_file:")).map(m => ({
      fileId: m.sourceKey.slice(11), filename: "paper.pdf", locationId: m.locator.locationId,
      totalPages: 19, textPages: 19, parseVersion: m.pinnedRevision, selectedRanges: [[1,19]], visualPendingPages: [3,4], estimatedPages: [1,2], unreadablePages: [] })) }, 201);
}
type Material = import("./workbench-agent-contracts").StructuredReferenceChip;
let savedMaterials: Record<string, Material[]>;
beforeEach(() => {
  savedMaterials = {};
  vi.stubGlobal("innerWidth", 1280); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.stubGlobal("EventSource", vi.fn(() => { throw new Error("Use authenticated fetch SSE"); }));
  localStorage.clear(); streams = []; interceptor = undefined; clearPrivate = undefined;
  run = structuredClone(skillRunPartialFixture); evidence = structuredClone(researchArtifactsFixture.evidence); judgments = structuredClone(researchArtifactsFixture.judgments);
  vi.spyOn(WorkbenchApi.prototype, "jobs").mockResolvedValue({ items: [], total: 0, offset: 0, limit: 20 });
  fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input), "https://offline.test"), path = url.pathname, method = init.method ?? "GET";
    const intercepted = interceptor?.(path, init); if (intercepted) return intercepted;
    if (path === "/api/session") return json(login);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const materialPath = /^\/api\/agent\/sessions\/([^/]+)\/materials$/.exec(url.pathname);
    if (materialPath) {
      const id = materialPath[1];
      const saved = savedMaterials[id] ??= [];
      if (method === "PATCH") savedMaterials[id] = [...saved.filter(item =>
        !body.remove.includes(item.id) && !body.add.some((other: Material) => other.id === item.id)), ...body.add];
      return json({ studyId: sessions.find(item => item.sessionId === id)?.studyId ?? null, references: savedMaterials[id], pending: false });
    }
    if (path === "/api/agent/usage") return json({ track1: {}, track2: {} }); // Usage is independent of this flow.
    if (path === "/api/agent/workspace") return json({ projects, sessions, nextCursor: null });
    if (path.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
    if (path === "/api/agent/local-files") return json({ files: [], total: 0, limit: 100, offset: 0 });
    if (path.endsWith("/research-turns")) return json({ items: [], cursor: null, writable: true });
    if (path.endsWith("/research-cards")) return json({ sessionId: path.split("/")[4], cards: [] });
    if (/\/sessions\/s[12]$/.test(path)) return json({ ...sessions.find(item => path.endsWith(item.sessionId)), messages: [], turns: [] });
    if (path.endsWith("/evidence") && method === "GET") {
      const requested = url.searchParams.get("evidenceIds")?.split(",");
      const items = requested ? evidence.filter(item => requested.includes(item.id)) : evidence;
      return json({ items: path.includes("/p1/") ? items : [], nextCursor: null });
    }
    if (path.endsWith("/evidence") && method === "POST") { const item = { ...evidence[0], ...body, id: "new-evidence", kind: "local_file", projectId: "p1", revision: 1, displayName: "新资料.pdf" }; evidence = [...evidence, item]; return json(item, 201); }
    if (path.includes("/evidence/") && method === "DELETE") { evidence = evidence.filter(item => !path.endsWith(item.id)); return new Response(null, { status: 204 }); }
    if (path.endsWith("/judgments") && method === "GET") return json({ items: path.includes("/p1/")
      ? url.searchParams.get("includeHistory") === "true" ? judgments : [...new Map(judgments.map(card => [card.id, card])).values()] : [], nextCursor: null });
    if (path.includes("/judgments/") && method === "PATCH") {
      const previous = judgments.at(-1)!;
      const { expectedRevision: _revision, mechanismEntries: _relations, expectedNoteVersion: _noteVersion, ...changes } = body;
      const revised = { ...previous, ...changes, revision: previous.revision + 1, supersedesRevision: previous.revision };
      judgments = [...judgments.map(item => ({ ...item, lifecycle: "superseded" as const })), revised]; return json(revised);
    }
    if (path.includes("/judgments/") && method === "DELETE") { judgments = []; return new Response(null, { status: 204 }); }
    if (path.endsWith("/mechanism-matrix")) return json(path.includes("/p1/") ? { ...researchArtifactsFixture.matrix,
      items: researchArtifactsFixture.matrix!.items.flatMap(entry => {
        const head = judgments.filter(card => card.id === entry.judgmentId).at(-1);
        return head ? [{ ...entry, judgmentRevision: head.revision, judgmentLifecycle: head.lifecycle }] : [];
      }) } : { projectId: "p2", items: [], nextCursor: null, evidenceSections: {} });
    if (path.endsWith("/research-materials/preview")) return previewResponse(body);
    if (path.endsWith("/confirm-and-start") && method === "POST") { run = { ...run, skillKey: body.skillKey, manifestId: readableManifestFixture.id }; return json(run, 202); }
    if (path.endsWith("/events")) { const stream = openStream(); streams.push(stream); return stream.response; }
    if (path.includes("/verification")) return json(null);
    if (path.includes("/artifacts/")) return json(skillRunArtifactFixture);
    if (path.endsWith("/resume")) { run = { ...run, revision: run.revision + 1, state: "completed", nextStage: null, errorCode: null }; return json(run, 202); }
    if (path.endsWith("/cancel")) { run = { ...run, revision: run.revision + 1, state: "cancelled" }; return json(run); }
    if (path.includes("/skill-runs/")) return json(run);
    if ((path.endsWith("/turns") || path.endsWith("/turn-receipt")) && method === "POST") return json({ turnId: "chat-t1", sessionId: path.split("/")[4], state: "completed", errorCode: null, retryable: false,
      settlementState: "settled", lastEventId: null, eventsUrl: "/api/agent/turns/chat-t1/events", createdAt: stamp, completedAt: stamp, requestedSkill: null });
    throw new Error(`Unexpected offline request: ${method} ${path}`);
  });
  vi.stubGlobal("fetch", fetcher); api = new WorkbenchApi(); api.adoptSession(login);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function Harness({ available = true, overrides = {} }: { available?: boolean; overrides?: Partial<WorkbenchAgentWorkspaceProps> }) {
  const location = useLocation(), navigate = useNavigate();
  return <><output data-testid="nature-location">{location.pathname + location.search}</output><WorkbenchAgentWorkspace api={api} session={login} available={available} researchSearch={location.search} onNavigate={navigate}
    onArchives={() => undefined} deletedReports={new Set()} onReportDeleted={() => undefined}
    onClearMemory={registerClear} renderReportPanel={() => <p>原报告阅读器</p>} {...overrides} /></>;
}
const input = () => screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
async function mount(strict = false, overrides: Partial<WorkbenchAgentWorkspaceProps> = {}, researchReady = true) {
  const ui = <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ initialSelection: selected, ...overrides }} /></MemoryRouter>;
  const view = render(strict ? <StrictMode>{ui}</StrictMode> : ui);
  await screen.findByRole("button", { name: "会话 p1" }); await waitFor(() => expect(input().disabled).toBe(false));
  // Existing collection-editing flows start with an explicit visit to their panel.
  if (researchReady) {
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
    fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));
  }
  return view;
}
const posts = (suffix: string) => fetcher.mock.calls.filter(([url, init]) => String(url).endsWith(suffix) && init?.method === "POST");
const collectionReads = () => fetcher.mock.calls.filter(([url, init]) => /\/projects\/[^/]+\/(evidence|judgments|mechanism-matrix)(?:\?|$)/.test(String(url)) && (init?.method ?? "GET") === "GET");

it.each(["forbidden", "public_source_disabled"])("keeps valid login and draft when a material PATCH returns completed 403 %s", async code => {
  evidence = [{ ...evidence[0], id: "public-card", kind: "topic", sourceKey: "card:aclgraph:p1:paper-freetoken2026", displayName: "FreeToken 权限夹具" }, ...evidence.slice(1)];
  const rejected = vi.fn();
  interceptor = (path, init) => path.endsWith("/materials") && init.method === "PATCH"
    ? json({ detail: { code, message: "Project source is disabled" } }, 403) : undefined;
  await mount(false, { initialSelection: undefined, notifyAuthRejected: rejected });
  fireEvent.change(input(), { target: { value: "KEEP_PERMISSION_DRAFT" } });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const checkbox = await screen.findByRole("checkbox", { name: /FreeToken 权限夹具/ });
  expect((checkbox as HTMLInputElement).checked).toBe(false);
  fireEvent.click(checkbox);
  await waitFor(() => expect(fetcher.mock.calls.some(([url, init]) => String(url).endsWith("/materials") && init?.method === "PATCH")).toBe(true));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(rejected).not.toHaveBeenCalled();
  expect(input().value).toBe("KEEP_PERMISSION_DRAFT"); expect(input().disabled).toBe(false);
  await screen.findByText(/草稿已保留/);
  expect(posts("/turns")).toHaveLength(0);
  expect((await api.session()).authenticated).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /移除引用：.*FreeToken/ }));
  await waitFor(() => expect(screen.queryByText(/草稿已保留/)).toBeNull());
  expect(input().value).toBe("KEEP_PERMISSION_DRAFT");
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toHaveLength(0);
});

it("leaves the default public switch on and cards unselected, and blocks new selections when explicitly off", async () => {
  evidence = [{ ...evidence[0], id: "public-card", kind: "topic", sourceKey: "card:aclgraph:p1:paper-freetoken2026", displayName: "FreeToken 权限夹具" }, ...evidence.slice(1)];
  expect(DEFAULT_PROJECT_SETTINGS.use_public_daily).toBe(true);
  interceptor = path => path.endsWith("/settings") ? json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false }) : undefined;
  await mount(false, { initialSelection: undefined });
  fireEvent.change(input(), { target: { value: "OFF_DRAFT" } });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const card = await screen.findByRole("checkbox", { name: /FreeToken 权限夹具/ });
  expect((card as HTMLInputElement).checked).toBe(false); expect((card as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(card);
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/materials") && init?.method === "PATCH")).toHaveLength(0);
  expect(input().value).toBe("OFF_DRAFT"); expect(input().disabled).toBe(false);
  expect(posts("/turns")).toHaveLength(0);
});

it.each([401, 403])("still clears workspace on real credential/account loss from materials (%s)", async status => {
  evidence = [{ ...evidence[0], id: "public-card", kind: "topic", sourceKey: "card:aclgraph:p1:paper-freetoken2026", displayName: "FreeToken 权限夹具" }, ...evidence.slice(1)];
  const rejected = vi.fn();
  interceptor = (path, init) => path.endsWith("/materials") && init.method === "PATCH"
    ? json({ detail: { code: status === 401 ? "unauthenticated" : "membership_revoked" } }, status) : undefined;
  await mount(false, { initialSelection: undefined, notifyAuthRejected: rejected });
  fireEvent.change(input(), { target: { value: "CREDENTIAL_DRAFT" } });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /FreeToken 权限夹具/ }));
  await waitFor(() => expect(rejected).toHaveBeenCalled());
  expect(document.body.textContent).not.toContain("CREDENTIAL_DRAFT");
  expect(posts("/turns")).toHaveLength(0);
});

it("lets the user uncheck an existing unavailable card while public sources stay off", async () => {
  evidence = [{ ...evidence[0], id: "public-card", kind: "topic", sourceKey: "card:aclgraph:p1:paper-freetoken2026", displayName: "FreeToken 权限夹具" }, ...evidence.slice(1)];
  savedMaterials.s1 = [{ id: "project:public-card", kind: "project", label: "来源已失效", unavailable: true }];
  interceptor = path => path.endsWith("/settings") ? json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false }) : undefined;
  await mount(false, { initialSelection: undefined });
  fireEvent.change(input(), { target: { value: "KEEP_OFF_DRAFT" } });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const card = await screen.findByRole("checkbox", { name: /FreeToken 权限夹具/ });
  await waitFor(() => expect((card as HTMLInputElement).checked).toBe(true));
  expect((card as HTMLInputElement).disabled).toBe(false);
  fireEvent.click(card);
  await waitFor(() => expect(savedMaterials.s1).toEqual([]));
  expect(input().value).toBe("KEEP_OFF_DRAFT");
  const writes = fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/materials") && init?.method === "PATCH");
  expect(writes.every(([, init]) => JSON.parse(String(init?.body)).add.length === 0)).toBe(true);
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toHaveLength(0);
});

it("preserves draft and login when public access closes between material save and turn POST", async () => {
  evidence = [{ ...evidence[0], id: "public-card", kind: "topic", sourceKey: "card:aclgraph:p1:paper-freetoken2026", displayName: "FreeToken 权限夹具" }, ...evidence.slice(1)];
  const rejected = vi.fn();
  interceptor = (path, init) => path.endsWith("/turns") && init.method === "POST"
    ? json({ detail: { code: "public_source_disabled" } }, 403) : undefined;
  await mount(false, { initialSelection: undefined, notifyAuthRejected: rejected });
  fireEvent.change(input(), { target: { value: "KEEP_TURN_PERMISSION_DRAFT" } });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /FreeToken 权限夹具/ }));
  await waitFor(() => expect(savedMaterials.s1?.some(item => item.evidenceId === "public-card")).toBe(true));
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(posts("/turns")).toHaveLength(1));
  await screen.findByText(/本项目已关闭公开资料/);
  expect(rejected).not.toHaveBeenCalled(); expect(input().value).toBe("KEEP_TURN_PERMISSION_DRAFT");
  expect(input().disabled).toBe(false); expect((await api.session()).authenticated).toBe(true);
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/events"))).toHaveLength(0);
});
function stalePublicCard() {
  evidence = [{ ...evidence[0], id: "stale-public", kind: "topic", sourceKey: "card:aclgraph:p1:paper-freetoken2026", displayName: "FreeToken 跨页夹具" }, ...evidence.slice(1)];
}
async function chooseStalePublicCard() {
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /FreeToken 跨页夹具/ }));
}
const materialWrites = () => fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/materials") && init?.method === "PATCH");
it.each(["materials", "turn"])("rereads settings after a public denial from %s without changing draft or attachments", async boundary => {
  stalePublicCard(); let publicEnabled = true, denied = false;
  const rejected = vi.fn();
  interceptor = (path, init) => {
    if (path.endsWith("/settings")) return json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: publicEnabled });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (boundary === "materials" && path.endsWith("/materials") && init.method === "PATCH" && body.add.some((item: Material) => item.kind === "project")
      || boundary === "turn" && path.endsWith("/turns") && init.method === "POST") {
      denied = true; publicEnabled = false;
      return json({ detail: { code: "public_source_disabled" } }, 403);
    }
  };
  await mount(false, { notifyAuthRejected: rejected });
  fireEvent.change(input(), { target: { value: "KEEP_CROSS_PAGE_DRAFT" } });
  await chooseStalePublicCard();
  if (boundary === "turn") {
    await waitFor(() => expect(savedMaterials.s1?.some(item => item.evidenceId === "stale-public")).toBe(true));
    fireEvent.click(await readyRecoveryButton("发送"));
  }
  await waitFor(() => expect(denied).toBe(true));
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("false"));
  expect(input().value).toBe("KEEP_CROSS_PAGE_DRAFT");
  expect(screen.getByRole("button", { name: "移除引用：paper.pdf" })).toBeTruthy();
  expect(rejected).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toHaveLength(0);
  expect(posts("/turns")).toHaveLength(boundary === "turn" ? 1 : 0);
});

it("clears only the resolved public-source turn notice after cancellation conflict is confirmed", async () => {
  stalePublicCard(); let enabled = true;
  interceptor = (path, init) => {
    if (path.endsWith("/settings")) return json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: enabled });
    if (path.endsWith("/turns") && init.method === "POST") {
      enabled = false;
      savedMaterials.s1 = savedMaterials.s1.map(item => item.kind === "project" ? { id: item.id, kind: item.kind, label: "资料已失效", unavailable: true } : item);
      return json({ detail: { code: "public_source_disabled" } }, 403);
    }
  };
  await mount(); fireEvent.change(input(), { target: { value: "KEEP_RESOLVED_DRAFT" } });
  await chooseStalePublicCard();
  await waitFor(() => expect(savedMaterials.s1?.some(item => item.evidenceId === "stale-public")).toBe(true));
  fireEvent.click(await readyRecoveryButton("发送")); await screen.findByText(/本项目已关闭公开资料/);
  const remove = screen.getByRole("button", { name: /移除引用：.*FreeToken 跨页夹具/ });
  fireEvent.click(remove);
  const confirm = await screen.findByRole("button", { name: "替换为本草稿所选资料" }); fireEvent.click(confirm);
  await waitFor(() => expect(savedMaterials.s1).toEqual([selected.reference]));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(input().value).toBe("KEEP_RESOLVED_DRAFT");
  expect(screen.getByRole("button", { name: "移除引用：paper.pdf" })).toBeTruthy();
  expect(materialWrites().map(([, init]) => JSON.parse(String(init?.body))).at(-1)).toMatchObject({ add: [], remove: ["project:stale-public"] });
  expect(posts("/turns")).toHaveLength(1);
});

it.each(["material", "settings"])("discards a late disabled-public %s response after changing projects", async boundary => {
  stalePublicCard(); let denied = false;
  let finish: ((response: Response) => void) | undefined;
  interceptor = (path, init) => {
    if (path.endsWith("/materials") && init.method === "PATCH" && JSON.parse(String(init.body)).add.some((item: Material) => item.kind === "project")) {
      denied = true;
      return boundary === "material" ? new Promise(resolve => { finish = resolve; }) : json({ detail: { code: "public_source_disabled" } }, 403);
    }
    if (path === "/api/agent/projects/p1/settings" && denied) return new Promise(resolve => { finish = resolve; });
  };
  await mount(); await chooseStalePublicCard(); await waitFor(() => expect(finish).toBeTypeOf("function"));
  fireEvent.click(screen.getByRole("button", { name: "会话 p2" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.change(input(), { target: { value: "P2_DRAFT" } });
  await act(async () => finish!(boundary === "material" ? json({ detail: { code: "public_source_disabled" } }, 403)
    : json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false })));
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("true"));
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/projects/p2/settings"))).toHaveLength(1);
  expect(input().value).toBe("P2_DRAFT"); expect(posts("/turns")).toHaveLength(0);
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toHaveLength(0);
});

it("does not restore a canceled card when a delayed settings refresh arrives", async () => {
  stalePublicCard(); let denied = false;
  let finish: ((response: Response) => void) | undefined;
  interceptor = (path, init) => {
    if (path.endsWith("/settings") && denied) return new Promise(resolve => { finish = resolve; });
    if (path.endsWith("/materials") && init.method === "PATCH" && JSON.parse(String(init.body)).add.some((item: Material) => item.kind === "project")) {
      denied = true; return json({ detail: { code: "public_source_disabled" } }, 403);
    }
  };
  await mount(); fireEvent.change(input(), { target: { value: "CANCELED_DRAFT" } });
  await chooseStalePublicCard(); await waitFor(() => expect(finish).toBeTypeOf("function"));
  fireEvent.click(screen.getByRole("button", { name: /移除引用：.*FreeToken 跨页夹具/ }));
  await act(async () => finish!(json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false })));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  const card = screen.getByRole("checkbox", { name: /FreeToken 跨页夹具/ }) as HTMLInputElement;
  expect(card.checked).toBe(false); expect(card.disabled).toBe(true);
  expect(savedMaterials.s1).toEqual([selected.reference]); expect(input().value).toBe("CANCELED_DRAFT");
  expect(screen.getByRole("button", { name: "移除引用：paper.pdf" })).toBeTruthy();
  expect(materialWrites().filter(([, init]) => JSON.parse(String(init?.body)).add.some((item: Material) => item.kind === "project"))).toHaveLength(1);
  expect(posts("/turns")).toHaveLength(0);
});

it.each(["success", "failure"])("keeps the explicit settings write authoritative when a material denial arrives during it (%s)", async outcome => {
  stalePublicCard(); let finishSettings: ((response: Response) => void) | undefined, finishMaterial: ((response: Response) => void) | undefined;
  let enabled = true;
  const rejected = vi.fn();
  interceptor = (path, init) => {
    if (path.endsWith("/settings") && init.method === "PATCH") return new Promise(resolve => { finishSettings = resolve; });
    if (path.endsWith("/settings")) return json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: enabled });
    if (path.endsWith("/materials") && init.method === "PATCH" && JSON.parse(String(init.body)).add.some((item: Material) => item.kind === "project"))
      return new Promise(resolve => { finishMaterial = resolve; });
  };
  await mount(false, { notifyAuthRejected: rejected });
  fireEvent.change(input(), { target: { value: "SETTINGS_DRAFT" } });
  await chooseStalePublicCard(); await waitFor(() => expect(finishMaterial).toBeTypeOf("function"));
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  fireEvent.click(screen.getByRole("switch", { name: "公开日报" }));
  await waitFor(() => expect(finishSettings).toBeTypeOf("function"));
  fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" }));
  await act(async () => finishMaterial!(json({ detail: { code: "public_source_disabled" } }, 403)));
  await screen.findByText(/本项目已关闭公开资料/);
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "GET")).toHaveLength(1);
  enabled = false;
  await act(async () => finishSettings!(outcome === "success" ? json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false })
    : json({ detail: { code: "internal_error" } }, 500)));
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("false"));
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "GET")).toHaveLength(2);
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toHaveLength(1);
  expect(rejected).not.toHaveBeenCalled(); expect(input().value).toBe("SETTINGS_DRAFT"); expect(posts("/turns")).toHaveLength(0);
});

it.each([[401, "unauthenticated"], [403, "membership_revoked"]] as const)("does not swallow real %s %s from the policy recheck", async (status, code) => {
  stalePublicCard(); let denied = false;
  const rejected = vi.fn();
  interceptor = (path, init) => {
    if (path.endsWith("/settings") && denied) return json({ detail: { code } }, status);
    if (path.endsWith("/materials") && init.method === "PATCH" && JSON.parse(String(init.body)).add.some((item: Material) => item.kind === "project")) {
      denied = true; return json({ detail: { code: "public_source_disabled" } }, 403);
    }
  };
  await mount(false, { notifyAuthRejected: rejected }); fireEvent.change(input(), { target: { value: "RECHECK_PRIVATE_DRAFT" } });
  await chooseStalePublicCard(); await waitFor(() => expect(rejected).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
  expect(document.body.textContent).not.toContain("RECHECK_PRIVATE_DRAFT"); expect(posts("/turns")).toHaveLength(0);
});

it("fences the old account's delayed policy recheck without retaining its draft", async () => {
  stalePublicCard(); let denied = false;
  let finish: ((response: Response) => void) | undefined;
  interceptor = (path, init) => {
    if (path.endsWith("/settings") && denied) return new Promise(resolve => { finish = resolve; });
    if (path.endsWith("/materials") && init.method === "PATCH" && JSON.parse(String(init.body)).add.some((item: Material) => item.kind === "project")) {
      denied = true; return json({ detail: { code: "public_source_disabled" } }, 403);
    }
  };
  const view = await mount(); fireEvent.change(input(), { target: { value: "OLD_ACCOUNT_POLICY_DRAFT" } });
  await chooseStalePublicCard(); await waitFor(() => expect(finish).toBeTypeOf("function"));
  interceptor = undefined; savedMaterials.s1 = [];
  const nextLogin = { ...login, member: { ...login.member, user_id: "owner-B", username: "owner-B" } };
  api.adoptSession(nextLogin);
  view.rerender(<MemoryRouter><Harness overrides={{ session: nextLogin }} /></MemoryRouter>);
  await waitFor(() => expect(input().disabled).toBe(false));
  await act(async () => finish!(json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false })));
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("true"));
  expect(document.body.textContent).not.toContain("OLD_ACCOUNT_POLICY_DRAFT");
  expect(screen.queryByRole("button", { name: /移除引用：.*FreeToken 跨页夹具/ })).toBeNull();
  expect(posts("/turns")).toHaveLength(0);
});

it.each(["http", "sse"])("refreshes public policy after an accepted turn's %s refusal without clearing recovery or resending", async transport => {
  stalePublicCard(); let enabled = true, accepted = false;
  const rejected = vi.fn();
  const turn = { turnId: "chat-t1", sessionId: "s1", state: "running", errorCode: null, retryable: false,
    settlementState: "pending", lastEventId: null, eventsUrl: "/api/agent/turns/chat-t1/events", createdAt: stamp, completedAt: null, requestedSkill: null };
  interceptor = (path, init) => {
    if (path.endsWith("/settings")) return json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: enabled });
    if (path.endsWith("/turns") && init.method === "POST") { accepted = true; return json(turn, 201); }
    if (path === "/api/agent/sessions/s1" && accepted) return json({ ...sessions[0], messages: [],
      turns: [{ ...turn, state: "failed", errorCode: "public_source_disabled", settlementState: "settled", completedAt: stamp }] });
    if (path.endsWith("/events")) {
      enabled = false;
      return transport === "http" ? json({ detail: { code: "public_source_disabled" } }, 403)
        : new Response(`id: chat-t1:1\nevent: error\ndata: ${JSON.stringify({ v: 1, turnId: "chat-t1", seq: 1, at: stamp,
          payload: { code: "public_source_disabled", message: "公开资料已关闭", retryable: false } })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (path === "/api/agent/turns/chat-t1") return json({ ...turn, state: "failed", errorCode: "public_source_disabled", settlementState: "settled", completedAt: stamp });
  };
  await mount(false, { notifyAuthRejected: rejected }); fireEvent.change(input(), { target: { value: "ACCEPTED_TURN_DRAFT" } });
  await chooseStalePublicCard();
  await waitFor(() => expect(savedMaterials.s1?.some(item => item.evidenceId === "stale-public")).toBe(true));
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/events"))).toBe(true));
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("false"));
  expect(rejected).not.toHaveBeenCalled(); expect(posts("/turns")).toHaveLength(1);
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/events"))).toHaveLength(1);
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toHaveLength(0);
  await waitFor(() => expect(screen.getByRole("region", { name: "请求状态" }).textContent).toContain("公开资料"));
});

function denyPublicMaterial() {
  stalePublicCard(); let enabled = true, denied = false;
  interceptor = (path, init) => {
    if (path.endsWith("/settings") && init.method === "PATCH") enabled = JSON.parse(String(init.body)).use_public_daily;
    if (path.endsWith("/settings")) return json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: enabled });
    if (path.endsWith("/materials") && init.method === "PATCH" && JSON.parse(String(init.body)).add.some((item: Material) => item.kind === "project") && (!denied || !enabled)) {
      denied = true; enabled = false; return json({ detail: { code: "public_source_disabled" } }, 403);
    }
    // A forbidden submission is visible in the log, never executed by a provider.
    if (path.endsWith("/turns") && init.method === "POST") return json({ detail: { code: "invalid_request" } }, 422);
  };
}
async function confirmPublicOff() {
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" }));
  await screen.findByRole("button", { name: "替换为本草稿所选资料" });
}
it.each(["Enter", "button", "resend"])("blocks disabled public references before a %s submission after the material refusal", async entry => {
  denyPublicMaterial(); const rejected = vi.fn();
  await mount(false, { notifyAuthRejected: rejected });
  fireEvent.change(input(), { target: { value: "BLOCKED_PUBLIC_DRAFT" } });
  if (entry === "resend") {
    fireEvent.click(await readyRecoveryButton("发送")); await screen.findByRole("button", { name: "重新发送" });
  }
  await chooseStalePublicCard(); await confirmPublicOff();
  const before = posts("/turns").length;
  await act(async () => {
    if (entry === "Enter") fireEvent.keyDown(input(), { key: "Enter" });
    else fireEvent.click(screen.getByRole("button", { name: entry === "resend" ? "重新发送" : "发送" }));
  });
  expect(posts("/turns")).toHaveLength(before);
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/events"))).toHaveLength(0);
  expect(posts("/confirm-and-start")).toHaveLength(0);
  expect(fetcher.mock.calls.filter(([url, init]) => /charge|billing|provider/.test(String(url)) && init?.method === "POST")).toHaveLength(0);
  expect(input().value).toBe("BLOCKED_PUBLIC_DRAFT"); expect(input().disabled).toBe(false);
  expect(screen.getByRole("button", { name: "移除引用：paper.pdf" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /移除引用：.*FreeToken 跨页夹具/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "替换为本草稿所选资料" })).toBeTruthy();
  expect(document.body.textContent).toMatch(/取消.*公开资料.*使用范围.*主动开启/);
  expect(rejected).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.filter(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toHaveLength(0);
});

function runningOrdinaryTurn() {
  return json({ turnId: "chat-t1", sessionId: "s1", state: "running", errorCode: null, retryable: false,
    settlementState: "pending", lastEventId: null, eventsUrl: "/api/agent/turns/chat-t1/events", createdAt: stamp, completedAt: null, requestedSkill: null }, 201);
}
it.each(["cancel", "reenable"])("sends once only on a fresh explicit action after resolving the disabled selection (%s)", async resolution => {
  denyPublicMaterial(); const denied = interceptor;
  interceptor = (path, init) => path.endsWith("/turns") && init.method === "POST" ? runningOrdinaryTurn() : denied?.(path, init);
  await mount(); fireEvent.change(input(), { target: { value: "RESOLVED_PUBLIC_DRAFT" } });
  await chooseStalePublicCard(); await confirmPublicOff();
  fireEvent.click(screen.getByRole("button", { name: /移除引用：.*FreeToken 跨页夹具/ }));
  const replace = await screen.findByRole("button", { name: "替换为本草稿所选资料" });
  await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
  expect(posts("/turns")).toHaveLength(0); expect(replace).toBeTruthy();
  fireEvent.click(replace);
  await waitFor(() => expect(screen.queryByRole("button", { name: "替换为本草稿所选资料" })).toBeNull());
  if (resolution === "reenable") {
    fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
    fireEvent.click(screen.getByRole("switch", { name: "公开日报" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" }));
    const card = screen.getByRole("checkbox", { name: /FreeToken 跨页夹具/ }) as HTMLInputElement;
    expect(card.checked).toBe(false); fireEvent.click(card);
    await waitFor(() => expect(savedMaterials.s1.some(item => item.evidenceId === "stale-public")).toBe(true));
  }
  expect(posts("/turns")).toHaveLength(0); expect(input().value).toBe("RESOLVED_PUBLIC_DRAFT");
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/events"))).toHaveLength(1));
  expect(posts("/turns")).toHaveLength(1);
  const refs = JSON.parse(String(posts("/turns")[0][1]?.body)).references as Material[];
  expect(refs).toContainEqual(selected.reference);
  expect(refs.some(ref => ref.evidenceId === "stale-public")).toBe(resolution === "reenable");
});

it.each(["local_file", "report_excerpt", "arxiv"] as const)("allows a verified %s project pointer while public sources are off", async kind => {
  const pin = { ...evidence[0], kind, sourceKey: kind === "local_file" ? "local_file:private-paper" : kind === "report_excerpt" ? "report:private-report" : "arxiv:2610.35868v2" };
  evidence = [pin, ...evidence.slice(1)];
  const ref: Material = { id: "project:" + pin.id, kind: "project", evidenceId: pin.id, pinnedRevision: pin.pinnedRevision, label: "公开日报是本私有资料讨论的主题" };
  interceptor = path => path.endsWith("/settings") ? json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false }) : undefined;
  await mount(false, { initialSelection: { id: "private-project-pin", quote: "", reference: ref } });
  fireEvent.change(input(), { target: { value: "PRIVATE_PIN_DRAFT" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(posts("/turns")).toHaveLength(1));
  expect(JSON.parse(String(posts("/turns")[0][1]?.body)).references).toEqual([ref]);
});

it.each(["settled", "pending"])("checks historical retry references without replacing the current draft (%s)", async settlementState => {
  stalePublicCard(); const pin = evidence[0];
  const ref: Material = { id: "project:" + pin.id, kind: "project", evidenceId: pin.id, pinnedRevision: pin.pinnedRevision, label: "历史卡片" };
  interceptor = path => path.endsWith("/settings") ? json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false })
    : path === "/api/agent/sessions/s1" ? json({ ...sessions[0], messages: [], turns: [{
      turnId: "old-public", sessionId: "s1", state: "failed", errorCode: "tool_failed", retryable: true, settlementState,
      lastEventId: null, eventsUrl: "/api/agent/turns/old-public/events", createdAt: stamp, completedAt: stamp,
      references: [ref], retryInput: { message: "OLD_PUBLIC_QUESTION", tool: "auto_retrieval", references: [ref] }, requestedSkill: "auto_retrieval",
    }] }) : undefined;
  await mount(); fireEvent.change(input(), { target: { value: "CURRENT_PRIVATE_DRAFT" } });
  if (settlementState === "settled") {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试上次问题" })));
    expect(document.body.textContent).toMatch(/取消.*公开资料.*使用范围.*主动开启/);
  } else expect(screen.queryByRole("button", { name: "重试上次问题" })).toBeNull();
  expect(posts("/turns")).toHaveLength(0);
  expect(input().value).toBe("CURRENT_PRIVATE_DRAFT");
  expect(screen.getByRole("button", { name: "移除引用：paper.pdf" })).toBeTruthy();
});

it("keeps an uncertain turn's original receipt while blocking its disabled public retry", async () => {
  stalePublicCard(); let enabled = true;
  const store = createComposerDraftStore();
  interceptor = (path, init) => {
    if (path.endsWith("/settings") && init.method === "PATCH") enabled = JSON.parse(String(init.body)).use_public_daily;
    if (path.endsWith("/settings")) return json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: enabled });
    if (path.endsWith("/turns") && init.method === "POST") return Promise.reject(new TypeError("lost receipt"));
  };
  const view = await mount(false, { composerDraftStore: store });
  fireEvent.change(input(), { target: { value: "UNCERTAIN_PUBLIC_DRAFT" } });
  await chooseStalePublicCard();
  await waitFor(() => expect(savedMaterials.s1.some(item => item.evidenceId === "stale-public")).toBe(true));
  fireEvent.click(await readyRecoveryButton("发送")); await screen.findByRole("button", { name: "核实原请求" });
  const request = posts("/turns")[0][1]!;
  fireEvent.click(screen.getByRole("button", { name: "使用范围" }));
  fireEvent.click(screen.getByRole("switch", { name: "公开日报" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "公开日报" }).getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(screen.getByRole("button", { name: "关闭使用范围" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "核实原请求" })));
  expect(posts("/turns")).toHaveLength(1);
  expect(posts("/turn-receipt")).toHaveLength(0);
  expect(document.querySelector('[data-category="status_unknown"]')).toBeTruthy();
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/events"))).toHaveLength(0);
  view.unmount();
  const pending = store.read(store.epoch())!.pendingTurns.get("s1")!;
  expect(pending.idempotencyKey).toBe(new Headers(request.headers).get("Idempotency-Key"));
  expect(pending.input.references).toEqual(JSON.parse(String(request.body)).references);
  expect(pending.input.message).toBe("UNCERTAIN_PUBLIC_DRAFT");
});

it("does not treat an unknown or repinned project source as an authorized private source", async () => {
  const pin = evidence[0];
  const ref: Material = { id: "project:" + pin.id, kind: "project", evidenceId: pin.id, pinnedRevision: "old-fixed-version", label: "private-looking label" };
  interceptor = path => path.endsWith("/settings") ? json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false }) : undefined;
  await mount(false, { initialSelection: { id: "stale-pin", quote: "", reference: ref } });
  fireEvent.change(input(), { target: { value: "KEEP_PINNED_DRAFT" } });
  await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
  expect(posts("/turns")).toHaveLength(0);
  expect(document.body.textContent).toContain("当前来源尚未核实");
  expect(input().value).toBe("KEEP_PINNED_DRAFT");
  const anonymous = { name: "移除引用：待核实的项目资料" };
  const expectDraftOnly = () => {
    expect(input().value).toBe("KEEP_PINNED_DRAFT");
    expect(document.body.textContent).not.toContain(ref.label);
    expect(document.body.innerHTML).not.toContain(ref.label);
    for (const path of ["/turns", "/turn-receipt", "/sessions", "/resolve-start", "/research-materials/preview", "/confirm-and-start"]) {
      expect(posts(path)).toHaveLength(0);
    }
  };
  expectDraftOnly();
  expect(screen.getAllByRole("button", { name: /^移除引用：/ })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", anonymous));
  await waitFor(() => expect(savedMaterials.s1).toEqual([]));
  expect(screen.queryByRole("button", anonymous)).toBeNull();
  expectDraftOnly();

  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const current = await screen.findByRole("checkbox", { name: /arxiv:/ }) as HTMLInputElement;
  expect(current.checked).toBe(false);
  expect(current.disabled).toBe(false);
  fireEvent.click(current);
  await waitFor(() => expect(savedMaterials.s1).toEqual([
    expect.objectContaining({ id: ref.id, evidenceId: pin.id, pinnedRevision: pin.pinnedRevision }),
  ]));
  expect(screen.getByRole("checkbox", { name: /arxiv:/, checked: true })).toBeTruthy();
  expect(fetcher.mock.calls.some(([url, init]) => String(url).endsWith("/settings") && init?.method === "PATCH")).toBe(false);
  expectDraftOnly();
});

it("does not carry a blocked public selection or its notice into another project", async () => {
  denyPublicMaterial(); const denied = interceptor;
  interceptor = (path, init) => path.includes("/projects/p2/settings") ? json(DEFAULT_PROJECT_SETTINGS) : denied?.(path, init);
  await mount(); fireEvent.change(input(), { target: { value: "P1_BLOCKED_QUESTION" } });
  await chooseStalePublicCard(); await confirmPublicOff();
  await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
  expect(posts("/turns")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "会话 p2" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.change(input(), { target: { value: "P2_QUESTION" } });
  expect(document.body.textContent).not.toContain("本项目已关闭公开资料");
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(posts("/turns")).toHaveLength(1));
  const [path, init] = posts("/turns")[0];
  expect(String(path)).toContain("/sessions/s2/turns");
  expect(JSON.parse(String(init?.body))).toMatchObject({ message: "P2_QUESTION", references: [] });
});

it.each(["public_selection", "daily_report"] as const)("blocks a direct %s reference without relying on its display label", async kind => {
  const ref: Material = { id: "public:direct", kind, label: "看似私有的引用", dailyReportId: `daily:2026-12-02@${"a".repeat(64)}`,
    ...(kind === "public_selection" ? { anchor: "pub-sel:v1?ptr=%2Fintro%2F0&s=0&e=2" } : {}) };
  interceptor = path => path.endsWith("/settings") ? json({ ...DEFAULT_PROJECT_SETTINGS, use_public_daily: false }) : undefined;
  await mount(false, { initialSelection: { id: "direct-public", quote: "", reference: ref } });
  fireEvent.change(input(), { target: { value: "KEEP_DIRECT_PUBLIC_DRAFT" } });
  await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
  expect(posts("/turns")).toHaveLength(0);
  expect(input().value).toBe("KEEP_DIRECT_PUBLIC_DRAFT");
  expect(screen.getByRole("button", { name: "移除引用：看似私有的引用" })).toBeTruthy();
  expect(document.body.textContent).toMatch(/取消.*公开资料.*使用范围.*主动开启/);
});

function directCitationHistory(citationCount = 3) {
  run = { ...run, workflowVersion: "research-v2", state: "failed" };
  const pages = [1, 3, 12];
  const anchors = pages.map(page => ({ fileId: "private-pdf", parseVersion: "parse-v1", locationId: `page-${page}`, location: { kind: "pdf", page } }));
  const artifact = { ...skillRunArtifactFixture, evidenceIds: ["private-pdf"],
    markdown: "# 直达成果\n" + Array.from({ length: citationCount }, (_, i) => `依据[材料:private-pdf p.${pages[i % pages.length]}]。`).join("") };
  interceptor = path => {
    if (path.endsWith("/research-turns")) return json({ items: [{ ...run, runId: run.id, artifactRefs: run.artifacts, createdAt: 1,
      summary: "直达草稿", nextAction: "read", anchors: { [artifact.id]: anchors } }], cursor: null, writable: true });
    if (path.includes("/artifacts/")) return json(artifact);
    if (path.endsWith("/reader")) return json({ file: { fileId: "private-pdf", filename: "paper.pdf", format: "pdf", byteLength: 100, parseVersion: "parse-v1", totalPages: 12 } });
    if (path.includes("/locations/")) return json({ detail: { code: "location_unavailable" } }, 410);
  };
  return artifact;
}
it.each([true])("loads only citation evidence on a direct draft entry without visiting project materials (StrictMode: %s)", async strict => {
  directCitationHistory(257);
  await mount(strict, {}, false);
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  await waitFor(() => expect(document.querySelectorAll(".wb-research-markdown button.wb-citation")).toHaveLength(257));
  expect(collectionReads().every(([url]) => String(url).includes("/evidence"))).toBe(true);
  expect(collectionReads()).toHaveLength(1);
  expect(screen.getByRole("tab", { name: "项目资料" }).getAttribute("aria-selected")).toBe("false");
  fireEvent.click(document.querySelector<HTMLButtonElement>("button.wb-citation")!);
  fireEvent.click(screen.getByRole("button", { name: "打开原文" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).includes("/local-files/private-pdf/locations/page-1"))).toBe(true));
});
it("leaves transient citation mapping failures as plain text without retry loops or erasing the authorized draft", async () => {
  directCitationHistory(); const history = interceptor;
  interceptor = (path, init) => path.endsWith("/evidence") ? json({ detail: { code: "unavailable" } }, 503) : history?.(path, init);
  await mount(false, {}, false);
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  await waitFor(() => expect(collectionReads()).toHaveLength(1));
  expect(document.querySelectorAll("button.wb-citation")).toHaveLength(0);
  expect(document.querySelector(".wb-research-markdown")?.textContent).toContain("直达成果");
  fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));
  expect(collectionReads()).toHaveLength(1);
});
it.each([{ status: 403, code: "forbidden" }, { status: 404, code: "not_found" }])(
  "does not loop automatic citation reads after persistent plain $status $code", async ({ status, code }) => {
    directCitationHistory(); const history = interceptor;
    const denials: Array<(response: Response) => void> = [];
    interceptor = (path, init) => path.endsWith("/evidence")
      ? new Promise<Response>(resolve => denials.push(resolve)) : history?.(path, init);
    const deny = async (attempt: number) => {
      await waitFor(() => expect(denials).toHaveLength(attempt));
      await act(async () => denials[attempt - 1](json({ detail: { code } }, status)));
      expect(denials).toHaveLength(attempt);
    };
    const view = await mount(false, {}, false);
    await deny(1);
    expect(screen.getByRole("button", { name: "查看成果" })).toBeTruthy();
    expect(document.querySelector(".wb-research-markdown")?.textContent).toContain("直达成果");
    expect(document.querySelectorAll("button.wb-citation")).toHaveLength(0);
    // An explicit retry is allowed, but another denial must not restart the loop.
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    await deny(2);
    // A real permission identity change allows one new automatic attempt.
    view.rerender(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ initialSelection: selected,
      session: { ...login, member: { ...login.member, authz_version: 2 } } }} /></MemoryRouter>);
    await deny(3);
    interceptor = history;
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    await waitFor(() => expect(document.querySelectorAll("button.wb-citation")).toHaveLength(3));
  },
);
it.each(["session", "source.revoked"] as const)("discards a delayed direct citation mapping after %s, even after returning to the same scope", async boundary => {
  directCitationHistory(); const history = interceptor;
  let finish!: (response: Response) => void, signal: AbortSignal | null | undefined;
  if (boundary === "source.revoked") run = { ...run, state: "running" };
  interceptor = (path, init) => path.endsWith("/evidence") ? new Promise(resolve => { finish = resolve; signal = init.signal; }) : history?.(path, init);
  await mount(false, {}, false);
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  if (boundary === "source.revoked") {
    await waitFor(() => expect(streams.length).toBeGreaterThan(0));
    await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  }
  else fireEvent.click(screen.getByRole("button", { name: boundary === "session" ? "会话 p2" : "项目 p2" }));
  await waitFor(() => expect(signal?.aborted).toBe(true));
  expect(document.querySelectorAll("button.wb-citation")).toHaveLength(0);
  expect(document.querySelector(".wb-research-markdown")).toBeNull();
  interceptor = (path, init) => path.endsWith("/evidence") ? json({ items: [], nextCursor: null }) : history?.(path, init);
  fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  await act(async () => { finish(json({ items: evidence, nextCursor: null })); });
  expect(document.querySelectorAll("button.wb-citation")).toHaveLength(0);
  expect(screen.getByLabelText("项目 p1 证据条数").textContent).not.toBe("3");
});

it.each([401, 410])("clears the direct draft instead of linking citations after an evidence permission denial (%s)", async status => {
  directCitationHistory(); const history = interceptor;
  interceptor = (path, init) => path.endsWith("/evidence") ? json({ detail: { code: status === 401 ? "unauthenticated" : "source_revoked" } }, status) : history?.(path, init);
  await mount(false, {}, false);
  await waitFor(() => expect(collectionReads()).toHaveLength(1));
  await waitFor(() => expect(document.querySelector(".wb-research-markdown")).toBeNull());
  expect(document.querySelectorAll("button.wb-citation")).toHaveLength(0);
});
it("seeks just the cited evidence and never reports that subset as the project total", async () => {
  const artifact = directCitationHistory();
  await mount(false, {}, false);
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  await waitFor(() => expect(document.querySelectorAll("button.wb-citation")).toHaveLength(3));
  const read = new URL(String(collectionReads()[0][0]), "https://offline.test");
  expect(read.searchParams.get("evidenceIds")?.split(",")).toEqual(artifact.evidenceIds);
  expect(screen.getByLabelText("项目 p1 证据条数").textContent).not.toBe(String(artifact.evidenceIds.length));
  fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));
  expect(collectionReads()).toHaveLength(1);
});

function materialHook() {
  const initial = { catalog: [], draft: { text: "分析这篇论文", selectedSkill: "paper_reading", references: [selected.reference], excludedFileIds: ["skip-b", "skip-a"] } as AgentWorkspaceState["composer"],
    auth: { getCsrfToken: () => "offline" }, projectId: "p1", sessionId: "s1", authzEpoch: "owner-A:1", recoveryReady: true, available: true, canWrite: true, routineRevalidating: false, sessionExpiresAt: login.expires_at, loginGeneration: 1,
    ensureSession: async () => "s1", request: <T,>(work: (signal: AbortSignal) => Promise<T>) => work(new AbortController().signal),
    onInvalidated: vi.fn(), onChooseFiles: vi.fn(), onRemoveFile: vi.fn(), onOpenHistory: vi.fn(), onSubmitting: () => true, onSettled: vi.fn() };
  let nature!: ReturnType<typeof useWorkbenchNatureSkills>;
  function Card({ options }: { options: Parameters<typeof useWorkbenchNatureSkills>[0] }) {
    nature = useWorkbenchNatureSkills({ ...options, onSelection: options.onSelection ?? ((reference, checked) => {
      const references = options.draft.references.filter(item => item.id !== reference.id);
      if (checked) references.push(reference);
      view.rerender(<Card options={{ ...options, draft: { ...options.draft, references } }} />);
    })}); return <>{nature.manifestCard}{nature.panelProps.renderEvidenceTools?.()}
      {nature.panelProps.data?.evidence.map((item, index) => nature.panelProps.renderEvidenceChoice?.(item, index, ""))}</>; }
  const view = render(<Card options={initial} />);
  return { initial, get nature() { return nature; }, rerender: (options: Parameters<typeof useWorkbenchNatureSkills>[0]) => view.rerender(<Card options={options} />),
    async prepare() { await act(async () => { await nature.prepare("paper_reading", initial.draft.text, initial.draft.references, initial.draft.excludedFileIds); }); } };
}
it("keeps the same confirmation DOM and request key after a semantically equal composer rebuild", async () => {
  const hook = materialHook(); await hook.prepare();
  const card = await screen.findByRole("region", { name: "材料确认清单" });
  const draft = { ...hook.initial.draft, references: hook.initial.draft.references.map(ref => ({ ...ref, label: "刷新后的文件名" })), excludedFileIds: ["skip-a", "skip-b", "skip-a"] };
  expect(draft).not.toBe(hook.initial.draft);
  hook.rerender({ ...hook.initial, draft });
  expect(screen.getByRole("region", { name: "材料确认清单" })).toBe(card);
  expect(posts("/research-materials/preview")).toHaveLength(1);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" })); });
  expect(posts("/confirm-and-start")).toHaveLength(1);
  expect(hook.initial.onSettled).toHaveBeenCalledOnce();
});
it.each(["question", "skill", "file-add", "file-remove", "parse-version", "location", "exclusion", "project", "session", "permission", "write-permission", "unavailable"] as const)(
  "immediately clears the confirmation card on a real %s change and never restores it on return", async change => {
    const hook = materialHook(); await hook.prepare();
    expect(await screen.findByRole("region", { name: "材料确认清单" })).toBeTruthy();
    const options = { ...hook.initial, draft: structuredClone(hook.initial.draft) };
    if (change === "question") options.draft.text += "新问题";
    if (change === "skill") options.draft.selectedSkill = "method_design";
    if (change === "file-add") options.draft.references.push({ ...selected.reference, id: "other", fileId: "other" });
    if (change === "file-remove") options.draft.references = [];
    if (change === "parse-version") options.draft.references[0].parseVersion = "v2";
    if (change === "location") options.draft.references[0].locationId = "paragraph-2";
    if (change === "exclusion") options.draft.excludedFileIds = ["private-pdf"];
    if (change === "project") options.projectId = "p2";
    if (change === "session") options.sessionId = "s2";
    if (change === "permission") options.authzEpoch = "owner-A:2";
    if (change === "write-permission") options.canWrite = false;
    if (change === "unavailable") options.available = false;
    hook.rerender(options);
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    hook.rerender(hook.initial);
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    expect(posts("/confirm-and-start")).toHaveLength(0);
  },
);
it("accepts an in-flight preview across an equal composer rebuild and rejects one after a real change", async () => {
  const hook = materialHook();
  let finish!: (response: Response) => void;
  interceptor = path => path.endsWith("/research-materials/preview") ? new Promise(resolve => { finish = resolve; }) : undefined;
  let preparing!: Promise<void>;
  act(() => { preparing = hook.nature.prepare("paper_reading", hook.initial.draft.text, hook.initial.draft.references); });
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  hook.rerender({ ...hook.initial, draft: structuredClone(hook.initial.draft) });
  await act(async () => { finish(previewResponse({ files: [selected.reference], evidenceIds: [], query: hook.initial.draft.text })); await preparing; });
  expect(await screen.findByRole("region", { name: "材料确认清单" })).toBeTruthy();
  act(() => { preparing = hook.nature.prepare("paper_reading", hook.initial.draft.text, hook.initial.draft.references); });
  await waitFor(() => expect(posts("/research-materials/preview")).toHaveLength(2));
  hook.rerender({ ...hook.initial, draft: { ...hook.initial.draft, text: "真正的新问题" } });
  await act(async () => { finish(previewResponse({ files: [selected.reference], evidenceIds: [], query: hook.initial.draft.text })); await preparing; });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
});
it("clears a confirmation when selected project evidence changes or a source is revoked", async () => {
  const hook = materialHook();
  act(() => { hook.nature.panelProps.onTabChange?.("项目资料"); });
  const pin = await screen.findByRole("checkbox", { name: /arxiv:/ });
  fireEvent.click(pin); await hook.prepare();
  expect(await screen.findByRole("region", { name: "材料确认清单" })).toBeTruthy();
  fireEvent.click(pin);
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  await hook.prepare();
  expect(await screen.findByRole("region", { name: "材料确认清单" })).toBeTruthy();
  act(() => { hook.nature.panelProps.onInvalidated?.({ reason: "source_revoked" }); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(hook.initial.onInvalidated).toHaveBeenCalledWith({ reason: "source_revoked" });
});
async function prepare(label = "精读论文", typed = false) {
  if (!typed) { fireEvent.click(await readyRecoveryButton("选择技能与引用")); fireEvent.click(screen.getByRole("option", { name: `@${label}` })); }
  fireEvent.change(input(), { target: { value: `${typed ? `@${label} ` : ""}分析这篇论文的机制与实验` } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/confirm-and-start")).toHaveLength(0);
}
// Restored recovery cards can render before their session detail, and an
// editable textarea need not mean the composer controls are ready to click.
async function readyRecoveryButton(name: string) {
  return waitFor(() => {
    const button = screen.getByRole("button", { name }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    return button;
  });
}
async function confirm() {
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
  await screen.findByText((_, element) => element?.className === "wb-research-markdown" && element.textContent === skillRunArtifactFixture.markdown.replace(/^# /, "").replace("\n", ""));
}

it.each([{ listFirst: true, exists: false, edited: false, keep: false }, { listFirst: true, exists: false, edited: true, keep: true }])("reconciles a restored active session with list and navigation ordering: $listFirst $exists $edited", async ({ listFirst, exists, edited, keep }) => {
  const store = createComposerDraftStore();
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: { text: "历史草稿", selectedSkill: null, references: [] } }], pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  let finish!: (response: Response) => void;
  let confirm!: (response: Response) => void;
  interceptor = path => path === "/api/agent/workspace" ? new Promise<Response>(resolve => { finish = resolve; })
    : path === "/api/agent/sessions/s1" ? new Promise<Response>(resolve => { confirm = resolve; }) : undefined;
  function Switch() { const navigate = useNavigate(), location = useLocation(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><button onClick={() => navigate(-1)}>返回测试会话</button><output data-testid="test-location">{location.search}</output><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => expect(input().value).toBe("历史草稿"));
  const resolve = async () => { await act(async () => finish(json({ projects, sessions: exists ? sessions : [sessions[1]], nextCursor: null }))); };
  if (listFirst) await resolve();
  if (edited) fireEvent.change(input(), { target: { value: "新编辑" } });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  if (!listFirst) await resolve();
  fireEvent.click(screen.getByRole("button", { name: "返回测试会话" }));
  await waitFor(() => expect(screen.getByTestId("test-location").textContent).toContain("session=s1"));
  expect(input().value).toBe(exists ? "历史草稿" : "");
  if (edited) {
    // A late edit is retained, but must wait for the same detail check.
    await act(async () => confirm(json({ ...sessions[0], messages: [], turns: [] })));
    expect(input().value).toBe("新编辑");
  }
  view.unmount();
  expect(store.read(store.epoch())?.parkedDrafts.find(draft => draft.page === "session:s1")?.composer.text).toBe(keep ? (edited ? "新编辑" : "历史草稿") : undefined);
});

it("keeps the missing-session decision when a different project is removed", async () => {
  const store = createComposerDraftStore();
  store.save(store.epoch(), { parkedDrafts: [
    { projectId: "p1", page: "session:s1", composer: { text: "已删会话草稿", selectedSkill: null, references: [] } },
    { projectId: "p2", page: "session:s2", composer: { text: "已删项目草稿", selectedSkill: null, references: [] } },
  ], pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  vi.spyOn(api, "study").mockRejectedValue(new WorkbenchError("gone", "not_found", 404));
  interceptor = path => path === "/api/agent/workspace" ? json({ projects: [projects[0]], sessions: [], nextCursor: null })
    : path === "/api/agent/sessions/s1" ? json({ detail: { code: "not_found" } }, 404) : undefined;
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p1")}>切换测试项目</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => expect(input().value).toBe(""));
  await waitFor(() => expect(api.study).toHaveBeenCalledWith("p2", expect.any(AbortSignal)));
  fireEvent.click(screen.getByRole("button", { name: "切换测试项目" }));
  await waitFor(() => expect(input().value).toBe(""));
  view.unmount();
  expect(store.read(store.epoch())?.parkedDrafts).toEqual([]);
});

it("keeps a restored draft when detail confirms the session before an older missing index", async () => {
  const store = createComposerDraftStore();
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: { text: "仍存在的会话草稿", selectedSkill: null, references: [] } }], pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  let finish!: (response: Response) => void, detailReturned = false;
  interceptor = path => {
    if (path === "/api/agent/workspace") return new Promise<Response>(resolve => { finish = resolve; });
    if (path === "/api/agent/sessions/s1") { detailReturned = true; return json({ ...sessions[0], messages: [], turns: [] }); }
    return undefined;
  };
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => { expect(detailReturned).toBe(true); expect(input().value).toBe("仍存在的会话草稿"); expect(input().disabled).toBe(false); });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  await act(async () => finish(json({ projects, sessions: [sessions[1]], nextCursor: null })));
  view.unmount();
  expect(store.read(store.epoch())?.parkedDrafts.find(draft => draft.page === "session:s1")?.composer.text).toBe("仍存在的会话草稿");
});

it("clears a previously confirmed session draft when a later detail read returns 404", async () => {
  const store = createComposerDraftStore();
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: { text: "之后删除的草稿", selectedSkill: null, references: [] } }], pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  let deleted = false;
  interceptor = path => path === "/api/agent/sessions/s1" && deleted ? json({ code: "not_found", message: "not found" }, 404) : undefined;
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><button onClick={() => navigate(-1)}>返回测试会话</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => { expect(input().value).toBe("之后删除的草稿"); expect(input().disabled).toBe(false); });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  deleted = true;
  fireEvent.click(screen.getByRole("button", { name: "返回测试会话" }));
  await waitFor(() => expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/api/agent/sessions/s1")).length).toBeGreaterThan(1));
  await waitFor(() => expect(input().value).toBe(""));
  view.unmount();
  expect(store.read(store.epoch())?.parkedDrafts.some(draft => draft.page === "session:s1")).toBe(false);
});

it("hides a missing session and its unresolved ordinary turn until detail is known", async () => {
  const store = createComposerDraftStore();
  const first = await mount(false, { composerDraftStore: store }, false);
  interceptor = path => path.endsWith("/sessions/s1/turns") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.change(input(), { target: { value: "未决普通消息" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("button", { name: "核实原请求" });
  first.unmount();
  expect(store.read(store.epoch())?.pendingTurns.has("s1")).toBe(true);
  let finish!: (response: Response) => void;
  interceptor = path => path === "/api/agent/workspace" ? new Promise<Response>(resolve => { finish = resolve; })
    : path === "/api/agent/sessions/s1" ? new Promise<Response>(() => {}) : undefined;
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const second = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await screen.findByRole("button", { name: "核实原请求" });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  await act(async () => finish(json({ projects, sessions: [sessions[1]], nextCursor: null })));
  second.unmount();
  const saved = store.read(store.epoch())!;
  expect(saved.pendingTurns.has("s1")).toBe(false);
  expect(saved.unresolved.has("s1")).toBe(false);
  expect(saved.parkedDrafts.some(draft => draft.page === "session:s1")).toBe(false);
});

it("preserves a moved session draft when an older missing-session index arrives", async () => {
  const store = createComposerDraftStore();
  const view = await mount(false, { composerDraftStore: store }, false);
  fireEvent.change(input(), { target: { value: "移动后的草稿" } });
  let finish!: (response: Response) => void, listCount = 0, moved = false;
  interceptor = (path, init) => {
    if (path === "/api/agent/sessions/s1" && init.method === "PATCH") return json({ ...sessions[0], title: "改名会话" });
    if (path === "/api/agent/sessions/s1/project" && init.method === "PATCH") { moved = true; return json({ ...sessions[0], title: "改名会话", studyId: "p2" }); }
    if (path === "/api/agent/sessions/s1" && moved) return json({ ...sessions[0], title: "改名会话", studyId: "p2", messages: [], turns: [] });
    if (path === "/api/agent/workspace") {
      if (++listCount === 1) return new Promise<Response>(resolve => { finish = resolve; });
      return json({ projects, sessions: [{ ...sessions[0], title: "改名会话", studyId: "p2" }, sessions[1]], nextCursor: null });
    }
    return undefined;
  };
  fireEvent.click(screen.getByRole("button", { name: "对话操作：会话 p1" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名对话：会话 p1" }));
  fireEvent.change(screen.getByRole("textbox", { name: "重命名对话" }), { target: { value: "改名会话" } });
  fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
  await waitFor(() => expect(listCount).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: "对话操作：改名会话" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：改名会话" }));
  fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p2" } });
  fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
  await waitFor(() => expect(moved && listCount >= 2).toBe(true));
  await act(async () => finish(json({ projects, sessions: [sessions[1]], nextCursor: null })));
  expect(input().value).toBe("移动后的草稿");
  view.unmount();
  expect(store.read(store.epoch())?.parkedDrafts.find(draft => draft.page === "session:s1")).toMatchObject({ projectId: "p2", composer: { text: "移动后的草稿" } });
});

it.each([false, true])("merges a first turn with an older session list, recovering a lost response: %s", async lost => {
  const store = createComposerDraftStore();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const session = { ...sessions[0], sessionId: "s3", title: "新增会话" };
  const turn = { sessionId: session.sessionId, turnId: "new-turn", state: "prepared" };
  let attempts = 0;
  interceptor = (path, init) => {
    if (path === "/api/agent/workspace") return ready.then(() => json({ projects, sessions, nextCursor: null }));
    if (path === "/api/agent/turns" && init.method === "POST") {
      attempts++;
      if (lost && attempts === 1) return Promise.reject(new TypeError("lost"));
      return json({ session, turn }, 201);
    }
    if (path === "/api/agent/turn-receipt" && init.method === "POST") {
      attempts++;
      if (attempts === 2) return json({ detail: { code: "rate_limited" } }, 429);
      return json({ session, turn: { ...turn, state: "running" } });
    }
  };
  const open = () => render(<MemoryRouter initialEntries={["/research?project=p1&draft=new"]}>
    <Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
  const view = open();
  await waitFor(() => expect(posts("/workspace").length).toBeGreaterThan(0));
  const question = "新建对话第一条";
  fireEvent.change(input(), { target: { value: question } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(attempts).toBe(1));
  if (lost) await readyRecoveryButton("核实原请求");
  else await waitFor(() => expect(streams).toHaveLength(1));
  const keyOf = (init?: RequestInit) => new Headers(init?.headers).get("Idempotency-Key");
  const original = posts("/turns")[0][1]!;
  expect(keyOf(original)).toBeTruthy();
  await act(async () => release());
  await screen.findByRole("button", { name: sessions[0].title }, { timeout: 5000 });
  if (lost) {
    view.unmount();
    const draft = store.read(store.epoch())!.parkedDrafts.find(d => d.page === "new");
    expect(draft?.composer.pendingStart?.idempotencyKey).toBe(keyOf(original));
    expect(draft?.composer.text).toBe(question);
    open();
    const check = await readyRecoveryButton("核实原请求");
    expect(attempts).toBe(1);
    expect(streams).toHaveLength(0);
    fireEvent.click(check);
    await waitFor(() => expect(attempts).toBe(2));
    expect(input().disabled).toBe(true);
    fireEvent.click(await readyRecoveryButton("核实原请求"));
    await waitFor(() => expect(streams).toHaveLength(1));
  }
  expect(posts("/sessions")).toHaveLength(0);
  expect(posts("/turns")).toHaveLength(1);
  expect(posts("/turn-receipt")).toHaveLength(lost ? 2 : 0);
  for (const [, init] of [...posts("/turns"), ...posts("/turn-receipt")]) {
    expect(keyOf(init)).toBe(keyOf(original));
    expect(init?.body).toBe(original.body);
  }
  await waitFor(() => expect(screen.getByTestId("nature-location").textContent).toContain("session=s3"));
  expect(screen.getByRole("button", { name: session.title })).toBeTruthy();
  expect(input().value).toBe("");
});

it.each([{ route: "draft=new", status: 404 }, { route: "session=s1", status: 503 }])(
  "checks missing project after parking $route and navigating back ($status)", async ({ route, status }) => {
    const store = createComposerDraftStore();
    const page = route === "draft=new" ? "new" : "session:s1";
    const composer = { text: "gone-project-draft", references: [], selectedSkill: null };
    store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page, composer },
      { projectId: "p1", page: "project", composer: { ...composer, text: "sibling" } }],
      pendingTurns: new Map(), unresolved: new Map(), pendingNature: new Map(), researchSources: {} });
    interceptor = path => path === "/api/agent/workspace" ? json({ projects: [projects[1]], sessions, nextCursor: null }) : undefined;
    let finish!: () => void;
    vi.spyOn(api, "study").mockImplementation(() => new Promise((resolve, reject) => {
      finish = () => status === 200 ? resolve(projects[0]) : reject(new WorkbenchError("gone", "not_found", status));
    }));
    function Switch() {
      const navigate = useNavigate();
      return <><button onClick={() => navigate(-1)}>后退到一</button><Harness overrides={{ composerDraftStore: store }} /></>;
    }
    const view = render(<MemoryRouter initialEntries={["/research?project=p1&" + route]}><Switch /></MemoryRouter>);
    await waitFor(() => { expect(finish).toBeTypeOf("function"); expect(input().value).toBe(composer.text); });
    fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
    await waitFor(() => expect(screen.getByTestId("nature-location").textContent).toContain("project=p2"));
    await act(async () => finish());
    fireEvent.click(screen.getByRole("button", { name: "后退到一" }));
    await waitFor(() => expect(screen.getByTestId("nature-location").textContent).toContain(route));
    const gone = status === 404 || status === 410;
    expect(input().value).toBe(gone ? "" : composer.text);
    view.unmount();
    expect(store.claim().snapshot!.parkedDrafts).toHaveLength(gone ? 0 : 2);
  });

it.each(["before-list", "session-first", "project-first", "parked", "edit", "pending"] as const)(
  "cleans unchanged siblings after project and session deletion (%s)", async order => {
    const store = createComposerDraftStore();
    const first = await mount(false, { composerDraftStore: store, initialSelection: undefined }, false);
    fireEvent.change(input(), { target: { value: "s1-draft" } });
    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));
    fireEvent.change(input(), { target: { value: "new-private" } });
    fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
    await waitFor(() => expect(input().value).toBe("s1-draft"));
    first.unmount();
    expect(store.read(store.epoch())!.parkedDrafts).toHaveLength(2);

    let list!: () => void, gone!: () => void, missing!: () => void;
    vi.spyOn(api, "study").mockImplementation(() => new Promise((_, reject) => {
      gone = () => reject(new WorkbenchError("gone", "not_found", 404));
    }));
    const parked = order === "parked" || order === "edit";
    interceptor = path => {
      if (path === "/api/agent/workspace") return new Promise(resolve => {
        list = () => resolve(json({ projects: [projects[1]], sessions: [sessions[1]], nextCursor: null }));
      });
      if (path === "/api/agent/sessions/s1") return order === "pending" ? json({ ...sessions[0], messages: [], turns: [] })
        : new Promise(resolve => { missing = () => resolve(json({ detail: { code: "not_found" } }, 404)); });
      if (path.endsWith("/turns")) return Promise.reject(new TypeError("lost"));
    };
    function Switch() {
      const navigate = useNavigate();
      return <><button onClick={() => navigate(-1)}>后退</button><Harness overrides={{ composerDraftStore: store }} /></>;
    }
    const route = "/research?project=p1&draft=new";
    const view = render(<MemoryRouter initialEntries={parked ? [route] : [route, "/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
    if (order === "before-list") await waitFor(() => expect(missing).toBeTypeOf("function"));
    await waitFor(() => expect(list).toBeTypeOf("function"));
    if (order === "before-list") await act(async () => missing());
    await act(async () => list());
    if (order !== "pending") await waitFor(() => expect(missing).toBeTypeOf("function"));
    expect(api.study).toHaveBeenCalledWith("p1", expect.any(AbortSignal));
    if (order === "edit") fireEvent.change(input(), { target: { value: "late" } });
    if (order === "pending") {
      await waitFor(() => expect(input().disabled).toBe(false));
      fireEvent.click(await readyRecoveryButton("发送"));
      await screen.findByRole("button", { name: "核实原请求" });
    }
    if (parked) fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
    if (order === "project-first") await act(async () => gone());
    if (order !== "before-list" && order !== "pending") await act(async () => missing());
    if (order !== "project-first") await act(async () => gone());
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    await waitFor(() => expect(screen.getByTestId("nature-location").textContent).toBe(route));
    expect(input().value).toBe(order === "edit" ? "late" : "");
    view.unmount();
    const saved = store.claim().snapshot!;
    expect(saved.parkedDrafts.map(item => item.composer.text)).toEqual(order === "edit" ? ["late"] : order === "pending" ? ["s1-draft"] : []);
    expect(saved.pendingTurns.has("s1")).toBe(order === "pending");
    expect(posts("/turns")).toHaveLength(order === "pending" ? 1 : 0);
  });

it("keeps an edit made during a missing project detail check", async () => {
  const store = createComposerDraftStore();
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1",
    composer: { text: "before", selectedSkill: null, references: [] } }], pendingNature: new Map(),
    pendingTurns: new Map(), unresolved: new Map(), researchSources: {} });
  interceptor = path => path === "/api/agent/workspace" ? json({ projects: [projects[1]], sessions, nextCursor: null }) : undefined;
  let reject!: (error: Error) => void;
  vi.spyOn(api, "study").mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}>
    <Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
  await waitFor(() => { expect(typeof reject).toBe("function"); expect(input().disabled).toBe(false); });
  fireEvent.change(input(), { target: { value: "newer" } });
  await act(async () => reject(new WorkbenchError("gone", "not_found", 404)));
  view.unmount();
  expect(store.read(store.epoch())!.parkedDrafts[0].composer.text).toBe("newer");
});

it("opens v2 history without settling the current unacknowledged confirmation", async () => {
  const store = createComposerDraftStore();
  directCitationHistory(1);
  const history = interceptor;
  interceptor = (path, init) => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost"))
    : path.endsWith("/research-materials/preview") ? previewResponse(JSON.parse(String(init.body)), "m2", "research-v2")
    : history?.(path, init);
  const view = await mount(false, { composerDraftStore: store }, false);
  await prepare();
  const draft = input().value;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  expect(input().value).toBe(draft);
  expect(posts("/resolve-start")).toHaveLength(0);
  expect(posts("/confirm-and-start")).toHaveLength(1);
  view.unmount();
  expect(store.read(store.epoch())!.pendingNature.get("s1")?.payload).toEqual(JSON.parse(String(posts("/confirm-and-start")[0][1]?.body)));
});

it.each(["404", "503", "usage"])("clears only a missing session on manual refresh (%s)", async scenario => {
  const store = createComposerDraftStore();
  const view = await mount(false, { composerDraftStore: store }, false);
  interceptor = path => path.endsWith("/turns") ? Promise.reject(new TypeError("lost")) : undefined;
  fireEvent.change(input(), { target: { value: "s1-private" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("button", { name: "核实原请求" });
  const key = new Headers(posts("/turns")[0][1]?.headers).get("Idempotency-Key");
  let reads = 0;
  interceptor = path => {
    if (path === "/api/agent/workspace") return json({ projects, sessions: [sessions[1]], nextCursor: null });
    if (scenario === "usage" && path.endsWith("/usage") || scenario === "cards" && path.endsWith("/research-cards"))
      return json({ detail: { code: "not_found" } }, 404);
    if (path === "/api/agent/sessions/s1") {
      reads++;
      if (scenario !== "cards" && scenario !== "usage") return json({ detail: { code: "not_found" } }, Number(scenario));
    }
  };
  const refresh = await readyRecoveryButton("刷新状态");
  await act(async () => { fireEvent.click(refresh); });
  const deleted = scenario === "404" || scenario === "410";
  expect(reads).toBe(1);
  const hidden = deleted || scenario === "503";
  expect(input().value).toBe(hidden ? "" : "s1-private");
  expect(!!screen.queryByRole("button", { name: "核实原请求" })).toBe(!hidden);
  view.unmount();
  const saved = store.read(store.epoch())!;
  expect(saved.pendingTurns.get("s1")?.idempotencyKey).toBe(hidden ? undefined : key);
  expect(saved.parkedDrafts.find(d => d.page === "session:s1")?.composer.text).toBe(hidden ? undefined : "s1-private");
  expect(posts("/turns")).toHaveLength(1);
});

it.each(["turn", "nature"])("blocks retained report callbacks during %s recovery", async kind => {
  const store = createComposerDraftStore();
  let agent!: WorkbenchAgentReportSlotProps["agent"];
  const view = await mount(false, { composerDraftStore: store, renderReportPanel: props => {
    agent = props.agent; return null;
  } }, false);
  const previous = agent;
  interceptor = path => path.endsWith("/turns") ? Promise.reject(new TypeError("lost"))
    : path.endsWith("/confirm-and-start") ? json({}, 202) : undefined;
  if (kind === "nature") {
    await prepare();
    fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
    await readyRecoveryButton("核实并处置原科研运行");
  } else {
    fireEvent.change(input(), { target: { value: "original" } });
    fireEvent.click(await readyRecoveryButton("发送"));
    await readyRecoveryButton("核实原请求");
  }
  const text = input().value;
  expect(previous.askDisabled).toBe(false);
  expect(agent.askDisabled).toBe(true);
  act(() => {
    previous.onAskAgentAboutSection!({ reference: { id: "blocked", kind: "section", label: "blocked" }, promptDraft: "blocked" });
    previous.onDeriveSubResearch!({ projectId: "p1", queryDraft: "blocked" });
  });
  expect(input().value).toBe(text);
  expect(screen.queryByRole("textbox", { name: "研究问题" })).toBeNull();
  view.unmount();
  const saved = store.claim().snapshot!;
  expect(saved.parkedDrafts[0].composer.references).toEqual([selected.reference]);
  expect(saved.pendingNature.size + saved.pendingTurns.size).toBe(1);
  expect(posts("/turns").length + posts("/confirm-and-start").length).toBe(1);
  expect(posts("/resolve-start")).toHaveLength(0);
});

it.each(["verify", "refresh", "takeover", "retry", "gone", "initial-error"] as const)(
  "waits for session ownership before recovering a lost turn (%s)", async order => {
    const store = createComposerDraftStore();
    const first = await mount(false, { composerDraftStore: store, initialSelection: undefined }, false);
    interceptor = path => path.endsWith("/turns") ? Promise.reject(new TypeError("lost")) : undefined;
    fireEvent.change(input(), { target: { value: "restore-original" } });
    fireEvent.click(await readyRecoveryButton("发送"));
    await screen.findByRole("button", { name: "核实原请求" });
    first.unmount();
    const rendered = vi.spyOn(conversation, "default");
    let release!: (value: Response) => void, reads = 0;
    const detail = () => json({ ...sessions[0], messages: [], turns: [] });
    interceptor = path => {
      if (path !== "/api/agent/sessions/s1") return;
      if (++reads === 1) return new Promise(resolve => { release = resolve; });
      if (reads === 2 && (order === "retry" || order === "gone")) return json({ detail: { code: "unavailable" } }, order === "gone" ? 404 : 503);
      return detail();
    };
    const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}>
      <Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
    const verify = await screen.findByRole("button", { name: "核实原请求" }) as HTMLButtonElement;
    const refresh = screen.getByRole("button", { name: "刷新状态" }) as HTMLButtonElement;
    expect(verify.disabled && refresh.disabled).toBe(true);
    fireEvent.click(refresh); fireEvent.click(verify);
    expect(posts("/turn-receipt")).toHaveLength(0);
    expect(reads).toBe(1);
    expect(posts("/turns")).toHaveLength(1);
    if (order === "takeover" || order === "retry" || order === "gone") {
      // Simulate an independent refresh taking ownership, bypassing the disabled card.
      await act(async () => rendered.mock.calls.at(-1)![0].onRefresh());
      expect(reads).toBe(2);
      expect(rendered.mock.calls.at(-1)![0].state.sessionLoading).toBe(false);
    }
    await act(async () => release(order === "initial-error" ? json({ detail: { code: "unavailable" } }, 503) : detail()));
    if (order === "gone") {
      expect(screen.queryByRole("button", { name: "核实原请求" })).toBeNull();
      expect(input().value).toBe("");
      expect(screen.getByRole("button", { name: "重新读取对话" })).toBeTruthy();
      view.unmount();
      expect(store.claim().snapshot!.pendingTurns.size).toBe(0);
      return;
    }
    if (order === "retry" || order === "initial-error") {
      expect(verify.disabled && refresh.disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "重新读取对话" }));
    }
    await waitFor(() => { expect(verify.disabled).toBe(false); expect(refresh.disabled).toBe(false); });
    if (order === "refresh") {
      fireEvent.click(refresh);
      await waitFor(() => expect(verify.disabled).toBe(false));
    }
    expect(screen.queryByRole("button", { name: "重新读取对话" })).toBeNull();
    expect(posts("/turns")).toHaveLength(1);
    fireEvent.click(verify);
    await waitFor(() => expect(input().disabled).toBe(false));
    expect(rendered.mock.calls.at(-1)![0].state.sessionLoading).toBe(false);
    expect(input().value).toBe("");
    expect(posts("/turns")).toHaveLength(1); expect(posts("/turn-receipt")).toHaveLength(1);
    const requests = [...posts("/turns"), ...posts("/turn-receipt")].map(([, init]) => [init?.body, new Headers(init?.headers).get("Idempotency-Key")]);
    expect(requests[0][1]).toBeTruthy();
    expect(requests).toEqual([requests[0], requests[0]]);
  });

it.each([200, 503, 404, 410, "network", "logout"] as const)("quarantines an off-page session across a refresh and unmount (%s)", async result => {
  const store = createComposerDraftStore();
  const first = await mount(false, { composerDraftStore: store, initialSelection: undefined }, false);
  interceptor = path => path.endsWith("/sessions/s1/turns") ? Promise.reject(new TypeError("lost")) : undefined;
  fireEvent.change(input(), { target: { value: "s1-private" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("button", { name: "核实原请求" });
  const key = new Headers(posts("/turns")[0][1]?.headers).get("Idempotency-Key");
  expect(key).toBeTruthy();
  first.unmount();
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...sessions[1], sessionId: "s" + (101 - i) }));
  const replies: ((response: Response | Promise<Response>) => void)[] = [];
  interceptor = path => {
    if (path === "/api/agent/workspace") return replies.length
      ? json({ projects, sessions, nextCursor: null })
      : json({ projects, sessions: rows, nextCursor: "next" });
    if (path === "/api/agent/sessions/s1") return new Promise(resolve => { replies.push(resolve); });
  };
  const open = (id: number) => render(<MemoryRouter initialEntries={[`/research?project=p${id}&session=s${id}`]}>
    <Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
  const other = open(2);
  await waitFor(() => expect(replies).toHaveLength(1));
  other.unmount();
  const hidden = () => {
    const saved = store.read(store.epoch())!;
    expect(saved.parkedDrafts).toHaveLength(0);
    expect(saved.pendingTurns.has("s1")).toBe(false);
    expect(saved.unresolved.has("s1")).toBe(false);
  };
  hidden();
  if (result === "logout") store.clear();
  const back = open(1);
  await waitFor(() => expect(replies).toHaveLength(2));
  expect(input().value).toBe("");
  expect(screen.queryByRole("button", { name: "核实原请求" })).toBeNull();
  const present = () => json({ ...sessions[0], messages: [], turns: [] });
  await act(async () => {
    replies[0](json({ detail: { code: "not_found" } }, 404)); // Previous mount cannot delete this lease.
    replies[1](result === "network" ? Promise.reject(new TypeError("offline"))
      : result === 200 || result === "logout" ? present() : json({ detail: { code: "unavailable" } }, result));
  });
  if (result !== 200) {
    expect(input().value).toBe("");
    back.unmount();
    hidden();
  }
  if (result === 404 || result === 410 || result === "logout") {
    const snapshot = store.claim().snapshot!;
    expect(snapshot.parkedDrafts).toHaveLength(0);
    expect(snapshot.pendingTurns.size + snapshot.unresolved.size).toBe(0);
  } else {
    const restored = result === 200 ? back : open(1);
    if (result !== 200) {
      await waitFor(() => expect(replies).toHaveLength(3));
      expect(input().value).toBe("");
      await act(async () => replies[2](present()));
    }
    await screen.findByRole("button", { name: "核实原请求" });
    expect(input().value).toBe("s1-private");
    restored.unmount();
    const saved = store.read(store.epoch())!;
    expect(saved.pendingTurns.get("s1")?.idempotencyKey).toBe(key);
    expect(saved.unresolved.get("s1")?.["turn:s1"].idempotencyKey).toBe(key);
    expect(saved.parkedDrafts[0].composer.text).toBe("s1-private");
  }
  expect(posts("/turns")).toHaveLength(1);
});

it("rechecks a moved v2 confirmation from the original tab without losing its sibling turn", async () => {
  const store = createComposerDraftStore();
  let owner = "p1", checks = 0, movedBack = false;
  let releaseDetail!: (response: Response) => void;
  const study = vi.spyOn(api, "study").mockResolvedValue(projects[0]);
  const sibling = { ...sessions[1], studyId: "p1" };
  interceptor = (path, init) => {
    if (path === "/api/agent/workspace") return json({ projects, sessions: [{ ...sessions[0], studyId: owner }, sibling], nextCursor: null });
    if (path.endsWith("/sessions/s2")) return json({ ...sibling, messages: [], turns: [] });
    // The sibling belongs to p1 in this scenario, including its materials.
    if (path.endsWith("/sessions/s2/materials") && init.method === "GET")
      return json({ studyId: sibling.studyId, references: [], pending: false });
    if (path.endsWith("/sessions/s2/turns")) return Promise.reject(new TypeError("lost"));
    if (path.endsWith("/sessions/s1") && movedBack) return new Promise(resolve => { releaseDetail = resolve; });
    if (path.endsWith("/sessions/s1")) return json({ ...sessions[0], studyId: owner, messages: [], turns: [] });
    if (path.endsWith("/sessions/s1/project") && init.method === "PATCH") {
      owner = "p1"; movedBack = true; return json(sessions[0]);
    }
    if (path.endsWith("/research-materials/preview")) return previewResponse(JSON.parse(String(init.body)), "m1", "research-v2");
    if (path.endsWith("/confirm-and-start")) return Promise.reject(new TypeError("lost"));
    if (path.endsWith("/resolve-start")) return ++checks === 1 ? json({ detail: { code: "not_found" } }, 404)
      : json({ state: "not_started", run: null });
  };
  const view = await mount(false, { composerDraftStore: store }, false);
  fireEvent.click(screen.getByRole("button", { name: "会话 p2" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.change(input(), { target: { value: "unrelated-p1-draft" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("button", { name: "核实原请求" });
  const key = new Headers(posts("/turns")[0][1]?.headers).get("Idempotency-Key");
  fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  await prepare();
  const draft = input().value;
  expect(screen.getByText(/自动核对项目内已核历史事实.*当前授权读取原文/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  const original = posts("/confirm-and-start")[0][1]!.body;
  expect(JSON.parse(String(original))).toMatchObject({ workflowVersion: "research-v2", expectedRevision: 1,
    expectedDigest: readableManifestFixture.manifest!.digest, requestKey: expect.any(String) });
  await waitFor(() => expect((screen.getByRole("button", { name: "核实原科研运行" }) as HTMLButtonElement).disabled).toBe(false));
  owner = "p2";
  fireEvent.click(screen.getByRole("button", { name: "核实原科研运行" }));
  fireEvent.click(await screen.findByRole("button", { name: "移回原项目" }));
  expect(input().value).toBe("");
  expect(document.body.textContent).not.toContain("paper.pdf");
  fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p1" } });
  fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
  await waitFor(() => expect(input().value).toBe(draft));
  expect(checks).toBe(1);
  expect(study).toHaveBeenCalledWith("p1", expect.any(AbortSignal));
  const resolveButton = () => screen.getByRole("button", { name: "核实并处置原科研运行" }) as HTMLButtonElement;
  await waitFor(() => expect(releaseDetail).toBeTypeOf("function"));
  expect(resolveButton().disabled).toBe(true);
  expect(screen.getByText(/正在核对会话详情和项目归属/)).toBeTruthy();
  fireEvent.click(resolveButton());
  await act(async () => releaseDetail(json({ ...sessions[0], messages: [], turns: [] })));
  await waitFor(() => expect(resolveButton().disabled).toBe(false));
  expect(posts("/resolve-start")).toHaveLength(1);
  fireEvent.click(resolveButton());
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(posts("/resolve-start").map(([, init]) => init?.body)).toEqual([original, original]);
  expect(posts("/confirm-and-start")).toHaveLength(1);
  expect(posts("/turns")).toHaveLength(1);
  view.unmount();
  const saved = store.read(store.epoch())!;
  expect(saved.pendingNature.size).toBe(0);
  expect(saved.pendingTurns.get("s2")?.idempotencyKey).toBe(key);
  expect(saved.unresolved.get("s2")?.["turn:s2"].idempotencyKey).toBe(key);
  expect(saved.parkedDrafts.find(d => d.page === "session:s2")?.composer.text).toBe("unrelated-p1-draft");
});

it("previews only the selected file without fetching project collections", async () => {
  await mount(false, {}, false);
  await prepare();
  expect(within(screen.getByRole("region", { name: "材料确认清单" })).getByText("paper.pdf")).toBeTruthy();
  await confirm();
  expect(collectionReads()).toHaveLength(0);
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  fireEvent.click(await screen.findByRole("button", { name: "对照矩阵" }));
  await waitFor(() => expect(collectionReads()).toHaveLength(5));
});
it("keeps default reports and ordinary project navigation free of research collection requests", async () => {
  await mount(true, {}, false);
  expect(screen.getByRole("tab", { name: "当前成果" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("—"); expect(collectionReads()).toHaveLength(0);
  fireEvent.click(screen.getByRole("tab", { name: "当前成果" })); expect(collectionReads()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await waitFor(() => expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe("p2"));
  expect(fetcher.mock.calls.filter(([url]) => /\/(evidence|judgments|mechanism-matrix|material-manifests|skill-runs)(?:[/?]|$)/.test(String(url)))).toHaveLength(0);
  expect(screen.getByLabelText("项目 p2 证据条数").textContent).toBe("—"); expect(collectionReads()).toHaveLength(0);
});
it.each([false, true])("loads the matrix only when requested (%s) and reuses scoped data", async compare => {
  await mount(false, {}, false);
  const visit = () => fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  visit();
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  expect(collectionReads()).toHaveLength(2);
  expect(collectionReads().some(([url]) => String(url).includes("mechanism-matrix"))).toBe(false);
  if (compare) fireEvent.click(await screen.findByRole("button", { name: "对照矩阵" }));
  await waitFor(() => expect(collectionReads()).toHaveLength(compare ? 5 : 2));
  fireEvent.click(screen.getByRole("tab", { name: "当前成果" })); visit();
  expect(collectionReads()).toHaveLength(compare ? 5 : 2);
});
it("prepares a Nature Skill directly from the default report tab and updates the evidence count on demand", async () => {
  await mount(false, {}, false); expect(collectionReads()).toHaveLength(0);
  await prepare("精读论文", true);
  expect(collectionReads()).toHaveLength(0);
  expect(posts("/research-materials/preview")).toHaveLength(1); expect(posts("/confirm-and-start")).toHaveLength(0);
  await confirm(); expect(posts("/confirm-and-start")).toHaveLength(1);
});
it.each(["supplement", "withdraw"])("warns at method confirmation when a problem card says %s", async routeDecision => {
  interceptor = path => path.endsWith("/research-turns") ? json({ items: [{ ...run, skillKey: "problem_definition",
    state: "completed", runId: "previous", artifactRefs: [], createdAt: 1, summary: "原问题", nextAction: "read",
    routeDecision }], cursor: null, writable: true }) : undefined;
  await mount();
  await prepare(NATURE_SKILLS.method_design.label);
  await screen.findByText(routeDecision === "withdraw" ? /最近的问题卡建议撤回原问题/ : /最近的问题卡建议先补充证据/);
  expect(posts("/confirm-and-start")).toHaveLength(0);
});

it.each(Object.entries(NATURE_SKILLS))("wires @%s through a real workspace, manifest, run, SSE and two tabs", async (key, skill) => {
  await mount(); await prepare(skill.label, key === "review_diagnosis");
  const payload = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(payload.projectId).toBe("p1"); expect(payload.files).toHaveLength(1); expect(payload.evidenceIds).toEqual([]);
  expect(within(screen.getByRole("region", { name: "材料确认清单" })).getByText("local_file:private-pdf")).toBeTruthy();
  await confirm();
  const [url, init] = posts("/confirm-and-start")[0];
  const manifest = readableManifestFixture.manifest!;
  expect(String(url)).toBe(`/api/agent/sessions/${manifest.sessionId}/material-manifests/${manifest.id}/confirm-and-start`);
  expect(JSON.parse(String(init?.body))).toEqual({ skillKey: key, workflowVersion: "v1", expectedDigest: manifest.digest,
    expectedRevision: manifest.revision, confirmExplicit: true, requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/i) });
  expect(posts("/skill-runs")).toHaveLength(0);
  expect(screen.getByRole("tab", { name: "当前成果" }).getAttribute("aria-selected")).toBe("true");
  await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.phase", { phase: "causal_chain_reading" }, 6, 6)));
    streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.heartbeat", { heartbeatAt: "2099-01-01T01:00:00Z" }, 7, 7))); });
  await screen.findByText("2099-01-01T01:00:00Z"); expect(screen.getByText("当前阶段").parentElement?.textContent).toContain("精读成稿");
  for (const name of ["项目资料", "当前成果"]) {
    fireEvent.click(screen.getByRole("tab", { name })); expect(screen.getByRole("tabpanel", { name })).toBeTruthy();
  }
  expect(posts("/turns")).toHaveLength(0); expect(localStorage.length).toBe(0);
});
it("shows five primary actions and finds all eleven by name", async () => {
  await mount(true); fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
  const primary = ["深度研究", "精读论文", "定义问题", "设计方法", "审稿诊断"];
  expect(screen.getAllByRole("option").map(item => item.getAttribute("aria-label"))).toEqual(primary.map(name => `@${name}`));
  for (const name of [...primary, "拆解报告", "跨报告对比", "检索笔记", "自动检索", "检索公开资料", "查询我的反馈"]) {
    fireEvent.change(input(), { target: { value: `@${name}` } });
    expect(screen.getByRole("option", { name: `@${name}` })).toBeTruthy();
  }
  fireEvent.change(input(), { target: { value: "@compare" } });
  expect(screen.getByRole("option", { name: "@跨报告对比" })).toBeTruthy();
});
it("supports partial resume and cancellation using the real clients", async () => {
  await mount(); await prepare(); await confirm();
  fireEvent.click(screen.getByRole("button", { name: "继续下一阶段" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "继续下一阶段" })).toBeNull());
  expect(screen.getByText("阶段草稿", { selector: "strong" })).toBeTruthy(); expect(posts("/resume")).toHaveLength(1);
});
it("cancels a partial run without submitting another run", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.click(screen.getByRole("button", { name: "取消运行" }));
  await screen.findByText("已取消", { selector: "strong" }); expect(posts("/cancel")).toHaveLength(1); expect(posts("/confirm-and-start")).toHaveLength(1);
});
it("shows a friendly 503 without writing a chat message or retrying the request", async () => {
  await mount(); await prepare(); interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? json({ detail: { code: "stage_executor_unavailable" } }, 503) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  const notice = await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  expect(notice.textContent).toBe("科研执行器尚未接入，暂时无法启动或恢复。");
  expect(screen.getAllByText("科研执行器尚未接入，暂时无法启动或恢复。")).toHaveLength(1);
  expect(document.body.textContent).not.toContain("检查网络"); expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(1); expect(posts("/turns")).toHaveLength(0);
});
it("does not send unrelated project pins, including other local files", async () => {
  await mount(); await prepare();
  const body = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(body.evidenceIds).toEqual([]);
  expect(body.files).toEqual([{ fileId: "private-pdf", parseVersion: "parse-v1", pages: [] }]);
  expect(posts("/evidence")).toHaveLength(0);
});
it.each([
  { code: "billing_reconciliation_required" }, { code: "unknown_pending" },
  { code: "state_conflict", reason: "billing_reconciliation_required" },
  { code: "manifest_rebuild_required", reason: "billing_reconciliation_required", rebuildRequired: true },
])("keeps a single billing notice, the material card and its request key after %j", async detail => {
  await mount(); await prepare(); const manifestPosts = posts("/research-materials/preview").length;
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? json({ detail }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  const message = "费用待核销，请稍候或联系核销；请勿重复重建确认卡。";
  expect((await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert")).textContent).toBe(message);
  expect(screen.getAllByText(message)).toHaveLength(1); expect(document.body.textContent).not.toContain("此确认卡已失效");
  expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull(); expect(posts("/research-materials/preview")).toHaveLength(manifestPosts);
  expect(posts("/confirm-and-start")).toHaveLength(1); expect(posts("/turns")).toHaveLength(0);
  const first = JSON.parse(String(posts("/confirm-and-start")[0][1]?.body));
  // A later explicit retry after reconciliation still addresses the original attempt.
  interceptor = undefined; await confirm();
  expect(JSON.parse(String(posts("/confirm-and-start")[1][1]?.body))).toEqual(first); expect(posts("/research-materials/preview")).toHaveLength(manifestPosts);
});
it("rebuilds an actually stale manifest without retaining a contradictory notice", async () => {
  await mount(); await prepare();
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST"
    ? json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重建确认卡" }); expect(document.body.textContent).not.toContain("检查网络");
  expect(document.body.textContent).not.toContain("费用待核销");
  interceptor = (path, init) => {
    if (!path.endsWith("/research-materials/preview")) return;
    return previewResponse(JSON.parse(String(init.body)), "rebuilt-m2");
  };
  fireEvent.click(screen.getByRole("button", { name: "重建确认卡" }));
  await screen.findByRole("button", { name: "确认并开始分析" }); expect(posts("/research-materials/preview")).toHaveLength(2);
});
it("shows only a connection notice for a real no-response confirmation and preserves its request key", async () => {
  await mount(); await prepare();
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? Promise.reject(new TypeError("offline")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  expect(await screen.findByText(/请检查网络。重试仅核对/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull();
  const first = JSON.parse(String(posts("/confirm-and-start")[0][1]?.body)); interceptor = undefined;
  expect(document.body.textContent).not.toContain("paper.pdf");
  fireEvent.click(await readyRecoveryButton("重试原确认"));
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
  expect(JSON.parse(String(posts("/confirm-and-start")[1][1]?.body))).toEqual(first); expect(posts("/turns")).toHaveLength(0);
});
it("erases project A on switching and fences a delayed artifact body", async () => {
  await mount(); await prepare();
  let finish!: (response: Response) => void;
  interceptor = path => path.includes("/artifacts/") ? new Promise(resolve => { finish = resolve; }) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" })); await waitFor(() => expect(finish).toBeTruthy());
  const old = document.querySelector(".wb-research-artifacts")!.getAttribute("data-project-id"); expect(old).toBe("p1");
  fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await act(async () => { finish(json({ ...skillRunArtifactFixture, markdown: "LATE PRIVATE BODY" })); });
  expect(document.body.textContent).not.toContain("LATE PRIVATE BODY");
  expect(document.querySelector(".wb-research-artifacts")!.getAttribute("data-project-id")).toBe("p2");
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull(); expect(streams.every(stream => stream.closed)).toBe(true);
});
it.each(["source.revoked", "401", "logout"])("immediately clears private report, draft, materials and artifacts on %s", async reason => {
  await mount(false); await prepare(); await confirm();
  const composing = input(); composing.focus(); fireEvent.compositionStart(composing);
  fireEvent.change(composing, { target: { value: "PRIVATE DRAFT" } });
  if (reason === "logout") act(() => { clearPrivate!(); });
  else if (reason === "401" || reason.endsWith("-source")) {
    const status = reason === "401" ? 401 : reason === "403-source" ? 403 : 410;
    interceptor = path => path.includes("/skill-runs/") ? json({ detail: { code: status === 401 ? "unauthenticated" : "source_revoked" } }, status) : undefined;
    await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "partial", nextStage: "synthesis", errorCode: null }, 9, 9))); });
    if (status === 401) await screen.findByText("私人工作区已清空，请重新确认登录状态。");
  } else await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  await waitFor(() => expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]));
  expect(document.body.textContent).not.toContain("PRIVATE DRAFT"); expect((screen.queryByRole("textbox", { name: "消息" }) as HTMLTextAreaElement | null)?.value ?? "").not.toContain("PRIVATE DRAFT");
  if (reason === "source.revoked" || reason.endsWith("-source")) {
    expect(input().disabled).toBe(true); expect(input().value).toBe("");
    fireEvent.compositionEnd(composing, { data: "LATE PRIVATE" });
    fireEvent.change(composing, { target: { value: "LATE PRIVATE" } });
    expect(input().value).toBe(""); expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
    expect(posts("/turns")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
    await waitFor(() => expect(input().disabled).toBe(false)); expect(input().value).toBe("");
    fireEvent.change(input(), { target: { value: "新上下文草稿" } }); expect(input().value).toBe("新上下文草稿");
  } else {
    expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
  }
  expect(localStorage.length).toBe(0);
});
it.each([true, false])("discards a late session index after source revocation (reload succeeds: %s)", async success => {
  let finish!: (value: Response) => void, reads = 0;
  const page = (title: string) => json({ projects, sessions: [{ ...sessions[0], title }], nextCursor: null });
  interceptor = path => {
    if (path !== "/api/agent/workspace") return;
    if (++reads === 1) return new Promise<Response>(resolve => { finish = resolve; });
    if (reads === 2 && !success) return json({ detail: { code: "unavailable" } }, 503);
    return page("已核对会话");
  };
  const ui = (available: boolean) => <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}>
    <Harness available={available} overrides={{ initialSelection: selected }} />
  </MemoryRouter>;
  const view = render(ui(true));
  await waitFor(() => expect(input().disabled).toBe(false));
  await prepare(); await confirm();
  expect(reads).toBe(1);
  await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  await waitFor(() => expect(reads).toBe(2));
  if (success) await screen.findByRole("button", { name: "已核对会话" });
  await act(async () => finish(page("失权前旧标题")));
  expect(document.body.textContent).not.toContain("失权前旧标题");
  view.rerender(ui(false));
  view.rerender(ui(true));
  await screen.findByRole("button", { name: "已核对会话" });
  expect(reads).toBe(success ? 2 : 3);
  expect(document.body.textContent).not.toContain("失权前旧标题");
});

type SourceRevocation = "source.revoked" | "403" | "410";
async function revokeComposingDraft(reason: SourceRevocation) {
  await mount(false); await prepare(); await confirm();
  const old = input(); old.focus(); fireEvent.compositionStart(old);
  fireEvent.change(old, { target: { value: "OLDge" } });
  if (reason === "source.revoked") {
    await act(async () => streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))));
  } else {
    interceptor = path => path.includes("/skill-runs/") ? json({ detail: { code: "source_revoked" } }, Number(reason)) : undefined;
    await act(async () => streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "partial", nextStage: "synthesis", errorCode: null }, 9, 9))));
  }
  await screen.findByText("来源或访问已撤销，已清除项目正文、运行态和草稿。");
  await waitFor(() => expect(screen.getByTestId("nature-location").textContent).toBe("/research?project=p1"));
  expect(input().disabled).toBe(true); expect(input().value).toBe("");
  interceptor = undefined;
  return old;
}
function enterValidContext(choice: "project" | "new" | "session") {
  fireEvent.click(screen.getByRole("button", { name: choice === "project" ? "项目 p2" : choice === "new" ? "新建对话" : "会话 p1" }));
}
it.each(["project", "new"] as const)("keeps the revoked project locked on a duplicate selection until %s is chosen", async recovery => {
  await revokeComposingDraft("source.revoked");
  const locked = input(), location = screen.getByTestId("nature-location").textContent;
  const selected = screen.getByRole("button", { name: "项目 p1" });
  expect(selected.getAttribute("aria-current")).toBe("page");
  fireEvent.click(selected);
  expect(screen.getByTestId("nature-location").textContent).toBe(location);
  expect(selected.getAttribute("aria-current")).toBe("page");
  expect(input()).toBe(locked); expect(input().disabled).toBe(true); expect(input().value).toBe("");
  enterValidContext(recovery);
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(""); expect(posts("/turns")).toHaveLength(0);
});
const revokedEditorCases = [
  { reason: "source.revoked", recovery: "session" },
  { reason: "403", recovery: "project" },
  { reason: "410", recovery: "new" },
] as const;
it.each(revokedEditorCases)("isolates old composing DOM after $reason and $recovery recovery", async ({ reason, recovery }) => {
  const old = await revokeComposingDraft(reason);
  enterValidContext(recovery);
  await waitFor(() => expect(input().disabled).toBe(false));
  const fresh = input();
  expect(fresh).not.toBe(old); expect(document.body.contains(old)).toBe(false);
  expect(fresh.value).toBe("");
  fireEvent.compositionEnd(old, { data: "旧" });
  fireEvent.change(old, { target: { value: "OLD旧" } });
  expect(old.value).toBe("OLD旧"); expect(input()).toBe(fresh); expect(fresh.value).toBe("");
  expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);
  expect(posts("/turns")).toHaveLength(0);
});
it("keeps ordinary chat on /turns and deep research on the existing confirmation chain", async () => {
  await mount(); fireEvent.change(input(), { target: { value: "普通问答" } }); fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(posts("/turns")).toHaveLength(1)); expect(posts("/research-materials/preview")).toHaveLength(0);
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
  fireEvent.change(input(), { target: { value: "研究高性能计算" } }); fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "深度研究确认" }); expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("removes evidence with its revision and refreshes the sidebar count", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const basket = screen.getByRole("region", { name: "项目证据篮子" });
  fireEvent.click(within(basket).getAllByRole("button", { name: /^移除 / })[0]);
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("2"));
  const removed = fetcher.mock.calls.find(([, init]) => init?.method === "DELETE"); expect(removed?.[1]?.headers).toHaveProperty("If-Match");
});
it("adds a pinned source through the basket and includes it in the next manifest", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByText("添加资料"));
  fireEvent.click(screen.getByRole("button", { name: "按标识添加" }));
  fireEvent.change(screen.getByRole("textbox", { name: "来源标识" }), { target: { value: "local_file:new-pdf" } });
  fireEvent.change(screen.getByRole("textbox", { name: "固定版本" }), { target: { value: "parse-new" } });
  fireEvent.click(screen.getByRole("button", { name: "加入证据" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("4"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /新资料.pdf/ }));
  await prepare(); const request = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(request.evidenceIds).toEqual(["new-evidence"]);
});
it("searches and adds a public paper card from the basket with its sealed version, then lets a skill cite it", async () => {
  const catalog = publicCardCatalog({ aclgraph: ACLGRAPH_PROBLEMS, "pd-disaggregation": pdProblems });
  const raw = JSON.stringify(catalog);
  const digest = createHash("sha256").update(raw).digest("hex");
  const paper = catalog.cards.find(card => card.sourceKey === "card:aclgraph:p1:paper-freetoken2026")!;
  const index = JSON.stringify({ version: digest, sourceKeys: catalog.cards.map(card => card.sourceKey) });
  const previous = interceptor;
  interceptor = (path, init) => {
    if (path === "/card-evidence/index.json") return json(JSON.parse(index));
    if (path === `/card-evidence/${digest}.json`) return new Response(raw, { status: 200, headers: { "Content-Type": "application/json" } });
    if (path.endsWith("/evidence") && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      const card = catalog.cards.find(item => item.sourceKey === body.sourceKey);
      if (card) {
        const item: ProjectEvidenceItem = { ...evidence[0], id: "public-card-evidence", displayName: card.title,
          sourceKey: card.sourceKey, pinnedRevision: body.pinnedRevision, kind: "topic", paperIdentity: card.paperIdentity,
          locator: body.locator, readDepth: card.readDepth, evidenceLevel: null, conditions: card.conditions,
          limitations: card.limitations, projectId: "p1", revision: 1 };
        evidence = [...evidence, item];
        return json(item, 201);
      }
    }
    return previous?.(path, init);
  };
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByText("添加资料"));
  fireEvent.click(screen.getByRole("button", { name: "公开论文卡" }));
  const picker = await screen.findByRole("group", { name: "公开论文与 PR 卡" });
  await within(picker).findByRole("checkbox", { name: /FreeToken/ });
  fireEvent.change(within(picker).getByRole("searchbox", { name: "搜索公开论文或 PR 卡" }), { target: { value: "2608.16157" } });
  fireEvent.click(within(picker).getByRole("checkbox", { name: /FreeToken/ }));
  fireEvent.click(within(picker).getByRole("button", { name: /加入证据/ }));
  await waitFor(() => expect(posts("/evidence")).toHaveLength(1));
  const request = JSON.parse(String(posts("/evidence")[0][1]?.body));
  expect(request).toMatchObject({ sourceKey: paper.sourceKey, pinnedRevision: digest,
    locator: { page: null, section: null, locationId: null, parseVersion: null } });
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("4"));
  const basket = screen.getByRole("region", { name: "项目证据篮子" });
  fireEvent.click(await within(basket).findByRole("checkbox", { name: /FreeToken/ }));
  await prepare();
  const preview = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(preview.evidenceIds).toEqual(["public-card-evidence"]);
});
it("replaces a whole-file selection with its project page without passing the full file to the skill", async () => {
  await mount();
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByText("添加资料"));
  fireEvent.click(screen.getByRole("button", { name: "按标识添加" }));
  fireEvent.change(screen.getByRole("textbox", { name: "来源标识" }), { target: { value: "local_file:private-pdf" } });
  fireEvent.change(screen.getByRole("textbox", { name: "固定版本" }), { target: { value: "parse-v1" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "原文页码（可选）" }), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "加入证据" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /新资料.pdf.*第 2 页/ }));
  await waitFor(() => expect(savedMaterials.s1).toEqual([expect.objectContaining({
    kind: "local_file", fileId: "private-pdf", parseVersion: "parse-v1", page: 2, evidenceId: "new-evidence",
  })]));
  await prepare();
  const request = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(request.evidenceIds).toEqual(["new-evidence"]);
  expect(request.files).toEqual([]);
});
it("pins an explicitly referenced local PDF before preparing the material card", async () => {
  await mount(false, { initialSelection: { id: "pdf-selection", quote: "", reference: { id: "local:new-pdf", kind: "local_file", fileId: "new-pdf", parseVersion: "parse-new", label: "我的 PDF" } } });
  await prepare(); expect(posts("/evidence")).toHaveLength(0);
  const request = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  expect(request.files).toEqual([{ fileId: "new-pdf", parseVersion: "parse-new", pages: [] }]);
});
it("keeps a new judgment local until save, including cancellation and double submit", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  const create = await screen.findByRole("button", { name: "新建探新卡草稿" });
  await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(create);
  const draft = () => screen.getByRole("form", { name: "新建探新卡" });
  fireEvent.submit(draft());
  fireEvent.click(within(draft()).getByRole("button", { name: "取消" }));
  expect(posts("/judgments")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "新建探新卡草稿" }));
  fireEvent.change(within(draft()).getByRole("textbox", { name: "机制名称" }), { target: { value: "路由均衡" } });
  fireEvent.change(within(draft()).getByRole("textbox", { name: "判断内容" }), { target: { value: "负载不均会增加尾延迟" } });
  expect(posts("/judgments")).toHaveLength(0);
  let release!: () => void;
  interceptor = (path, init) => path.endsWith("/judgments") && init.method === "POST" ? new Promise(resolve => {
    release = () => {
      const card = { ...judgments[0], ...JSON.parse(String(init.body)), id: "new-judgment", revision: 1 };
      judgments = [...judgments, card]; resolve(json(card, 201));
    };
  }) : undefined;
  fireEvent.submit(draft()); fireEvent.submit(draft());
  await waitFor(() => expect(posts("/judgments")).toHaveLength(1));
  expect(JSON.parse(String(posts("/judgments")[0][1]?.body))).toMatchObject({ mechanismKey: "路由均衡", claim: "负载不均会增加尾延迟", readiness: "draft" });
  await act(async () => release());
  await screen.findByText("负载不均会增加尾延迟", { selector: ".wb-claim" });
  expect(screen.queryByRole("form", { name: "新建探新卡" })).toBeNull();
  expect(posts("/judgments")).toHaveLength(1);
});
it("saves scientific revisions while showing one current editor and its history", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("button", { name: "修订" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "判断内容" }), { target: { value: "经过证据核查的新科学判断" } });
  fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
  await waitFor(() => expect(judgments).toHaveLength(2));
  await screen.findByText("经过证据核查的新科学判断", { selector: ".wb-claim" });
  await waitFor(() => expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  await waitFor(() => expect(screen.getAllByRole("textbox", { name: "判断内容" })).toHaveLength(1));
  const update = fetcher.mock.calls.find(([path, init]) => String(path).includes("/judgments/") && init?.method === "PATCH");
  expect(JSON.parse(String(update?.[1]?.body))).toMatchObject({ claim: "经过证据核查的新科学判断", readiness: "draft", expectedRevision: researchArtifactsFixture.judgments[0].revision });
});
it("privacy-deletes a judgment and clears dependent workspace caches", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("button", { name: "读取判断关系" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "隐私彻底删除" }) as HTMLButtonElement).disabled).toBe(false));
   fireEvent.click(screen.getByRole("button", { name: "隐私彻底删除" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "确认隐私删除" })).getByRole("button", { name: "永久删除" }));
  await waitFor(() => expect(judgments).toHaveLength(0));
  await waitFor(() => expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]));
  expect(screen.queryByRole("textbox", { name: "判断内容" })).toBeNull(); expect(input().value).toBe("");
});

it("selects, preserves and detaches a project note through real workspace clients", async () => {
  interceptor = path => path === "/api/notes/v1/items" ? json({ items: [{ noteId: "linked-note", externalNoteId: "external-note", sourceApp: "workbench",
    version: 2, projectId: "p1", operation: "upsert", visibility: "private", indexState: "indexed", createdAt: stamp, updatedAt: stamp,
    noteMarkdown: "作者的现有项目笔记", highlightText: "", color: "none", tags: [], target: { fileId: "private-pdf", parseVersion: "parse-v1", locationId: "private-location-3" } }], hasMore: false, nextCursor: null }) : undefined;
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("button", { name: "读取判断关系" }));
  const edit = async () => {
    await waitFor(() => expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
  };
  await edit(); fireEvent.click(screen.getByRole("button", { name: "读取项目笔记" }));
  await screen.findByRole("option", { name: "作者的现有项目笔记 · v2" });
  fireEvent.change(screen.getByLabelText("笔记关系"), { target: { value: JSON.stringify(["linked-note", 2]) } });
  fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
  await waitFor(() => expect(judgments.at(-1)?.noteId).toBe("linked-note"));
  await screen.findByText(researchArtifactsFixture.judgments[0].claim, { selector: ".wb-claim" });
  await edit(); fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
  await waitFor(() => expect(judgments).toHaveLength(3));
  expect(judgments.at(-1)?.noteId).toBe("linked-note");
  await screen.findByText(researchArtifactsFixture.judgments[0].claim, { selector: ".wb-claim" });
  await edit(); fireEvent.change(screen.getByLabelText("笔记关系"), { target: { value: "clear" } });
  fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
  await waitFor(() => expect(judgments.at(-1)?.noteId).toBeNull());
  const bodies = fetcher.mock.calls.filter(([path, init]) => String(path).includes("/judgments/") && init?.method === "PATCH").map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies[0]).toMatchObject({ noteId: "linked-note", expectedNoteVersion: 2 });
  expect(bodies[1]).not.toHaveProperty("noteId"); expect(bodies[1]).not.toHaveProperty("expectedNoteVersion");
  expect(bodies[2].noteId).toBeNull(); expect(bodies[2]).not.toHaveProperty("expectedNoteVersion");
  expect(fetcher.mock.calls.some(([path, init]) => String(path).includes("/notes/") && init?.method && init.method !== "GET")).toBe(false);
});
it("drops a delayed manifest after the user switches project", async () => {
  await mount(); let finish!: (response: Response) => void;
  interceptor = path => path.endsWith("/research-materials/preview") ? new Promise(resolve => { finish = resolve; }) : undefined;
  fireEvent.change(input(), { target: { value: "@定义问题 项目 A 的问题" } }); fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(finish).toBeTruthy()); fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await act(async () => { finish(previewResponse({ query: "项目 A 的问题", files: [selected.reference], evidenceIds: [] })); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull(); expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("clears the active project's artifacts and draft when the project is deleted", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.change(input(), { target: { value: "DELETED PROJECT DRAFT" } });
  vi.spyOn(api, "deleteStudy").mockResolvedValue({ studyId: "p1", deleteState: "complete", affectedReportIds: [], failedReportIds: [] });
  interceptor = path => path === "/api/agent/workspace" ? json({ projects: [projects[1]], sessions, nextCursor: null }) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "项目操作：项目 p1" })); fireEvent.click(screen.getByRole("menuitem", { name: "删除项目" }));
  fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await waitFor(() => expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe(""));
  expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]); expect(input().value).toBe("");
  expect(document.body.textContent).not.toContain("DELETED PROJECT DRAFT"); expect(streams.every(stream => stream.closed)).toBe(true);
});
function NatureRouteHarness({ store }: { store: ReturnType<typeof createComposerDraftStore> }) {
  const location = useLocation(), navigate = useNavigate();
  return <><button onClick={() => navigate("/topics/aclgraph")}>离开工作台</button>
    <button onClick={() => navigate(-1)}>返回工作台</button>
    {location.pathname === "/research" && <Harness overrides={{ composerDraftStore: store, initialSelection: selected }} />}</>;
}
async function mountNatureRoute(store = createComposerDraftStore()) {
  render(<StrictMode><MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><NatureRouteHarness store={store} /></MemoryRouter></StrictMode>);
  await screen.findByRole("button", { name: "会话 p1" });
  await waitFor(() => expect(input().disabled).toBe(false));
}

it("does not discard a newer session draft or pending turn when an older index arrives", async () => {
  let release!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { release = resolve; });
  interceptor = (path, init) => {
    if (path === "/api/agent/workspace") return delayed;
    if (path.endsWith("/turns") && init.method === "POST") return Promise.reject(new TypeError("lost response"));
    return undefined;
  };
  function Routes() {
    const navigate = useNavigate();
    return <><button onClick={() => navigate("/research?project=p1&session=s1")}>跳到一</button>
      <button onClick={() => navigate("/research?project=p2&session=s2")}>跳到二</button>
      <Harness overrides={{ composerDraftStore: store }} /></>;
  }
  const store = createComposerDraftStore();
  render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Routes /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "跳到二" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.change(input(), { target: { value: "新会话未决消息" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("heading", { name: "发送结果待确认" });
  const key = new Headers(posts("/turns")[0][1]?.headers).get("Idempotency-Key");
  fireEvent.click(screen.getByRole("button", { name: "跳到一" }));
  await act(async () => { release(json({ projects, sessions: [sessions[0]], nextCursor: null })); });
  fireEvent.click(screen.getByRole("button", { name: "跳到二" }));
  await screen.findByRole("heading", { name: "发送结果待确认" });
  expect(input().value).toBe("新会话未决消息");
  expect(input().disabled).toBe(true);
  fireEvent.click(await readyRecoveryButton("核实原请求"));
  await waitFor(() => expect(posts("/sessions/s2/turn-receipt")).toHaveLength(1));
  expect(posts("/turns")).toHaveLength(1);
  expect(new Headers(posts("/sessions/s2/turn-receipt")[0][1]?.headers).get("Idempotency-Key")).toBe(key);
  expect(posts("/sessions/s2/turn-receipt")[0][1]?.body).toBe(posts("/turns")[0][1]?.body);
});
async function leaveAndReturn(offRoute?: () => void) {
  fireEvent.click(screen.getByRole("button", { name: "离开工作台" }));
  expect(screen.queryByRole("textbox", { name: "消息" })).toBeNull();
  offRoute?.();
  fireEvent.click(screen.getByRole("button", { name: "返回工作台" }));
  await screen.findByRole("textbox", { name: "消息" });
}
it.each([422, 503])("retains the original Nature draft after definite rejection %s and route unmount", async status => {
  await mountNatureRoute(); await prepare(); const draft = input().value;
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST"
    ? json({ detail: { code: status === 503 ? "stage_executor_unavailable" : "invalid_request" } }, status) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  await leaveAndReturn();
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft); expect(screen.getByRole("button", { name: /移除技能.*精读论文/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "核实原科研运行" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(1);
});
it("restores an unknown Nature operation across repeated route unmounts and explicitly reuses the original payload", async () => {
  await mountNatureRoute(); await prepare();
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  const original = posts("/confirm-and-start")[0][1]?.body;
  await leaveAndReturn(); await screen.findByRole("button", { name: "核实原科研运行" });
  await leaveAndReturn(); await screen.findByRole("button", { name: "核实原科研运行" });
  expect(input().disabled).toBe(true); expect(posts("/confirm-and-start")).toHaveLength(1);
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST"
    ? json({ detail: { code: "stage_executor_unavailable" } }, 503) : undefined;
  fireEvent.click(await readyRecoveryButton("沿用原确认继续启动"));
  await screen.findByText("科研执行器尚未接入，暂时无法启动或恢复。");
  expect(input().disabled).toBe(true); expect(posts("/confirm-and-start")[1][1]?.body).toBe(original);
  interceptor = undefined;
  fireEvent.click(await readyRecoveryButton("沿用原确认继续启动"));
  await waitFor(() => expect(posts("/confirm-and-start")).toHaveLength(3));
  expect(posts("/confirm-and-start")[2][1]?.body).toBe(original);
  await waitFor(() => expect(input().value).toBe(""));
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts("/turns")).toHaveLength(0);
});
it.each(["same-mount", "route-return"] as const)("resolves a stale unknown Nature start without replaying it again: %s", async mode => {
  await mountNatureRoute(); await prepare(); const draft = input().value;
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  const original = posts("/confirm-and-start")[0][1]?.body;
  if (mode === "route-return") await leaveAndReturn();
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409) : undefined;
  fireEvent.click(await readyRecoveryButton(mode === "same-mount" ? "重试原确认" : "沿用原确认继续启动"));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? Promise.reject(new TypeError("lost resolution")) : undefined;
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await screen.findByText("连接中断，请重新读取持久状态。");
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined;
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft);
  expect(posts("/confirm-and-start")).toHaveLength(2);
  expect(posts("/resolve-start").map(([, init]) => init?.body)).toEqual([original, original]);
  await leaveAndReturn();
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft);
  // The route prefill must reach the rendered composer before Nature captures
  // its preview snapshot; textarea readiness alone precedes that update.
  await screen.findByRole("button", { name: "移除引用：paper.pdf" });
  interceptor = undefined;
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/research-materials/preview")).toHaveLength(2);
});

it("recovers an already started Nature run after a stale replay and never starts another", async () => {
  await mountNatureRoute(); await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  await leaveAndReturn();
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409)
    : path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined;
  fireEvent.click(await readyRecoveryButton("沿用原确认继续启动"));
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await waitFor(() => expect(input().value).toBe(""));
  expect(posts("/confirm-and-start")).toHaveLength(2);
  expect(posts("/resolve-start")).toHaveLength(1);
  await leaveAndReturn();
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe("");
  expect(screen.queryByRole("button", { name: /核实.*原科研运行/ })).toBeNull();
});

it.each(["cancel", "route-return"] as const)("unlocks the first explicitly rejected quota attempt and preserves the draft: %s", async mode => {
  await mountNatureRoute(); await prepare(); const draft = input().value;
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "quota_exceeded" } }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByText(/当前科研配额不足，本次未启动/);
  await waitFor(() => expect(input().disabled).toBe(false));
  const cancel = screen.getByRole("button", { name: "取消材料确认" }) as HTMLButtonElement;
  expect(cancel.disabled).toBe(false);
  if (mode === "cancel") {
    fireEvent.click(cancel);
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    expect(input().value).toBe(draft);
    fireEvent.change(input(), { target: { value: "修改后的科研草稿" } });
  }
  await leaveAndReturn();
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(mode === "cancel" ? "修改后的科研草稿" : draft);
  expect(screen.getByRole("button", { name: /移除技能.*精读论文/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /核实.*原科研运行/ })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(1);
  expect(posts("/resolve-start")).toHaveLength(0);
});

it.each(["same-mount", "route-return"] as const)("resolves quota rejection of an unknown start without another launch: %s", async mode => {
  await mountNatureRoute(); await prepare(); const draft = input().value;
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  const original = posts("/confirm-and-start")[0][1]?.body;
  if (mode === "route-return") await leaveAndReturn();
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "quota_exceeded" } }, 409) : undefined;
  fireEvent.click(await readyRecoveryButton(mode === "same-mount" ? "重试原确认" : "沿用原确认继续启动"));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined;
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft);
  expect(posts("/confirm-and-start").map(([, init]) => init?.body)).toEqual([original, original]);
  expect(posts("/resolve-start").map(([, init]) => init?.body)).toEqual([original]);
  await leaveAndReturn();
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft);
  expect(posts("/confirm-and-start")).toHaveLength(2);
});

it.each(["failed-get", "hanging-get", "immediate-navigation"] as const)("consumes a revoked receipt without another GET: %s", async mode => {
  const store = createComposerDraftStore();
  await mountNatureRoute(store); await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  const original = posts("/confirm-and-start")[0][1]?.body;
  await leaveAndReturn();
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [],
    nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "request_key_conflict" } }, 409)
    : path.endsWith("/resolve-start") ? json({ state: "started", run })
    : path.includes("/skill-runs/") ? mode === "hanging-get" ? new Promise<Response>(() => undefined)
      : Promise.reject(new TypeError("detail GET failed")) : undefined;
  fireEvent.click(await readyRecoveryButton("沿用原确认继续启动"));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  // Load old project content before the receipt. It must be erased even when
  // the subsequent detail transport is unavailable.
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await screen.findByText("来源或访问已撤销，已清除项目正文、运行态和草稿。");
  expect(store.read(store.epoch())).toBeUndefined();
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/skill-runs/"))).toHaveLength(0);
  expect(document.body.textContent).not.toContain("arxiv:2610.35868v2");
  expect(screen.queryByText(judgments[0].claim)).toBeNull();
  if (mode === "immediate-navigation") await leaveAndReturn();
  fireEvent.click(await screen.findByRole("button", { name: "会话 p1" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe("");
  expect(posts("/confirm-and-start").map(([, init]) => init?.body)).toEqual([original, original]);
  expect(posts("/resolve-start").map(([, init]) => init?.body)).toEqual([original]);
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/artifacts/"))).toHaveLength(0);
  expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]);
  await leaveAndReturn();
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe("");
  expect(screen.queryByRole("button", { name: /核实.*原科研运行/ })).toBeNull();
});

it("keeps the original identity locked when authoritative resolution rejects a genuine key conflict", async () => {
  await mountNatureRoute(); await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  const original = posts("/confirm-and-start")[0][1]?.body;
  interceptor = path => path.endsWith("/confirm-and-start") || path.endsWith("/resolve-start")
    ? json({ detail: { code: "request_key_conflict" } }, 409) : undefined;
  fireEvent.click(await readyRecoveryButton("重试原确认"));
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await screen.findByText(/运行版本或请求标识冲突/);
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  expect(posts("/confirm-and-start").map(([, init]) => init?.body)).toEqual([original, original]);
  expect(posts("/resolve-start").map(([, init]) => init?.body)).toEqual([original]);
});

it.each(["same-mount", "route-return"] as const)("checks an unknown receipt directly without dispatching another start: %s", async mode => {
  await mountNatureRoute(); await prepare(); const draft = input().value;
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  const original = posts("/confirm-and-start")[0][1]?.body;
  if (mode === "route-return") await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? Promise.reject(new TypeError("lost resolution")) : undefined;
  fireEvent.click(await readyRecoveryButton("核实原科研运行"));
  await screen.findByText("连接中断，请重新读取持久状态。");
  expect(screen.queryByRole("button", { name: "确认并开始分析" })).toBeNull();
  expect(screen.queryByRole("button", { name: "沿用原确认继续启动" })).toBeNull();
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined;
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft);
  expect(posts("/confirm-and-start")).toHaveLength(1);
  expect(posts("/resolve-start").map(([, init]) => init?.body)).toEqual([original, original]);
});

it("purges revoked content without forgetting a different unresolved request in the same project", async () => {
  const store = createComposerDraftStore();
  const snapshot = { text: "OTHER PRIVATE DRAFT", selectedSkill: null, references: [] };
  const payload = { skillKey: "paper_reading", workflowVersion: "v1", expectedDigest: readableManifestFixture.manifest!.digest,
    expectedRevision: 1, requestKey: "other-pending-start", confirmExplicit: true } as const;
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s2", composer: snapshot }],
    pendingTurns: new Map(), unresolved: new Map(), researchSources: {},
    pendingNature: new Map([["s2", { projectId: "p1", sessionId: "s2", manifestId: "m2", payload, snapshot }]]) });
  const otherSession = { ...sessions[1], studyId: "p1", title: "同项目第二对话" };
  const sameProject = (path: string) => path === "/api/agent/workspace"
    ? json({ projects, sessions: [sessions[0], otherSession], nextCursor: null })
    : path.endsWith("/sessions/s2") ? json({ ...otherSession, messages: [], turns: [] }) : undefined;
  interceptor = sameProject;
  await mountNatureRoute(store); await prepare();
  interceptor = path => sameProject(path) ?? (path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined);
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [],
    nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => sameProject(path) ?? (path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined);
  fireEvent.click(await readyRecoveryButton("核实原科研运行"));
  await screen.findByText("来源或访问已撤销，已清除项目正文、运行态和草稿。");
  await leaveAndReturn();
  fireEvent.click(await screen.findByRole("button", { name: "同项目第二对话" }));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  expect(input().value).toBe("");
  expect(document.body.textContent).not.toContain("OTHER PRIVATE DRAFT");
  interceptor = path => sameProject(path) ?? (path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined);
  fireEvent.click(await readyRecoveryButton("核实并处置原科研运行"));
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(posts("/confirm-and-start")).toHaveLength(1);
  expect(posts("/resolve-start")).toHaveLength(2);
  expect(JSON.parse(String(posts("/resolve-start")[1][1]?.body))).toEqual(payload);
  expect(String(posts("/resolve-start")[1][0])).toContain("/sessions/s2/material-manifests/m2/");
});

it.each([false, true])("keeps an unrelated project's ordinary turn key and lock through Nature revocation (stale list: %s)", async stale => {
  const store = createComposerDraftStore();
  await mountNatureRoute(store);
  fireEvent.click(screen.getByRole("button", { name: "会话 p2" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.change(input(), { target: { value: "B 项目的未确认消息" } });
  interceptor = path => path.endsWith("/sessions/s2/turns") ? Promise.reject(new TypeError("lost turn receipt")) : undefined;
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("button", { name: "核实原请求" });
  const original = posts("/turns")[0][1]!;
  const key = new Headers(original.headers).get("Idempotency-Key");
  expect(key).toBeTruthy();
  expect(input().disabled).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  if (stale) {
    // Another tab moved s2 to p2; this older list still assigns it to p1.
    let served = false;
    interceptor = path => {
      if (path === "/api/agent/workspace") {
        served = true;
        return json({ projects, sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), nextCursor: null });
      }
      return undefined;
    };
    await leaveAndReturn(() => {
      // A legacy unresolved record can lack projectId even though the
      // original turn and the parked draft both identify p2.
      const failure = store.read(store.epoch())!.unresolved.get("s2")!["turn:s2"];
      delete failure.projectId;
    });
    await waitFor(() => expect(served).toBe(true));
    interceptor = undefined;
  }
  await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost Nature receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  if (stale) interceptor = path => path === "/api/agent/workspace"
    ? json({ projects, sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), nextCursor: null }) : undefined;
  await leaveAndReturn();
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [],
    nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined;
  fireEvent.click(await readyRecoveryButton("核实原科研运行"));
  await screen.findByText("来源或访问已撤销，已清除项目正文、运行态和草稿。");
  expect(store.read(store.epoch())).toBeUndefined();
  await leaveAndReturn(() => {
    const saved = store.read(store.epoch())!;
    expect(saved.parkedDrafts.every(draft => draft.projectId !== "p1")).toBe(true);
    expect(saved.pendingNature.has("s1")).toBe(false);
    expect(saved.pendingTurns.get("s2")?.idempotencyKey).toBe(key);
    expect(saved.unresolved.get("s2")?.["turn:s2"]?.idempotencyKey).toBe(key);
  });

  fireEvent.click(await screen.findByRole("button", { name: "会话 p2" }));
  const retry = await screen.findByRole("button", { name: "核实原请求" });
  expect(input().value).toBe("B 项目的未确认消息");
  expect(input().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(posts("/turns")).toHaveLength(1);
  interceptor = path => path.endsWith("/sessions/s2/turn-receipt") ? Promise.reject(new TypeError("still offline")) : undefined;
  await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(retry);
  await waitFor(() => expect(posts("/sessions/s2/turn-receipt")).toHaveLength(1));
  expect(posts("/turns")).toHaveLength(1);
  const replay = posts("/sessions/s2/turn-receipt")[0][1]!;
  expect(new Headers(replay.headers).get("Idempotency-Key")).toBe(key);
  expect(replay.body).toBe(original.body);
});

it("retains an independent session's draft and original key when a stale list assigns it to the revoked project", async () => {
  const store = createComposerDraftStore();
  await mountNatureRoute(store);
  fireEvent.click(screen.getByRole("button", { name: "会话 p2" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.change(input(), { target: { value: "INDEPENDENT PRIVATE DRAFT" } });
  interceptor = path => path.endsWith("/sessions/s2/turns") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("button", { name: "核实原请求" });
  const key = new Headers(posts("/turns")[0][1]!.headers).get("Idempotency-Key");
  fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  // Model the other tab moving the session to independent before the old
  // project list response arrives. null is an explicit owner, not unknown.
  interceptor = path => path === "/api/agent/workspace"
    ? json({ projects, sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), nextCursor: null }) : undefined;
  await leaveAndReturn(() => {
    const saved = store.read(store.epoch())!;
    saved.pendingTurns.get("s2")!.projectId = null;
    saved.unresolved.get("s2")!["turn:s2"].projectId = null;
    saved.parkedDrafts.find(draft => draft.page === "session:s2")!.projectId = null;
  });
  await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost Nature receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重试原确认" });
  interceptor = path => path === "/api/agent/workspace"
    ? json({ projects, sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), nextCursor: null }) : undefined;
  await leaveAndReturn();
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [], nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined;
  fireEvent.click(await readyRecoveryButton("核实原科研运行"));
  await screen.findByText("来源或访问已撤销，已清除项目正文、运行态和草稿。");
  await leaveAndReturn(() => {
    const saved = store.read(store.epoch())!;
    expect(saved.pendingTurns.get("s2")?.projectId).toBeNull();
    expect(saved.pendingTurns.get("s2")?.idempotencyKey).toBe(key);
    expect(saved.unresolved.get("s2")?.["turn:s2"]?.idempotencyKey).toBe(key);
    expect(saved.parkedDrafts.find(draft => draft.page === "session:s2")?.composer.text).toBe("INDEPENDENT PRIVATE DRAFT");
  });
  expect(posts("/turns")).toHaveLength(1);
});

it.each([["nature", false], ["turn", false], ["nature", true], ["turn", true]] as const)("blocks a moved session with an unresolved %s request (missing list: %s)", async (kind, missing) => {
  const store = createComposerDraftStore(), snapshot = { text: "A 原始科研内容", selectedSkill: null, references: [] };
  const payload = { skillKey: "paper_reading" as const, workflowVersion: "v1" as const, expectedDigest: "digest", expectedRevision: 1, requestKey: "original-key", confirmExplicit: true as const };
  const failure = { key: "turn:s1", category: "status_unknown" as const, code: "network_error", message: "结果未确认", retryable: false, canResendDraft: false, operationKind: "turn" as const, sessionId: "s1", projectId: "p1", idempotencyKey: "turn-key" };
  const turn = { idempotencyKey: "turn-key", sessionId: "s1", projectId: "p1", input: { message: snapshot.text }, failure, baselineTurnIds: new Set<string>(), checkedTerminalTurnIds: new Set<string>(), requestFingerprint: "" };
  if (kind === "turn") delete (failure as { projectId?: string }).projectId;
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: snapshot }, { projectId: "p2", page: "session:s1", composer: { text: "B 私有草稿", selectedSkill: null, references: [] } }], pendingTurns: new Map(kind === "turn" ? [["s1", turn]] : []), unresolved: new Map(kind === "turn" ? [["s1", { "turn:s1": failure }]] : []), researchSources: {},
    pendingNature: new Map(kind === "nature" ? [["s1", { projectId: "p1", sessionId: "s1", manifestId: "m1", payload, snapshot }]] : []) });
  let owner = "p2";
  interceptor = (path, init) => {
    if (path === "/api/agent/workspace") return json({ projects, sessions: missing ? [sessions[1]] : sessions.map(item => item.sessionId === "s1" ? { ...item, studyId: "p1" } : item), nextCursor: null });
    if (path === "/api/agent/sessions/s1" && (init.method ?? "GET") === "GET") return json({ ...sessions[0], studyId: owner, messages: [], turns: [] });
    if (path === "/api/agent/sessions/s1/project" && init.method === "PATCH") { owner = "p1"; return json({ ...sessions[0], studyId: owner }); }
    return undefined;
  };
  render(<StrictMode><MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><NatureRouteHarness store={store} /></MemoryRouter></StrictMode>);
  await screen.findByText(/该会话在原项目仍有待核实的请求/);
  expect(input().disabled).toBe(true);
  expect(input().value).toBe("B 私有草稿");
  await leaveAndReturn(() => {
    const saved = store.read(store.epoch())!;
    expect(kind === "nature" ? saved.pendingNature.get("s1")?.payload.requestKey : saved.pendingTurns.get("s1")?.idempotencyKey)
      .toBe(kind === "nature" ? "original-key" : "turn-key");
    if (kind === "turn") expect(saved.unresolved.get("s1")?.["turn:s1"].projectId).toBe("p1");
  });
  await screen.findByText(/该会话在原项目仍有待核实的请求/);
  expect(input().value).toBe("B 私有草稿");
  expect(screen.queryByRole("button", { name: "核实原科研运行" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "移回原项目" }));
  fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p1" } });
  fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
  await screen.findByRole("button", { name: kind === "nature" ? "核实原科研运行" : "核实原请求" });
  expect(input().value).toBe("A 原始科研内容");
  expect(posts("/confirm-and-start")).toHaveLength(0);
  expect(posts("/resolve-start")).toHaveLength(0);
  expect(posts("/turns")).toHaveLength(0);
  await leaveAndReturn(() => {
    const saved = store.read(store.epoch())!;
    expect(saved.parkedDrafts.find(draft => draft.projectId === "p2" && draft.page === "session:s1")?.composer.text).toBe("B 私有草稿");
    expect(kind === "nature" ? saved.pendingNature.get("s1")?.payload.requestKey : saved.pendingTurns.get("s1")?.idempotencyKey)
      .toBe(kind === "nature" ? "original-key" : "turn-key");
    if (kind === "turn") expect(saved.unresolved.get("s1")?.["turn:s1"].projectId).toBe("p1");
  });
});

it("does not adopt a different project from an unrelated mismatched URL even with a pending operation", async () => {
  const store = createComposerDraftStore(), snapshot = { text: "A PRIVATE", selectedSkill: null, references: [] };
  const payload = { skillKey: "paper_reading", workflowVersion: "v1", expectedDigest: "digest", expectedRevision: 1, requestKey: "original-key", confirmExplicit: true } as const;
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: snapshot }], pendingTurns: new Map(), unresolved: new Map(), researchSources: {},
    pendingNature: new Map([["s1", { projectId: "p1", sessionId: "s1", manifestId: "m1", payload, snapshot }]]) });
  interceptor = path => path === "/api/agent/sessions/s1" ? json({ ...sessions[0], studyId: "p2", messages: [{ messageId: "private", sessionId: "s1", turnId: "x", role: "assistant", body: "B PRIVATE", sourceRefs: [], createdAt: stamp }], turns: [] }) : undefined;
  render(<StrictMode><MemoryRouter initialEntries={["/research?project=p3&session=s1"]}><NatureRouteHarness store={store} /></MemoryRouter></StrictMode>);
  await screen.findByRole("button", { name: "重新读取对话" });
  expect(input().disabled).toBe(true);
  expect(document.body.textContent).not.toContain("B PRIVATE");
  expect(document.body.textContent).not.toContain("A PRIVATE");
  expect(posts("/confirm-and-start")).toHaveLength(0);
  expect(posts("/turns")).toHaveLength(0);
});

it("allows moving a session after its Nature run has completed", async () => {
  await mountNatureRoute();
  await prepare();
  run = structuredClone(skillRunCompletedFixture);
  await confirm();
  expect(screen.queryByText(/该会话在原项目仍有待核实/)).toBeNull();
  let moved = false;
  interceptor = (path, init) => {
    if (path === "/api/agent/sessions/s1/project" && init.method === "PATCH") {
      moved = true;
      return json({ ...sessions[0], studyId: "p2" });
    }
    if (moved && path === "/api/agent/sessions/s1") return json({ ...sessions[0], studyId: "p2", messages: [], turns: [] });
    return undefined;
  };
  fireEvent.click(screen.getByRole("button", { name: "对话操作：会话 p1" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "移入项目：会话 p1" }));
  fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p2" } });
  fireEvent.click(screen.getByRole("button", { name: "确认移入" }));
  await waitFor(() => expect(moved).toBe(true));
  expect(screen.queryByText(/该会话在原项目仍有待核实/)).toBeNull();
});

it("transfers draft ownership once and rejects writes from a previous mount or login", () => {
  const store = createComposerDraftStore(), initial = store.epoch();
  const snapshot = { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: { text: "private", selectedSkill: null, references: [] } }],
    pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() };
  store.save(initial, snapshot);
  const claimed = store.claim();
  expect(claimed.snapshot).toBe(snapshot);
  expect(store.read(claimed.lease)).toBeUndefined();
  store.save(initial, snapshot);
  expect(store.read(claimed.lease)).toBeUndefined();
  store.save(claimed.lease, snapshot);
  const next = store.claim();
  expect(next.snapshot).toBe(snapshot);
  store.clear();
  store.save(next.lease, snapshot);
  expect(store.read(store.epoch())).toBeUndefined();
});

const untrustedScientificText = '<script>globalThis.injected = true</script><img src="https://assets.invalid/probe.png"> ![](https://assets.invalid/image.png) [原文](https://assets.invalid/paper)';
it.each(["artifact", "judgment", "report_excerpt"])("keeps untrusted %s content literal without injecting scripts, images or anchors", async surface => {
  if (surface === "judgment") judgments = judgments.map(card => ({ ...card, claim: untrustedScientificText, route: { ...card.route, sourceEvidence: untrustedScientificText } }));
  if (surface === "report_excerpt") evidence = evidence.map((item, index) => index ? item : ({ ...item, kind: "report_excerpt", locator: { ...item.locator, section: untrustedScientificText }, limitations: [untrustedScientificText] }));
  if (surface === "artifact") interceptor = path => path.includes("/artifacts/") ? json({ ...skillRunArtifactFixture, markdown: untrustedScientificText }) : undefined;
  await mount();
  if (surface === "artifact") {
    await prepare(); fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
    await screen.findByText((_, element) => element?.tagName === "P" && element.textContent === untrustedScientificText);
  } else {
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    if (surface === "judgment") {
      fireEvent.click(await screen.findByRole("button", { name: "读取判断关系" }));
      await waitFor(() => expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole("button", { name: "修订" }));
      expect(screen.getByRole("textbox", { name: "判断内容" }).textContent).toBe(untrustedScientificText);
    } else {
      const row = document.querySelector(".project-evidence li")!;
      fireEvent.click(row.querySelector("summary")!);
      expect(await within(row as HTMLElement).findByText(untrustedScientificText)).toBeTruthy();
    }
  }
  const panel = screen.getByRole("tabpanel", { name: surface === "artifact" ? "当前成果" : "项目资料" });
  expect(panel.textContent).toContain(untrustedScientificText); expect(panel.querySelectorAll("script,img")).toHaveLength(0);
  expect([...panel.querySelectorAll("a")].every(link => /^https:\/\/arxiv\.org\/pdf\//.test(link.href))).toBe(true);
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("assets.invalid"))).toBe(false);
});
it.each(["project-switch", "source.revoked"])("fences ignored AbortSignals on late evidence and artifacts after %s, including return to the original session", async boundary => {
  await mount(); await prepare(); await confirm(); fireEvent.change(input(), { target: { value: "A PRIVATE DRAFT" } });
  const late: { path: string; signal: AbortSignal; finish: (response: Response) => void }[] = [];
  // No abort listener: these transports deliberately resolve after their callers have been cleared.
  interceptor = (path, init) => path.includes("/artifacts/") || (path === "/api/agent/projects/p1/evidence" && (init.method ?? "GET") === "GET")
    ? new Promise(resolve => { late.push({ path, signal: init.signal!, finish: resolve }); }) : undefined;
  await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "partial" }, 6, 6))); });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(within(screen.getByRole("region", { name: "项目证据篮子" })).getAllByRole("button", { name: /^移除 / })[0]);
  await waitFor(() => expect(late).toHaveLength(2));
  if (boundary === "source.revoked") await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await waitFor(() => expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe("p2"));
  expect(input().value).toBe(""); expect(late.every(request => request.signal.aborted)).toBe(true);
  interceptor = undefined;
  // Resolve only after returning to the same project/session, to catch scope-ID reuse.
  fireEvent.click(screen.getByRole("button", { name: "会话 p1" })); await waitFor(() => expect(input().disabled).toBe(false));
  await act(async () => { for (const request of late) request.finish(request.path.includes("/artifacts/")
    ? json({ ...skillRunArtifactFixture, revision: 2, markdown: "LATE REVOKED ARTIFACT" })
    : json({ items: [{ ...researchArtifactsFixture.evidence[0], sourceKey: "arxiv:LATE_REVOKED_EVIDENCE" }], nextCursor: null })); });
  expect(document.body.textContent).not.toContain("LATE REVOKED ARTIFACT"); expect(document.body.textContent).not.toContain("LATE_REVOKED_EVIDENCE");
  if (boundary === "source.revoked") { expect(input().value).toBe(""); expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]); }
  else expect(input().value).toBe("A PRIVATE DRAFT"); // Ordinary navigation still preserves an authorized draft.
  expect(localStorage.length).toBe(0); expect(sessionStorage.length).toBe(0);
});

it("stops on no_readable_material with a no-charge explanation", async () => {
  await mount(); await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? json({ detail: { code: "no_readable_material" } }, 422) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  expect(await screen.findByText(/已停止启动且未扣费/)).toBeTruthy();
  expect(posts("/confirm-and-start")).toHaveLength(1);
});
it("retires a pending card on draft change without starting a run", async () => {
  await mount(); await prepare();
  expect(screen.getByText(/已存入项目的资料保留/)).toBeTruthy();
  fireEvent.change(input(), { target: { value: "换个问题" } });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("pins a different paragraph in the same PDF and revision", async () => {
  await mount(false, { initialSelection: { id: "segment", quote: "", reference: {
    id: "paragraph", kind: "local_file", fileId: "private-pdf", parseVersion: "parse-v1", locationId: "reader-l42", page: 6, label: "原文" } } });
  await prepare();
  expect(JSON.parse(String(posts("/research-materials/preview")[0][1]?.body)).files).toEqual([
    { fileId: "private-pdf", parseVersion: "parse-v1", locationId: "reader-l42", pages: [] }]);
});

it.each(["project", "revoked", "late-project", "late-revoked", "late-close", "inflight-project", "inflight-revoked"] as const)(
  "keeps uploads on close and stops private transfers on scope loss (%s)", async mode => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { WorkbenchLocalFilesApi } = await import("./workbench-local-files-api");
    const upload = vi.spyOn(WorkbenchLocalFilesApi.prototype, "upload").mockRejectedValue(new Error("offline"));
    const limits = { limits: { singleFileBytes: { pdf: 1000, md: 1000, txt: 1000, html: 1000 } }, remaining: { files: 8, bytes: 2000 } };
    interceptor = path => path.endsWith("/limits") ? json(limits) : undefined;
    await mount();
    await prepare();
    await confirm();
    const next = screen.getByRole("button", { name: "项目 p2" });
    fireEvent.click(screen.getByRole("button", { name: "上传文献" }));
    const picker = await screen.findByLabelText("选择本地文献文件");
    await waitFor(() => expect(picker).toHaveProperty("disabled", false));
    let finish: (() => void) | undefined, quotaSignal: AbortSignal | null | undefined;
    const late = mode.startsWith("late"), inflight = mode.startsWith("inflight");
    if (late) interceptor = (path, init) => path.endsWith("/limits") ? new Promise(resolve => {
      quotaSignal = init.signal;
      finish = () => resolve(json(limits));
    }) : undefined;
    if (inflight) upload.mockImplementationOnce(() => new Promise((_, reject) => {
      finish = () => reject(new Error("late failure"));
    }));
    const files = [new File(["test"], "A_PRIVATE.txt")];
    if (inflight) files.push(new File(["second"], "A_SECOND.txt"));
    fireEvent.change(picker, { target: { files } });
    if (late || inflight) await waitFor(() => expect(finish).toBeTypeOf("function"));
    else {
      await screen.findByText("重试上传");
      expect(screen.getByText("A_PRIVATE.txt")).toBeTruthy();
    }
    if (mode.endsWith("project")) fireEvent.click(next);
    else if (mode === "late-close") fireEvent.click(screen.getByRole("button", { name: "关闭上传文献" }));
    else await act(async () => streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked",
      { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "上传文献" })).toBeNull());
    if (mode.endsWith("project")) expect(document.querySelector(".wb-research-artifacts")?.getAttribute("data-project-id")).toBe("p2");
    if (finish) await act(async () => finish!());
    if (mode === "late-close") {
      expect(quotaSignal?.aborted).toBe(false);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(await screen.findByText("重试上传")).toBeTruthy();
      return;
    }
    if (late) expect(quotaSignal?.aborted).toBe(true);
    if (inflight) expect(upload.mock.calls[0][4]?.aborted).toBe(true);
    const retry = screen.queryByText("重试上传");
    if (retry) fireEvent.click(retry);
    expect(upload).toHaveBeenCalledTimes(late ? 0 : 1);
    expect(retry).toBeNull();
    expect(document.body.textContent).not.toContain("A_PRIVATE.txt");
    expect(document.body.textContent).not.toContain("A_SECOND.txt");
  },
);

it("keeps the same run and draft after subscription 403 and refreshes without another paid request", async () => {
  await mount();
  await prepare();
  interceptor = path => path.endsWith("/events") ? json({ detail: { code: "csrf_failed" } }, 403) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByText(/实时进度订阅失败/);
  expect(screen.queryByText(/来源或访问已撤销/)).toBeNull();
  fireEvent.change(input(), { target: { value: "保留这份未发送草稿" } });
  const reads = () => fetcher.mock.calls.filter(([url]) => String(url).endsWith("/skill-runs/run-A"));
  expect(reads()).toHaveLength(1);
  run = { ...run, revision: run.revision + 1, state: "completed", nextStage: null, errorCode: null };
  interceptor = undefined;
  fireEvent.click(screen.getByRole("button", { name: "溯源与详情" }));
  fireEvent.click(screen.getByRole("button", { name: "重新读取运行状态" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "继续下一阶段" })).toBeNull());
  expect(screen.getByText("阶段草稿", { selector: "strong" })).toBeTruthy();
  await waitFor(() => expect(streams).toHaveLength(1));
  expect(reads()).toHaveLength(2);
  expect(screen.queryByText(/实时进度订阅失败/)).toBeNull();
  expect(input().value).toBe("保留这份未发送草稿");
  expect(posts("/confirm-and-start")).toHaveLength(1);
  expect(posts("/skill-runs")).toHaveLength(0);
  expect(posts("/resume")).toHaveLength(0);
  await act(async () => streams[0].send(encodeSkillRunEvent(skillRunEventFixture("source.revoked",
    { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))));
  await waitFor(() => expect(input().value).toBe(""));
  expect(screen.queryByRole("button", { name: "重新读取运行状态" })).toBeNull();
  expect(document.querySelector(".wb-research-markdown")).toBeNull();
});

it.each([200, 404, 410, 503])("resolves an off-page pending turn by detail status %s without fetching every page", async status => {
  const store = createComposerDraftStore();
  const key = "original-idempotency-key", input = { message: "pending message" };
  const failure = { key: "turn:missing", category: "status_unknown" as const, code: "network_error", message: "结果未确认",
    retryable: false, canResendDraft: false, operationKind: "turn" as const, sessionId: "missing", projectId: "p1", idempotencyKey: key };
  const pending = { idempotencyKey: key, sessionId: "missing", projectId: "p1", input, failure,
    baselineTurnIds: new Set<string>(), checkedTerminalTurnIds: new Set<string>(), requestFingerprint: JSON.stringify(input) };
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:missing", composer: { text: "private draft", selectedSkill: null, references: [] } }],
    pendingTurns: new Map([["missing", pending]]), unresolved: new Map([["missing", { "turn:missing": failure }]]), researchSources: {}, pendingNature: new Map() });
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...sessions[0], sessionId: `list-${i}`, title: `list-${i}` }));
  let calls = 0;
  interceptor = path => {
    if (path === "/api/agent/sessions/missing") return status === 200
      ? json({ ...sessions[0], sessionId: "missing", messages: [], turns: [] })
      : json({ detail: { code: status === 503 ? "unavailable" : "not_found" } }, status);
    if (path !== "/api/agent/workspace") return undefined;
    calls++;
    return json({ projects, sessions: rows, nextCursor: "more" });
  };
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
  await screen.findByRole("button", { name: "list-0" });
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/sessions/missing"))).toBe(true));
  expect(calls).toBe(1);
  view.unmount();
  // A transient failure must neither expose nor destroy unresolved content.
  if (status === 503) {
    const visible = store.read(store.epoch())!;
    expect(visible.parkedDrafts.some(item => item.page === "session:missing")).toBe(false);
    expect(visible.pendingTurns.has("missing")).toBe(false);
  }
  const saved = store.claim().snapshot!;
  const deleted = status === 404 || status === 410;
  expect(!!saved.quarantinedSessions?.has("missing")).toBe(status === 503);
  expect(saved.parkedDrafts.some(item => item.page === "session:missing")).toBe(!deleted);
  expect(saved.pendingTurns.get("missing")?.idempotencyKey).toBe(deleted ? undefined : key);
  expect(saved.unresolved.get("missing")?.["turn:missing"]?.idempotencyKey).toBe(deleted ? undefined : key);
});

it.each(["present", "deleted", "gone", "insert", "timeout", "503"] as const)("checks the owner of project drafts absent from a partial directory (%s)", async scenario => {
  const store = createComposerDraftStore();
  const composer = { text: "B private draft", selectedSkill: null, references: [] };
  const failure = { key: "turn:s2", category: "status_unknown" as const, code: "network_error", message: "结果未确认", retryable: false,
    canResendDraft: false, operationKind: "turn" as const, sessionId: "s2", projectId: "p2", idempotencyKey: "ordinary-key" };
  const input = { message: "ordinary pending" };
  const operation = { idempotencyKey: "ordinary-key", sessionId: "s2", projectId: "p2", input, failure, baselineTurnIds: new Set<string>(),
    checkedTerminalTurnIds: new Set<string>(), requestFingerprint: JSON.stringify(input) };
  const payload = { skillKey: "paper_reading", workflowVersion: "v1", expectedDigest: readableManifestFixture.manifest!.digest,
    expectedRevision: 1, requestKey: "nature-key", confirmExplicit: true } as const;
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p2", page: "session:s2", composer }], pendingTurns: new Map([["s2", operation]]),
    unresolved: new Map([["s2", { "turn:s2": failure }]]), researchSources: { callB: { projectId: "p2", sessionId: "s2", snapshot: composer } },
    pendingNature: new Map([["s2", { projectId: "p2", sessionId: "s2", manifestId: "m2", payload, snapshot: composer }]]) });
  const first = [projects[0], ...Array.from({ length: 19 }, (_, i) => ({ ...projects[0], id: `extra-${i}`, name: `extra-${i}` }))];

  const study = vi.spyOn(api, "study").mockImplementation(async id => {
    expect(id).toBe("p2");
    if (scenario === "insert") return projects[1];
    if (scenario === "timeout") throw new Error("timeout");
    throw new WorkbenchError("missing", "not_found", scenario === "503" ? 503 : scenario === "gone" ? 410 : 404);
  });
  interceptor = path => path === "/api/agent/workspace"
    ? json({ projects: scenario === "present" ? [...first, projects[1]] : first, sessions, nextCursor: "more" })
    : undefined;
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
  await screen.findByRole("button", { name: "extra-0" });
  expect(study).toHaveBeenCalledTimes(scenario === "present" ? 0 : 1);
  view.unmount();
  const saved = store.read(store.epoch())!, deleted = scenario === "deleted" || scenario === "gone";
  expect(saved.parkedDrafts.some(draft => draft.projectId === "p2")).toBe(!deleted);
  expect(saved.pendingTurns.get("s2")?.idempotencyKey).toBe(deleted ? undefined : "ordinary-key");
  expect(saved.unresolved.get("s2")?.["turn:s2"]?.idempotencyKey).toBe(deleted ? undefined : "ordinary-key");
  expect(saved.pendingNature.get("s2")?.payload.requestKey).toBe(deleted ? undefined : "nature-key");
  expect(saved.researchSources.callB?.snapshot.text).toBe(deleted ? undefined : composer.text);
});

// Exercise the real provider timer/focus events, workspace wiring, hook and card.
function CheckedWorkspace({ withSelection = true }: { withSelection?: boolean }) {
  const state = useWorkbenchSession()!;
  return state.session ? <><button onClick={() => void state.logout(false)}>退出登录</button><Harness overrides={{ api: state.api, session: state.session,
    available: !sessionActionsBlocked(state),
    routineRevalidating: state.routineRevalidating, sessionValidation: state.sessionValidation,
    onClearMemory: state.onClearMemory, notifyAuthRejected: state.notifyAuthRejected, initialSelection: withSelection ? selected : undefined }} /></> : <p>未登录</p>;
}
async function checkedWorkspace(path = "/research?project=p1&session=s1", withSelection = true) {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  render(<MemoryRouter initialEntries={[path]}><WorkbenchSessionProvider><CheckedWorkspace withSelection={withSelection} /></WorkbenchSessionProvider></MemoryRouter>);
  await waitFor(() => expect(input().disabled).toBe(false));
}
const confirmPath = "/confirm-and-start";
function delayedConfirmation() {
  let respond!: (response: Response) => void;
  let revalidate!: (response: Response) => void;
  let accepted = false;
  let reads = 0;
  run = { ...run, skillKey: "paper_reading", workflowVersion: "research-v2", revision: 1, state: "queued",
    phase: null, heartbeatAt: null, completedStages: [], nextStage: "ingest_evidence", errorCode: null, artifacts: [], receipts: [] };
  interceptor = (path, init) => {
    if (path.endsWith(confirmPath)) {
      accepted = true;
      return new Promise(resolve => { respond = resolve; });
    }
    if (path === "/api/session") return new Promise(resolve => { revalidate = resolve; });
    if (path.endsWith("/research-turns") && accepted) {
      reads++;
      return json({ items: [{ ...run, runId: run.id, artifactRefs: [], createdAt: 1, summary: "已接收", nextAction: "cancel" }],
        cursor: null, writable: true });
    }
    return undefined;
  };
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  expect(posts(confirmPath)).toHaveLength(1);
  return { get reads() { return reads; }, signal: posts(confirmPath)[0][1]!.signal!,
    reply: (response = json(run, 202)) => act(async () => { respond(response); }),
    resume: (response = json(login)) => act(async () => { revalidate(response); }) };
}

it.each(["headers", "body"])("bounds the confirmation network deadline through stalled %s", async phase => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await checkedWorkspace(); await prepare();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const draft = input().value, op = delayedConfirmation();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  if (phase === "body") {
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      body = controller; body.enqueue(new TextEncoder().encode("{"));
    } });
    await op.reply(new Response(stream, { status: 202, headers: { "Content-Type": "application/json" } }));
    expect(stream.locked).toBe(true);
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); window.dispatchEvent(new Event("focus")); });
  await op.resume();
  await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
  expect(op.signal.aborted).toBe(false);
  expect(input().disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(op.signal.aborted).toBe(true);
  expect(input().disabled).toBe(true);
  expect(screen.getByRole("button", { name: /核实.*原科研运行/ })).toBeTruthy();
  expect(screen.getByText(/暂时无法核实结果/)).toBeTruthy();
  if (phase === "headers") await op.reply();
  else await act(async () => { body.enqueue(new TextEncoder().encode(JSON.stringify(run).slice(1))); body.close(); });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(input().value).toBe(draft);
  expect(op.reads).toBe(0);
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts(confirmPath)).toHaveLength(1);
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts("/turns")).toHaveLength(0);
});

it("stops the confirmation network deadline before waiting for authorization", async () => {
  interceptor = (path, init) => path.endsWith("/research-materials/preview")
    ? previewResponse(JSON.parse(String(init.body)), "m1", "research-v2") : undefined;
  const hook = materialHook(); await hook.prepare();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const op = delayedConfirmation();
  await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
  hook.rerender({ ...hook.initial, available: false, routineRevalidating: true });
  await op.reply();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(hook.initial.onSettled).not.toHaveBeenCalled();
  hook.rerender(hook.initial);
  await act(async () => {});
  expect(hook.initial.onSettled).toHaveBeenCalledTimes(1);
  expect(op.reads).toBe(1);
  expect(posts(confirmPath)).toHaveLength(1);
});

async function failConfirmation() {
  interceptor = path => path.endsWith(confirmPath) ? Promise.reject(new TypeError("offline")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  const button = await readyRecoveryButton("重试原确认");
  interceptor = undefined;
  return button;
}

it.each(["credentials", "question", "unchanged"])("binds the redacted retry to the original %s", async change => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await checkedWorkspace(); await prepare();
  const button = await failConfirmation();
  expect(document.body.textContent).not.toContain("paper.pdf");
  const first = posts(confirmPath)[0][1]!.body;
  let resume!: (response: Response) => void;
  interceptor = path => path === "/api/session" ? new Promise(resolve => { resume = resolve; }) : undefined;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(posts(confirmPath)).toHaveLength(1);
  await act(async () => { resume(json(change === "credentials" ? { ...login, csrf_token: "rotated-test-value" } : login)); });
  if (change === "question") fireEvent.change(input(), { target: { value: "请改为分析另一个实验" } });
  fireEvent.click(button);
  if (change === "unchanged") {
    await waitFor(() => expect(posts(confirmPath)).toHaveLength(2));
    expect(posts(confirmPath)[1][1]!.body).toBe(first);
  } else {
    expect(posts(confirmPath)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "重试原确认" })).toBeNull();
    expect(screen.getByText(/先查看研究任务记录/)).toBeTruthy();
  }
  expect(posts("/research-materials/preview")).toHaveLength(1);
});

it("releases a timed-out confirmation even during a pending authorization check", async () => {
  interceptor = (path, init) => path.endsWith("/research-materials/preview")
    ? previewResponse(JSON.parse(String(init.body)), "m1", "research-v2") : undefined;
  const hook = materialHook(); await hook.prepare();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const op = delayedConfirmation();
  hook.rerender({ ...hook.initial, available: false, routineRevalidating: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(hook.nature.preparing).toBe(false);
  expect(hook.nature.notice).toMatch(/先查看研究任务记录/);
  hook.rerender(hook.initial);
  await op.reply();
  await hook.prepare();
  expect(hook.initial.onSettled).not.toHaveBeenCalled();
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts(confirmPath)).toHaveLength(1);
});

it("drops a pending confirmation and its deadline on unmount", async () => {
  interceptor = (path, init) => path.endsWith("/research-materials/preview")
    ? previewResponse(JSON.parse(String(init.body)), "m1", "research-v2") : undefined;
  const hook = materialHook(); await hook.prepare();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const op = delayedConfirmation();
  cleanup();
  await op.reply();
  expect(op.signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  expect(hook.initial.onSettled).not.toHaveBeenCalled();
  expect(op.reads).toBe(0);
});

it("does not offer a third write when the explicit retry also has no response", async () => {
  const hook = materialHook(); await hook.prepare();
  const button = await failConfirmation();
  interceptor = path => path.endsWith(confirmPath) ? Promise.reject(new TypeError("offline")) : undefined;
  await act(async () => { fireEvent.click(button); });
  expect(hook.nature.notice).toMatch(/先查看研究任务记录/);
  expect(screen.queryByRole("button", { name: "重试原确认" })).toBeNull();
  await hook.prepare();
  expect(posts(confirmPath)).toHaveLength(2);
  expect(posts(confirmPath)[1][1]!.body).toBe(posts(confirmPath)[0][1]!.body);
  expect(posts("/research-materials/preview")).toHaveLength(1);
});

it.each(["before", "during", "after"])("consumes one confirmation receipt %s session validation", async timing => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await checkedWorkspace();
  interceptor = (path, init) => path.endsWith("/research-materials/preview")
    ? previewResponse(JSON.parse(String(init.body)), "m1", "research-v2") : undefined;
  await prepare();
  const draft = input().value;
  const op = delayedConfirmation();
  if (timing === "stable" || timing === "before") await op.reply();
  if (timing !== "stable") {
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    if (timing !== "before") {
      expect(op.signal.aborted).toBe(false);
      if (timing === "during") await op.reply();
      const button = within(screen.getByRole("region", { name: "材料确认清单" })).getByRole("button", { name: /确认中|正在确认|确认并开始/ });
      fireEvent.click(button); fireEvent.click(screen.getByRole("button", { name: "发送" }));
      expect(input().value).toBe(draft); expect(op.reads).toBe(0);
    }
    await op.resume();
    if (timing === "after") {
      expect(input().disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      expect(op.signal.aborted).toBe(false);
      await op.reply();
    }
  }
  await waitFor(() => expect(input().value).toBe(""));
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(await screen.findByText("排队中", { selector: "strong" })).toBeTruthy();
  expect(op.reads).toBe(1);
  expect(posts(confirmPath)).toHaveLength(1);
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts("/turns")).toHaveLength(0);
});

it("recovers only the interrupted post-confirmation history GET after a routine check", async () => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await checkedWorkspace();
  interceptor = (path, init) => path.endsWith("/research-materials/preview")
    ? previewResponse(JSON.parse(String(init.body)), "m1", "research-v2") : undefined;
  await prepare();
  const op = delayedConfirmation(), routes = interceptor;
  let release!: (response: Response) => void, reads = 0;
  interceptor = (path, init) => {
    if (path.endsWith("/research-turns") && ++reads === 1) return new Promise(resolve => { release = resolve; });
    return routes?.(path, init);
  };
  await op.reply();
  expect(reads).toBe(1);
  expect(input().value).toBe("");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(reads).toBe(1);
  await op.resume();
  expect(reads).toBe(2);
  await act(async () => { release(json({ items: [], cursor: null, writable: false })); });
  expect(await screen.findByText("排队中", { selector: "strong" })).toBeTruthy();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await op.resume();
  expect(reads).toBe(2);
  expect(posts(confirmPath)).toHaveLength(1);
  expect(posts("/research-materials/preview")).toHaveLength(1);
});

it.each([401, 403, 503])("does not publish a buffered confirmation after session check %s", async status => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await checkedWorkspace(); await prepare();
  const op = delayedConfirmation();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await op.reply();
  expect(op.reads).toBe(0);
  await op.resume(json({ detail: { code: status === 401 ? "unauthenticated" : "forbidden" } }, status));
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(screen.queryByText("排队中")).toBeNull();
  if (status === 503) expect(screen.getByText(/暂时无法核实结果/)).toBeTruthy();
  else expect(screen.getByText("未登录")).toBeTruthy();
  expect(op.reads).toBe(0);
  expect(posts(confirmPath)).toHaveLength(1);
});

it.each(["project", "session", "role", "permission", "login", "credentials", "material", "expired", "logout", "source"])(
  "drops an in-flight confirmation on %s even after returning to the same view", async boundary => {
    const hook = materialHook(); await hook.prepare();
    const op = delayedConfirmation();
    const paused = { ...hook.initial, available: false, routineRevalidating: true };
    hook.rerender(paused);
    expect(op.signal.aborted).toBe(false);
    const changed = { ...paused, draft: structuredClone(paused.draft) };
    if (boundary === "project") changed.projectId = "p2";
    if (boundary === "session") changed.sessionId = "s2";
    if (boundary === "role") changed.canWrite = false;
    if (boundary === "permission") changed.authzEpoch = "owner-A:2";
    if (boundary === "login") changed.loginGeneration++;
    if (boundary === "credentials") changed.auth = { getCsrfToken: () => "changed" };
    if (boundary === "material") changed.draft.references[0].parseVersion = "parse-v2";
    if (boundary === "expired") changed.sessionExpiresAt = "2000-01-01T00:00:00Z";
    if (boundary === "logout") changed.routineRevalidating = false;
    hook.rerender(changed);
    if (boundary === "source") act(() => { hook.nature.panelProps.onInvalidated?.({ reason: "source_revoked" }); });
    expect(op.signal.aborted).toBe(true);
    interceptor = undefined;
    hook.rerender(hook.initial);
    await op.reply();
    expect(hook.initial.onSettled).not.toHaveBeenCalled();
    expect(hook.nature.researchTurns).toHaveLength(0);
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    expect(posts(confirmPath)).toHaveLength(1);
    expect(posts("/research-materials/preview")).toHaveLength(1);
  },
);

it("keeps a buffered confirmation locked across a failed validation and a later recovery", async () => {
  const hook = materialHook(); await hook.prepare();
  const op = delayedConfirmation();
  hook.rerender({ ...hook.initial, available: false, routineRevalidating: true });
  await op.reply();
  await hook.prepare();
  expect(hook.initial.onSettled).not.toHaveBeenCalled();
  hook.rerender({ ...hook.initial, available: false });
  interceptor = undefined;
  hook.rerender(hook.initial);
  await act(async () => {});
  await hook.prepare();
  expect(hook.nature.notice).toMatch(/不要重复提交/);
  expect(hook.initial.onSettled).not.toHaveBeenCalled();
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts(confirmPath)).toHaveLength(1);
  expect(posts("/research-materials/preview")).toHaveLength(1);
});

it("quarantines an unreadable 202 instead of offering another ordinary confirmation", async () => {
  const hook = materialHook(); await hook.prepare();
  const op = delayedConfirmation();
  hook.rerender({ ...hook.initial, available: false, routineRevalidating: true });
  await op.reply(json({ id: "truncated" }, 202));
  hook.rerender(hook.initial);
  await waitFor(() => expect(hook.nature.notice).toMatch(/不要重复提交/));
  await hook.prepare();
  expect(hook.initial.onSettled).not.toHaveBeenCalled();
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts(confirmPath)).toHaveLength(1);
  expect(posts("/research-materials/preview")).toHaveLength(1);
});

it("preserves the exact card and citations and enabled controls across timer and focus checks without starting work", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  directCitationHistory(3); await checkedWorkspace();
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  await waitFor(() => expect(document.querySelectorAll("button.wb-citation")).toHaveLength(3));
  await prepare();
  const card = screen.getByRole("region", { name: "材料确认清单" });
  const citation = document.querySelector("button.wb-citation");
  const history = interceptor;
  let finish!: (value: Response) => void;
  interceptor = (path, init) => path === "/api/session" ? new Promise(resolve => { finish = resolve; }) : history?.(path, init);
  const evidenceReads = collectionReads().length;
  for (const trigger of ["timer", "timer", "focus"]) {
    await act(async () => {
      if (trigger === "focus") window.dispatchEvent(new Event("focus"));
      else await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByRole("region", { name: "材料确认清单" })).toBe(card);
    expect(document.querySelector("button.wb-citation")).toBe(citation);
    expect((screen.getByRole("button", { name: "确认并开始分析" }) as HTMLButtonElement).disabled).toBe(false);
    expect(posts("/confirm-and-start")).toHaveLength(0);
    expect(posts("/research-materials/preview")).toHaveLength(1);
    expect(collectionReads()).toHaveLength(evidenceReads);
    await act(async () => { finish(json(login)); });
    expect(screen.getByRole("region", { name: "材料确认清单" })).toBe(card);
    expect(document.querySelector("button.wb-citation")).toBe(citation);
    expect(posts("/confirm-and-start")).toHaveLength(0);
  }
  vi.useRealTimers();
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await waitFor(() => expect(posts("/confirm-and-start")).toHaveLength(1));
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts("/confirm-and-start")).toHaveLength(1);
});

it("pauses all hook entry points and rejects a preview arriving after validation has resumed", async () => {
  const hook = materialHook();
  let finish!: (value: Response) => void;
  interceptor = path => path.endsWith("/research-materials/preview") ? new Promise(resolve => { finish = resolve; }) : undefined;
  let preparing!: Promise<void>;
  act(() => { preparing = hook.nature.prepare("paper_reading", hook.initial.draft.text, hook.initial.draft.references); });
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  hook.rerender({ ...hook.initial, available: false, routineRevalidating: true });
  const count = fetcher.mock.calls.length;
  await hook.prepare();
  await act(async () => { hook.nature.panelProps.onTabChange?.("项目资料"); await hook.nature.panelProps.onMatrix?.(); });
  await expect(hook.nature.panelProps.skillRunsApi!.getSkillRun("offline-run", { projectId: "p1" })).rejects.toMatchObject({ name: "AbortError" });
  expect(fetcher.mock.calls).toHaveLength(count);
  hook.rerender(hook.initial);
  await act(async () => { finish(previewResponse({ files: [selected.reference], evidenceIds: [], query: hook.initial.draft.text })); await preparing; });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("expires a retained display lease while a routine check is still unresolved", async () => {
  vi.useFakeTimers();
  const hook = materialHook();
  const expiring = { ...hook.initial, sessionExpiresAt: new Date(Date.now() + 1000).toISOString() };
  hook.rerender(expiring); await hook.prepare();
  hook.rerender({ ...expiring, available: false, routineRevalidating: true });
  expect(screen.getByRole("region", { name: "材料确认清单" })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  hook.rerender(hook.initial);
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
});
it.each([401, 403, 503, "timeout", "role", "logout"] as const)(
  "clears the real provider confirmation on %s and ignores delayed success", async result => {
    await checkedWorkspace(); await prepare();
    let finish!: (value: Response) => void;
    interceptor = path => path === "/api/session" ? new Promise(resolve => { finish = resolve; }) : undefined;
    vi.useFakeTimers();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(screen.getByRole("region", { name: "材料确认清单" })).toBeTruthy();
    if (result === "timeout") {
      await act(async () => { await vi.advanceTimersByTimeAsync(15_001); });
    } else if (result === "logout") {
      // The real logout path clears private memory before revocation settles.
      fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
    } else {
      await act(async () => { finish(result === "role" ? json({ ...login, member: { ...login.member, role: "viewer" } })
        : json({ detail: { code: result === 401 ? "session_revoked" : result === 403 ? "member_disabled" : "unavailable" } }, result)); });
    }
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    expect(posts("/confirm-and-start")).toHaveLength(0);
    await act(async () => { finish(json(login)); });
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    expect(posts("/confirm-and-start")).toHaveLength(0);
  },
);
it("does not obtain private skill materials on an initially anonymous session", async () => {
  interceptor = path => path === "/api/session" ? json({ detail: { code: "unauthenticated" } }, 401) : undefined;
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  render(<MemoryRouter><WorkbenchSessionProvider><CheckedWorkspace /></WorkbenchSessionProvider></MemoryRouter>);
  await screen.findByText("未登录");
  await act(async () => {});
  expect(collectionReads()).toHaveLength(0);
  expect(posts("/research-materials/preview")).toHaveLength(0);
});

it("clears the retained card and citation map immediately on a source-revoked stream during validation", async () => {
  directCitationHistory(3); run = { ...run, state: "running" }; await checkedWorkspace();
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  await waitFor(() => expect(document.querySelectorAll("button.wb-citation")).toHaveLength(3));
  await prepare();
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
  const history = interceptor;
  let finish!: (value: Response) => void;
  interceptor = (path, init) => path === "/api/session" ? new Promise(resolve => { finish = resolve; }) : history?.(path, init);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(screen.getByRole("region", { name: "材料确认清单" })).toBeTruthy();
  await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(document.querySelectorAll("button.wb-citation")).toHaveLength(0);
  await act(async () => { finish(json(login)); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(document.querySelectorAll("button.wb-citation")).toHaveLength(0);
  expect(posts("/confirm-and-start")).toHaveLength(0);
});

it.each(["pdf", "evidence", "readable-evidence"] as const)("continues the first %s preview in the session created by that same authorized request", async kind => {
  let finish!: (value: Response) => void, previewSignal: AbortSignal | null | undefined;
  interceptor = (path, init) => {
    if (path === "/api/agent/sessions" && init.method === "POST") return json(sessions[0], 201);
    if (path.endsWith("/research-materials/preview")) return new Promise(resolve => { finish = resolve; previewSignal = init.signal; });
  };
  await checkedWorkspace("/research?project=p1", kind === "pdf");
  if (kind !== "pdf") {
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const pin = await screen.findByRole("checkbox", { name: kind === "evidence" ? /arxiv:/ : /本地文件.*第 3 页/ });
    fireEvent.click(pin);
    await waitFor(() => expect(screen.getByTestId("nature-location").textContent).toContain("session=s1"));
    await readyRecoveryButton("选择技能与引用");
    fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));
  }
  fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
  fireEvent.click(screen.getByRole("option", { name: "@精读论文" }));
  fireEvent.change(input(), { target: { value: "分析这篇论文的机制与实验" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  await waitFor(() => expect(screen.getByTestId("nature-location").textContent).toContain("session=s1"));
  expect(previewSignal?.aborted).toBe(false);
  const payload = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  if (kind !== "pdf") {
    expect(payload.evidenceIds).toEqual([kind === "evidence" ? "paper" : "private-pdf"]);
    expect(payload.files).toEqual([]);
  } else expect(payload.files).toHaveLength(1);
  await act(async () => { finish(previewResponse(payload)); });
  expect(screen.getByRole("region", { name: "材料确认清单" })).toBeTruthy();
  expect(posts("/api/agent/sessions")).toHaveLength(1);
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts("/confirm-and-start")).toHaveLength(0);
  if (kind === "evidence") {
    // arXiv metadata is only a source clue; keeping the preview must not make it readable.
    expect((screen.getByRole("button", { name: "确认并开始分析" }) as HTMLButtonElement).disabled).toBe(true);
  } else {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" })); });
    expect(posts("/confirm-and-start")).toHaveLength(1);
  }
});
it("retries only an interrupted first history read after authorization resumes and ignores the stale response", async () => {
  directCitationHistory(3); const history = interceptor;
  let finishHistory!: (value: Response) => void, finishCheck!: (value: Response) => void, reads = 0;
  interceptor = (path, init) => {
    if (path.endsWith("/research-turns")) {
      reads++;
      if (reads === 1) return new Promise(resolve => { finishHistory = resolve; });
    }
    if (path === "/api/session" && reads > 0) return new Promise(resolve => { finishCheck = resolve; });
    return history?.(path, init);
  };
  await checkedWorkspace();
  await waitFor(() => expect(reads).toBe(1));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(finishCheck).toBeTypeOf("function"));
  expect(reads).toBe(1);
  await act(async () => { finishCheck(json(login)); });
  await waitFor(() => expect(reads).toBe(2));
  await screen.findByRole("button", { name: "查看成果" });
  await act(async () => { finishHistory(json({ items: [{ ...run, runId: "stale-run", summary: "过期旧成果", createdAt: 1, artifactRefs: [] }], cursor: null, writable: true })); });
  expect(screen.queryByText("过期旧成果")).toBeNull();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { finishCheck(json(login)); });
  expect(reads).toBe(2);
  expect(posts("/research-materials/preview")).toHaveLength(0);
  expect(posts("/confirm-and-start")).toHaveLength(0);
});

it.each(["project", "session", "permission", "credentials", "login", "material", "unavailable", "source"] as const)(
  "rejects an owned-session creation handoff after a real %s change", async boundary => {
    const base = materialHook();
    type HookOptions = Parameters<typeof useWorkbenchNatureSkills>[0];
    let created!: (id: string) => void, resolve!: (id: string) => void, reject!: (error: unknown) => void;
    const options: HookOptions = { ...base.initial, sessionId: null,
      ensureSession: async (_signal, notify) => { created = notify!; return new Promise((yes, no) => { resolve = yes; reject = no; }); } };
    const hook = base;
    hook.rerender(options);
    let preparing!: Promise<void>;
    act(() => { preparing = hook.nature.prepare("paper_reading", options.draft.text, options.draft.references); });
    await waitFor(() => expect(created).toBeTypeOf("function"));
    const changed: HookOptions = { ...options, draft: structuredClone(options.draft) };
    if (boundary === "project") changed.projectId = "p2";
    if (boundary === "session") changed.sessionId = "s2";
    if (boundary === "permission") changed.authzEpoch = "owner-A:2";
    if (boundary === "credentials") changed.auth = { getCsrfToken: () => "other-login" };
    if (boundary === "login") changed.loginGeneration = 2;
    if (boundary === "material") changed.draft.references[0].parseVersion = "parse-v2";
    if (boundary === "unavailable") { changed.available = false; changed.routineRevalidating = true; }
    hook.rerender(changed);
    if (boundary === "source") act(() => { hook.nature.panelProps.onInvalidated?.({ reason: "source_revoked" }); });
    await act(async () => {
      try { created("new-session"); resolve("new-session"); } catch (error) { reject(error); }
      await preparing;
    });
    expect(posts("/research-materials/preview")).toHaveLength(0);
    expect(posts("/confirm-and-start")).toHaveLength(0);
    hook.rerender({ ...options, sessionId: "new-session" });
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  },
);
it("does not treat an arbitrary null-to-session navigation as request-owned creation", async () => {
  const base = materialHook();
  type HookOptions = Parameters<typeof useWorkbenchNatureSkills>[0];
  const hook = base;
  const options: HookOptions = { ...base.initial, sessionId: null, ensureSession: async () => "s1" };
  hook.rerender(options);
  let finish!: (value: Response) => void, preparing!: Promise<void>, signal: AbortSignal | null | undefined;
  interceptor = (path, init) => path.endsWith("/research-materials/preview") ? new Promise(resolve => { finish = resolve; signal = init.signal; }) : undefined;
  act(() => { preparing = hook.nature.prepare("paper_reading", options.draft.text, options.draft.references); });
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  hook.rerender({ ...options, sessionId: "s1" });
  expect(signal?.aborted).toBe(true);
  await act(async () => { finish(previewResponse({ files: [selected.reference], evidenceIds: [], query: options.draft.text })); await preparing; });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(0);
});

it.each(["ready", "edit", "clear", "project", "session", "revoked", "disabled", "viewer", "logout", "account", "error", "conflict", "wrong project"] as const)(
  "waits for the loading commit after a verified material receipt: %s", async outcome => {
    // The receipt ref can be visible to a route render before setLoading(false) commits.
    // Keep the real GET/PATCH/GET and isReady check, and control only that last render.
    const real = materialHooks.useConversationMaterials;
    let edit!: (text: string) => void;
    let release: (() => void) | undefined;
    vi.spyOn(materialHooks, "useConversationMaterials").mockImplementation(function useHeldLoading(options) {
      const materials = real(options);
      const [held, setHeld] = useState(true);
      if (held && options.state.activeSessionId === "s1" && materials.ready && !materials.loading) {
        edit = text => options.dispatch({ type: "COMPOSER", patch: { text } });
        release = () => setHeld(false);
        return { ...materials, loading: true };
      }
      return materials;
    });
    let denied = false, refresh = false, switched = false;
    interceptor = (path, init) => {
      if (path === "/api/session" && switched) return json({ ...login, member: { ...login.member, user_id: "owner-B" } });
      if (path === "/api/session" && denied) {
        if (outcome === "viewer") return json({ ...login, member: { ...login.member, role: "viewer" } });
        if (outcome === "disabled") return json({ detail: { code: "member_disabled" } }, 403);
        return json({ detail: { code: "session_revoked" } }, 401);
      }
      if (path === "/api/agent/sessions" && init.method === "POST") return json(sessions[0], 201);
      if (refresh && path.endsWith("/s1/materials")) return outcome === "error"
        ? json({ detail: { code: "unavailable" } }, 500)
        : json({ studyId: outcome === "wrong project" ? "p2" : "p1", references: [], pending: false });
      if (path.endsWith("/research-materials/preview")) return previewResponse(JSON.parse(String(init.body)));
    };
    await checkedWorkspace("/research?project=p1");
    await readyRecoveryButton("移除引用：paper.pdf");
    fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
    fireEvent.click(screen.getByRole("option", { name: "@精读论文" }));
    fireEvent.change(input(), { target: { value: "分析这篇论文的机制与实验" } });
    fireEvent.click(await readyRecoveryButton("发送"));
    await waitFor(() => expect(release).toBeTypeOf("function"));
    expect(posts("/research-materials/preview")).toHaveLength(0);
    if (outcome === "edit" || outcome === "clear") {
      act(() => edit(outcome === "edit" ? "另一个问题" : ""));
      act(() => edit("分析这篇论文的机制与实验"));
    } else if (outcome === "project" || outcome === "session" || outcome === "logout") {
      fireEvent.click(screen.getByRole("button", { name: outcome === "project" ? "项目 p2" : outcome === "session" ? "会话 p2" : "退出登录" }));
    } else if (outcome !== "ready") {
      denied = outcome === "revoked" || outcome === "disabled" || outcome === "viewer";
      switched = outcome === "account";
      refresh = !denied && !switched;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      if (refresh) {
        await screen.findByText(outcome === "error" ? /无法恢复已选资料/ : outcome === "wrong project" ? /会话归属尚未确认/ : /检测到会话资料/);
        refresh = false;
      }
    }
    await act(async () => { release!(); });
    if (outcome === "ready") {
      await waitFor(() => expect(posts("/research-materials/preview")).toHaveLength(1));
      await screen.findByRole("region", { name: "材料确认清单" });
    }
    if (outcome === "error" || outcome === "conflict" || outcome === "wrong project") {
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await readyRecoveryButton("发送");
    }
    expect(posts("/api/agent/sessions")).toHaveLength(1);
    expect(posts("/research-materials/preview")).toHaveLength(outcome === "ready" ? 1 : 0);
    expect(posts("/confirm-and-start")).toHaveLength(0);
  },
);

const previewBoundaries = ["project", "session", "auth"] as const;
it.each(previewBoundaries)("discards a created-session preview arriving after a real workspace %s boundary",
  boundary => checkCreatedSessionPreview(boundary, "immediate"));
it.each(previewBoundaries)("discards a created-session preview after crossing the %s boundary when the route precedes the material reread",
  boundary => checkCreatedSessionPreview(boundary, "route-first"));

async function checkCreatedSessionPreview(boundary: typeof previewBoundaries[number], order: "immediate" | "route-first") {
  let releaseReread: (() => void) | undefined;
  let finish!: (value: Response) => void, previewSignal: AbortSignal | null | undefined, deny = false;
  interceptor = (path, init) => {
    if (path === "/api/session" && deny) return json({ detail: { code: "session_revoked" } }, 401);
    if (path === "/api/agent/sessions" && init.method === "POST") return json(sessions[0], 201);
    // Let the normal fixture persist the PATCH. Hold only its first verification GET.
    if (order === "route-first" && path === "/api/agent/sessions/s1/materials" && (init.method ?? "GET") === "GET"
      && savedMaterials.s1?.length && !releaseReread) {
      const response = json({ studyId: "p1", references: savedMaterials.s1, pending: false });
      return new Promise<Response>(resolve => { releaseReread = () => resolve(response); });
    }
    if (path.endsWith("/research-materials/preview")) return new Promise(resolve => { finish = resolve; previewSignal = init.signal; });
  };
  await checkedWorkspace("/research?project=p1");
  // The editor can be enabled before the initial PDF reaches the draft.
  await readyRecoveryButton("移除引用：paper.pdf");
  fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" }));
  fireEvent.click(screen.getByRole("option", { name: "@精读论文" }));
  fireEvent.change(input(), { target: { value: "分析这篇论文的机制与实验" } });
  fireEvent.click(await readyRecoveryButton("发送"));
  if (order === "route-first") {
    await waitFor(() => {
      expect(screen.getByTestId("nature-location").textContent).toContain("session=s1");
      expect(releaseReread).toBeTypeOf("function");
    });
    expect(posts("/research-materials/preview")).toHaveLength(0);
    await act(async () => { releaseReread!(); });
  }
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(previewSignal?.aborted).toBe(false);
  if (boundary === "auth") {
    deny = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
  } else fireEvent.click(screen.getByRole("button", { name: boundary === "session" ? "会话 p2" : "项目 p2" }));
  await waitFor(() => expect(previewSignal?.aborted).toBe(true));
  const payload = JSON.parse(String(posts("/research-materials/preview")[0][1]?.body));
  await act(async () => { finish(previewResponse(payload)); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts("/api/agent/sessions")).toHaveLength(1);
  expect(posts("/research-materials/preview")).toHaveLength(1);
  expect(posts("/confirm-and-start")).toHaveLength(0);
}

it.each([401, 403, 503])("does not recover initial history under a rejected or unknown validation result (%s)", async status => {
  directCitationHistory(3); const history = interceptor;
  let finish!: (value: Response) => void, reads = 0, checking = false;
  interceptor = (path, init) => {
    if (path.endsWith("/research-turns")) { reads++; return new Promise(resolve => { finish = resolve; }); }
    if (path === "/api/session" && checking) return json({ detail: { code: status === 401 ? "session_revoked" : status === 403 ? "member_disabled" : "unavailable" } }, status);
    return history?.(path, init);
  };
  await checkedWorkspace();
  await waitFor(() => expect(reads).toBe(1));
  checking = true;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { finish(json({ items: [{ ...run, runId: run.id, summary: "过期旧成果", createdAt: 1, artifactRefs: run.artifacts, nextAction: "read" }], cursor: null, writable: true })); });
  expect(screen.queryByText("过期旧成果")).toBeNull();
  expect(screen.queryByRole("button", { name: "查看成果" })).toBeNull();
  expect(reads).toBe(1);
  expect(posts("/research-materials/preview")).toHaveLength(0);
  expect(posts("/confirm-and-start")).toHaveLength(0);
});

it("keeps a project pin readable while the session catalog loads and rejects stale versions", async () => {
  const fileId = "00000000-1111-4222-8333-444444444444";
  const item = evidence.find(source => source.kind === "local_file")!;
  evidence = [{ ...item, sourceKey: "local_file:" + fileId, pinnedRevision: "v1",
    locator: { page: null, section: null, parseVersion: "v1", locationId: null } }];
  const hook = materialHook();
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  const box = await screen.findByRole("checkbox");
  const label = () => box.closest("label")?.textContent;
  expect(label()).not.toContain(fileId);
  const file = { fileId, filename: "paper.txt", parseVersion: "v1", phase: "complete" as const,
    state: "ready" as const, error: null, coverage: { totalPages: 0 } };
  hook.rerender({ ...hook.initial, catalog: [file] });
  expect(label()).toContain(file.filename);
  hook.rerender({ ...hook.initial, catalog: [{ ...file, parseVersion: "v2", filename: "other.txt" }] });
  expect(label()).not.toMatch(/other\.txt|local_file:/);
});

it("restores readable labels without losing authorized page links on historical skill output", async () => {
  const item = evidence.find(source => source.kind === "local_file")!;
  item.displayName = "实验记录.pdf";
  const artifact = directCitationHistory();
  artifact.markdown += "\nevidenceCoverage scannedPagesBySource directoryTruncated local_file:private-pdf";
  await mount(false, {}, false);
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  const body = document.querySelector(".wb-research-markdown")!;
  await waitFor(() => expect(body.querySelectorAll("button.wb-citation")).toHaveLength(3));
  expect(body.textContent).toContain("[1, p.3]");
  expect(within(body as HTMLElement).getByRole("button", { name: "实验记录.pdf · 第 3 页，查看来源" })).toBeTruthy();
  expect(body.textContent).toContain("各来源已扫描页码");
  expect(body.textContent).not.toMatch(/local_file:|directoryTruncated|evidenceCoverage/);
});

async function selectSkillJudgment() {
  fireEvent.click(await screen.findByRole("button", { name: /项目判断 · 已选 0/ }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Pinned buffers/ }));
  expect(screen.getByRole("button", { name: /项目判断 · 已选 1/ })).toBeTruthy();
}
const selectedRefs = [{ judgmentId: "j1", revision: 1 }];
function echoSkillSelection() {
  interceptor = (path, init) => {
    if (path.endsWith("/preview")) {
      const body = JSON.parse(String(init.body));
      return previewResponse(body).json().then(data => {
        data.view.manifest.judgmentRefs = body.judgmentRefs;
        return json(data, 201);
      });
    }
    if (path.includes("/artifacts/")) return json({ ...skillRunArtifactFixture, judgmentIds: ["j1"], judgmentRefs: selectedRefs });
  };
  run = { ...run, judgmentRefs: selectedRefs };
}

it.each(["reselect", "clear"] as const)("guards the parked judgment draft across a route remount: %s", async mode => {
  await mountNatureRoute();
  const question = "@精读论文 保留原问题";
  fireEvent.change(input(), { target: { value: question } });
  await selectSkillJudgment(); echoSkillSelection();
  fireEvent.click(screen.getByRole("button", { name: "离开工作台" }));
  fireEvent.click(screen.getByRole("button", { name: "返回工作台" }));
  await waitFor(() => expect(input().value).toBe(question));
  await screen.findByRole("button", { name: /项目判断 · 已选 0/ });
  await act(async () => { fireEvent.click(await readyRecoveryButton("发送")); });
  expect(posts("/preview")).toHaveLength(0);
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  if (mode === "clear") {
    fireEvent.change(input(), { target: { value: "" } });
    fireEvent.change(input(), { target: { value: question } });
  } else await selectSkillJudgment();
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/preview")).toHaveLength(1);
  expect(JSON.parse(String(posts("/preview")[0][1]?.body)).judgmentRefs)
    .toEqual(mode === "clear" ? undefined : [{ judgmentId: "j1", revision: 1 }]);
  expect(posts("/confirm-and-start")).toHaveLength(0);
  expect(posts("/turns")).toHaveLength(0);
});

it("discards the private judgment and its requirement on logout", async () => {
  await checkedWorkspace();
  fireEvent.change(input(), { target: { value: "@精读论文 退出前问题" } });
  await selectSkillJudgment();
  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  await screen.findByText("未登录");
  expect(document.body.textContent).not.toMatch(/Pinned buffers|退出前问题|请重新选择项目判断/);
  expect(posts("/preview")).toHaveLength(0); expect(posts("/confirm-and-start")).toHaveLength(0);
});

it.each(["pause", "revision", "denied", "clear", "account", "new login"] as const)(
  "keeps a judgment requirement only for the retained workspace draft: %s", async mode => {
    const view = await mount();
    const renderSession = (available: boolean, session = login, loginGeneration?: number) => {
      view.rerender(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}>
        <Harness available={available} overrides={{ session, initialSelection: selected,
          sessionValidation: loginGeneration ? { loginGeneration, checkGeneration: 1, confirmedGeneration: 1 } : undefined }} />
      </MemoryRouter>);
    };
    const question = "@精读论文 保留原问题";
    fireEvent.change(input(), { target: { value: question } });
    await selectSkillJudgment(); echoSkillSelection();
    const echo = interceptor;
    if (mode === "revision" || mode === "denied") {
      fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
      interceptor = (path, init) => path.endsWith("/mechanism-matrix")
        ? json({ detail: { code: "forbidden" } }, mode === "denied" ? 403 : 503) : echo?.(path, init);
      fireEvent.click(await screen.findByRole("button", { name: "读取判断关系" }));
      if (mode === "revision") {
        const retry = await within(screen.getByRole("region", { name: "项目证据篮子" })).findByRole("button", { name: "重新读取" });
        judgments = [{ ...judgments[0], revision: 2 }];
        interceptor = echo; fireEvent.click(retry);
        await screen.findByText(/项目判断已变更/);
      } else {
        await screen.findByText(/暂时无法核对材料权限/);
        interceptor = echo;
      }
    }
    if (mode !== "denied") {
      renderSession(false);
      expect(input().disabled).toBe(true);
      renderSession(true);
    }
    await screen.findByRole("button", { name: /项目判断 · 已选 0/ });
    expect(screen.queryByText(/Pinned buffers/)).toBeNull();
    expect(input().value).toBe(question);
    await act(async () => { fireEvent.click(await readyRecoveryButton("发送")); });
    expect(posts("/preview")).toHaveLength(0);
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    const fresh = mode === "account" || mode === "new login" || mode === "clear";
    if (fresh) {
      if (mode === "account") renderSession(true, { ...login, member: { ...login.member, user_id: "owner-B" } });
      if (mode === "new login") renderSession(true, login, 2);
      await waitFor(() => expect(input().disabled).toBe(false));
      if (mode === "clear") fireEvent.change(input(), { target: { value: "" } });
      fireEvent.change(input(), { target: { value: "@精读论文 新问题" } });
    } else await selectSkillJudgment();
    fireEvent.click(await readyRecoveryButton("发送"));
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(posts("/preview")).toHaveLength(1);
    const body = JSON.parse(String(posts("/preview")[0][1]?.body));
    expect(body.judgmentRefs).toEqual(fresh ? undefined : [{ judgmentId: "j1", revision: mode === "revision" ? 2 : 1 }]);
    expect(posts("/confirm-and-start")).toHaveLength(0); expect(posts("/turns")).toHaveLength(0);
  },
);

it.each(["project first", "session first", "already queued", "revision", "same text", "denied", "switch", "judgment only", "no judgment"] as const)(
  "guards overlapping project and session material reads: %s", async mode => {
    const mixed = mode === "revision" || mode === "already queued" || mode === "session first";
    evidence[2].displayName = "selected-basket.pdf";
    await mount(false, { initialSelection: mixed || mode === "judgment only" ? undefined : selected });
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    if (mixed) {
      fireEvent.click(await screen.findByRole("checkbox", { name: /selected-basket.pdf/ }));
      await waitFor(() => expect(savedMaterials.s1).toHaveLength(1));
    }
    const question = "@精读论文 原问题";
    fireEvent.change(input(), { target: { value: question } });
    if (mode !== "no judgment") await selectSkillJudgment();
    echoSkillSelection();
    const echo = interceptor;
    let session!: (response: Response) => void, project!: (response: Response) => void;
    let failed = false;
    interceptor = (path, init) => {
      if (path.endsWith("/s1/materials") && init.method !== "PATCH") return new Promise(resolve => { session = resolve; });
      if (path.endsWith("/mechanism-matrix")) {
        if (!failed) { failed = true; return json({}, 503); }
        return new Promise(resolve => { project = resolve; });
      }
      return echo?.(path, init);
    };
    const refreshSession = async () => {
      fireEvent.focus(window);
      await waitFor(() => expect(session).toBeTypeOf("function"));
    };
    if (mode === "already queued") { await refreshSession(); click("发送"); }
    fireEvent.click(await screen.findByRole("button", { name: "读取判断关系" }));
    const retry = await within(screen.getByRole("region", { name: "项目证据篮子" })).findByRole("button", { name: "重新读取" });
    if (mode !== "already queued") { await refreshSession(); click("发送"); }
    expect(posts("/preview")).toHaveLength(0);
    if (mode === "revision") judgments = [{ ...judgments[0], revision: 2, claim: "Updated claim" }];
    fireEvent.click(retry);
    await waitFor(() => expect(project).toBeTypeOf("function"));
    if (mode === "same text") {
      fireEvent.change(input(), { target: { value: "@精读论文 修改" } });
      fireEvent.change(input(), { target: { value: question } });
    }
    const releaseSession = () => act(async () => session(json({ studyId: "p1", references: savedMaterials.s1 ?? [], pending: false })));
    if (mode === "session first") await releaseSession();
    if (mode === "switch") click("项目 p2");
    const matrix = researchArtifactsFixture.matrix;
    if (!matrix) throw new Error("Expected the project matrix fixture");
    await act(async () => project(mode === "denied" ? json({ detail: { code: "forbidden" } }, 403)
      : json({ ...matrix, items: matrix.items.map(item => mode === "revision" && item.judgmentId === "j1"
        ? { ...item, judgmentRevision: 2 } : item) })));
    if (mode !== "session first") await releaseSession();
    expect(posts("/preview")).toHaveLength(0);
    expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
    expect(posts("/turns")).toHaveLength(0); expect(posts("/confirm-and-start")).toHaveLength(0);
    if (mode === "denied" || mode === "switch") return;
    expect(input().value).toBe(question);
    if (mode === "revision") {
      await act(async () => { click("发送"); });
      expect(posts("/preview")).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: /项目判断 · 已选 0/ }));
      fireEvent.click(await screen.findByRole("checkbox", { name: /Updated claim/ }));
    }
    click("发送");
    if (mode === "judgment only") {
      await screen.findByText(/当前技能需要可读/);
      expect(posts("/preview")).toHaveLength(0); return;
    }
    await screen.findByRole("region", { name: "材料确认清单" });
    expect(posts("/preview")).toHaveLength(1);
    const body = JSON.parse(String(posts("/preview")[0][1]?.body));
    expect(body.judgmentRefs).toEqual(mode === "no judgment" ? undefined : [{ judgmentId: "j1", revision: mode === "revision" ? 2 : 1 }]);
    expect(posts("/turns")).toHaveLength(0); expect(posts("/confirm-and-start")).toHaveLength(0);
  },
);

it("retires a hidden manifest until the author explicitly previews again", async () => {
  await mount(); echoSkillSelection();
  fireEvent.change(input(), { target: { value: "@精读论文 保留这份草稿" } });
  await selectSkillJudgment();
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" });
  const echo = interceptor;
  interceptor = (path, init) => path.endsWith("/mechanism-matrix") ? json({}, 503) : echo?.(path, init);
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("button", { name: "读取判断关系" }));
  const retry = await within(screen.getByRole("region", { name: "项目证据篮子" })).findByRole("button", { name: "重新读取" });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  interceptor = echo;
  fireEvent.click(retry);
  await screen.findByRole("button", { name: /项目判断 · 已选 1/ });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(posts("/preview")).toHaveLength(1);
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/preview")).toHaveLength(2);
  expect(posts("/confirm-and-start")).toHaveLength(0);
});

it("does not transfer a queued send to a new choice of the same judgment revision", async () => {
  await mount(); echoSkillSelection();
  fireEvent.change(input(), { target: { value: "@精读论文 保留原文" } });
  await selectSkillJudgment();
  const echo = interceptor;
  let release!: (response: Response) => void;
  interceptor = (path, init) => path.endsWith("/s1/materials") ? new Promise(resolve => { release = resolve; }) : echo?.(path, init);
  fireEvent.focus(window);
  await waitFor(() => expect(release).toBeTypeOf("function"));
  fireEvent.click(await readyRecoveryButton("发送"));
  const checkbox = await screen.findByRole("checkbox", { name: /Pinned buffers/ });
  fireEvent.click(checkbox); fireEvent.click(checkbox);
  expect(screen.getByRole("button", { name: /项目判断 · 已选 1/ })).toBeTruthy();
  await act(async () => release(json({ studyId: "p1", references: savedMaterials.s1, pending: false })));
  expect(posts("/preview")).toHaveLength(0);
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/preview")).toHaveLength(1); expect(posts("/confirm-and-start")).toHaveLength(0);
});

it.each(Object.values(NATURE_SKILLS))("skill judgments: explicit selection for $label binds only refs to the preview", async ({ label }) => {
  await mount(false, {}, false);
  expect(screen.queryByRole("region", { name: "本次项目判断" })).toBeNull();
  fireEvent.change(input(), { target: { value: `@${label} 分析机制` } });
  expect(collectionReads()).toHaveLength(0);
  echoSkillSelection(); await selectSkillJudgment();
  expect(String(collectionReads()[0][0])).toContain("lifecycle=active");
  fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" });
  const preview = JSON.parse(String(posts("/preview")[0][1]?.body));
  expect(preview.judgmentRefs).toEqual(selectedRefs);
  expect(preview.evidenceIds).toEqual([]);
  expect(JSON.stringify(preview)).not.toContain("Pinned buffers");
  const summary = document.querySelector(".wb-confirmed-judgments")!.textContent;
  expect(summary).toContain("Pinned buffers"); expect(summary).toContain("v1"); expect(summary).toContain("A100");
  await confirm();
  const payload = JSON.parse(String(posts("/confirm-and-start")[0][1]?.body));
  expect(payload.judgmentRefs).toBeUndefined();
  expect(payload.expectedDigest).toBe(readableManifestFixture.manifest!.digest);
  expect(posts("/judgments")).toHaveLength(0);
  expect(screen.queryByRole("button", { name: /项目判断 · 已选 1/ })).toBeNull();
});
it.each(["removed", "revision", "review", "locator", "valid"])("reconciles a collapsed skill preview on the first project read: %s", async change => {
  const hook = materialHook();
  echoSkillSelection();
  await selectSkillJudgment();
  await hook.prepare();
  await screen.findByRole("region", { name: "材料确认清单" });
  if (change === "removed") judgments = [];
  if (change === "revision") judgments[0].revision++;
  if (change === "review") judgments[0].needsReview = true;
  if (change === "locator") evidence = [];
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  await waitFor(() => expect(hook.nature.panelProps.data?.judgments).toHaveLength(judgments.length));
  const valid = change === "valid";
  await waitFor(() => expect(!!screen.queryByRole("region", { name: "材料确认清单" })).toBe(valid));
  expect(screen.getByRole("button", { name: valid ? /项目判断 · 已选 1/ : /项目判断 · 已选 0/ })).toBeTruthy();
  expect(posts("/confirm-and-start")).toHaveLength(0);
});

it.each([403, 410])("drops selected judgments on reconnect denial %s", async status => {
  const hook = materialHook();
  await selectSkillJudgment();
  interceptor = path => path.endsWith("/judgments") ? json({ detail: { code: "forbidden" } }, status) : undefined;
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(hook.initial.onInvalidated).toHaveBeenCalled());
  expect(screen.queryByText(/Pinned buffers/)).toBeNull();
});

it("discards a late picker list after the project read removes its only judgment", async () => {
  const hook = materialHook();
  await selectSkillJudgment();
  const old = structuredClone(judgments);
  let release!: (response: Response) => void;
  interceptor = path => path.endsWith("/judgments") ? new Promise(resolve => { release = resolve; }) : undefined;
  fireEvent.focus(window);
  await waitFor(() => expect(release).toBeDefined());
  interceptor = undefined;
  judgments = [];
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  await screen.findByRole("button", { name: /项目判断 · 已选 0/ });
  await act(async () => release(json({ items: old, nextCursor: null })));
  expect(screen.queryByText(/Pinned buffers/)).toBeNull();
  expect(screen.queryByRole("checkbox", { name: /Pinned buffers/ })).toBeNull();
});

it("skill judgments: invalidates preview on removal and leaves the next preview unchanged", async () => {
  const hook = materialHook(); echoSkillSelection(); await selectSkillJudgment(); await hook.prepare();
  await screen.findByRole("region", { name: "材料确认清单" });
  fireEvent.click(screen.getByRole("button", { name: "清空选择" }));
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  await hook.prepare();
  expect(JSON.parse(String(posts("/preview")[1][1]?.body))).not.toHaveProperty("judgmentRefs");
});
it.each(["project", "session", "owner", "skill", "denied"])("skill judgments: clears private choices across %s changes", async change => {
  const hook = materialHook(); await selectSkillJudgment();
  const next = { ...hook.initial, draft: structuredClone(hook.initial.draft) };
  if (change === "project") next.projectId = "p2";
  if (change === "session") next.sessionId = "s2";
  if (change === "owner") next.authzEpoch = "other";
  if (change === "skill") next.draft.selectedSkill = "method_design";
  if (change === "denied") next.available = false;
  hook.rerender(next); hook.rerender(hook.initial);
  expect(screen.queryByText(/Pinned buffers/)).toBeNull();
  await hook.prepare();
  expect(JSON.parse(String(posts("/preview")[0][1]?.body))).not.toHaveProperty("judgmentRefs");
});
it("skill judgments: rejects a missing preview binding without silently starting", async () => {
  const hook = materialHook(); await selectSkillJudgment(); await hook.prepare();
  expect(screen.queryByRole("button", { name: "确认并开始分析" })).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("skill judgments: change after preview settles a rejected start and drops the old card", async () => {
  const hook = materialHook(); echoSkillSelection(); await selectSkillJudgment(); await hook.prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? json({ detail: { code: "judgment_changed" } }, 409) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "确认并开始分析" }));
  await waitFor(() => expect(hook.initial.onSettled).toHaveBeenCalledWith(expect.anything(), false));
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull();
  expect(screen.queryByText(/Pinned buffers/)).toBeNull();
  expect(hook.nature.notice).toContain("重新选择");
});
it("skill judgments: loads the original revision on demand and handles stale status without a run revision bump", async () => {
  await mount(false, {}, false); echoSkillSelection();
  fireEvent.change(input(), { target: { value: "@精读论文 分析机制" } });
  await selectSkillJudgment(); fireEvent.click(await readyRecoveryButton("发送"));
  await screen.findByRole("region", { name: "材料确认清单" }); await confirm();
  const old = judgments[0];
  judgments = [{ ...old, lifecycle: "superseded" }, { ...old, revision: 2, claim: "changed claim" }];
  run = { ...run, judgmentsNeedReview: true };
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "继续下一阶段" })).toBeNull());
  const history = within(await screen.findByRole("region", { name: "产物引用判断" }));
  fireEvent.click(history.getByRole("button", { name: /引用判断/ }));
  expect(await history.findByText(/Pinned buffers/)).toBeTruthy();
  expect(history.queryByText("changed claim")).toBeNull();
  expect(history.getByRole("status").textContent).toContain("追溯");
  expect(collectionReads().some(([url]) => String(url).includes("includeHistory=true"))).toBe(true);
  run = { ...run, state: "revoked", sourceRedacted: true };
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(screen.queryByText(/Pinned buffers/)).toBeNull());
});
it("skill judgments: refresh clears the entire selection and pending preview instead of upgrading", async () => {
  const hook = materialHook(); echoSkillSelection(); await selectSkillJudgment(); await hook.prepare();
  await screen.findByRole("region", { name: "材料确认清单" });
  judgments = [{ ...judgments[0], revision: 2, claim: "replacement" }];
  await act(async () => { fireEvent.focus(window); });
  await waitFor(() => expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull());
  expect(screen.queryByText(/Pinned buffers/)).toBeNull();
  expect(screen.getByRole("button", { name: /项目判断 · 已选 0/ })).toBeTruthy();
  expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("skill judgments: filters invalid cards and pages eligible revisions", async () => {
  const hook = materialHook();
  const card = judgments[0]; let reads = 0;
  interceptor = path => path.endsWith("/judgments") ? ++reads <= 2 ? json({ items: [
    { ...card, needsReview: true }, { ...card, id: "old", lifecycle: "superseded" },
    { ...card, id: "gone", lifecycle: "retracted" }, { ...card, id: "missing", dependencyIssues: ["evidence_unlinked"] },
  ], nextCursor: "page2" }) : json({ items: [card], nextCursor: null }) : undefined;
  fireEvent.click(screen.getByRole("button", { name: /项目判断 · 已选 0/ }));
  const more = await screen.findByRole("button", { name: "加载更多判断" });
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(more); fireEvent.click(await screen.findByRole("checkbox", { name: /Pinned buffers/ }));
  expect(collectionReads().some(([url]) => String(url).includes("cursor=page2"))).toBe(true);
  await hook.prepare();
  expect(JSON.parse(String(posts("/preview")[0][1]?.body)).judgmentRefs).toEqual(selectedRefs);
});
it("skill judgments: enforces eight distinct revisions and the UTF-8 projection bound", async () => {
  materialHook();
  judgments = Array.from({length: 10}, (_, i) => ({ ...judgments[0], id: "j" + i, claim: i === 9 ? "论".repeat(5500) : "观点" + i }));
  fireEvent.click(screen.getByRole("button", { name: /项目判断 · 已选 0/ }));
  const boxes = await screen.findAllByRole("checkbox");
  fireEvent.click(boxes[9]);
  expect(screen.getByRole("alert").textContent).toContain("16 KiB");
  for (const box of boxes.slice(0, 9)) fireEvent.click(box);
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(8);
  expect(screen.getByRole("alert").textContent).toContain("最多");
});
it("skill judgments: removes a selected preview after permission loss", async () => {
  const hook = materialHook(); echoSkillSelection(); await selectSkillJudgment(); await hook.prepare();
  await screen.findByRole("region", { name: "材料确认清单" });
  interceptor = path => path.endsWith("/judgments") ? json({ detail: { code: "forbidden" } }, 403) : undefined;
  fireEvent.focus(window);
  await waitFor(() => expect(hook.initial.onInvalidated).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "确认并开始分析" })).toBeNull();
  expect(screen.queryByText(/Pinned buffers/)).toBeNull();
  expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("skill judgments: ignores a late list after switching sessions", async () => {
  const hook = materialHook(); let release!: (response: Response) => void;
  interceptor = path => path.endsWith("/judgments") ? new Promise(resolve => { release = resolve; }) : undefined;
  fireEvent.click(screen.getByRole("button", { name: /项目判断 · 已选 0/ }));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  hook.rerender({ ...hook.initial, sessionId: "s2" });
  await act(async () => { release(json({ items: judgments, nextCursor: null })); });
  expect(screen.queryByText(/Pinned buffers/)).toBeNull();
});

it.each(["supportingEvidenceIds", "counterEvidenceIds"] as const)("skill judgments: rejects a missing locator in %s and explains the repair", async side => {
  materialHook();
  const card = judgments[0];
  evidence = [...evidence, {...evidence[0], id:"unlocated",locator:{page:null,section:null,locationId:null,parseVersion:null}}];
  judgments = [{...card, [side]:[...card[side],"unlocated"]}];
  fireEvent.click(screen.getByRole("button", {name:/项目判断 · 已选 0/}));
  await screen.findByText(/缺少有效的支持或反证定位/);
  expect(screen.queryByRole("checkbox",{name:/Pinned buffers/})).toBeNull();
  expect(posts("/preview")).toHaveLength(0);
});

it.each(["refuted","inconclusive"] as const)("skill judgments: allows located counter-only %s", async epistemicStatus => {
  materialHook();
  judgments = [{...judgments[0],epistemicStatus,supportingEvidenceIds:[],counterEvidenceIds:["paper"]}];
  await selectSkillJudgment();
  expect(screen.getByRole("button",{name:/项目判断 · 已选 1/})).toBeTruthy();
});

it("reconciles the basket, count and composer after a silent revocation without dropping a surviving pin", async () => {
  evidence[2].displayName = "revoked.pdf";
  await mount(false, { initialSelection: undefined });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("button", { name: "读取判断关系" }));
  await screen.findByRole("button", { name: "刷新判断关系" });
  const boxes = screen.getAllByRole("checkbox").filter(box => box.closest(".wb-originals"));
  expect(boxes).toHaveLength(3);
  for (const [index, box] of boxes.entries()) {
    fireEvent.click(box);
    await waitFor(() => expect(savedMaterials.s1).toHaveLength(index + 1));
  }
  fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
  judgments = [];
  evidence = evidence.slice(0, 1);
  fireEvent.click(screen.getByRole("button", { name: "刷新判断关系" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("1"));
  fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
  await waitFor(() => expect(savedMaterials.s1.map(item => item.evidenceId)).toEqual(["paper"]));
  expect(document.body.textContent).not.toContain("revoked.pdf");
  expect((boxes[0] as HTMLInputElement).checked).toBe(true);
  expect(boxes[2].isConnected).toBe(false);
  expect(screen.getByText(/相关结论待复核。这不代表论文被反驳/)).toBeTruthy();
});

it("redacts a failed complete read, retains saved selections and restores only after retry", async () => {
  evidence[2].displayName = "sensitive.pdf";
  await mount(false, { initialSelection: undefined });
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /sensitive.pdf/ }));
  await waitFor(() => expect(savedMaterials.s1).toHaveLength(1));
  interceptor = path => path.endsWith("/mechanism-matrix") ? json({}, 503) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "读取判断关系" }));
  const basket = screen.getByRole("region", { name: "项目证据篮子" });
  const retry = await within(basket).findByRole("button", { name: "重新读取" });
  expect(document.body.textContent).not.toContain("sensitive.pdf");
  expect(screen.queryByText(/相关结论待复核/)).toBeNull();
  expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("—");
  expect(savedMaterials.s1).toHaveLength(1);
  interceptor = undefined;
  fireEvent.click(retry);
  await waitFor(() => expect((screen.getByRole("checkbox", { name: /sensitive.pdf/ }) as HTMLInputElement).checked).toBe(true));
  await screen.findByRole("button", { name: "刷新判断关系" });
  expect(savedMaterials.s1).toHaveLength(1);
});

it.each(["session", "project", "login", "revocation"])("rejects captured basket controls after a %s change", async boundary => {
  const hook = materialHook(), onSelection = vi.fn();
  hook.rerender({ ...hook.initial, onSelection });
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  await screen.findAllByRole("checkbox");
  const old = hook.nature.panelProps.data?.evidence.map((item, index) => hook.nature.panelProps.renderEvidenceChoice?.(item, index, ""));
  if (boundary === "revocation") act(() => hook.nature.panelProps.onInvalidated?.({ reason: "source_revoked" }));
  else hook.rerender({ ...hook.initial, onSelection, ...(
    boundary === "session" ? { sessionId: "other" } : boundary === "project" ? { projectId: "p2" } : { loginGeneration: 2 }) });
  const stale = render(<>{old}</>);
  fireEvent.click(within(stale.container).getAllByRole("checkbox")[0]);
  expect(onSelection).not.toHaveBeenCalled();
  expect(hook.nature.panelProps.data?.evidence).toEqual([]);
});

it.each(["keep", "remove", "unrelated", "switch"])("scopes reader invalidation to its exact project pin: %s", async change => {
  const hook = materialHook();
  const anchor = { fileId: change === "unrelated" ? "other" : "private-pdf", parseVersion: "parse-v1", locationId: "private-location-3" };
  const close = vi.fn();
  const options = { ...hook.initial, projectReader: { anchor, close } };
  hook.rerender(options);
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  await waitFor(() => expect(hook.nature.panelProps.data?.evidence).toHaveLength(3));
  const denied = hook.nature.onReaderDenied;
  if (change === "switch") hook.rerender({ ...options, projectId: "p2", sessionId: "s2" });
  else {
    if (change !== "keep") evidence = evidence.slice(0, 2);
    await act(async () => { await hook.nature.panelProps.judgmentActions!.loadProjection!(); });
  }
  expect(close).toHaveBeenCalledTimes(change === "remove" ? 1 : 0);
  act(() => denied());
  expect(hook.initial.onInvalidated).toHaveBeenCalledTimes(change === "keep" ? 1 : 0);
});

it.each(["empty", "retracted", "lost"])("only signals confirmed judgment loss within the current project: %s", async change => {
  if (change === "empty") judgments = [];
  const hook = materialHook();
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  await waitFor(() => expect(hook.nature.panelProps.data?.evidence).toHaveLength(3));
  if (change === "retracted") judgments = judgments.map(card => ({ ...card, lifecycle: "retracted", revision: 2, supersedesRevision: 1 }));
  if (change === "lost") judgments = [];
  await act(async () => { await hook.nature.panelProps.judgmentActions!.loadProjection!(); });
  expect(hook.nature.panelProps.judgmentActions?.unavailable).toBe(change === "lost");
  if (change === "retracted") expect(hook.nature.panelProps.data?.judgments[0].lifecycle).toBe("retracted");
  hook.rerender({ ...hook.initial, projectId: "p2", sessionId: "s2" });
  expect(hook.nature.panelProps.judgmentActions?.unavailable).toBe(false);
});

it("signals confirmed judgment loss on a hidden history", async () => {
  const hook = materialHook();
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  await waitFor(() => expect(hook.nature.panelProps.data?.evidence).toHaveLength(3));
  const id = judgments[0].id;
  judgments = [];
  await act(async () => { await expect(hook.nature.panelProps.judgmentActions!.history!(id)).rejects.toMatchObject({ status: 404 }); });
  expect(hook.nature.panelProps.judgmentActions?.unavailable).toBe(true);
});

it("clears a linked judgment immediately on memory deletion and ignores unrelated deletions", async () => {
  judgments = [{ ...judgments[0], memoryId: "linked" }];
  const hook = materialHook();
  act(() => hook.nature.panelProps.onTabChange?.("项目资料"));
  await waitFor(() => expect(hook.nature.panelProps.data?.judgments).toHaveLength(1));
  act(() => hook.nature.onMemoryRemoved("other"));
  expect(hook.nature.panelProps.judgmentActions?.unavailable).toBe(false);
  expect(hook.nature.panelProps.data?.judgments).toHaveLength(1);
  act(() => hook.nature.onMemoryRemoved("linked"));
  expect(hook.nature.panelProps.judgmentActions?.unavailable).toBe(true);
  expect(hook.nature.panelProps.data?.judgments).toHaveLength(0);
});

it.each([false, true])("keeps a restored fixed pin blocked until explicit cancellation or reselection (loaded=%s)", async loaded => {
  const pin = evidence[0], store = createComposerDraftStore();
  const ref: Material = { id: "project:" + pin.id, kind: "project", evidenceId: pin.id,
    pinnedRevision: "old-fixed-version", label: "PRIVATE_RESTORED_LABEL" };
  savedMaterials.s1 = [ref];
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1",
    composer: { text: "KEEP_RESTORED_DRAFT", selectedSkill: null, references: [ref] } }],
    pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  await mount(false, { initialSelection: undefined, composerDraftStore: store }, loaded);
  await screen.findByRole("button", { name: "移除引用：待核实的项目资料" });
  expect(document.body.innerHTML).not.toContain(ref.label);
  await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
  expect(posts("/turns")).toHaveLength(0);
  expect(input().value).toBe("KEEP_RESTORED_DRAFT");
  fireEvent.click(await readyRecoveryButton("发送"));
  expect(input().value).toBe("KEEP_RESTORED_DRAFT");
  expect(posts("/turns")).toHaveLength(0);
  expect(savedMaterials.s1).toEqual([ref]);
  if (loaded) {
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const box = (await screen.findAllByRole("checkbox")).find(el => el.closest(".wb-originals")) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(savedMaterials.s1[0]?.pinnedRevision).toBe(pin.pinnedRevision));
  } else {
    fireEvent.click(screen.getByRole("button", { name: "移除引用：待核实的项目资料" }));
    await waitFor(() => expect(savedMaterials.s1).toEqual([]));
  }
  expect(posts("/turns")).toHaveLength(0);
  fireEvent.click(await readyRecoveryButton("发送"));
  await waitFor(() => expect(posts("/turns")).toHaveLength(1));
  expect(JSON.parse(String(posts("/turns")[0][1]?.body)).references).toEqual(savedMaterials.s1);
});

it("keeps a mismatched initial project pin anonymous and blocks Enter", async () => {
  const pin = evidence[0];
  const reference: Material = { id: "project:" + pin.id, kind: "project", evidenceId: pin.id,
    pinnedRevision: "old-fixed-version", label: "PRIVATE_INITIAL_LABEL" };
  await mount(false, { initialSelection: { id: "stale-pin", quote: "", reference } });
  fireEvent.change(input(), { target: { value: "KEEP_PINNED_DRAFT" } });
  await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
  expect(posts("/turns")).toHaveLength(0);
  expect(input().value).toBe("KEEP_PINNED_DRAFT");
  expect(document.body.textContent).toContain("核实已选引用");
  expect(document.body.innerHTML).not.toContain(reference.label);
  expect(screen.getByRole("button", { name: "移除引用：待核实的项目资料" })).toBeTruthy();
});

it("does not retry an older project pin or replace an unrelated draft", async () => {
  const pin = evidence[0];
  const references: Material[] = [{ id: "project:" + pin.id, kind: "project", evidenceId: pin.id,
    pinnedRevision: "old-fixed-version", label: "历史引用" }];
  interceptor = path => path === "/api/agent/sessions/s1" ? json({ ...sessions[0], messages: [], turns: [{
    turnId: "old", sessionId: "s1", state: "failed", errorCode: "tool_failed", retryable: true, settlementState: "settled",
    lastEventId: null, eventsUrl: "/api/agent/turns/old/events", createdAt: stamp, completedAt: stamp,
    references, retryInput: { message: "先前的问题", tool: "auto_retrieval", references }, requestedSkill: "auto_retrieval",
  }] }) : undefined;
  await mount();
  fireEvent.change(input(), { target: { value: "当前草稿" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试上次问题" })));
  expect(posts("/turns")).toHaveLength(0);
  expect(input().value).toBe("当前草稿");
  expect(document.body.textContent).toContain("核实已选引用");
});

it.each(["enabled", "disabled", "stale-parent"])("routes a ready problem card through a fresh private manifest: %s", async mode => {
  run = { ...structuredClone(skillRunCompletedFixture), workflowVersion: "research-v2", skillKey: "problem_definition",
    artifacts: [{ id: "route-A", revision: 2, kind: "route_card", state: "ready" }] };
  const artifact = { ...skillRunArtifactFixture, id: "route-A", revision: 2, kind: "route_card", state: "ready", evidenceIds: ["e1"],
    judgmentIds: ["local-judgment"], markdown: "# 私有问题卡\nPRIVATE_ARTIFACT_PROSE" };
  evidence = [{ ...evidence[2], id: "e1", displayName: "同名.pdf", sourceKey: "local_file:f1", pinnedRevision: "parse-v1", locator: privateResearchCardFixture.materials[0].locator }];
  let issued: typeof privateResearchCardFixture | undefined;
  interceptor = (path, init) => {
    if (path.endsWith("/research-turns")) return json({ items: [{ ...run, runId: run.id, artifactRefs: run.artifacts, summary: "问题定义产物", createdAt: 1, nextAction: "read" }], cursor: null, writable: true });
    if (path.endsWith("/export")) return new Response(artifact.markdown, { headers: { "Content-Type": "text/markdown", "X-Markdown-Bytes": String(new TextEncoder().encode(artifact.markdown).length) } });
    if (path.includes("/artifacts/")) return json(artifact);
    if (path === "/api/notes/v1/items") return json({ items: [], hasMore: false, nextCursor: null });
    if (path.endsWith("/material-manifests") && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      return json({ ...materialManifestFixture, id: "m-private", manifest: { ...materialManifestFixture.manifest!, id: "m-private", query: body.query,
        materials: privateResearchCardFixture.materials, receipts: privateResearchCardFixture.receipts }, receipts: privateResearchCardFixture.receipts, unsupported: [] }, 201);
    }
    if (path.endsWith("/private-research/cards")) {
      if (init.method !== "POST") return json({ cards: issued ? [issued] : [] });
      if (mode === "disabled") return json({ detail: { code: "private_research_disabled" } }, 503);
      const body = JSON.parse(String(init.body)); expect(body.parent).toEqual({ artifactId: "route-A", revision: 2 });
      issued = { ...structuredClone(privateResearchCardFixture), actionId: body.actionId, query: "经核对的公开题目" }; return json(issued, 201);
    }
  };
  await mount(false, { initialSelection: undefined }, false);
  fireEvent.click(await screen.findByRole("button", { name: "查看成果" }));
  fireEvent.click(await screen.findByRole("button", { name: "转深研草稿" }));
  const preview = await screen.findByLabelText("问题卡转深研预览"); expect(preview.textContent).toContain("route-A");
  expect((screen.getByRole("textbox", { name: "研究问题" }) as HTMLTextAreaElement).value).toBe("");
  expect(posts("/turns")).toHaveLength(0); expect(posts("/research-drafts")).toHaveLength(0);
  fireEvent.change(screen.getByRole("textbox", { name: "研究问题" }), { target: { value: "经核对的公开题目" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "我已核对题目可以用于公开检索" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /同名.pdf/ }));
  if (mode === "stale-parent") run = { ...run, artifacts: [...run.artifacts, { id: "route-B", revision: 3, state: "ready", kind: "route_card" }] };
  const prepare = screen.getByRole("button", { name: "核对材料并生成确认卡" });
  await waitFor(() => expect((prepare as HTMLButtonElement).disabled).toBe(false)); fireEvent.click(prepare); fireEvent.click(prepare);
  if (mode === "enabled") {
    await screen.findByRole("region", { name: "私有深研卡" }); expect(posts("/private-research/cards")).toHaveLength(1);
    expect(posts("/material-manifests")).toHaveLength(1);
  } else if (mode === "disabled") {
    await screen.findByText(/私有研究尚未启用，材料未送/); expect(screen.queryByRole("region", { name: "私有深研卡" })).toBeNull();
  } else {
    await screen.findByText(/父稿、材料版本/); expect(posts("/material-manifests")).toHaveLength(0); expect(posts("/private-research/cards")).toHaveLength(0);
  }
  expect(posts("/research-drafts")).toHaveLength(0); expect(posts("/confirm")).toHaveLength(0);
  const sent = fetcher.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => String(init?.body)).join("\n");
  expect(sent).not.toContain("PRIVATE_ARTIFACT_PROSE"); expect(sent).not.toContain("local-judgment");
});
