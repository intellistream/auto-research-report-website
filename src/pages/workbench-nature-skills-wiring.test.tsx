// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WorkbenchAgentWorkspace from "./WorkbenchAgentWorkspace";
import { createComposerDraftStore } from "./workbench-composer-drafts";
import type { WorkbenchAgentWorkspaceProps } from "./WorkbenchAgentWorkspace";
import { WorkbenchApi, type Session } from "./workbench-api";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";
import { NATURE_SKILLS } from "./workbench-agent-skills";
import { readableManifestFixture, researchArtifactsFixture, skillRunPartialFixture, skillRunCompletedFixture, skillRunArtifactFixture, encodeSkillRunEvent, skillRunEventFixture } from "./workbench-skill-runs-fixtures";
import type { ProjectEvidenceItem, SkillRunView } from "./workbench-research-contracts";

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
beforeEach(() => {
  vi.stubGlobal("innerWidth", 1280); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.stubGlobal("EventSource", vi.fn(() => { throw new Error("Use authenticated fetch SSE"); }));
  localStorage.clear(); streams = []; interceptor = undefined; clearPrivate = undefined;
  run = structuredClone(skillRunPartialFixture); evidence = structuredClone(researchArtifactsFixture.evidence); judgments = structuredClone(researchArtifactsFixture.judgments);
  vi.spyOn(WorkbenchApi.prototype, "studies").mockResolvedValue({ items: projects, total: 2, offset: 0, limit: 20 });
  vi.spyOn(WorkbenchApi.prototype, "jobs").mockResolvedValue({ items: [], total: 0, offset: 0, limit: 20 });
  fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input), "https://offline.test"), path = url.pathname, method = init.method ?? "GET";
    const intercepted = interceptor?.(path, init); if (intercepted) return intercepted;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (path === "/api/agent/usage") return json({ track1: {}, track2: {} }); // Usage is independent of this flow.
    if (path === "/api/agent/sessions") return json({ sessions, hasMore: false, total: 2 });
    if (path.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
    if (path === "/api/agent/local-files") return json({ files: [], total: 0, limit: 100, offset: 0 });
    if (path.endsWith("/research-cards")) return json({ sessionId: path.split("/")[4], cards: [] });
    if (/\/sessions\/s[12]$/.test(path)) return json({ ...sessions.find(item => path.endsWith(item.sessionId)), messages: [], turns: [] });
    if (path.endsWith("/evidence") && method === "GET") return json({ items: path.includes("/p1/") ? evidence : [], nextCursor: null });
    if (path.endsWith("/evidence") && method === "POST") { const item = { ...evidence[0], ...body, id: "new-evidence", kind: "local_file", projectId: "p1", revision: 1 }; evidence = [...evidence, item]; return json(item, 201); }
    if (path.includes("/evidence/") && method === "DELETE") { evidence = evidence.filter(item => !path.endsWith(item.id)); return new Response(null, { status: 204 }); }
    if (path.endsWith("/judgments") && method === "GET") return json({ items: path.includes("/p1/") ? judgments : [], nextCursor: null });
    if (path.includes("/judgments/") && method === "PATCH") {
      const previous = judgments.at(-1)!;
      const { expectedRevision: _revision, ...changes } = body;
      const revised = { ...previous, ...changes, revision: previous.revision + 1, supersedesRevision: previous.revision };
      judgments = [...judgments.map(item => ({ ...item, lifecycle: "superseded" as const })), revised]; return json(revised);
    }
    if (path.includes("/judgments/") && method === "DELETE") { judgments = []; return new Response(null, { status: 204 }); }
    if (path.endsWith("/mechanism-matrix")) return json({ items: path.includes("/p1/") ? researchArtifactsFixture.matrix : [] });
    if (path.endsWith("/material-manifests")) {
      const view = structuredClone(readableManifestFixture);
      view.manifest = { ...view.manifest!, query: body.query, mode: body.mode };
      return json(view, 201);
    }
    if (path.endsWith("/confirm-and-start") && method === "POST") { run = { ...run, skillKey: body.skillKey, manifestId: readableManifestFixture.id }; return json(run, 202); }
    if (path.endsWith("/events")) { const stream = openStream(); streams.push(stream); return stream.response; }
    if (path.includes("/artifacts/")) return json(skillRunArtifactFixture);
    if (path.endsWith("/resume")) { run = { ...run, revision: run.revision + 1, state: "completed", nextStage: null, errorCode: null }; return json(run, 202); }
    if (path.endsWith("/cancel")) { run = { ...run, revision: run.revision + 1, state: "cancelled" }; return json(run); }
    if (path.includes("/skill-runs/")) return json(run);
    if (path.endsWith("/turns") && method === "POST") return json({ turnId: "chat-t1", sessionId: "s1", state: "completed", errorCode: null, retryable: false,
      settlementState: "settled", lastEventId: null, eventsUrl: "/api/agent/turns/chat-t1/events", createdAt: stamp, completedAt: stamp, requestedSkill: null });
    throw new Error(`Unexpected offline request: ${method} ${path}`);
  });
  vi.stubGlobal("fetch", fetcher); api = new WorkbenchApi(); api.adoptSession(login);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function Harness({ available = true, overrides = {} }: { available?: boolean; overrides?: Partial<WorkbenchAgentWorkspaceProps> }) {
  const location = useLocation(), navigate = useNavigate();
  return <WorkbenchAgentWorkspace api={api} session={login} available={available} researchSearch={location.search} onNavigate={navigate}
    onArchives={() => undefined} deletedReports={new Set()} onReportDeleted={() => undefined}
    onClearMemory={registerClear} renderReportPanel={() => <p>原报告阅读器</p>} {...overrides} />;
}
const input = () => screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
async function mount(strict = false, overrides: Partial<WorkbenchAgentWorkspaceProps> = {}, researchReady = true) {
  const ui = <MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={overrides} /></MemoryRouter>;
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
async function prepare(label = "精读论文", typed = false) {
  if (!typed) { fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: `@${label}` })); }
  fireEvent.change(input(), { target: { value: `${typed ? `@${label} ` : ""}分析这篇论文的机制与实验` } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/confirm-and-start")).toHaveLength(0);
}
async function confirm() {
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await waitFor(() => expect(streams.length).toBeGreaterThan(0));
  await screen.findByText((_, element) => element?.className === "wb-research-markdown" && element.textContent === skillRunArtifactFixture.markdown.replace(/^# /, "").replace("\n", ""));
}
it.each([false, true])("reconciles an active restored draft against a delayed session index (edited: %s)", async edited => {
  const store = createComposerDraftStore();
  const composer = { text: "已恢复的草稿", selectedSkill: null, references: [] };
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer }], pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  let finish!: (response: Response) => void;
  interceptor = path => path === "/api/agent/sessions" ? new Promise<Response>(resolve => { finish = resolve; })
    : path === "/api/agent/sessions/s1" ? new Promise<Response>(() => {}) : undefined;
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => expect(input().value).toBe("已恢复的草稿"));
  if (edited) fireEvent.change(input(), { target: { value: "请求后的新编辑" } });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  await act(async () => finish(json({ sessions: [sessions[1]], hasMore: false, total: 1 })));
  view.unmount();
  const saved = store.read(store.epoch());
  expect(saved?.parkedDrafts.find(draft => draft.page === "session:s1")?.composer.text).toBe(edited ? "请求后的新编辑" : undefined);
});

it.each([
  { listFirst: true, exists: false, edited: false, keep: false },
  { listFirst: false, exists: false, edited: false, keep: false },
  { listFirst: true, exists: true, edited: false, keep: true },
  { listFirst: true, exists: false, edited: true, keep: true },
])("reconciles a restored active session with list and navigation ordering: $listFirst $exists $edited", async ({ listFirst, exists, edited, keep }) => {
  const store = createComposerDraftStore();
  store.save(store.epoch(), { parkedDrafts: [{ projectId: "p1", page: "session:s1", composer: { text: "历史草稿", selectedSkill: null, references: [] } }], pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  let finish!: (response: Response) => void;
  interceptor = path => path === "/api/agent/sessions" ? new Promise<Response>(resolve => { finish = resolve; })
    : path === "/api/agent/sessions/s1" ? new Promise<Response>(() => {}) : undefined;
  function Switch() { const navigate = useNavigate(), location = useLocation(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><button onClick={() => navigate(-1)}>返回测试会话</button><output data-testid="test-location">{location.search}</output><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => expect(input().value).toBe("历史草稿"));
  const resolve = async () => { await act(async () => finish(json({ sessions: exists ? sessions : [sessions[1]], hasMore: false, total: exists ? 2 : 1 }))); };
  if (listFirst) await resolve();
  if (edited) fireEvent.change(input(), { target: { value: "新编辑" } });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  if (!listFirst) await resolve();
  fireEvent.click(screen.getByRole("button", { name: "返回测试会话" }));
  await waitFor(() => expect(screen.getByTestId("test-location").textContent).toContain("session=s1"));
  await waitFor(() => expect(input().value).toBe(keep ? (edited ? "新编辑" : "历史草稿") : ""));
  view.unmount();
  expect(store.read(store.epoch())?.parkedDrafts.find(draft => draft.page === "session:s1")?.composer.text).toBe(keep ? (edited ? "新编辑" : "历史草稿") : undefined);
});

it("keeps the missing-session decision when a different project is removed", async () => {
  const store = createComposerDraftStore();
  store.save(store.epoch(), { parkedDrafts: [
    { projectId: "p1", page: "session:s1", composer: { text: "已删会话草稿", selectedSkill: null, references: [] } },
    { projectId: "p2", page: "session:s2", composer: { text: "已删项目草稿", selectedSkill: null, references: [] } },
  ], pendingTurns: new Map(), unresolved: new Map(), researchSources: {}, pendingNature: new Map() });
  let finishProjects!: (value: Awaited<ReturnType<WorkbenchApi["studies"]>>) => void;
  vi.mocked(WorkbenchApi.prototype.studies).mockImplementation(() => new Promise(resolve => { finishProjects = resolve; }));
  interceptor = path => path === "/api/agent/sessions" ? json({ sessions: [], hasMore: false, total: 0 })
    : path === "/api/agent/sessions/s1" ? new Promise<Response>(() => {}) : undefined;
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p1")}>切换测试项目</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => expect(input().value).toBe("已删会话草稿"));
  await waitFor(() => expect(typeof finishProjects).toBe("function"));
  await act(async () => finishProjects({ items: [projects[0]], total: 1, offset: 0, limit: 20 }));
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
    if (path === "/api/agent/sessions") return new Promise<Response>(resolve => { finish = resolve; });
    if (path === "/api/agent/sessions/s1") { detailReturned = true; return json({ ...sessions[0], messages: [], turns: [] }); }
    return undefined;
  };
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await waitFor(() => { expect(detailReturned).toBe(true); expect(input().value).toBe("仍存在的会话草稿"); expect(input().disabled).toBe(false); });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  await act(async () => finish(json({ sessions: [sessions[1]], hasMore: false, total: 1 })));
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

it("forgets a deleted session and its unresolved ordinary turn after a complete index", async () => {
  const store = createComposerDraftStore();
  const first = await mount(false, { composerDraftStore: store }, false);
  interceptor = path => path.endsWith("/sessions/s1/turns") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.change(input(), { target: { value: "未决普通消息" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("button", { name: "核实原请求" });
  first.unmount();
  expect(store.read(store.epoch())?.pendingTurns.has("s1")).toBe(true);
  let finish!: (response: Response) => void;
  interceptor = path => path === "/api/agent/sessions" ? new Promise<Response>(resolve => { finish = resolve; })
    : path === "/api/agent/sessions/s1" ? new Promise<Response>(() => {}) : undefined;
  function Switch() { const navigate = useNavigate(); return <><button onClick={() => navigate("/research?project=p2&session=s2")}>切换测试会话</button><Harness overrides={{ composerDraftStore: store }} /></>; }
  const second = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Switch /></MemoryRouter>);
  await screen.findByRole("button", { name: "核实原请求" });
  fireEvent.click(screen.getByRole("button", { name: "切换测试会话" }));
  await waitFor(() => expect(input().value).toBe(""));
  await act(async () => finish(json({ sessions: [sessions[1]], hasMore: false, total: 1 })));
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
    if (path === "/api/agent/sessions") {
      if (++listCount === 1) return new Promise<Response>(resolve => { finish = resolve; });
      return json({ sessions: [{ ...sessions[0], title: "改名会话", studyId: "p2" }, sessions[1]], hasMore: false, total: 2 });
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
  await act(async () => finish(json({ sessions: [sessions[1]], hasMore: false, total: 1 })));
  expect(input().value).toBe("移动后的草稿");
  view.unmount();
  expect(store.read(store.epoch())?.parkedDrafts.find(draft => draft.page === "session:s1")).toMatchObject({ projectId: "p2", composer: { text: "移动后的草稿" } });
});

it("labels direct runs from the selected evidence and reuses the post-selection refresh", async () => {
  await mount(false, {}, false);
  await prepare();
  expect(within(screen.getByRole("region", { name: "材料确认清单" })).getByText("example/research#42")).toBeTruthy();
  await confirm();
  expect(document.querySelector(".wb-receipts summary")?.textContent).toContain("工程 PR");
  expect(collectionReads()).toHaveLength(1);
  expect(String(collectionReads()[0][0])).toContain("/evidence");
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
  await waitFor(() => expect(collectionReads()).toHaveLength(4));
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
  if (compare) fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
  await waitFor(() => expect(collectionReads()).toHaveLength(compare ? 3 : 2));
  fireEvent.click(screen.getByRole("tab", { name: "当前成果" })); visit();
  expect(collectionReads()).toHaveLength(compare ? 3 : 2);
});
it("prepares a Nature Skill directly from the default report tab and updates the evidence count on demand", async () => {
  await mount(false, {}, false); expect(collectionReads()).toHaveLength(0);
  await prepare("精读论文", true);
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  expect(posts("/material-manifests")).toHaveLength(1); expect(posts("/confirm-and-start")).toHaveLength(0);
  await confirm(); expect(posts("/confirm-and-start")).toHaveLength(1);
});
it.each(Object.entries(NATURE_SKILLS))("wires @%s through a real workspace, manifest, run, SSE and two tabs", async (key, skill) => {
  await mount(); await prepare(skill.label, key === "review_diagnosis");
  const payload = JSON.parse(String(posts("/material-manifests")[0][1]?.body));
  expect(payload.mode).toBe("local_skill"); expect(payload.projectId).toBe("p1"); expect(payload.selections).toHaveLength(3);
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
  await screen.findByText("2099-01-01T01:00:00Z"); expect(screen.getByText("causal_chain_reading")).toBeTruthy();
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
  await screen.findByText("已完成", { selector: "strong" }); expect(posts("/resume")).toHaveLength(1);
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
it("uses the backend's private/public material contract for a mixture of all five evidence kinds", async () => {
  const expectedUses = { local_file: "private_context", report_excerpt: "private_context", daily: "public_lookup", topic: "public_lookup", arxiv: "public_lookup" };
  evidence = (Object.keys(expectedUses) as ProjectEvidenceItem["kind"][]).map(kind => ({ ...evidence[0], id: `mixed-${kind}`, kind }));
  render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness /></MemoryRouter>);
  await waitFor(() => expect(input().disabled).toBe(false)); await prepare();
  const selections = JSON.parse(String(posts("/material-manifests")[0][1]?.body)).selections;
  expect(selections).toEqual(Object.entries(expectedUses).map(([kind, expectedUse]) => ({ evidenceId: `mixed-${kind}`, pinnedRevision: evidence[0].pinnedRevision, expectedUse })));
  expect(posts("/confirm-and-start")).toHaveLength(0);
});
it.each([
  { code: "billing_reconciliation_required" }, { code: "unknown_pending" },
  { code: "state_conflict", reason: "billing_reconciliation_required" },
  { code: "manifest_rebuild_required", reason: "billing_reconciliation_required", rebuildRequired: true },
])("keeps a single billing notice, the material card and its request key after %j", async detail => {
  await mount(); await prepare(); const manifestPosts = posts("/material-manifests").length;
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? json({ detail }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  const message = "费用待核销，请稍候或联系核销；请勿重复重建确认卡。";
  expect((await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert")).textContent).toBe(message);
  expect(screen.getAllByText(message)).toHaveLength(1); expect(document.body.textContent).not.toContain("此确认卡已失效");
  expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull(); expect(posts("/material-manifests")).toHaveLength(manifestPosts);
  expect(posts("/confirm-and-start")).toHaveLength(1); expect(posts("/turns")).toHaveLength(0);
  const first = JSON.parse(String(posts("/confirm-and-start")[0][1]?.body));
  // A later explicit retry after reconciliation still addresses the original attempt.
  interceptor = undefined; await confirm();
  expect(JSON.parse(String(posts("/confirm-and-start")[1][1]?.body))).toEqual(first); expect(posts("/material-manifests")).toHaveLength(manifestPosts);
});
it("rebuilds an actually stale manifest without retaining a contradictory notice", async () => {
  await mount(); await prepare();
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST"
    ? json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await screen.findByRole("button", { name: "重建确认卡" }); expect(document.body.textContent).not.toContain("检查网络");
  expect(document.body.textContent).not.toContain("费用待核销");
  interceptor = path => {
    if (!path.endsWith("/material-manifests")) return;
    const rebuilt = structuredClone(readableManifestFixture); rebuilt.id = "rebuilt-m2"; rebuilt.manifest!.id = rebuilt.id;
    return json(rebuilt, 201);
  };
  fireEvent.click(screen.getByRole("button", { name: "重建确认卡" }));
  await screen.findByRole("button", { name: "确认并开始分析" }); expect(posts("/material-manifests")).toHaveLength(2);
});
it("shows only a connection notice for a real no-response confirmation and preserves its request key", async () => {
  await mount(); await prepare();
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST" ? Promise.reject(new TypeError("offline")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  expect((await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert")).textContent).toContain("检查网络");
  expect(screen.queryByRole("button", { name: "重建确认卡" })).toBeNull();
  const first = JSON.parse(String(posts("/confirm-and-start")[0][1]?.body)); interceptor = undefined; await confirm();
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
  await mount(); await prepare(); await confirm(); fireEvent.change(input(), { target: { value: "PRIVATE DRAFT" } });
  if (reason === "logout") act(() => { clearPrivate!(); });
  else if (reason === "401") {
    interceptor = path => path.includes("/skill-runs/") ? json({ detail: { code: "unauthenticated" } }, 401) : undefined;
    await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "partial", nextStage: "synthesis", errorCode: null }, 9, 9))); });
    await screen.findByText("私人工作区已清空，请重新确认登录状态。");
  } else await act(async () => { streams.at(-1)!.send(encodeSkillRunEvent(skillRunEventFixture("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 9, 9))); });
  await waitFor(() => expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]));
  expect(document.body.textContent).not.toContain("PRIVATE DRAFT"); expect((screen.queryByRole("textbox", { name: "消息" }) as HTMLTextAreaElement | null)?.value ?? "").not.toContain("PRIVATE DRAFT");
  if (reason === "source.revoked") {
    fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
    await waitFor(() => expect(input().disabled).toBe(false)); expect(input().value).toBe("");
  }
  expect(localStorage.length).toBe(0);
});
it("keeps ordinary chat on /turns and deep research on the existing confirmation chain", async () => {
  await mount(); fireEvent.change(input(), { target: { value: "普通问答" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(posts("/turns")).toHaveLength(1)); expect(posts("/material-manifests")).toHaveLength(0);
  await waitFor(() => expect(input().disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "选择技能与引用" })); fireEvent.click(screen.getByRole("option", { name: "@深度研究" }));
  fireEvent.change(input(), { target: { value: "研究高性能计算" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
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
  fireEvent.click(screen.getByText("加入项目证据"));
  fireEvent.change(screen.getByRole("textbox", { name: "来源标识" }), { target: { value: "local_file:new-pdf" } });
  fireEvent.change(screen.getByRole("textbox", { name: "固定版本" }), { target: { value: "parse-new" } });
  fireEvent.click(screen.getByRole("button", { name: "加入证据" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("4"));
  await prepare(); const request = JSON.parse(String(posts("/material-manifests")[0][1]?.body));
  expect(request.selections).toContainEqual({ evidenceId: "new-evidence", pinnedRevision: "parse-new", expectedUse: "private_context" });
});
it("pins an explicitly referenced local PDF before preparing the material card", async () => {
  await mount(false, { initialSelection: { id: "pdf-selection", quote: "", reference: { id: "local:new-pdf", kind: "local_file", fileId: "new-pdf", parseVersion: "parse-new", label: "我的 PDF" } } });
  await prepare(); const added = posts("/evidence"); expect(added).toHaveLength(1);
  expect(JSON.parse(String(added[0][1]?.body))).toMatchObject({ sourceKey: "local_file:new-pdf", pinnedRevision: "parse-new", locator: { parseVersion: "parse-new", locationId: null, page: null } });
  const request = JSON.parse(String(posts("/material-manifests")[0][1]?.body)); expect(request.selections).toHaveLength(4);
});
it("saves scientific revisions while showing one current editor and its history", async () => {
  await mount(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  fireEvent.change(screen.getByRole("textbox", { name: "判断内容" }), { target: { value: "经过证据核查的新科学判断" } });
  fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
  await waitFor(() => expect(judgments).toHaveLength(2));
  await screen.findByText("经过证据核查的新科学判断", { selector: ".wb-claim" });
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  await waitFor(() => expect(screen.getAllByRole("textbox", { name: "判断内容" })).toHaveLength(1));
  const update = fetcher.mock.calls.find(([, init]) => init?.method === "PATCH");
  expect(JSON.parse(String(update?.[1]?.body))).toMatchObject({ claim: "经过证据核查的新科学判断", readiness: "draft", expectedRevision: researchArtifactsFixture.judgments[0].revision });
});
it("privacy-deletes a judgment and clears dependent workspace caches", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
   fireEvent.click(screen.getByRole("button", { name: "隐私彻底删除" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "确认隐私删除" })).getByRole("button", { name: "永久删除" }));
  await waitFor(() => expect(judgments).toHaveLength(0));
  await waitFor(() => expect(document.body.textContent).not.toContain(skillRunArtifactFixture.markdown.split("\n")[1]));
  expect(screen.queryByRole("textbox", { name: "判断内容" })).toBeNull(); expect(input().value).toBe("");
});
it("drops a delayed manifest after the user switches project", async () => {
  await mount(); let finish!: (response: Response) => void;
  interceptor = path => path.endsWith("/material-manifests") ? new Promise(resolve => { finish = resolve; }) : undefined;
  fireEvent.change(input(), { target: { value: "@定义问题 项目 A 的问题" } }); fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(finish).toBeTruthy()); fireEvent.click(screen.getByRole("button", { name: "项目 p2" }));
  await act(async () => { finish(json(readableManifestFixture, 201)); });
  expect(screen.queryByRole("region", { name: "材料确认清单" })).toBeNull(); expect(posts("/confirm-and-start")).toHaveLength(0);
});
it("clears the active project's artifacts and draft when the project is deleted", async () => {
  await mount(); await prepare(); await confirm(); fireEvent.change(input(), { target: { value: "DELETED PROJECT DRAFT" } });
  vi.spyOn(api, "deleteStudy").mockResolvedValue({ studyId: "p1", deleteState: "complete", affectedReportIds: [], failedReportIds: [] });
  vi.mocked(api.studies).mockResolvedValue({ items: [projects[1]], total: 1, offset: 0, limit: 20 });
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
    {location.pathname === "/research" && <Harness overrides={{ composerDraftStore: store }} />}</>;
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
    if (path === "/api/agent/sessions" && (init.method ?? "GET") === "GET") return delayed;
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
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("heading", { name: "已提交，正在确认" });
  const key = new Headers(posts("/turns")[0][1]?.headers).get("Idempotency-Key");
  fireEvent.click(screen.getByRole("button", { name: "跳到一" }));
  await act(async () => { release(json({ sessions: [sessions[0]], hasMore: false, total: 1 })); });
  fireEvent.click(screen.getByRole("button", { name: "跳到二" }));
  await screen.findByRole("heading", { name: "已提交，正在确认" });
  expect(input().value).toBe("新会话未决消息");
  expect(input().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "核实原请求" }));
  await waitFor(() => expect(posts("/turns")).toHaveLength(2));
  expect(new Headers(posts("/turns")[1][1]?.headers).get("Idempotency-Key")).toBe(key);
  expect(posts("/turns")[1][1]?.body).toBe(posts("/turns")[0][1]?.body);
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
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  const original = posts("/confirm-and-start")[0][1]?.body;
  await leaveAndReturn(); await screen.findByRole("button", { name: "核实原科研运行" });
  await leaveAndReturn(); await screen.findByRole("button", { name: "核实原科研运行" });
  expect(input().disabled).toBe(true); expect(posts("/confirm-and-start")).toHaveLength(1);
  interceptor = (path, init) => path.endsWith("/confirm-and-start") && init.method === "POST"
    ? json({ detail: { code: "stage_executor_unavailable" } }, 503) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "沿用原确认继续启动" }));
  await screen.findByText("科研执行器尚未接入，暂时无法启动或恢复。");
  expect(input().disabled).toBe(true); expect(posts("/confirm-and-start")[1][1]?.body).toBe(original);
  interceptor = undefined;
  fireEvent.click(screen.getByRole("button", { name: "沿用原确认继续启动" }));
  await waitFor(() => expect(posts("/confirm-and-start")).toHaveLength(3));
  expect(posts("/confirm-and-start")[2][1]?.body).toBe(original);
  await waitFor(() => expect(input().value).toBe(""));
  expect(posts("/material-manifests")).toHaveLength(1);
  expect(posts("/turns")).toHaveLength(0);
});
it.each(["same-mount", "route-return"] as const)("resolves a stale unknown Nature start without replaying it again: %s", async mode => {
  await mountNatureRoute(); await prepare(); const draft = input().value;
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  const original = posts("/confirm-and-start")[0][1]?.body;
  if (mode === "route-return") await leaveAndReturn();
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: mode === "same-mount" ? "确认并开始分析" : "沿用原确认继续启动" }));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? Promise.reject(new TypeError("lost resolution")) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "核实并处置原科研运行" }));
  await screen.findByText("连接中断，请重新读取持久状态。");
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "核实并处置原科研运行" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft);
  expect(posts("/confirm-and-start")).toHaveLength(2);
  expect(posts("/resolve-start").map(([, init]) => init?.body)).toEqual([original, original]);
  await leaveAndReturn();
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(input().value).toBe(draft);
  interceptor = undefined;
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("region", { name: "材料确认清单" });
  expect(posts("/material-manifests")).toHaveLength(2);
});

it("recovers an already started Nature run after a stale replay and never starts another", async () => {
  await mountNatureRoute(); await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  await leaveAndReturn();
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "manifest_rebuild_required", reason: "source_revision_changed", rebuildRequired: true } }, 409)
    : path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "沿用原确认继续启动" }));
  fireEvent.click(await screen.findByRole("button", { name: "核实并处置原科研运行" }));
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
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  const original = posts("/confirm-and-start")[0][1]?.body;
  if (mode === "route-return") await leaveAndReturn();
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "quota_exceeded" } }, 409) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: mode === "same-mount" ? "确认并开始分析" : "沿用原确认继续启动" }));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "核实并处置原科研运行" }));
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
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  const original = posts("/confirm-and-start")[0][1]?.body;
  await leaveAndReturn();
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [],
    nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => path.endsWith("/confirm-and-start")
    ? json({ detail: { code: "request_key_conflict" } }, 409)
    : path.endsWith("/resolve-start") ? json({ state: "started", run })
    : path.includes("/skill-runs/") ? mode === "hanging-get" ? new Promise<Response>(() => undefined)
      : Promise.reject(new TypeError("detail GET failed")) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "沿用原确认继续启动" }));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  // Load old project content before the receipt. It must be erased even when
  // the subsequent detail transport is unavailable.
  fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
  await waitFor(() => expect(screen.getByLabelText("项目 p1 证据条数").textContent).toBe("3"));
  fireEvent.click(await screen.findByRole("button", { name: "核实并处置原科研运行" }));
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
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  const original = posts("/confirm-and-start")[0][1]?.body;
  interceptor = path => path.endsWith("/confirm-and-start") || path.endsWith("/resolve-start")
    ? json({ detail: { code: "request_key_conflict" } }, 409) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  fireEvent.click(await screen.findByRole("button", { name: "核实并处置原科研运行" }));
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
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  const original = posts("/confirm-and-start")[0][1]?.body;
  if (mode === "route-return") await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? Promise.reject(new TypeError("lost resolution")) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "核实原科研运行" }));
  await screen.findByText("连接中断，请重新读取持久状态。");
  expect(screen.queryByRole("button", { name: "确认并开始分析" })).toBeNull();
  expect(screen.queryByRole("button", { name: "沿用原确认继续启动" })).toBeNull();
  expect(input().disabled).toBe(true);
  await leaveAndReturn();
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "核实并处置原科研运行" }));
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
  const sameProject = (path: string) => path === "/api/agent/sessions"
    ? json({ sessions: [sessions[0], otherSession], hasMore: false, total: 2 })
    : path.endsWith("/sessions/s2") ? json({ ...otherSession, messages: [], turns: [] }) : undefined;
  interceptor = sameProject;
  await mountNatureRoute(store); await prepare();
  interceptor = path => sameProject(path) ?? (path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost receipt")) : undefined);
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [],
    nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => sameProject(path) ?? (path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined);
  fireEvent.click(await screen.findByRole("button", { name: "核实原科研运行" }));
  await screen.findByText("来源或访问已撤销，已清除项目正文、运行态和草稿。");
  await leaveAndReturn();
  fireEvent.click(await screen.findByRole("button", { name: "同项目第二对话" }));
  await screen.findByRole("button", { name: "核实并处置原科研运行" });
  expect(input().disabled).toBe(true);
  expect(input().value).toBe("");
  expect(document.body.textContent).not.toContain("OTHER PRIVATE DRAFT");
  interceptor = path => sameProject(path) ?? (path.endsWith("/resolve-start") ? json({ state: "not_started", run: null }) : undefined);
  fireEvent.click(screen.getByRole("button", { name: "核实并处置原科研运行" }));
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
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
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
      if (path === "/api/agent/sessions") {
        served = true;
        return json({ sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), hasMore: false, total: 2 });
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
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  if (stale) interceptor = path => path === "/api/agent/sessions"
    ? json({ sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), hasMore: false, total: 2 }) : undefined;
  await leaveAndReturn();
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [],
    nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "核实原科研运行" }));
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
  interceptor = path => path.endsWith("/sessions/s2/turns") ? Promise.reject(new TypeError("still offline")) : undefined;
  await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(retry);
  await waitFor(() => expect(posts("/turns")).toHaveLength(2));
  const replay = posts("/turns")[1][1]!;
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
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("button", { name: "核实原请求" });
  const key = new Headers(posts("/turns")[0][1]!.headers).get("Idempotency-Key");
  fireEvent.click(screen.getByRole("button", { name: "会话 p1" }));
  await waitFor(() => expect(input().disabled).toBe(false));
  // Model the other tab moving the session to independent before the old
  // project list response arrives. null is an explicit owner, not unknown.
  interceptor = path => path === "/api/agent/sessions"
    ? json({ sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), hasMore: false, total: 2 }) : undefined;
  await leaveAndReturn(() => {
    const saved = store.read(store.epoch())!;
    saved.pendingTurns.get("s2")!.projectId = null;
    saved.unresolved.get("s2")!["turn:s2"].projectId = null;
    saved.parkedDrafts.find(draft => draft.page === "session:s2")!.projectId = null;
  });
  await prepare();
  interceptor = path => path.endsWith("/confirm-and-start") ? Promise.reject(new TypeError("lost Nature receipt")) : undefined;
  fireEvent.click(screen.getByRole("button", { name: "确认并开始分析" }));
  await within(screen.getByRole("region", { name: "材料确认清单" })).findByRole("alert");
  interceptor = path => path === "/api/agent/sessions"
    ? json({ sessions: sessions.map(item => item.sessionId === "s2" ? { ...item, studyId: "p1" } : item), hasMore: false, total: 2 }) : undefined;
  await leaveAndReturn();
  run = { ...run, state: "revoked", sourceRedacted: true, errorCode: "source_revoked", completedStages: [], nextStage: null, artifacts: [], receipts: [] };
  interceptor = path => path.endsWith("/resolve-start") ? json({ state: "started", run }) : undefined;
  fireEvent.click(await screen.findByRole("button", { name: "核实原科研运行" }));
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
    if (path === "/api/agent/sessions") return json({ sessions: missing ? [sessions[1]] : sessions.map(item => item.sessionId === "s1" ? { ...item, studyId: "p1" } : item), total: missing ? 1 : 2, hasMore: false });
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
  await screen.findByText("加载失败，请稍后重试");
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

      fireEvent.click(screen.getByRole("button", { name: "修订" }));
      expect(screen.getByRole("textbox", { name: "判断内容" }).textContent).toBe(untrustedScientificText);
    } else expect(screen.getAllByText(untrustedScientificText).length).toBeGreaterThan(0);
  }
  const panel = screen.getByRole("tabpanel", { name: surface === "artifact" ? "当前成果" : "项目资料" });
  expect(panel.textContent).toContain(untrustedScientificText); expect(panel.querySelectorAll("script,img,a")).toHaveLength(0);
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
  expect(JSON.parse(String(posts("/evidence")[0][1]?.body))).toEqual({ sourceKey: "local_file:private-pdf", pinnedRevision: "parse-v1",
    locator: { parseVersion: "parse-v1", locationId: "reader-l42", page: 6, section: null } });
});

it.each(["project", "revoked", "late-project", "late-revoked", "late-close", "inflight-project", "inflight-revoked"] as const)(
  "discards private transfers and pending quota checks on %s", async mode => {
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
  fireEvent.click(screen.getByRole("button", { name: "重新读取运行状态" }));
  await screen.findByText("已完成");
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

it.each([
  ["full duplicate", "full"], ["partial duplicate", "partial"],
  ["deleted session", "deleted"], ["normal pagination", "normal"], ["missing total", "missing-total"], ["changing total", "changing-total"], ["total without hasMore", "no-has-more"],
])("reconciles only a complete session index: %s", async (_, scenario) => {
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
    if (path !== "/api/agent/sessions") return undefined;
    calls++;
    if (calls === 1) return json({ sessions: rows, total: scenario === "missing-total" ? undefined : 102, hasMore: scenario === "no-has-more" ? undefined : true });
    const second = scenario === "full" ? [rows[0], rows[1]] : scenario === "partial" ? [rows[0], { ...sessions[0], sessionId: "list-101" }]
      : [{ ...sessions[0], sessionId: "list-100" }, { ...sessions[0], sessionId: scenario === "normal" ? "missing" : "list-101" }];
    return json({ sessions: second, total: scenario === "missing-total" ? undefined : scenario === "changing-total" ? 101 : 102, hasMore: scenario === "no-has-more" ? undefined : false });
  };
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
  await waitFor(() => expect(calls).toBe(2));
  await screen.findByRole("button", { name: "list-0" });
  view.unmount();
  const saved = store.read(store.epoch())!;
  const deleted = scenario === "deleted" || scenario === "no-has-more";
  expect(saved.parkedDrafts.some(item => item.page === "session:missing")).toBe(!deleted);
  expect(saved.pendingTurns.get("missing")?.idempotencyKey).toBe(deleted ? undefined : key);
  expect(saved.unresolved.get("missing")?.["turn:missing"]?.idempotencyKey).toBe(deleted ? undefined : key);
});

it.each(["drift", "stable", "deleted"] as const)("keeps project state only when the project index is authoritative: %s", async scenario => {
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
  vi.mocked(api.studies).mockImplementation(async offset => offset === 0
    ? { items: first, total: scenario === "deleted" ? 20 : 21, offset: 0, limit: 20 }
    : { items: scenario === "stable" ? [projects[1]] : [], total: scenario === "stable" ? 21 : 20, offset: 20, limit: 20 });
  const view = render(<MemoryRouter initialEntries={["/research?project=p1&session=s1"]}><Harness overrides={{ composerDraftStore: store }} /></MemoryRouter>);
  await screen.findByRole("button", { name: "extra-0" });
  expect(vi.mocked(api.studies)).toHaveBeenCalledTimes(scenario === "deleted" ? 1 : 2);
  view.unmount();
  const saved = store.read(store.epoch())!, deleted = scenario === "deleted";
  expect(saved.parkedDrafts.some(draft => draft.projectId === "p2")).toBe(!deleted);
  expect(saved.pendingTurns.get("s2")?.idempotencyKey).toBe(deleted ? undefined : "ordinary-key");
  expect(saved.unresolved.get("s2")?.["turn:s2"]?.idempotencyKey).toBe(deleted ? undefined : "ordinary-key");
  expect(saved.pendingNature.get("s2")?.payload.requestKey).toBe(deleted ? undefined : "nature-key");
  expect(saved.researchSources.callB?.snapshot.text).toBe(deleted ? undefined : composer.text);
});
