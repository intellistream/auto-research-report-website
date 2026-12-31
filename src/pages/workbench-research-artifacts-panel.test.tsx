import sparse from "./__fixtures__/quality-diag-report.json";
import { useRef } from "react";
import { useDrawerFocus } from "./workbench-reader-state";
import { parseStructuredReport } from "./workbench-report-model";
import { WorkbenchStructuredReport } from "./WorkbenchStructuredReport";
import WorkbenchNoteEditor from "./WorkbenchNoteEditor";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchSkillRunsApi, createProjectEpochGuard, type ProjectEpochToken, type StageVerification, verificationMessages } from "./workbench-skill-runs-api";
import { groupSkillOutputs, WorkbenchSkillRunPanel, waitForSkillRunReconnect } from "./WorkbenchSkillRunPanel";
import { WorkbenchResearchArtifactsPanel, type WorkbenchResearchArtifactsPanelProps } from "./WorkbenchResearchArtifactsPanel";
import { renderSafeSkillMarkdown } from "./WorkbenchResearchMarkdown";
import { WorkbenchMaterialManifestCard } from "./WorkbenchMaterialManifestCard";
import {
  encodeSkillRunEvent as encode, skillRunEventFixture as event, researchArtifactsFixture as data,
  skillRunArtifactFixture as artifact, skillRunPartialFixture as partial, skillRunCompletedFixture as completed,
  skillRunOutlineFixture as outline, skillRunManifestFixture as manifest,
} from "./workbench-skill-runs-fixtures";
import type { SkillArtifact, SkillRunView } from "./workbench-research-contracts";
import type { ResearchFeed } from "./workbench-research-turns";
import WorkbenchReportPanel from "./WorkbenchReportPanel";
import type { WorkbenchApi } from "./workbench-api";

// Restore spies on fake timer functions before restoring the real clock.
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>, closed = false;
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel() { closed = true; } }),
    { headers: { "Content-Type": "text/event-stream" } });
  return { response, send(wire: string) { if (!closed) controller.enqueue(new TextEncoder().encode(wire)); }, close() { if (!closed) { closed = true; controller.close(); } } };
}
function server(input: { run?: SkillRunView; artifacts?: SkillArtifact[]; resumeStatus?: number; errorCode?: string } = {}) {
  let run = structuredClone(input.run ?? partial);
  const artifacts = input.artifacts ?? [artifact, outline], streams: ReturnType<typeof openStream>[] = [];
  const stageCalls: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (path, init) => {
    const url = String(path);
    if (url.endsWith("/events")) { const stream = openStream(); streams.push(stream); return stream.response; }
    if (url.includes("/verification")) return json(null);
    if (url.includes("/artifacts/")) return json(artifacts.find(item => url.endsWith(`/${item.id}`)));
    if (url.endsWith("/resume")) {
      if (input.resumeStatus) return json({ detail: { code: input.errorCode ?? "stage_executor_unavailable" } }, input.resumeStatus);
      // Deterministic fake stage executor: completed stages are never called again.
      stageCalls.push(...completed.completedStages.filter(stage => !run.completedStages.includes(stage)));
      run = structuredClone(completed); return json(run, 202);
    }
    if (url.endsWith("/cancel")) { run = { ...run, state: "cancelled", revision: run.revision + 1, errorCode: "cancelled" }; return json(run); }
    return json(run);
  });
  const api = new WorkbenchSkillRunsApi({ getCsrfToken: () => "csrf", currentAuthEpoch: () => 1 }, { fetchImpl });
  return { api, fetchImpl, streams, stageCalls, setRun(value: SkillRunView) { run = value; } };
}
const panelProps = (api: WorkbenchSkillRunsApi): WorkbenchResearchArtifactsPanelProps => ({
  projectId: "p1", authzEpoch: 1, revocationEpoch: 0, data, skillRunsApi: api, canWrite: true,
});
const standalone = (api: WorkbenchSkillRunsApi) => <WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={api} canWrite />;
const clickSkillTab = () => fireEvent.click(screen.getByRole("tab", { name: "当前成果" }));
const openRunDetails = () => {
  const toggle = screen.getByRole("button", { name: "溯源与详情" });
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
  return toggle;
};

describe("two-row research header and unified provenance drawer", () => {
  const ready = { ...artifact, state: "ready" as const, markdown: "## 核心结论\n直接回答研究问题。\n## 依据\n保留真实适用条件。" };
  const run = { ...completed, workflowVersion: "research-v2", artifacts: [{ ...completed.artifacts[0], state: "ready" as const }] };

  it("puts navigation and controls in one row and reading actions in the second", async () => {
    const mock = server({ run, artifacts: [ready] });
    const view = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)}
      headerActions={<><button>全屏阅读</button><button>关闭报告栏</button></>} />);
    await screen.findByRole("heading", { name: "核心结论" });
    const primary = view.container.querySelector('[data-header-row="primary"]')!;
    const reading = view.container.querySelector('[data-header-row="reading"]')!;
    expect(view.container.querySelectorAll('[data-header-row="primary"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-header-row="reading"]')).toHaveLength(1);
    expect(within(primary as HTMLElement).getByRole("tab", { name: "当前成果" })).toBeTruthy();
    expect(within(primary as HTMLElement).getByText("完整成稿")).toBeTruthy();
    expect(within(primary as HTMLElement).getByRole("button", { name: "溯源与详情" })).toBeTruthy();
    expect(within(primary as HTMLElement).getByRole("button", { name: "关闭报告栏" })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "切换成果" })).toBeNull();
    expect(within(reading as HTMLElement).getByRole("button", { name: "复制 Markdown" })).toBeTruthy();
    expect(within(reading as HTMLElement).queryByText("导出")).toBeNull();
    expect(screen.getByRole("link", {name: "Markdown"}).closest("footer")).toBeTruthy();
    expect(screen.getByRole("link", {name: "PPTX"}).closest("footer")).toBeTruthy();
    expect(view.container.querySelector(".wb-skill-artifact > .wb-draft-boundary")).toBeNull();
    expect(screen.getAllByText("完整成稿")).toHaveLength(1);
  });

  it("keeps chips, reading limits, progress and receipts out of the closed header", async () => {
    const mock = server({ run, artifacts: [ready] });
    const view = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />);
    await screen.findByRole("heading", { name: "核心结论" });
    const toggle = screen.getByRole("button", { name: "溯源与详情" });
    const drawer = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(drawer.hidden).toBe(true);
    expect(view.container.querySelectorAll(".wb-chip").length).toBeGreaterThan(0);
    for (const chip of view.container.querySelectorAll(".wb-chip")) expect(drawer.contains(chip)).toBe(true);
    expect(toggle.querySelector(".wb-chip")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新读取运行状态" })).toBeNull();
    fireEvent.click(toggle);
    for (const name of ["来源与阅读范围", "过程与费用", "核验与历史版本"]) expect(screen.getByRole("region", { name })).toBeTruthy();
    expect(screen.getByRole("list", { name: "阅读局限" }).textContent).toContain("视觉未核查");
    expect(screen.getByRole("list", { name: "研究进度" })).toBeTruthy();
    const refresh = screen.getByRole("button", { name: "重新读取运行状态" }); refresh.focus();
    fireEvent.keyDown(refresh, { key: "Escape" });
    expect(drawer.hidden).toBe(true); expect(document.activeElement).toBe(toggle);
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it.each(["partial", "failed", "cost_unknown"])("keeps %s visible while provenance is closed", async mode => {
    const state = mode === "partial" ? "partial" : "failed";
    const mock = server({ run: { ...run, state, errorCode: mode === "cost_unknown" ? mode : mode === "failed" ? "stage_timeout" : null }, artifacts: [ready] });
    render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />);
    await screen.findByRole("heading", { name: "核心结论" });
    expect(screen.getByRole("button", { name: "溯源与详情" }).getAttribute("aria-expanded")).toBe("false");
    const status = screen.getByText(mode === "partial" ? "阶段草稿" : "失败", { selector: "strong.wb-state" });
    expect(status.closest("[hidden]")).toBeNull();
    expect(screen.queryByText("完整成稿", { selector: "strong.wb-state" })).toBeNull();
    if (mode !== "partial") expect(screen.getAllByRole("alert").some(alert => !alert.closest("[hidden]"))).toBe(true);
    if (mode === "cost_unknown") expect(screen.getByText(/实际费用暂未知/).closest("[hidden]")).toBeNull();
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("keeps the receipt with exports and focuses the actual cost breakdown on demand", async () => {
    const mock = server({ run, artifacts: [ready] });
    vi.spyOn(mock.api, "getCharges").mockResolvedValue({ runId: run.id, revision: run.revision, budget: null,
      attempts: [{ stage: "ingest_evidence", attempt: 1, status: "settled", amountNusd: "79250000" }] });
    render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />);
    const costs = await screen.findByRole("button", { name: "已扣 0.07925 USD · 查看费用明细" });
    expect(costs.closest("footer")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "过程与费用" })).toBeNull();
    fireEvent.click(costs);
    expect(document.activeElement?.textContent).toContain("已扣 0.07925 USD");
    expect(document.activeElement?.textContent).toContain("提取证据");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "过程与费用" })).toBeNull();
  });

  it("describes page-less text coverage using blocks, without a misleading zero pages", async () => {
    const source = { ...data.evidence[2], displayName: "实验记录.txt", locator: { ...data.evidence[2].locator, page: null } };
    const reason = "程序扫描 0 页 · 实际已读 0 页（2/2 块） · 模型引用 0 页 · 人工复核 0 页 · 全文已读 · 视觉待核页 无";
    const mock = server({ run: { ...run, receipts: [{ ...run.receipts[2], reason }] }, artifacts: [ready] });
    render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={[run.id]} api={mock.api} evidence={[source]} />);
    await screen.findByRole("heading", { name: "核心结论" }); openRunDetails();
    const coverage = screen.getByRole("region", { name: "来源与阅读范围" });
    expect(coverage.textContent).toContain("无固定页码"); expect(coverage.textContent).toContain("2/2 块");
    expect(coverage.textContent).not.toMatch(/0\s*页/);
  });

  it("keeps tab keyboard navigation and a single multi-result picker in the first row", async () => {
    const mock = server({ run: { ...run, artifacts: [] } });
    vi.spyOn(mock.api, "getSkillRun").mockImplementation(async id => ({ ...run, id, artifacts: [] }));
    render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: ["run-A", "run-B"] }} />);
    await screen.findByRole("button", { name: "溯源与详情" });
    expect(screen.getAllByRole("combobox", { name: "切换成果" })).toHaveLength(1);
    expect(screen.getByRole("combobox", { name: "切换成果" }).closest('[data-header-row="primary"]')).toBeTruthy();
    for (const [key, from, to] of [["ArrowRight", "当前成果", "项目资料"], ["Home", "项目资料", "当前成果"], ["End", "当前成果", "项目资料"], ["ArrowLeft", "项目资料", "当前成果"]]) {
      fireEvent.keyDown(screen.getByRole("tab", { name: from }), { key });
      const next = screen.getByRole("tab", { name: to });
      expect(next.getAttribute("aria-selected")).toBe("true"); expect(document.activeElement).toBe(next);
      expect(screen.queryByRole("button", { name: "溯源与详情" }) !== null).toBe(to === "当前成果");
    }
  });

  it("lets the traditional report own its heading and fullscreen controls", () => {
    const mock = server();
    render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} reportFocused
      headerActions={<button>重复的外层控制</button>}
      renderReportPanel={() => <WorkbenchReportPanel api={{} as WorkbenchApi} available context="传统深度研究" onClose={vi.fn()} onFullscreen={vi.fn()} />} />);
    expect(screen.getByRole("heading", { name: "报告" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "研究成果" })).toBeNull();
    expect(screen.queryByText("重复的外层控制")).toBeNull();
    expect(screen.getAllByRole("button", { name: "全屏阅读" })).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "当前成果" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "溯源与详情" })).toBeNull();
  });
});

function citationProps(state: "ready" | "partial" = "ready") {
  const source = { ...data.evidence[0], id: "authorized", sourceKey: "local_file:paper", pinnedRevision: "v1" };
  const anchor = { fileId: "paper", parseVersion: "v1", locationId: "page-123", location: { kind: "pdf" as const, page: 123 } };
  const output = { ...artifact, state, evidenceIds: [source.id], markdown: "## 真实正文\n结果[材料:authorized p.123][材料:authorized p.123]，重复[材料:authorized p.123]。未知[材料:other p.123] [sid]。" };
  // Receipts include other materials and can have a different order than this artifact.
  const run = { ...completed, workflowVersion: "research-v2", artifacts: [{ ...partial.artifacts[0], state }],
    receipts: [...completed.receipts, { ...completed.receipts[0], evidenceId: source.id }] };
  const feed = { items: [{ runId: run.id, projectId: "p1", sessionId: "s1", state: "completed", anchors: { [artifact.id]: [anchor] } }],
    options: { signal: new AbortController().signal }, reload: vi.fn(), record: vi.fn(), writable: true,
    focus: vi.fn(), select: vi.fn() } as unknown as ResearchFeed;
  const mock = server({ run, artifacts: [output] });
  return { projectId: "p1", authzEpoch: 1, runIds: [run.id], api: mock.api, canWrite: true, evidence: [source], feed, onOriginal: vi.fn(), anchor, mock, run };
}

describe("reader layers before the native drawer key handler", () => {
  const paths = ["details-content", "details-toggle", "details-reader", "quote", "original", "toc"] as const;
  it.each([390, 1011, 1280].flatMap(width => paths.map(path => ({ width, path }))))("closes only $path at $width and returns focus before a second Escape", async ({ width, path }) => {
    const props = citationProps();
    vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue({ ...artifact, state: "ready", evidenceIds: ["authorized"], markdown: "## 结论\n事实。\n## 依据\n原文。" });
    const view = render(<div className="wb-agent-reader" tabIndex={-1} data-testid="native-reader"><WorkbenchResearchArtifactsPanel {...panelProps(props.api)} feed={props.feed} citationEvidence={props.evidence} /></div>);
    const host = view.getByTestId("native-reader"), closed = vi.fn();
    // This is intentionally native bubbling, earlier than React's root bubbling.
    host.addEventListener("keydown", event => { if (event.key === "Escape" && width < 1280) closed(); });
    await screen.findByRole("heading", { name: "结论" });
    const toggle = screen.getByRole("button", { name: "溯源与详情" });
    let trigger: HTMLElement, target: HTMLElement;
    if (path.startsWith("details")) {
      trigger = toggle; fireEvent.click(toggle);
      target = path === "details-toggle" ? toggle : path === "details-reader" ? host : screen.getByRole("button", { name: "重新读取运行状态" });
    } else {
      const label = path === "quote" ? "引用段落" : path === "original" ? "原页" : "章节目录";
      trigger = screen.getByText(label, { selector: "summary" }); fireEvent.click(trigger);
      const menu = trigger.parentElement!;
      expect((menu as HTMLDetailsElement).open).toBe(true);
      await waitFor(() => expect(menu.querySelector("nav button")).toBeTruthy());
      target = menu.querySelector<HTMLElement>("nav button")!;
    }
    target.focus();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true); expect(closed).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    if (path.startsWith("details")) expect(toggle.getAttribute("aria-expanded")).toBe("false");
    else expect((trigger.parentElement as HTMLDetailsElement).open).toBe(false);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(closed).toHaveBeenCalledTimes(width < 1280 ? 1 : 0);
  });

  it.each([["原页", "引用段落"], ["引用段落", "原页"], ["原页", "章节目录"], ["章节目录", "引用段落"]])("opens %s then %s exclusively without moving focus", async (from, to) => {
    const props = citationProps();
    vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue({ ...artifact, state: "ready", evidenceIds: ["authorized"], markdown: "## 结论\n事实。\n## 依据\n原文。" });
    render(<WorkbenchSkillRunPanel {...props} />);
    await screen.findByRole("heading", { name: "结论" });
    const first = screen.getByText(from, { selector: "summary" }), second = screen.getByText(to, { selector: "summary" });
    fireEvent.click(first); expect((first.parentElement as HTMLDetailsElement).open).toBe(true);
    second.focus(); fireEvent.click(second);
    expect((second.parentElement as HTMLDetailsElement).open).toBe(true);
    expect((first.parentElement as HTMLDetailsElement).open).toBe(false);
    expect(document.activeElement).toBe(second);
    expect(second.closest(".wb-reading-tools")!.querySelectorAll("details[open]")).toHaveLength(1);
  });

  it("keeps mutual exclusion local to each toolbar and synchronizes explicit open changes", async () => {
    const props = citationProps();
    const view = render(<><WorkbenchSkillRunPanel {...props} /><WorkbenchSkillRunPanel {...props} /></>);
    await screen.findAllByRole("heading", { name: "真实正文" });
    const tools = view.container.querySelectorAll<HTMLElement>(".wb-reading-tools");
    const a = tools[0].querySelector<HTMLDetailsElement>(".wb-quote-menu")!, b = tools[1].querySelector<HTMLDetailsElement>(".wb-quote-menu")!;
    a.open = true; fireEvent(a, new Event("toggle")); b.open = true; fireEvent(b, new Event("toggle"));
    expect(a.open).toBe(true); expect(b.open).toBe(true);
    const original = [...tools[0].querySelectorAll("summary")].find(summary => summary.textContent === "原页")!.parentElement as HTMLDetailsElement;
    original.open = true; fireEvent(original, new Event("toggle"));
    expect(a.open).toBe(false); expect(original.open).toBe(true); expect(b.open).toBe(true);
  });
});

it("wires each body citation to the same authorized PDF page as the original menu", async () => {
  const props = citationProps();
  const { container, rerender } = render(<WorkbenchSkillRunPanel {...props}/>);
  await screen.findByRole("heading", { name: "真实正文" });
  const buttons = container.querySelectorAll<HTMLButtonElement>(".wb-research-markdown button.wb-citation");
  expect(buttons).toHaveLength(2);
  expect(buttons[0].textContent).toBe("[1, p.123]");
  buttons.forEach(button => {
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "打开原文" }));
  });
  expect(props.onOriginal).toHaveBeenNthCalledWith(1, props.anchor);
  expect(props.onOriginal).toHaveBeenNthCalledWith(2, props.anchor);
  expect(screen.getByRole("link", { name: "PPTX" }).getAttribute("href")).toContain("format=pptx");
  rerender(<WorkbenchSkillRunPanel {...props} evidence={[]}/>);
  expect(container.querySelector(".wb-research-markdown button.wb-citation")).toBeNull();
});

it.each(["projectId", "sessionId"])("does not reuse a foreign %s question in the output picker", async field => {
  const props = citationProps();
  props.feed.items = [{ ...props.feed.items[0], summary: "已授权原问题" },
    { ...props.feed.items[0], runId: "run-B", summary: "不应显示的外部问题", [field]: "other" }];
  vi.spyOn(props.api, "getSkillRun").mockImplementation(async id => ({ ...props.run, id, artifacts: [] }));
  render(<WorkbenchSkillRunPanel {...props} runIds={[props.run.id, "run-B"]} />);
  await screen.findByRole("button", { name: "溯源与详情" });
  const picker = screen.getByRole("combobox", { name: "切换成果" });
  expect(picker.textContent).toContain("1 · 精读论文 · 已授权原问题");
  expect(picker.textContent).toContain("2 · 精读论文");
  expect(picker.textContent).not.toContain("不应显示的外部问题");
});

it("keeps completed-run drafts read-only until the same revision is published", async () => {
  const props = citationProps("partial");
  render(<WorkbenchSkillRunPanel {...props}/>);
  await screen.findByRole("heading", { name: "真实正文" });
  expect(screen.getByRole("link", { name: "Markdown" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "PPTX" })).toBeNull();
  expect(screen.queryByText("引用段落")).toBeNull();
  const fresh = { ...artifact, state: "ready" as const, markdown: "## 已发布的正文" };
  props.mock.setRun({ ...props.run, revision: props.run.revision + 1, artifacts: [{ ...props.run.artifacts[0], state: "ready" }] });
  vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue(fresh);
  openRunDetails(); fireEvent.click(screen.getByRole("button", { name: "重新读取运行状态" }));
  await screen.findByRole("heading", { name: "已发布的正文" });
  expect(screen.getByRole("link", { name: "PPTX" })).toBeTruthy();
  expect(screen.getByText("引用段落")).toBeTruthy();
});

it.each(["foreignEvidence", "foreignHistory", "staleVersion", "staleLocator", "missingArtifactGrant", "revoked", "aborted"])("never binds citations with %s", async kind => {
  const props = citationProps();
  if (kind === "foreignEvidence") props.evidence[0].projectId = "p2";
  if (kind === "foreignHistory") props.feed.items[0].projectId = "p2";
  if (kind === "staleVersion") props.evidence[0].pinnedRevision = "v2";
  if (kind === "staleLocator") props.evidence[0].locator = { ...props.evidence[0].locator, parseVersion: "v2" };
  if (kind === "missingArtifactGrant") props.feed.items[0].anchors = {};
  if (kind === "revoked") props.feed.items[0].state = "revoked";
  if (kind === "aborted") props.feed.options.signal = AbortSignal.abort();
  const { container } = render(<WorkbenchSkillRunPanel {...props}/>);
  await screen.findByRole("heading", { name: "真实正文" });
  if (kind === "missingArtifactGrant") {
    fireEvent.click(container.querySelector(".wb-research-markdown button.wb-citation")!);
    expect(screen.getByRole("dialog").textContent).toContain("定位暂不可用");
    expect(screen.queryByRole("button", { name: "打开原文" })).toBeNull();
  } else expect(container.querySelector(".wb-research-markdown button.wb-citation")).toBeNull();
  expect(props.onOriginal).not.toHaveBeenCalled();
});

it.each([1,2])("only opens an unambiguous authorized paragraph for a page-less citation (%i segments)", async count => {
  const props = citationProps();
  props.evidence[0] = { ...props.evidence[0], displayName: "实验记录.md", kind: "local_file" };
  vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue({ ...artifact, state: "ready", evidenceIds: ["authorized"],
    markdown: "## 无页材料\n结果[材料:authorized]。" });
  const anchors = Array.from({length: count}, (_,i) => ({ ...props.anchor, locationId: "p-" + i, location: { kind: "text" as const } }));
  props.feed.items[0].anchors = { [artifact.id]: anchors };
  render(<WorkbenchSkillRunPanel {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: /实验记录.md .*查看来源/ }));
  if (count === 1) {
    expect(screen.getByRole("dialog").textContent).toContain("原文段落");
    fireEvent.click(screen.getByRole("button", {name:"打开原文"}));
    expect(props.onOriginal).toHaveBeenCalledWith(anchors[0]);
  } else {
    expect(screen.queryByRole("button", {name:"打开原文"})).toBeNull();
    expect(props.onOriginal).not.toHaveBeenCalled();
  }
});

it("numbers page-less history by artifact order and keeps copied Markdown source-readable through recheck", async () => {
  const props = citationProps();
  const id = "12345678-1234-1234-1234-123456789abc";
  props.evidence[0] = { ...props.evidence[0], id, displayName: "授权实验记录.txt", kind: "local_file" };
  const output = { ...artifact, state: "ready" as const, evidenceIds: ["missing", id], markdown: `## 无页材料\n结果[材料:${id}]。` };
  vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue(output);
  props.feed.items[0].anchors = {};
  vi.spyOn(props.api, "exportReadingMarkdown").mockResolvedValue("## 无页材料\n结果[材料:授权实验记录.txt]。");
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  const view = render(<WorkbenchSkillRunPanel {...props} />);
  await screen.findByRole("heading", { name: "无页材料" });
  const trigger = screen.getByRole("button", { name: "授权实验记录.txt · 无固定页码，查看来源" });
  expect(trigger.textContent).toBe("[2]");
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog").textContent).toContain("无固定页码 · 定位暂不可用");
  expect(screen.queryByRole("button", { name: "打开原文" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "复制 Markdown" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("## 无页材料\n结果[材料:授权实验记录.txt]。"));
  expect(props.onOriginal).not.toHaveBeenCalled();
  view.rerender(<WorkbenchSkillRunPanel {...props} evidence={[]} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(view.container.querySelector(".wb-research-markdown")!.textContent).not.toContain("授权实验记录.txt");
});

function legacyCitationProps(markdown: string) {
  const props = citationProps();
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const base = props.evidence[0];
  const pdf = { ...base, id: ids[0], sourceKey: "local_file:paper", pinnedRevision: "v1", kind: "local_file" as const,
    displayName: "APRO-MoE.pdf", locator: { ...base.locator, page: null, locationId: null, parseVersion: "v1" } };
  const notes = { ...base, id: ids[1], sourceKey: "local_file:notes", pinnedRevision: "v1", kind: "local_file" as const,
    displayName: "abstract.md", locator: { ...base.locator, page: null, locationId: null, parseVersion: "v1" } };
  props.evidence.splice(0, props.evidence.length, pdf, notes);
  const artifactId = props.run.artifacts[0].id;
  props.feed.items[0].anchors = { [artifactId]: [props.anchor] };
  vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue({ ...artifact, id: artifactId, revision: 1, state: "ready",
    evidenceIds: ids, markdown: "## 结论\n" + markdown });
  return props;
}

it("resolves legacy M-number citations only when every artifact material is covered", async () => {
  const props = legacyCitationProps("vLLM[材料:M1 p.123] 摘要[材料:M2]");
  render(<WorkbenchSkillRunPanel {...props} />);
  const pdfButton = await screen.findByRole("button", { name: "APRO-MoE.pdf · 第 123 页，查看来源" });
  expect(pdfButton.textContent).toBe("[1, p.123]");
  const notesButton = screen.getByRole("button", { name: /abstract\.md/ });
  expect(notesButton.textContent).toBe("[2]");
  fireEvent.click(pdfButton);
  fireEvent.click(screen.getByRole("button", { name: "打开原文" }));
  expect(props.onOriginal).toHaveBeenCalledWith(props.anchor);
});

it("shows an explicit degraded citation instead of guessing an ambiguous legacy alias", async () => {
  const props = legacyCitationProps("vLLM[材料:M1 p.123]");
  render(<WorkbenchSkillRunPanel {...props} />);
  await screen.findByRole("heading", { name: "结论" });
  expect(screen.queryByRole("button", { name: /APRO-MoE\.pdf/ })).toBeNull();
  const degraded = screen.getByText("[来源待核]");
  expect(degraded.getAttribute("title")).toContain("无法对应到已授权材料或页码");
});

it("renders an authorized failed-stage draft with clickable source pages and loads their evidence", async () => {
  const props = citationProps();
  const markdown = "## 组会提纲\n结论 vLLM[材料:authorized p.123]";
  const failed = { ...props.run, workflowVersion: "research-v2", state: "failed" as const,
    errorCode: "stage_output_invalid", artifacts: [],
    receipts: [{ ...props.run.receipts[0], evidenceId: "authorized" }] };
  props.mock.setRun(failed);
  vi.spyOn(props.api, "getSkillRun").mockResolvedValue(failed);
  vi.spyOn(props.api, "getVerification").mockResolvedValue({ stage: "ppt_outline_synthesis", attempt: 1,
    finish: "stage_output_invalid", charsStored: Array.from(markdown).length, codes: [], issues: [] } as unknown as StageVerification);
  vi.spyOn(props.api, "getStageContent").mockResolvedValue({
    markdown, readableUntil: Date.now() / 1000 + 90 });
  props.evidence[0].displayName = "APRO-MoE.pdf";
  const onNeeded = vi.fn();
  render(<WorkbenchSkillRunPanel {...props} onCitationEvidenceNeeded={onNeeded} />);
  await screen.findByText("本次草稿");
  const button = await screen.findByRole("button", { name: "APRO-MoE.pdf · 第 123 页，查看来源" });
  expect(button.textContent).toBe("[1, p.123]");
  await waitFor(() => expect(onNeeded).toHaveBeenCalledWith(["authorized"]));
});

it("makes citation, provenance and quotation surfaces exclusive and consumes Escape before the reader", async () => {
  const props = citationProps();
  const view = render(<div className="wb-agent-reader"><WorkbenchResearchArtifactsPanel {...panelProps(props.api)}
    feed={props.feed} citationEvidence={props.evidence} onOriginal={props.onOriginal} /></div>);
  await screen.findByRole("heading", { name: "真实正文" });
  const root = view.container.firstElementChild!, nativeClose = vi.fn();
  root.addEventListener("keydown", nativeClose);
  const trigger = root.querySelector<HTMLButtonElement>("button.wb-citation")!;
  const details = openRunDetails();
  fireEvent.click(trigger);
  expect(details.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("dialog")).toBeTruthy();
  const menu = root.querySelector<HTMLDetailsElement>(".wb-quote-menu")!;
  menu.open = true; fireEvent(menu, new Event("toggle"));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(trigger);
  expect(menu.open).toBe(false);
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(nativeClose).not.toHaveBeenCalled();
});

it("keeps an incomplete problem card readable without publishing or copying it as final", async () => {
  const props = citationProps("partial");
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  const draft: SkillArtifact = { ...artifact, kind: "route_card", state: "partial", markdown: "原问题正文", readLimitations: ["问题卡待补充：基线。"] };
  props.mock.setRun({ ...props.run, skillKey: "problem_definition",
    artifacts: [{ ...props.run.artifacts[0], kind: draft.kind }] });
  vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue(draft);
  render(<WorkbenchSkillRunPanel {...props} />);
  await screen.findByText("原问题正文");
  expect(screen.getByText(/基线/, { selector: ".wb-draft-boundary" })).toBeTruthy();
  expect(screen.queryByText("完整成稿")).toBeNull();
  expect(screen.queryByRole("link", { name: "PPTX" })).toBeNull();
  expect(screen.queryByText("引用段落")).toBeNull();
  const exported = "问题卡草稿 · 问题卡待补充：基线。\n\n原问题正文（授权稿）";
  const href = screen.getByRole("link", { name: "Markdown" }).getAttribute("href");
  props.mock.fetchImpl.mockImplementationOnce(async path => {
    expect(String(path)).toBe(href);
    return new Response(exported, { headers: { "Content-Type": "text/markdown",
      "Content-Length": String(new TextEncoder().encode(exported).length) } });
  });
  fireEvent.click(screen.getByRole("button", { name: "复制 Markdown" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/草稿.*基线[\s\S]+原问题正文/)));
  expect(writeText).toHaveBeenCalledWith(exported);
});

it("copies and saves the same v1 problem draft with one limitation", async () => {
  const draft = { ...artifact, kind: "route_card" as const, markdown: "问题正文", readLimitations: ["基线待补"] };
  const mock = server({ run: { ...partial, skillKey: "problem_definition",
    artifacts: [{ ...partial.artifacts[0], kind: draft.kind }] }, artifacts: [draft] });
  const writeText = vi.fn().mockResolvedValue(undefined);
  const createObjectURL = vi.fn((_blob: Blob) => "blob:draft");
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  vi.stubGlobal("URL", class extends URL { static createObjectURL = createObjectURL; static revokeObjectURL = vi.fn(); });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(standalone(mock.api));
  fireEvent.click(await screen.findByRole("button", { name: "复制 Markdown" }));
  const expected = "问题卡草稿 · 基线待补\n\n问题正文";
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(expected));
  fireEvent.click(screen.getByRole("button", { name: "导出 .md" }));
  await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
  const reader = new FileReader();
  reader.readAsText(createObjectURL.mock.calls[0][0]);
  await waitFor(() => expect(reader.result).toBe(expected));
});

it.each(["failed", "partial"] as const)("disables PPTX and paragraph revision for %s drafts", async state => {
  const props = citationProps();
  props.mock.setRun({ ...props.run, state, errorCode: state === "failed" ? "stage_timeout" : null });
  render(<WorkbenchSkillRunPanel {...props}/>);
  await screen.findByRole("heading", { name: "真实正文" });
  expect((screen.getByRole("button", { name: "PPTX（需完整成稿）" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("link", { name: state === "failed" ? "阶段记录 .md" : "Markdown" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "PPTX" })).toBeNull();
  expect(screen.queryByText("引用段落")).toBeNull();
  expect(screen.getByText(/完成后可导出 PPTX/)).toBeTruthy();
  expect(screen.queryByRole("list", { name: "研究进度" })).toBeNull();
});

function privateReport(title: string, draft: string) {
  const parsed = parseStructuredReport({ ...sparse, title }, { reportId: "private" });
  if (!parsed.ok) throw new Error(parsed.error);
  return <>
    <WorkbenchStructuredReport report={parsed.report} canWriteNotes />
    <WorkbenchNoteEditor mode="create" initialHighlightText={title} initialNoteMarkdown={draft}
      initialColor="yellow" initialTags={[]} targetLabel={title} archived={false} canWrite onSubmit={vi.fn()} onCancel={vi.fn()} />
  </>;
}

function privateScope(api: WorkbenchSkillRunsApi) {
  let slotEpoch!: ProjectEpochToken;
  const onInvalidated = vi.fn(), renderMarkdown = vi.fn((markdown: string) => <pre>{markdown}</pre>);
  const view = render(<WorkbenchResearchArtifactsPanel {...panelProps(api)}
    data={{...data, evidence: data.evidence.map(e => e.id === "private-pdf" ? {...e, displayName: "private-pdf.pdf"} : e)}}
    onInvalidated={onInvalidated} renderMarkdown={renderMarkdown}
    renderReportPanel={context => { slotEpoch = context.epoch; return privateReport("FIX2 PRIVATE REPORT", "FIX2 PRIVATE DRAFT"); }} />);
  const originalEpoch = slotEpoch;
  expect(view.container.textContent).toContain("FIX2 PRIVATE REPORT");
  expect(view.container.querySelector("textarea")?.value).toBe("FIX2 PRIVATE DRAFT");
  return { ...view, onInvalidated, renderMarkdown, expectErased() {
    expect(onInvalidated).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toContain("FIX2 PRIVATE REPORT");
    expect(view.container.querySelector("textarea")).toBeNull();
    expect(view.container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
    expect(originalEpoch.isCurrent()).toBe(false); expect(originalEpoch.signal.aborted).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("已清除产物正文与草稿预览");
  } };
}

describe("Fix2 artifact unavailability invalidates the whole scope", () => {
  it("expires an open artifact, unmounts both slots, and fences a pending newer body", async () => {
    vi.useFakeTimers();
    const mock = server({ artifacts: [{ ...artifact, readableUntil: new Date(Date.now() + 60_000).toISOString() }] });
    const original = mock.fetchImpl.getMockImplementation()!;
    let delayed = false, finish!: (response: Response) => void, slowSignal!: AbortSignal;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (delayed && String(path).includes("/artifacts/")) { slowSignal = init!.signal!; return new Promise(resolve => { finish = resolve; }); }
      return original(path, init);
    });
    const view = privateScope(mock.api);
    await act(async () => {});
    expect(view.renderMarkdown).toHaveBeenCalledWith(artifact.markdown); expect(mock.streams).toHaveLength(1);
    delayed = true;
    await act(async () => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))));
    expect(finish).toBeTypeOf("function");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    view.expectErased(); expect(slowSignal.aborted).toBe(true);
    await act(async () => { finish(json({ ...artifact, revision: 2, markdown: "FIX2 LATE BODY" })); });
    view.expectErased(); expect(view.renderMarkdown).not.toHaveBeenCalledWith("FIX2 LATE BODY");
    fireEvent.click(screen.getByRole("tab", { name: "当前成果" })); view.expectErased();
  });
  it.each([
    ["empty", { markdown: "" }],
    ["expired", { readableUntil: "2020-01-01T00:00:00Z" }],
    ["revoked", { state: "revoked" as const }],
  ])("initial artifact GET %s erases both slots and aborts another slow body", async (_label, change) => {
    const slow = { ...outline, id: "slow-A" };
    const mock = server({ run: { ...partial, artifacts: [...partial.artifacts, { id: slow.id, revision: 1, kind: slow.kind, state: "partial" }] },
      artifacts: [{ ...artifact, ...change }] });
    const original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void, slowSignal!: AbortSignal;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (String(path).endsWith(`/artifacts/${slow.id}`)) { slowSignal = init!.signal!; return new Promise(resolve => { finish = resolve; }); }
      return original(path, init);
    });
    const view = privateScope(mock.api);
    await act(async () => {});
    view.expectErased(); expect(slowSignal.aborted).toBe(true);
    await act(async () => { finish(json({ ...slow, markdown: "FIX2 LATE BODY" })); });
    view.expectErased(); expect(view.renderMarkdown).not.toHaveBeenCalledWith("FIX2 LATE BODY");
  });
  it("a refreshed empty body erases previously readable content and both parent slots", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let empty = false;
    mock.fetchImpl.mockImplementation((path, init) => empty && String(path).includes("/artifacts/")
      ? Promise.resolve(json({ ...artifact, revision: 2, markdown: "" })) : original(path, init));
    const view = privateScope(mock.api);
    await act(async () => {}); expect(view.renderMarkdown).toHaveBeenCalledWith(artifact.markdown);
    empty = true;
    await act(async () => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))));
    view.expectErased();
  });
  it("a revoked artifact index clears both slots before any body GET", async () => {
    const mock = server({ run: { ...partial, artifacts: [{ ...partial.artifacts[0], state: "revoked" }] } });
    const view = privateScope(mock.api);
    await act(async () => {}); view.expectErased();
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).includes("/artifacts/"))).toHaveLength(0);
  });
  it("a single artifact.revoked event clears both slots and fences an older in-flight body", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void, slowSignal!: AbortSignal;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (String(path).includes("/artifacts/")) { slowSignal = init!.signal!; return new Promise(resolve => { finish = resolve; }); }
      return original(path, init);
    });
    const view = privateScope(mock.api);
    await act(async () => {}); expect(mock.streams).toHaveLength(1);
    await act(async () => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "revoked" }, 7))));
    view.expectErased(); expect(slowSignal.aborted).toBe(true);
    await act(async () => { finish(json({ ...artifact, markdown: "FIX2 LATE BODY" })); });
    view.expectErased(); expect(view.renderMarkdown).not.toHaveBeenCalledWith("FIX2 LATE BODY");
  });
});

describe("Fix2 reconnect wait cleanup", () => {
  it("removes both abort listeners and the timer after each of five normal waits", async () => {
    vi.useFakeTimers();
    const controller = new AbortController(), epoch = new AbortController();
    const probes = [controller.signal, epoch.signal].map(signal => ({ add: vi.spyOn(signal, "addEventListener"), remove: vi.spyOn(signal, "removeEventListener") }));
    for (let cycle = 1; cycle <= 5; cycle++) {
      const waiting = waitForSkillRunReconnect(controller.signal, epoch.signal);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000); await waiting;
      expect(vi.getTimerCount()).toBe(0);
      for (const probe of probes) {
        expect(probe.add).toHaveBeenCalledTimes(cycle); expect(probe.remove).toHaveBeenCalledTimes(cycle);
        expect(probe.remove.mock.calls[cycle - 1]).toEqual(["abort", probe.add.mock.calls[cycle - 1][1]]);
      }
    }
  });
  it.each(["effect", "already-aborted"])("immediately cleans the waiting timer and both listeners on %s cancellation", async path => {
    vi.useFakeTimers();
    const controller = new AbortController(), guard = createProjectEpochGuard(), token = guard.capture();
    if (path === "already-aborted") controller.abort();
    const signals = [controller.signal, token.signal];
    const probes = signals.map(signal => ({ add: vi.spyOn(signal, "addEventListener"), remove: vi.spyOn(signal, "removeEventListener") }));
    const waiting = waitForSkillRunReconnect(...signals);
    if (path === "guard") guard.advance(); else controller.abort();
    expect(vi.getTimerCount()).toBe(0); await waiting;
    for (const probe of probes) {
      expect(probe.remove).toHaveBeenCalledTimes(1);
      expect(probe.remove.mock.calls[0]).toEqual(["abort", probe.add.mock.calls[0][1]]);
    }
  });
  it("does not accumulate listeners across three real stream reconnects and clears an interrupted fourth wait", async () => {
    // Leave stream/React microtasks native; count only application timeout handles.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const scheduled = vi.spyOn(globalThis, "setTimeout"), cleared = vi.spyOn(globalThis, "clearTimeout");
    // React/streams also schedule native zero-delay work. Track the actual reconnect handles.
    const waitTimers = () => scheduled.mock.calls.flatMap(([, delay], index) => delay === 1000 ? [scheduled.mock.results[index].value] : []);
    const added = vi.spyOn(AbortSignal.prototype, "addEventListener"), removed = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const activeListeners = () => {
      const listeners = new Map<unknown, Set<unknown>>();
      added.mock.calls.forEach(([type, listener], index) => {
        if (type !== "abort") return;
        const signal = added.mock.contexts[index], entries = listeners.get(signal) ?? new Set<unknown>();
        entries.add(listener); listeners.set(signal, entries);
      });
      removed.mock.calls.forEach(([type, listener], index) => { if (type === "abort") listeners.get(removed.mock.contexts[index])?.delete(listener); });
      return [...listeners.values()].reduce((count, entries) => count + entries.size, 0);
    };
    const mock = server({ run: { ...partial, state: "running" } }), view = render(standalone(mock.api));
    await act(async () => {}); expect(mock.streams).toHaveLength(1);
    const initialListeners = activeListeners();
    for (let cycle = 0; cycle < 3; cycle++) {
      await act(async () => mock.streams[cycle].close());
      expect(waitTimers()).toHaveLength(cycle + 1);
      const timer = waitTimers().at(-1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(mock.streams).toHaveLength(cycle + 2);
      expect(activeListeners()).toBe(initialListeners); expect(cleared).toHaveBeenCalledWith(timer);
    }
    await act(async () => mock.streams[3].close()); expect(waitTimers()).toHaveLength(4);
    const interrupted = waitTimers().at(-1);
    await act(async () => view.unmount());
    expect(cleared).toHaveBeenCalledWith(interrupted); expect(activeListeners()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); expect(mock.streams).toHaveLength(4);
  });
});

describe("synthetic owner A / project A golden flow", () => {
  it("composes pinned paper/daily PR/PDF, honest confirmation, partial artifacts and an explicit remaining-stage resume", async () => {
    const mock = server();
    render(<><WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />
      <WorkbenchMaterialManifestCard view={manifest} feeSummary="合成测试，不收费" onConfirm={vi.fn()} onRebuild={vi.fn()} /></>);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const pinned = data.evidence.find(item => item.kind === "daily")!;
    const row = (await screen.findByText(pinned.pinnedRevision)).closest("li")!;
    fireEvent.click(row.querySelector("summary")!);
    expect(await within(row).findByText(pinned.sourceKey)).toBeTruthy();
    expect(screen.getAllByText(/未传输、未消费/).length).toBeGreaterThan(0);
    const privateScope = screen.getByRole("region", { name: "私有材料" });
    expect(privateScope.textContent).toContain("未发送"); expect(privateScope.textContent).toContain("local_file:private-pdf");
    clickSkillTab();
    await screen.findByText("视觉未核查");
    expect(screen.getByText("阶段草稿", { selector: "strong" })).toBeTruthy();
    openRunDetails();
    expect(screen.getByText("提取证据、精读成稿")).toBeTruthy();
    expect(screen.getAllByText("组会提纲").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "继续下一阶段" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "继续下一阶段" })).toBeNull());
    await screen.findByRole("button", { name: /组会 PPT/ });
    fireEvent.click(screen.getByRole("button", { name: /组会 PPT/ }));
    await screen.findByText(outline.markdown);
    expect(mock.stageCalls).toEqual(["ppt_outline_synthesis"]);
    const resume = mock.fetchImpl.mock.calls.find(([path]) => String(path).endsWith("/resume"))!;
    expect(JSON.parse(String(resume[1]?.body))).toMatchObject({ expectedRevision: 5, requestKey: expect.stringMatching(/^resume-/) });
    expect(Object.keys(JSON.parse(String(resume[1]?.body))).sort()).toEqual(["expectedRevision", "requestKey"]);
    expect(screen.queryByRole("button", { name: /继续下一阶段/ })).toBeNull();
  });
  it("heartbeats update only heartbeatAt and preserve phase", async () => {
    const run = { ...partial, state: "running" as const, phase: "causal_chain_reading" };
    const mock = server({ run }); render(standalone(mock.api));
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("run.heartbeat", { heartbeatAt: "2026-12-10T02:30:00Z" }, 6, 6))));
    await screen.findByText("2026-12-10T02:30:00Z");
    const phase = screen.getByText("当前阶段").parentElement!;
    expect(phase.textContent).toContain("精读成稿"); expect(phase.textContent).not.toContain("heartbeat");
  });
  it.each(["billing_reconciliation_required", "pending"])("disables explicit resume for %s without any automatic write", async errorCode => {
    const mock = server({ run: { ...partial, errorCode } }); render(standalone(mock.api));
    const warning = await screen.findByText("费用待核销，已禁止自动重跑");
    expect(warning.closest("[role=alert]")?.textContent).toContain("实际费用暂未知");
    const resume = screen.getByRole("button", { name: /继续下一阶段/ }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true); fireEvent.click(resume);
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
  it("blocks a second resume after a 409 billing reconciliation response", async () => {
    const mock = server({ resumeStatus: 409, errorCode: "billing_reconciliation_required" }); render(standalone(mock.api));
    fireEvent.click(await screen.findByRole("button", { name: /继续下一阶段/ }));
    await waitFor(() => expect(screen.getAllByText(/费用待核销，已禁止自动重跑/).length).toBeGreaterThan(0));
    expect((screen.getByRole("button", { name: /继续下一阶段/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/resume"))).toHaveLength(1);
  });
  it("keeps readable partial artifacts after cancellation and sends the expected revision", async () => {
    const mock = server(); render(standalone(mock.api));
    await screen.findByText(artifact.markdown.split("\n")[1]); fireEvent.click(screen.getByRole("button", { name: "取消运行" }));
    await screen.findByText("已取消"); expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
    const request = mock.fetchImpl.mock.calls.find(([path]) => String(path).endsWith("/cancel"))!;
    expect(JSON.parse(String(request[1]?.body))).toEqual({ expectedRevision: 5 });
    expect(screen.queryByRole("button", { name: "取消运行" })).toBeNull();
  });
  it("fetches a snapshot for expired SSE replay and never invents a redacted-source notice", async () => {
    const mock = server(); render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    await waitFor(() => expect(mock.streams.length).toBe(1));
    const before = mock.fetchImpl.mock.calls.filter(([path]) => path === "/api/agent/skill-runs/run-A").length;
    act(() => mock.streams[0].send(encode(event("snapshot_required", { snapshotPath: "/api/agent/skill-runs/run-A" }, 50, 5))));
    await waitFor(() => expect(mock.fetchImpl.mock.calls.filter(([path]) => path === "/api/agent/skill-runs/run-A").length).toBeGreaterThan(before));
    expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
    expect(screen.queryByText(/原始来源已过期或删除/)).toBeNull();
  });
  it("reconnects a live stream using its last received event id", async () => {
    const mock = server({ run: { ...partial, state: "running" } }); render(standalone(mock.api));
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => { mock.streams[0].send(encode(event("run.heartbeat", { heartbeatAt: "2026-12-10T03:00:00Z" }, 16, 6))); mock.streams[0].close(); });
    await waitFor(() => expect(mock.streams.length).toBe(2), { timeout: 3000 });
    const requests = mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/events"));
    expect(requests[1][1]?.headers).toMatchObject({ "Last-Event-ID": "16" });
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
});

describe("privacy erasure and project fences", () => {
  it("source.revoked erases rendered bodies, notes, report previews and trailing buffered frames", async () => {
    const mock = server(), onInvalidated = vi.fn();
    const { container } = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} onInvalidated={onInvalidated}
      renderReportPanel={() => privateReport("PRIVATE REPORT PREVIEW", "PRIVATE DRAFT PREVIEW")} />);
    clickSkillTab(); await screen.findByText(artifact.markdown.split("\n")[1]);
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 7))
      + encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 8))));
    await screen.findByText(/访问已撤销/);
    expect(container.textContent).not.toContain(artifact.markdown.split("\n")[1]); expect(container.textContent).not.toContain("PRIVATE REPORT");
    expect(container.querySelector("textarea")).toBeNull(); expect(onInvalidated).toHaveBeenCalledTimes(1);
  });
  it("a pending artifact GET never delays source revocation and cannot refill its erased cache", async () => {
    const mock = server(); const original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void, delayed = false;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (delayed && String(path).includes("/artifacts/")) return new Promise(resolve => { finish = resolve; });
      return original(path, init);
    });
    const { container } = render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    await waitFor(() => expect(mock.streams.length).toBe(1)); delayed = true;
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))
      + encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 8))));
    await screen.findByText(/已撤销：原始来源/);
    await act(async () => { finish(json({ ...artifact, revision: 2, markdown: "LATE PRIVATE BODY" })); });
    expect(container.textContent).not.toContain("LATE PRIVATE BODY"); expect(container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
  });
  it("subscribes to privacy events even when the first artifact body has not arrived", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void;
    mock.fetchImpl.mockImplementation((path, init) => String(path).includes("/artifacts/")
      ? new Promise(resolve => { finish = resolve; }) : original(path, init));
    render(standalone(mock.api)); await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 7))));
    await screen.findByText(/已撤销：原始来源/);
    await act(async () => { finish(json({ ...artifact, markdown: "FIRST LATE BODY" })); });
    expect(screen.queryByText("FIRST LATE BODY")).toBeNull();
  });
  it("does not restore an artifact tombstoned while an older body read was in flight", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void;
    mock.fetchImpl.mockImplementation((path, init) => String(path).includes("/artifacts/")
      ? new Promise(resolve => { finish = resolve; }) : original(path, init));
    render(standalone(mock.api)); await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "revoked" }, 7))));
    await act(async () => { finish(json({ ...artifact, markdown: "STALE ARTIFACT BODY" })); });
    expect(screen.queryByText("STALE ARTIFACT BODY")).toBeNull();
  });
  it.each([401, 404])("an artifact HTTP %s erases the entire visible scope", async status => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let revoked = false;
    mock.fetchImpl.mockImplementation((path, init) => revoked && String(path).includes("/artifacts/")
      ? Promise.resolve(json({ detail: { code: "not_found" } }, status)) : original(path, init));
    const { container } = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} renderReportPanel={() => privateReport("PRIVATE NOTE", "PRIVATE NOTE")} />);
    clickSkillTab(); await screen.findByText(artifact.markdown.split("\n")[1]); revoked = true;
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))));
    await screen.findByText(/访问已撤销/); expect(container.textContent).not.toContain("PRIVATE NOTE"); expect(container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
  });
  it("fast A to B switching drops an old promise, old stream and old draft", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let late!: (response: Response) => void;
    mock.fetchImpl.mockImplementation((path, init) => String(path).includes("/artifacts/")
      ? new Promise(resolve => { late = resolve; }) : original(path, init));
    const props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} renderReportPanel={() => privateReport("OLD REPORT", "OLD DRAFT")} />);
    await waitFor(() => expect(late).toBeTypeOf("function"));
    const projectB = { ...data, projectId: "p2", evidence: [], judgments: [], matrix: undefined, runIds: [] };
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} projectId="p2" data={projectB} />);
    await act(async () => { late(json({ ...artifact, markdown: "OLD PROJECT BODY" })); });
    expect(view.container.textContent).not.toContain("OLD PROJECT BODY"); expect(view.container.querySelector("textarea")).toBeNull();
    clickSkillTab(); expect(view.container.querySelector(".wb-skill-runs, .wb-active-report")).toBeNull();
  });
  it("switching projects rejects frames from an already open old stream", async () => {
    const mock = server(), props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} />); await waitFor(() => expect(mock.streams.length).toBe(1));
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} projectId="p2" data={{ ...data, projectId: "p2", runIds: [], evidence: [], judgments: [], matrix: undefined }} />);
    act(() => mock.streams[0].send(encode(event("run.phase", { phase: "OLD PROJECT PHASE" }, 99))));
    expect(view.container.textContent).not.toContain("OLD PROJECT PHASE"); expect(view.container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
  });
  it.each(["authzEpoch", "revocationEpoch"] as const)("changing %s clears old data and slots synchronously", async field => {
    const mock = server(), props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} renderReportPanel={() => <p>SENSITIVE REPORT</p>} />);
    expect(view.container.textContent).toContain("SENSITIVE REPORT");
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} {...{ [field]: 2 }} renderReportPanel={() => <p>SENSITIVE REPORT</p>} />);
    expect(view.container.textContent).not.toContain("SENSITIVE REPORT"); expect(view.container.textContent).not.toContain(artifact.markdown.split("\n")[1]);
    expect(screen.getByText(/等待当前项目的授权数据/)).toBeTruthy();
  });
  it("does not display foreign project evidence, judgments or an unjoined matrix", async () => {
    const mock = server(); render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: [],
      matrix: { ...data.matrix!, projectId: "p2" }, evidence: data.evidence.map(item => ({ ...item, projectId: "p2" })), judgments: data.judgments.map(card => ({ ...card, projectId: "p2" })) }} />);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const evidence = (await screen.findByRole("combobox")).closest("section")!;
    expect(within(evidence).queryAllByRole("listitem")).toHaveLength(0);
    for (const card of data.judgments) expect(screen.queryByText(card.claim)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
    expect(screen.queryAllByRole("cell")).toHaveLength(0);
  });
  it("renders a scientific counterevidence revision in both views and replaces the older card draft", async () => {
    const mock = server(), props = panelProps(mock.api), initial = { ...data, runIds: [] };
    const view = render(<WorkbenchResearchArtifactsPanel {...props} data={initial} />);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    const card = { ...data.judgments[0], revision: 2, epistemicStatus: "refuted" as const, claim: "合成反证：简单基线已消除收益", counterEvidenceIds: ["daily-pr"] };
    const revised = { ...initial, judgments: [card], matrix: { ...data.matrix!, items: data.matrix!.items.map(entry => ({ ...entry, judgmentRevision: 2, epistemicStatus: "refuted" as const,
      relation: entry.evidenceId === "daily-pr" ? "refutes" as const : entry.relation })) } };
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} data={revised} />);
    expect(await screen.findByText(card.claim)).toBeTruthy(); expect(screen.queryByText(data.judgments[0].claim)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" })); expect(screen.getByText("反证")).toBeTruthy();
    expect(screen.getAllByText("判断已被反证")).toHaveLength(2);
  });
});

describe("independent rendering and narrow screens", () => {
  it("mounts tools on the first visit, keeps drafts across tabs and discards them across access epochs", async () => {
    const props = { ...panelProps(server().api), data: { ...data, runIds: [] },
      renderJudgmentTools: () => <input aria-label="draft" /> };
    const view = render(<WorkbenchResearchArtifactsPanel {...props} />);
    expect(screen.queryByLabelText("draft")).toBeNull();
    const visit = async () => {
      fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
      return await screen.findByLabelText<HTMLInputElement>("draft");
    };
    const entry = await visit();
    fireEvent.change(entry, { target: { value: "private" } });
    clickSkillTab();
    expect((await visit()).value).toBe("private");
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} authzEpoch={2} data={{ ...props.data, authzEpoch: 2 }} />);
    expect((await visit()).value).toBe("");
    expect(entry.isConnected).toBe(false);
  });
  it("keeps the same judgments when opening and closing the comparison", async () => {
    const mock = server(); render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: [] }} renderReportPanel={() => <p>当前报告</p>} />);
    expect(screen.getAllByRole("tab")).toHaveLength(2); expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    fireEvent.click(await screen.findByRole("button", { name: "对照矩阵" }));
    const unknown = data.matrix!.items.find(row => row.relation === "unknown")!;
    expect(await screen.findByText(unknown.unknownReason!)).toBeTruthy();
    const matrixRegion = screen.getByRole("region", { name: "矩阵横向滚动区域" }); expect(within(matrixRegion).getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" })); expect(screen.getByText(data.judgments[0].claim, { selector: ".wb-claim" })).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull(); expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("tab", { name: "项目资料" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "当前成果" }).getAttribute("aria-selected")).toBe("true");
  });
  it("default markdown is inert text: no arbitrary HTML, script, iframe, link or remote image loading", async () => {
    const malicious = "<img src='https://evil.example/tracker.png' onerror='alert(1)'> <script>alert(1)</script> <iframe src='https://evil.example'></iframe> ![x](https://evil.example/x.png) [link](javascript:alert(1))";
    const mock = server({ artifacts: [{ ...artifact, markdown: malicious }] }); const view = render(standalone(mock.api));
    await screen.findByText(malicious); expect(view.container.querySelector("img, script, iframe, a")).toBeNull();
    expect(view.container.querySelector("[onerror], [onclick], [srcdoc]")).toBeNull();
  });
  it("accepts an injected safe markdown renderer and never calls it for empty/expired bodies", async () => {
    const renderer = vi.fn((text: string) => <p>安全插槽：{text}</p>), mock = server();
    const view = render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={mock.api} renderMarkdown={renderer} />);
    await screen.findByText(`安全插槽：${artifact.markdown}`, { normalizer: text => text }); expect(renderer).toHaveBeenCalledWith(artifact.markdown);
    view.unmount(); renderer.mockClear();
    const empty = server({ artifacts: [{ ...artifact, markdown: "EXPIRED SECRET", readableUntil: "2020-01-01T00:00:00Z" }] });
    const next = render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={empty.api} renderMarkdown={renderer} />);
    await screen.findByText(/已撤销：原始来源/); expect(renderer).not.toHaveBeenCalled(); expect(next.container.textContent).not.toContain("EXPIRED SECRET");
  });
  it("erases a retained body when its readableUntil deadline passes while the panel stays open", async () => {
    const mock = server({ artifacts: [{ ...artifact, readableUntil: new Date(Date.now() + 300).toISOString() }] });
    render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    await screen.findByText(/已撤销：原始来源/); expect(screen.queryByText(artifact.markdown.split("\n")[1])).toBeNull();
  });
  it("renders a friendly 503 and preserves the readable partial result", async () => {
    const mock = server({ resumeStatus: 503 }); render(standalone(mock.api)); await screen.findByText(artifact.markdown.split("\n")[1]);
    fireEvent.click(screen.getByRole("button", { name: /继续下一阶段/ })); await screen.findByText(/科研执行器尚未接入/);
    expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/resume"))).toHaveLength(1);
  });
  it("displays every receipt honestly and disables writes for a viewer", async () => {
    const run: SkillRunView = { ...partial, receipts: ["consumed", "not_sent", "excluded", "failed", "received"].map((status, index) => ({
      evidenceId: `material-${index}`, status: status as SkillRunView["receipts"][number]["status"], reason: null, consumedDigest: null, consumerStage: null,
    })) };
    const mock = server({ run }); render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={mock.api} />);
    await screen.findByText(/已接收，尚未确认消费/, { selector: "li" });
    for (const status of [/已排除，未消费/, /处理失败/]) {
      expect(screen.getByText(status, { selector: "li" })).toBeTruthy();
      expect(screen.getByText(status, { selector: ".wb-chip" })).toBeTruthy();
    }
    expect((screen.getByRole("button", { name: /继续下一阶段/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "取消运行" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("erases a revoked snapshot before fetching any artifact body", async () => {
    const mock = server({ run: { ...partial, state: "revoked", sourceRedacted: true } }); render(standalone(mock.api));
    await screen.findByText(/已撤销：原始来源/);
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).includes("/artifacts/"))).toHaveLength(0);
    expect(screen.queryByText(artifact.markdown.split("\n")[1])).toBeNull();
  });
  it.each(["problem_definition", "deep_research"] as const)("supports %s records", async skillKey => {
    const mock = server({ run: { ...partial, skillKey } }); render(standalone(mock.api));
    await screen.findByText(artifact.markdown.split("\n")[1]);
    if (skillKey === "deep_research") { expect(screen.getByRole("article", { name: "@深度研究（运行记录）" })).toBeTruthy(); expect(screen.queryByRole("button", { name: /继续下一阶段/ })).toBeNull(); }
    else expect(screen.getByRole("button", { name: /继续下一阶段/ })).toBeTruthy();
  });
});

describe("foreground authorization for terminal runs", () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  it.each([partial, completed])("does not reload unchanged $state bodies when SSE closes", async run => {
    const mock = server({ run });
    const bodies = vi.spyOn(mock.api, "getSkillArtifact");
    render(standalone(mock.api));
    await act(async () => {});
    expect(bodies).toHaveBeenCalledTimes(run.artifacts.length);
    await act(async () => mock.streams[0].close());
    expect(bodies).toHaveBeenCalledTimes(run.artifacts.length);
  });

  it("retries missing bodies and reads a newer artifact revision on stream closure", async () => {
    const mock = server({ run: completed });
    const bodies = vi.spyOn(mock.api, "getSkillArtifact").mockRejectedValueOnce(new Error("offline"));
    render(standalone(mock.api));
    await act(async () => {});
    expect(bodies).toHaveBeenCalledTimes(2);
    mock.setRun({ ...completed, revision: completed.revision + 1, artifacts: [
      completed.artifacts[0], { ...completed.artifacts[1], revision: 2 },
    ] });
    bodies.mockResolvedValueOnce(artifact).mockResolvedValueOnce({ ...outline, revision: 2 });
    await act(async () => mock.streams[0].close());
    expect(bodies.mock.calls.map(([, id]) => id)).toEqual([artifact.id, outline.id, artifact.id, outline.id]);
    expect(screen.getByText(artifact.markdown.split("\n")[1])).toBeTruthy();
  });

  it.each(["timeout", "hidden", "unmount"])("aborts a stalled HTTP 200 body on %s", async reason => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const mock = server({ run: completed }), view = privateScope(mock.api);
    await act(async () => {});
    await act(async () => mock.streams[0].close());
    const reads = vi.spyOn(mock.api, "getSkillRun");
    let signal!: AbortSignal;
    mock.fetchImpl.mockImplementationOnce(async (_, init) => {
      signal = init!.signal!;
      return new Response(new ReadableStream({ start(controller) {
        signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
      } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    await advance(3000);
    expect(signal.aborted).toBe(false);
    mock.setRun({ ...completed, sourceRedacted: true });
    if (reason === "unmount") {
      view.unmount();
      expect(signal.aborted).toBe(true);
      await advance(30000);
      expect(reads).toHaveBeenCalledTimes(1);
      return;
    }
    if (reason === "hidden") {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(signal.aborted).toBe(true);
      await advance(30000);
      expect(reads).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    } else {
      await advance(5000);
      expect(signal.aborted).toBe(true);
      expect(view.container.textContent).toContain("private-pdf");
      await advance(1000);
    }
    view.expectErased();
    expect(view.container.outerHTML).not.toContain("private-pdf");
    await advance(30000);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("fences a late snapshot and its finally while the replacement check is pending", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const mock = server(), view = privateScope(mock.api);
    await act(async () => {});
    let old!: (run: SkillRunView) => void, fresh!: (run: SkillRunView) => void;
    const reads = vi.spyOn(mock.api, "getSkillRun")
      .mockImplementationOnce(() => new Promise(resolve => { old = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { fresh = resolve; }));
    await advance(3000);
    for (const state of ["hidden", "visible"] as const) {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    expect(reads.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(reads).toHaveBeenCalledTimes(2);
    await act(async () => old({ ...partial, sourceRedacted: true }));
    await advance(3000);
    expect(view.onInvalidated).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(2);
    await act(async () => fresh({ ...partial, sourceRedacted: true }));
    view.expectErased();
  });

  it.each(["revoked", "redacted", "artifact"])("erases even hidden private content on an unchanged revision marked %s", async reason => {
    vi.useFakeTimers();
    const mock = server({ run: completed }), view = privateScope(mock.api);
    const reads = vi.spyOn(mock.api, "getSkillRun"), bodies = vi.spyOn(mock.api, "getSkillArtifact");
    await act(async () => {});
    await act(async () => mock.streams[0].close());
    expect(view.container.textContent).toContain(artifact.markdown.split("\n")[1]);
    expect(view.container.textContent).toContain("private-pdf");
    reads.mockClear(); bodies.mockClear();
    await advance(2999);
    expect(reads).not.toHaveBeenCalled();
    await advance(1);
    expect(reads).toHaveBeenCalledTimes(1);
    mock.setRun({ ...completed, state: reason === "revoked" ? "revoked" : "completed", sourceRedacted: reason === "redacted",
      artifacts: reason === "artifact" ? completed.artifacts.map(item => ({ ...item, state: "revoked" })) : completed.artifacts });
    await advance(3000);
    view.expectErased();
    expect(view.container.outerHTML).not.toContain("private-pdf");
    expect(view.container.textContent).not.toContain(outline.markdown);
    expect(bodies).not.toHaveBeenCalled();
    await advance(6000);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it.each(["unmount", "project"])("pauses partial checks while hidden, retries transient failures and cleans up on %s", async change => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const mock = server(), view = render(standalone(mock.api));
    await act(async () => {});
    const reads = vi.spyOn(mock.api, "getSkillRun").mockRejectedValueOnce(new Error("offline"));
    const bodies = vi.spyOn(mock.api, "getSkillArtifact");
    await advance(6000);
    expect(reads).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain(artifact.markdown.split("\n")[1]);
    await advance(3000);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(bodies).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    if (change === "unmount") view.unmount();
    else view.rerender(<WorkbenchSkillRunPanel api={mock.api} projectId="p2" authzEpoch={2} runIds={[]} />);
    expect(vi.getTimerCount()).toBe(0);
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(6000);
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

describe("honest terminal and artifact projection", () => {
  it.each(["v1", "research-v2"])("keeps a completed %s run's partial artifact a draft", async workflowVersion => {
    const run = { ...completed, workflowVersion, artifacts: [partial.artifacts[0]] };
    const mock = server({ run, artifacts: [artifact] });
    render(standalone(mock.api));
    await screen.findByRole("button", { name: "阶段草稿 v1" });
    expect(screen.getByText(/部分产出，尚非完整成稿/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /最终报告/ })).toBeNull();
    expect(screen.queryByText("完整成稿")).toBeNull();
  });

  it("labels ready artifacts as finished and permits the existing formal export", async () => {
    const output = { ...artifact, state: "ready" as const };
    const run = { ...completed, workflowVersion: "research-v2", artifacts: [{ ...partial.artifacts[0], state: "ready" as const }] };
    const mock = server({ run, artifacts: [output] });
    render(standalone(mock.api));
    await screen.findByRole("button", { name: "精读最终报告 v1" });
    expect(screen.getByText("完整成稿")).toBeTruthy();
    expect(screen.getByRole("link", { name: "PPTX" })).toBeTruthy();
  });

  it.each(["offline", "stale"])("shows terminal failures and unknown fees despite a %s follow-up read", async mode => {
    const run: SkillRunView = { ...partial, workflowVersion: "research-v2", state: "running", errorCode: null, artifacts: [] };
    const mock = server({ run }); render(standalone(mock.api));
    await waitFor(() => expect(mock.streams.length).toBe(1));
    const reads = vi.spyOn(mock.api, "getSkillRun");
    if (mode === "offline") reads.mockRejectedValueOnce(new Error("offline"));
    else mock.setRun({ ...run, revision: 6 });
    await act(async () => mock.streams[0].send(encode(event("run.terminal", {
      state: "failed", nextStage: null, errorCode: "billing_reconciliation_required",
    }, 8, 6))));
    expect(screen.getByText("失败").dataset.state).toBe("failed");
    expect(screen.getByText(/实际费用暂未知/)).toBeTruthy();
    // A buffered phase, including a higher seq at the same revision, cannot revive the terminal.
    await act(async () => mock.streams[0].send(encode(event("run.phase", { phase: "causal_chain_reading" }, 9, 6))));
    expect(screen.queryByText("运行中")).toBeNull();
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("deduplicates replayed phases and immediately keeps a cancellation terminal", async () => {
    const run: SkillRunView = { ...partial, workflowVersion: "research-v2", state: "running", artifacts: [] };
    const mock = server({ run }); render(standalone(mock.api));
    await waitFor(() => expect(mock.streams.length).toBe(1));
    await act(async () => mock.streams[0].send(encode(event("run.phase", { phase: "ingest_evidence" }, 7, 6))
      + encode(event("run.phase", { phase: "ignored-replay" }, 7, 6))));
    expect(screen.getByText("当前阶段").parentElement?.textContent).toContain("提取证据");
    expect(screen.queryByText("ignored-replay")).toBeNull();
    vi.spyOn(mock.api, "getSkillRun").mockRejectedValueOnce(new Error("offline"));
    await act(async () => mock.streams[0].send(encode(event("run.terminal", { state: "cancelled", nextStage: null, errorCode: "cancelled" }, 8, 7))));
    expect(screen.getByText("已取消")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "取消运行" })).toBeNull();
  });

  it("clears body immediately on revoked terminal before a failing refresh", async () => {
    const mock = server({ run: { ...partial, state: "running" } }); render(standalone(mock.api));
    await screen.findByText(artifact.markdown.split("\n")[1]);
    vi.spyOn(mock.api, "getSkillRun").mockRejectedValueOnce(new Error("offline"));
    await act(async () => mock.streams[0].send(encode(event("run.terminal", { state: "revoked", nextStage: null, errorCode: "source_revoked" }, 7, 6))));
    expect(screen.queryByText(artifact.markdown.split("\n")[1])).toBeNull();
    expect(screen.getByText(/已清除产物正文与预览/)).toBeTruthy();
  });
});

describe("versioned report reader", () => {
  const note = { ...artifact, id: "reading-B", revision: 2,
    markdown: "# 标题\n## 第一章\n```\n## 示例\n```\n### 第二章\n研究发现" };
  const artifacts = [outline, artifact, note];
  const run = { ...completed, artifacts: artifacts.map(({ id, kind, revision, state }) => ({ id, kind, revision, state })) };

  it("prefers the latest note, keeps explicit selection on refresh and exposes stage details", async () => {
    const mock = server({ run, artifacts });
    const { container } = render(standalone(mock.api));
    const main = await screen.findByRole("button", { name: "阶段草稿 v2" });
    expect(main.getAttribute("aria-pressed")).toBe("true");
    const progress = screen.getByRole("button", { name: "溯源与详情" });
    expect(container.querySelector(".wb-steps")).toBeNull();
    fireEvent.click(progress);
    expect(container.querySelectorAll(".wb-steps li")).toHaveLength(3);
    expect(screen.getByRole("group", { name: "阶段与历史版本" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /阶段草稿 v1/ }));
    expect(screen.getByRole("heading", { name: "合成精读笔记" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /组会 PPT/ }));
    fireEvent.click(screen.getByRole("button", { name: "重新读取运行状态" }));
    await waitFor(() => expect(mock.streams.length).toBe(2));
    expect(screen.getByRole("button", { name: /组会 PPT/ }).getAttribute("aria-pressed")).toBe("true");
  });

  it("ranks ready revisions first, falls back to newest draft and expands live steps on request", async () => {
    const items = [2, 1, 3].map(revision => ({ id: "report" + revision, kind: "review" as const, revision, state: "partial" as const }));
    const live = { ...partial, state: "running" as const, skillKey: "review_diagnosis" as const, artifacts: items };
    expect(groupSkillOutputs(live).primary?.revision).toBe(3);
    const notes = items.map(item => ({ ...item, kind: "reading_note" as const }));
    expect(groupSkillOutputs({ ...live, skillKey: "paper_reading", state: "completed",
      artifacts: [notes[2], { ...notes[0], state: "ready" }] }).primary?.revision).toBe(2);
    expect(groupSkillOutputs({ ...live, artifacts: [items[2], { ...items[1], state: "ready" }, { ...items[0], state: "ready" }] }).primary?.revision).toBe(2);
    render(standalone(server({ run: { ...live, artifacts: [] } }).api));
    const summary = await screen.findByRole("button", { name: "溯源与详情" });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list", { name: "研究进度" })).toBeNull();
    fireEvent.click(summary);
    expect(screen.getByRole("list", { name: "研究进度" })).toBeTruthy();
  });

  it("navigates actual headings only and copies and downloads the selected Markdown", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined), scroll = vi.fn(), click = vi.fn();
    const createObjectURL = vi.fn(() => "blob:report"), revokeObjectURL = vi.fn();
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createObjectURL; static revokeObjectURL = revokeObjectURL; });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { click(this.download); });
    try {
      const mock = server({ run, artifacts });
      render(standalone(mock.api));
      const toc = await screen.findByText("章节目录");
      fireEvent.click(toc);
      const target = screen.getByRole("heading", { name: "第二章" });
      target.scrollIntoView = scroll;
      expect(within(screen.getByRole("navigation", { name: "章节目录" })).getAllByRole("button")).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "第二章" }));
      expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
      expect(toc.closest("details")!.open).toBe(false);
      const reads = vi.spyOn(mock.api, "getSkillRun");
      fireEvent.click(screen.getByRole("button", { name: "复制 Markdown" }));
      await screen.findByText("已复制");
      expect(reads).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(note.markdown);
      fireEvent.click(screen.getByRole("button", { name: "导出 .md" }));
      await waitFor(() => expect(click).toHaveBeenCalledWith("reading_note-v2.md"));
      expect(reads).toHaveBeenCalledTimes(2);
      expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:report");
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("retained drafts after SSE closes", () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const actions = ["复制 Markdown", "导出 .md"] as const;
  const button = (name: string) => screen.getByRole("button", { name });
  afterEach(() => vi.unstubAllGlobals());

  async function closedRun(run: SkillRunView) {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const writeText = vi.fn(), createObjectURL = vi.fn(() => "blob:test");
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createObjectURL; static revokeObjectURL = vi.fn(); });
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const mock = server({ run }), view = privateScope(mock.api);
    await act(async () => {});
    await act(async () => mock.streams[0].close());
    const reads = vi.spyOn(mock.api, "getSkillRun");
    expect(view.container.textContent).toContain(artifact.markdown.split("\n")[1]);
    expect(view.container.textContent).toContain("private-pdf");
    for (const action of actions) expect(button(action)).toBeTruthy();
    function noTransfer() {
      expect(writeText).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(download).not.toHaveBeenCalled();
    }
    return { mock, view, reads, visibility, noTransfer, checkErased() {
      view.expectErased();
      expect(view.container.outerHTML).not.toContain("private-pdf");
      for (const action of actions) expect(view.container.textContent).not.toContain(action);
      noTransfer();
    } };
  }

  describe.each(["cancelled", "failed", "partial", "completed"] as const)("%s with reading_note v1", state => {
    const run = { ...partial, state };
    it.each(["poll", "foreground", ...actions])("revokes the entire scope via %s", async trigger => {
      const { mock, reads, visibility, checkErased } = await closedRun(run);
      mock.setRun({ ...run, sourceRedacted: true });
      if (trigger === "poll") {
        await advance(2999);
        expect(reads).not.toHaveBeenCalled();
        await advance(1);
      } else if (trigger === "foreground") {
        visibility.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        await advance(9000);
        expect(reads).not.toHaveBeenCalled();
        visibility.mockReturnValue("visible");
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      } else {
        await act(async () => { fireEvent.click(button(trigger)); });
      }
      expect(reads).toHaveBeenCalledTimes(1);
      checkErased();
      await advance(9000);
      expect(reads).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(actions)("%s preflight", action => {
    it.each([401, 403, 404])("erases on HTTP %i", async status => {
      const { mock, checkErased } = await closedRun(completed);
      mock.fetchImpl.mockResolvedValueOnce(json({}, status));
      await act(async () => { fireEvent.click(button(action)); });
      checkErased();
    });

    it.each(["offline", "version", "missing"])("blocks an unconfirmed body on %s", async reason => {
      const { mock, reads, noTransfer, checkErased } = await closedRun(completed);
      if (reason === "offline") reads.mockRejectedValueOnce(new Error("offline"));
      else mock.setRun({ ...completed, artifacts: reason === "missing" ? [] :
        completed.artifacts.map(item => ({ ...item, revision: item.revision + 1 })) });
      await act(async () => { fireEvent.click(button(action)); });
      if (reason === "missing") checkErased();
      else expect(screen.getByText(/无法确认权限或版本/)).toBeTruthy();
      noTransfer();
    });

    it.each(["timeout", "switch", "unmount", "revocation", "hidden"])("fences a late success after %s", async reason => {
      const { mock, view, reads, visibility, noTransfer, checkErased } = await closedRun(completed);
      let finish!: (run: SkillRunView) => void;
      reads.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      fireEvent.click(button(action));
      const signal = reads.mock.calls[0][1]!.signal!;
      expect(signal.aborted).toBe(false);
      noTransfer();
      if (reason === "switch") {
        fireEvent.click(screen.getByRole("button", { name: /组会 PPT/ }));
        fireEvent.click(screen.getByRole("button", { name: "阶段草稿 v1" }));
      } else if (reason === "unmount") view.unmount();
      else if (reason === "hidden") {
        visibility.mockReturnValue("hidden");
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      } else if (reason === "revocation") {
        mock.setRun({ ...completed, sourceRedacted: true });
        await advance(3000);
        checkErased();
      } else {
        await advance(4999);
        expect(signal.aborted).toBe(false);
        await advance(1);
        expect(screen.getByText(/无法确认权限或版本/)).toBeTruthy();
      }
      expect(signal.aborted).toBe(true);
      await act(async () => { finish(completed); });
      noTransfer();
    });
  });
});

const halfPage = "[材料:authorized p.123]";
const fullPage = "[材料：authorized p.123]";
function renderCitations(text: string) {
  const { anchor, onOriginal } = citationProps();
  const target = { anchor, label: "查看原文", number: 1, displayName: "材料 1" };
  const anchors = new Map([[halfPage, target], [fullPage, target]]);
  const { container } = render(<>{renderSafeSkillMarkdown(text, { anchors, onOriginal })}</>);
  return { container, anchor, onOriginal };
}

it.each([
  ["`", "`"],
  ["```md\n", "\n```"],
  ["~~~md\n", "\n~~~"],
  ["  ~~~~md\n", "\n  ~~~~~"],
])("keeps citation examples literal in %s code", (open, close) => {
  const sample = halfPage + halfPage + fullPage;
  const { container } = renderCitations(open + sample + close);
  expect(container.querySelectorAll("button")).toHaveLength(0);
  expect(container.querySelector("code")?.textContent).toBe(sample);
});

it("ignores shorter, mismatched and nonempty closing fences", () => {
  const sample = "~~~\n````\n~~~~md\n" + halfPage + fullPage;
  const { container } = renderCitations("~~~~\n" + sample + "\n~~~~~\n" + fullPage);
  expect(container.querySelector("code")?.textContent).toBe(sample);
  expect(container.querySelectorAll("button")).toHaveLength(1);
});

it.each([["", 1], [" ", 2], ["，", 2], ["另见", 2]] as const)(
  "folds mixed-width colons only across an empty separator %s", (separator, count) => {
    const { container, anchor, onOriginal } = renderCitations(halfPage + separator + fullPage + halfPage);
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(count);
    expect(buttons[0].textContent).toBe("[1, p.123]");
    fireEvent.click(buttons[0]);
    fireEvent.click(screen.getByRole("button", { name: "打开原文" }));
    expect(onOriginal).toHaveBeenCalledWith(anchor);
  },
);

it("matches equal-length inline backtick runs before interpreting citations", () => {
  const id = "12345678-1234-1234-1234-123456789abc";
  const half = "[材料:" + id + " p.2]";
  const full = "[材料：" + id + " p.2]";
  const sample = "示例`" + half + full;
  const { anchor, onOriginal } = citationProps();
  const target = { anchor: { ...anchor, location: { kind: "pdf" as const, page: 2 } }, label: "原文" };
  const anchors = new Map([[half, target], [full, target]]);
  const { container } = render(<>{renderSafeSkillMarkdown("``" + sample + "``", { anchors, onOriginal })}</>);
  expect(container.querySelectorAll("button")).toHaveLength(0);
  expect(container.querySelector("code")?.textContent).toBe(sample);
});

it("leaves unmatched runs literal and folds only outside matched inline code", () => {
  const pair = halfPage + fullPage;
  const { container } = renderCitations("`未闭合 ```a``" + pair + "```" + pair);
  expect(container.querySelector("code")?.textContent).toBe("a``" + pair);
  expect(container.querySelectorAll("button")).toHaveLength(1);
  expect(container.textContent).toContain("`未闭合");
});

it.each([
  ["`", "TTFT"],
  ["``", "示例`[材料:12345678-1234-1234-1234-123456789abc p.2][材料：12345678-1234-1234-1234-123456789abc p.2]"],
  ["``", "内含 ** 和 `" + halfPage + fullPage],
])("keeps %s code atomic inside emphasis", (ticks, sample) => {
  const { container } = renderCitations("**正文 " + ticks + sample + ticks + " 用时**");
  expect(container.querySelector("strong > code")?.textContent).toBe(sample);
  expect(container.querySelector("strong")?.textContent).toBe("正文 " + sample + " 用时");
  expect(container.textContent).toBe("正文 " + sample + " 用时");
  expect(container.querySelectorAll("button, .wb-citation")).toHaveLength(0);
});


describe("structured diagnostics outside the report body", () => {
  const ready = { ...artifact, state: "ready" as const, markdown: "## 核心结论\n作者的可执行结论保持原样。" };
  const run = { ...completed, workflowVersion: "research-v2", artifacts: [{ ...completed.artifacts[0], state: "ready" as const }] };
  const check: StageVerification = { attempt: 1, stage: "causal_chain_reading", finish: "stop", charsInBody: ready.markdown.length,
    charsStored: ready.markdown.length, elapsedMs: 1, groups: 0, atoms: 0, located: 0, supported: 0, flagged: 1,
    codes: [{ code: "budget_exceeded", count: 1 }], issues: [], nextAction: "review",
    experimentBudget: { status: "exceeded", executable: false, gpuHours: "16", maxGpuHours: "8", reduceRows: [1] } };
  function setup(verification = check, currentRun = run, currentArtifact = ready) {
    const mock = server({ run: currentRun, artifacts: [currentArtifact] });
    vi.spyOn(mock.api, "getVerification").mockResolvedValue(verification);
    return { ...mock, ...render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />) };
  }

  it.each([
    ["plan", "ready", "实验计划"],
    ["existing", "ready", "无需新增实验"],
    ["insufficient", "partial", "依据不足"],
    ["existing", "partial", "方法草稿"],
    [undefined, "ready", "方法草稿"],
  ] as const)("shows the %s decision for a %s method outside the author's prose", async (methodDecision, state, expected) => {
    const method = { ...ready, state, kind: "experiment_plan" as const };
    const mock = server({ run: { ...run, skillKey: "method_design", artifacts: [{ ...run.artifacts[0], state, kind: method.kind }] },
      artifacts: [method] });
    vi.spyOn(mock.api, "getVerification").mockResolvedValue({ ...check, methodDecision, stage: "minimal_experiment_plan",
      supported: 1, flagged: 0, codes: [], experimentBudget: undefined });
    const view = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />);
    await waitFor(() => expect(view.container.querySelector(".wb-draft-boundary")?.textContent).toContain(expected));
    expect(view.container.querySelector(".wb-draft-boundary")?.textContent).toContain("未执行实验");
    expect(view.container.querySelector(".wb-research-markdown")?.textContent).toBe("核心结论作者的可执行结论保持原样。");
    expect(view.container.querySelector(".wb-state")?.textContent).not.toContain("完整成稿");
    expect(view.container.querySelector(".wb-experiment-budget")).toBeNull();
  });

  it.each(["allowed", "revoked", "truncated", "missing", "changed", "interrupted"])("copies only the scoped review revision (%s)", async mode => {
    const notice = "审稿意见待复核 · 条件未匹配 · 图表待核";
    const review = { ...ready, kind: "review" as const, readLimitations: [notice, "材料 1 · 第 2 页未读"] };
    const current: SkillRunView = { ...run, skillKey: "review_diagnosis", artifacts: [{ ...run.artifacts[0], kind: review.kind }] };
    const mock = server({ run: current, artifacts: [review] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const exported = "> " + notice + "\n\n" + review.markdown;
    const view = render(standalone(mock.api));
    await screen.findByRole("button", { name: /审稿意见待复核.*条件未匹配.*图表待核/ });
    const button = await screen.findByRole("button", { name: "复制 Markdown" });
    mock.fetchImpl.mockImplementationOnce(async path => {
      expect(String(path)).toBe("/api/agent/skill-runs/run-A/artifacts/reading-A/export?revision=1&format=md");
      if (mode === "revoked") return new Response(null, { status: 403 });
      if (mode === "changed") mock.setRun({ ...current, revision: current.revision + 1 });
      const length = new TextEncoder().encode(exported).length;
      const headers = new Headers({ "Content-Type": "text/markdown", "Content-Length": String(length) });
      if (mode !== "missing") headers.set("X-Markdown-Bytes", String(length + Number(mode === "truncated")));
      const response = new Response(exported, { headers });
      if (mode === "interrupted") vi.spyOn(response, "arrayBuffer").mockRejectedValue(new Error("stream interrupted"));
      return response;
    });
    await act(async () => { fireEvent.click(button); });
    if (mode === "allowed") expect(writeText).toHaveBeenCalledWith(exported);
    else expect(writeText).not.toHaveBeenCalled();
    if (mode === "revoked") expect(view.container.querySelector(".wb-research-markdown")).toBeNull();
  });

  it.each(["allowed", "revoked", "truncated", "changed"])("uses only the authorized method download for copy (%s)", async mode => {
    const method = { ...ready, kind: "experiment_plan" as const };
    const current: SkillRunView = { ...run, skillKey: "method_design", artifacts: [{ ...run.artifacts[0], kind: method.kind }] };
    const mock = server({ run: current, artifacts: [method] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const exported = "方法草稿，系统未执行实验。\n\n" + method.markdown;
    const view = render(standalone(mock.api));
    const button = await screen.findByRole("button", { name: "复制 Markdown" });
    mock.fetchImpl.mockImplementationOnce(async path => {
      expect(String(path)).toBe("/api/agent/skill-runs/run-A/artifacts/reading-A/export?revision=1&format=md");
      if (mode === "revoked") return new Response(null, { status: 403 });
      if (mode === "changed") mock.setRun({ ...current, revision: current.revision + 1 });
      return new Response(exported, { headers: { "Content-Type": "text/markdown; charset=utf-8",
        "Content-Length": String(new TextEncoder().encode(exported).length + Number(mode === "truncated")) } });
    });
    await act(async () => { fireEvent.click(button); });
    if (mode === "allowed") expect(writeText).toHaveBeenCalledWith(exported);
    else expect(writeText).not.toHaveBeenCalled();
    if (mode === "revoked") expect(view.container.querySelector(".wb-research-markdown")).toBeNull();
  });

  it("shows a compact warning outside Markdown and opens and focuses verification without changing the two header rows", async () => {
    const view = setup();
    const notice = await screen.findByRole("button", { name: /超出实验预算.*查看核验提醒$/ });
    expect(notice.getAttribute("data-tone")).toBe("warning");
    expect(notice.textContent).toContain("超出实验预算");
    expect(notice.closest(".wb-research-markdown")).toBeNull();
    expect(view.container.querySelector(".wb-research-markdown")?.textContent).toBe("核心结论作者的可执行结论保持原样。");
    expect(view.container.querySelectorAll("[data-header-row]")).toHaveLength(2);
    const toggle = screen.getByRole("button", { name: "溯源与详情" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(notice);
    expect(screen.getByRole("link", { name: "Markdown" }).closest("footer")).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const section = screen.getByRole("region", { name: "核验与历史版本" });
    expect(document.activeElement).toBe(section);
    expect(section.querySelector("details")?.open).toBe(true);
    expect(section.textContent).toContain("预计 16 / 8 GPU·h");
    fireEvent.keyDown(section, { key: "Escape" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    expect(view.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it.each(["budget_unknown", "heading_missing", "output_length", "interval_insufficient", "review_requires_confirmation", "single_source_scope", "future_code"])("keeps %s discoverable with the appropriate priority", async code => {
    setup({ ...check, codes: [{ code, count: 1 }], experimentBudget: undefined });
    const notice = await screen.findByRole("button", { name: (name: string) => name.includes(verificationMessages.get(code) ?? "待复核 / 请对照原文") && name.endsWith("查看核验提醒") });
    expect(notice.getAttribute("data-tone")).toBe(["budget_unknown", "heading_missing", "output_length"].includes(code) ? "warning" : code === "single_source_scope" ? "neutral" : "review");
    if (code === "future_code") expect(notice.textContent).toContain("待复核 / 请对照原文");
  });

  it("keeps a within-budget report quiet while retaining budget details in the closed drawer", async () => {
    setup({ ...check, codes: [], experimentBudget: { status: "within_budget", executable: true, gpuHours: "3.0", maxGpuHours: "8" } });
    await screen.findByRole("heading", { name: "核心结论" });
    expect(screen.queryByRole("button", { name: /查看核验提醒$/ })).toBeNull();
    expect(screen.getByRole("button", { name: "溯源与详情" }).getAttribute("aria-expanded")).toBe("false");
    openRunDetails();
    expect(screen.getByRole("region", { name: "实验预算核验" }).textContent).toContain("预算内 · 预计 3.0 / 8 GPU·h");
  });

  it("preserves the billing block and failure warning ahead of report diagnostics", async () => {
    setup(check, { ...run, state: "failed", errorCode: "billing_unknown" });
    await screen.findByRole("heading", { name: "核心结论" });
    expect(screen.getByText("费用待核销，已禁止自动重跑").closest("[role=alert]")?.textContent).toContain("实际费用暂未知");
    expect(screen.queryByRole("button", { name: /查看核验提醒$/ })).toBeNull();
    expect(screen.getAllByRole("alert").length).toBeGreaterThanOrEqual(2);
  });

  it.each(["revoked", "expired", "read-failed"])("does not expose diagnostics for an unreadable %s report", async mode => {
    const mock = server({ run: mode === "revoked" ? { ...run, state: "revoked", sourceRedacted: true } : run,
      artifacts: [{ ...ready, readableUntil: mode === "expired" ? "2000-01-01T00:00:00Z" : ready.readableUntil }] });
    vi.spyOn(mock.api, "getVerification").mockImplementation(async () => { if (mode === "read-failed") throw new Error("offline"); return check; });
    const view = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />);
    await screen.findByText(mode === "read-failed" ? /正文或核验信息读取失败/ : /已撤销/);
    expect(screen.queryByRole("button", { name: /查看核验提醒$/ })).toBeNull();
    expect(view.container.textContent).not.toContain("预计 16 / 8 GPU·h");
  });
});

describe("Fix1 verification versions and reader resilience", () => {
  const initial = { ...artifact, markdown: "## 旧版正文\n原始结论。" };
  const budget: StageVerification = { attempt: 1, stage: "causal_chain_reading", finish: "stop", charsInBody: initial.markdown.length,
    charsStored: initial.markdown.length, elapsedMs: 1, atoms: 0, groups: 0, located: 0, supported: 0, flagged: 1,
    codes: [{ code: "budget_exceeded", count: 1 }], issues: [], nextAction: "review",
    experimentBudget: { status: "exceeded", executable: false, gpuHours: "16", maxGpuHours: "8", reduceRows: [1] } };
  function setup() {
    let run = { ...partial, artifacts: [partial.artifacts[0]] }, body = initial;
    let verification: StageVerification | null = budget;
    let snapshot!: (view: SkillRunView) => void;
    const api = { getSkillRun: vi.fn(async () => run), getSkillArtifact: vi.fn(async () => body),
      getVerification: vi.fn(async () => verification),
      streamSkillRunEvents: vi.fn((_id, options) => { snapshot = options.onSnapshot; return new Promise(() => {}); }) } as unknown as WorkbenchSkillRunsApi;
    const mount = () => <WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={[run.id]} api={api} />;
    return { api, mount, emit: () => act(() => snapshot(run)), update(revision: number, state: "ready" | "partial", replace = false) {
      body = { ...body, revision, state, markdown: replace ? "## 新版正文\n已更新的结论。" : body.markdown };
      run = { ...run, revision: run.revision + 1, state: "completed", artifacts: [{ ...run.artifacts[0], revision, state }] };
      verification = null;
    } };
  }

  it.each(["ready", "replace"])("clears old budget and reduction rows when %s receives explicit null", async mode => {
    const mock = setup(); render(mock.mount());
    const notice = await screen.findByRole("button", { name: /超出实验预算.*查看核验提醒/ }); fireEvent.click(notice);
    expect(screen.getByRole("region", { name: "实验预算核验" }).textContent).toContain("16 / 8");
    mock.update(mode === "replace" ? 2 : 1, "ready", mode === "replace"); mock.emit();
    expect(screen.queryByRole("button", { name: /查看核验提醒/ })).toBeNull();
    await screen.findByText("完整成稿");
    await screen.findByRole("heading", { name: mode === "replace" ? "新版正文" : "旧版正文" });
    expect(screen.queryByRole("region", { name: "实验预算核验" })).toBeNull();
    expect(document.body.textContent).not.toContain("建议优先缩减");
  });

  it("drops a delayed old verification after the new null response and recovers on explicit retry", async () => {
    const mock = setup(); let resolve!: (v: StageVerification) => void;
    vi.mocked(mock.api.getVerification).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    render(mock.mount()); await waitFor(() => expect(resolve).toBeTypeOf("function"));
    mock.update(2, "ready", true); mock.emit();
    await screen.findByRole("heading", { name: "新版正文" });
    await act(async () => resolve(budget));
    expect(screen.queryByRole("button", { name: /查看核验提醒/ })).toBeNull();
    vi.mocked(mock.api.getVerification).mockRejectedValueOnce(new Error("offline"));
    mock.update(3, "ready"); mock.emit();
    await screen.findByText(/正文或核验信息读取失败/);
    vi.mocked(mock.api.getVerification).mockResolvedValue({ ...budget, charsStored: "## 新版正文\n已更新的结论。".length });
    fireEvent.click(screen.getByText("仅重试读取正文"));
    await screen.findByRole("button", { name: /超出实验预算.*查看核验提醒/ });
  });

  it.each(["codes", "issues", "dirty"])("reads the body with defensive %s collections", async mode => {
    const mock = setup();
    const issue = { code: "budget_exceeded", blockId: "b1", ordinal: 1, validSpanIds: [] };
    vi.mocked(mock.api.getVerification).mockResolvedValue({ ...budget, experimentBudget: undefined,
      codes: mode === "issues" ? undefined : mode === "dirty" ? [null, 123, {}, { code: "budget_exceeded", count: 1 }] : budget.codes,
      issues: mode === "codes" ? undefined : mode === "dirty" ? [null, 123, {}, issue] : [issue] } as unknown as StageVerification);
    render(mock.mount()); await screen.findByRole("heading", { name: "旧版正文" });
    fireEvent.click(screen.getByRole("button", { name: /超出实验预算.*查看核验提醒/ }));
    expect(screen.getByRole("region", { name: "实验预算核验" }).textContent).toContain("预算明细未知");
  });

  it("ignores composing, 229 and prevented Escape in both actual reader hooks", async () => {
    const mock = setup(), close = vi.fn();
    function Reader() {
      const readerRef = useRef<HTMLDivElement>(null), textareaRef = useRef<HTMLTextAreaElement>(null);
      useDrawerFocus({ readerRef, textareaRef, sidebarRef: readerRef, memoryDrawerRef: readerRef,
        memoryReturnFocusRef: useRef<HTMLElement | null>(null) } as Parameters<typeof useDrawerFocus>[0],
      { memoryDrawerOpen: false, drawerOpen: false } as Parameters<typeof useDrawerFocus>[1], true, useRef(false), vi.fn(), close);
      return <div className="wb-agent-reader" ref={readerRef} tabIndex={-1}>{mock.mount()}<textarea ref={textareaRef}/></div>;
    }
    render(<Reader/>); fireEvent.click(await screen.findByRole("button", { name: /超出实验预算.*查看核验提醒/ }));
    const section = screen.getByRole("region", { name: "核验与历史版本" }), toggle = screen.getByRole("button", { name: "溯源与详情" });
    for (const init of [{ isComposing: true }, { keyCode: 229 }, {}]) {
      const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
      if (!Object.keys(init).length) key.preventDefault();
      act(() => { section.dispatchEvent(key); });
      expect(toggle.getAttribute("aria-expanded")).toBe("true"); expect(close).not.toHaveBeenCalled();
    }
    fireEvent.keyDown(section, { key: "Escape" }); expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle); expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(toggle, { key: "Escape" }); expect(close).toHaveBeenCalledOnce();
  });
});

it("hides inherited receipts while a new follow-up is queued", async () => {
  const mock = server({run:{...partial,state:"queued",completedStages:[],artifacts:[],
    receipts:[{...partial.receipts[0],evidenceId:"parent-only",consumedDigest:"a".repeat(64)}]}});
  const view = render(standalone(mock.api));
  await screen.findByText(/暂无消费回执/);
  expect(view.container.textContent).not.toContain("parent-only");
  expect(view.container.innerHTML).not.toContain("a".repeat(64));
});

it.each([["delivery_unconfirmed","投递情况待核实"],["legacy_receipt_unverified","旧稿缺少独立纳入记录"]])("labels %s without exposing receipt hashes", async (reason,label) => {
  const mock = server({run:{...partial,receipts:[{...partial.receipts[0],status:"failed",reason,consumedDigest:"a".repeat(64)}]}});
  const view = render(standalone(mock.api));
  await waitFor(()=>expect(view.container.textContent).toContain(label));
  expect(view.container.innerHTML).not.toContain("a".repeat(64));
  expect(view.container.textContent).not.toContain(reason);
});

it.each(["success", "short", "denied", "switched", "revoked", "mixed", "changed"])("transfers only complete authorized reading exports: %s", async mode => {
  const props = citationProps();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  const view = render(<WorkbenchSkillRunPanel {...props} />);
  await screen.findByRole("heading", { name: "真实正文" });
  let resolve!: (response: Response) => void;
  const request = new Promise<Response>(done => { resolve = done; });
  props.mock.fetchImpl.mockImplementationOnce(() => request);
  fireEvent.click(screen.getByRole("button", { name: "复制 Markdown" }));
  expect(String(props.mock.fetchImpl.mock.calls.at(-1)?.[0])).toContain("/reading-A/export?revision=1&format=md");
  const text = "> 未选第 4 页\n\n授权正文";
  if (mode === "mixed") props.mock.setRun({ ...props.run, skillKey: "method_design" });
  if (mode === "changed") props.mock.setRun({ ...props.run, revision: props.run.revision + 1 });
  if (mode === "switched") view.rerender(<WorkbenchSkillRunPanel {...props} authzEpoch={2} runIds={[]} />);
  if (mode === "revoked") props.mock.setRun({ ...completed, state: "revoked", sourceRedacted: true });
  await act(async () => {
    resolve(new Response(text, { status: mode === "denied" ? 403 : 200,
      headers: { "Content-Type": "text/markdown", "X-Markdown-Bytes": String(new TextEncoder().encode(text).length + Number(mode === "short")) } }));
    await request;
  });
  if (mode === "success") await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
  else expect(writeText).not.toHaveBeenCalled();
});

it("keeps long reading details expandable behind a short summary", async () => {
  const props = citationProps();
  const detail = "未选第 4 页".repeat(70);
  vi.spyOn(props.api, "getSkillArtifact").mockResolvedValue({ ...artifact, state: "ready", readLimitations: ["图表待核 2 份", detail] });
  render(<WorkbenchSkillRunPanel {...props} />);
  await screen.findByText("图表待核 2 份");
  fireEvent.click(screen.getByRole("button", { name: "溯源与详情" }));
  const expansion = screen.getByText(/查看阅读明细/);
  expect(expansion.closest("details")?.open).toBe(false);
  fireEvent.click(expansion);
  expect(screen.getByText(detail).closest("details")?.open).toBe(true);
});

describe("current results and recovery", () => {
  it("offers all four explicit skills without starting a paid turn", () => {
    const mock = server(), choose = vi.fn();
    render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: [] }} onChooseSkill={choose} />);
    for (const name of ["精读论文", "审稿诊断", "定义问题", "设计方法"])
      fireEvent.click(screen.getByRole("button", { name }));
    expect(choose.mock.calls.flat()).toEqual(["paper_reading","review_diagnosis","problem_definition","method_design"]);
    expect(mock.fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps a same-revision preview while the ready body loads without enabling transfer", async () => {
    const props = citationProps("partial");
    render(<WorkbenchSkillRunPanel {...props}/>);
    await screen.findByRole("heading", { name: "真实正文" });
    const next = { ...props.run, revision: props.run.revision + 1,
      artifacts: [{ ...props.run.artifacts[0], state: "ready" as const }] };
    props.mock.setRun(next);
    let publish!: (result: SkillArtifact) => void;
    vi.spyOn(props.api, "getSkillArtifact").mockReturnValue(new Promise(resolve => { publish = resolve; }));
    openRunDetails(); fireEvent.click(screen.getByRole("button", { name: "重新读取运行状态" }));
    await screen.findByText(/正在载入定稿/);
    expect(screen.getByRole("heading", { name: "真实正文" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "PPTX" })).toBeNull();
    await act(async () => publish({ ...artifact, state: "ready", markdown: "## 定稿正文" }));
    await screen.findByRole("heading", { name: "定稿正文" });
    expect(screen.getByRole("link", { name: "PPTX" })).toBeTruthy();
  });

  it.each(["intact","truncated","changed"] as const)("binds the saved draft download to its own attempt (%s)", async mode => {
    const run = { ...partial, workflowVersion: "research-v2", state: "failed" as const, errorCode: "stage_output_invalid" };
    const {api, fetchImpl} = server({run});
    const text = "正文开始" + "中文实验结果".repeat(1900) + "正文结束";
    const check = {stage: "causal_chain_reading", attempt: 2, finish: "stage_output_invalid",
      charsStored: text.length, codes: [], issues: []} as unknown as StageVerification;
    vi.spyOn(api, "getVerification").mockImplementation(async (_,id) => id ? null : check);
    let reads = 0;
    vi.spyOn(api, "getStageContent").mockImplementation(async (_,id,v) => {
      expect(id).toBeNull(); expect(v.attempt).toBe(2);
      reads++;
      return {markdown: mode === "truncated" ? text.slice(0,100) : mode === "changed" && reads > 1 ? text + "x" : text,
        readableUntil: Date.now()/1000+90};
    });
    const create = vi.fn(()=> "blob:test");
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = vi.fn(); });
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(standalone(api));
    await waitFor(() => expect(reads).toBe(1));
    if (mode === "truncated") {
      await screen.findByText(/本次草稿暂不可用/);
      expect(screen.queryByText("下载草稿 .md")).toBeNull();
      expect(screen.queryByRole("link", {name:/Markdown|阶段记录/})).toBeNull();
    } else {
      const button = await screen.findByRole("button", {name:/下载草稿/});
      expect(screen.queryByRole("link", {name:"Markdown"})).toBeNull();
      await act(async () => { fireEvent.click(button); });
      expect(reads).toBe(2);
    }
    if (mode === "intact") {
      expect(download).toHaveBeenCalledTimes(1);
      const blob = (create.mock.calls as unknown as [Blob][])[0][0];
      expect(blob.size).toBe(new TextEncoder().encode(text).length);
    } else expect(download).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.some(([,i]) => i?.method === "POST")).toBe(false);
  });
});
