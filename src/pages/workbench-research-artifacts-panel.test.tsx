// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { WorkbenchSkillRunPanel } from "./WorkbenchSkillRunPanel";
import { WorkbenchResearchArtifactsPanel, type WorkbenchResearchArtifactsPanelProps } from "./WorkbenchResearchArtifactsPanel";
import { WorkbenchMaterialManifestCard } from "./WorkbenchMaterialManifestCard";
import {
  encodeSkillRunEvent as encode, skillRunEventFixture as event, researchArtifactsFixture as data,
  skillRunArtifactFixture as artifact, skillRunPartialFixture as partial, skillRunCompletedFixture as completed,
  skillRunOutlineFixture as outline, skillRunManifestFixture as manifest,
} from "./workbench-skill-runs-fixtures";
import type { SkillArtifact, SkillRunView } from "./workbench-research-contracts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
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
const clickSkillTab = () => fireEvent.click(screen.getByRole("tab", { name: "Skill 产物与运行" }));

describe("synthetic owner A / project A golden flow", () => {
  it("composes pinned paper/daily PR/PDF, honest confirmation, partial artifacts and an explicit remaining-stage resume", async () => {
    const mock = server();
    render(<><WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} />
      <WorkbenchMaterialManifestCard view={manifest} feeSummary="合成测试，不收费" onConfirm={vi.fn()} onRebuild={vi.fn()} /></>);
    fireEvent.click(screen.getByRole("tab", { name: "证据篮子" }));
    expect(screen.getByText("固定版本 head-fixed")).toBeTruthy();
    expect(screen.getAllByText(/未传输、未消费/).length).toBeGreaterThan(0);
    const privateScope = screen.getByRole("region", { name: "私有材料" });
    expect(privateScope.textContent).toContain("未发送"); expect(privateScope.textContent).toContain("local_file:private-pdf");
    clickSkillTab();
    await screen.findByText("视觉未核查");
    expect(screen.getByText("部分完成")).toBeTruthy();
    expect(screen.getByText("ingest_evidence、causal_chain_reading")).toBeTruthy();
    expect(screen.getAllByText("ppt_outline_synthesis").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "从下一阶段恢复（Resume）" }));
    await screen.findByText("已完成"); await screen.findByText(outline.markdown);
    expect(mock.stageCalls).toEqual(["ppt_outline_synthesis"]);
    const resume = mock.fetchImpl.mock.calls.find(([path]) => String(path).endsWith("/resume"))!;
    expect(JSON.parse(String(resume[1]?.body))).toMatchObject({ expectedRevision: 5, requestKey: expect.stringMatching(/^resume-/) });
    expect(Object.keys(JSON.parse(String(resume[1]?.body))).sort()).toEqual(["expectedRevision", "requestKey"]);
    expect(screen.queryByRole("button", { name: /Resume/ })).toBeNull();
  });
  it("heartbeats update only heartbeatAt and preserve phase", async () => {
    const run = { ...partial, state: "running" as const, phase: "causal_chain_reading" };
    const mock = server({ run }); render(standalone(mock.api));
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("run.heartbeat", { heartbeatAt: "2026-12-10T02:30:00Z" }, 6, 6))));
    await screen.findByText("2026-12-10T02:30:00Z");
    const phase = screen.getByText("当前阶段 phase").parentElement!;
    expect(phase.textContent).toContain("causal_chain_reading"); expect(phase.textContent).not.toContain("heartbeat");
  });
  it.each(["unknown_pending", "billing_reconciliation_required"])("disables explicit resume for %s without any automatic write", async errorCode => {
    const mock = server({ run: { ...partial, errorCode } }); render(standalone(mock.api));
    await screen.findByText(/费用待核销，已禁止自动重跑/);
    const resume = screen.getByRole("button", { name: /Resume/ }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true); fireEvent.click(resume);
    expect(mock.fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
  it("blocks a second resume after a 409 billing reconciliation response", async () => {
    const mock = server({ resumeStatus: 409, errorCode: "billing_reconciliation_required" }); render(standalone(mock.api));
    fireEvent.click(await screen.findByRole("button", { name: /Resume/ }));
    await waitFor(() => expect(screen.getAllByText(/费用待核销，已禁止自动重跑/).length).toBeGreaterThan(0));
    expect((screen.getByRole("button", { name: /Resume/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/resume"))).toHaveLength(1);
  });
  it("keeps readable partial artifacts after cancellation and sends the expected revision", async () => {
    const mock = server(); render(standalone(mock.api));
    await screen.findByText(artifact.markdown, { normalizer: text => text }); fireEvent.click(screen.getByRole("button", { name: "取消运行" }));
    await screen.findByText("已取消"); expect(screen.getByText(artifact.markdown, { normalizer: text => text })).toBeTruthy();
    const request = mock.fetchImpl.mock.calls.find(([path]) => String(path).endsWith("/cancel"))!;
    expect(JSON.parse(String(request[1]?.body))).toEqual({ expectedRevision: 5 });
    expect(screen.queryByRole("button", { name: "取消运行" })).toBeNull();
  });
  it("fetches a snapshot for expired SSE replay and never invents a redacted-source notice", async () => {
    const mock = server(); render(standalone(mock.api)); await screen.findByText(artifact.markdown, { normalizer: text => text });
    await waitFor(() => expect(mock.streams.length).toBe(1));
    const before = mock.fetchImpl.mock.calls.filter(([path]) => path === "/api/agent/skill-runs/run-A").length;
    act(() => mock.streams[0].send(encode(event("snapshot_required", { snapshotPath: "/api/agent/skill-runs/run-A" }, 50, 5))));
    await waitFor(() => expect(mock.fetchImpl.mock.calls.filter(([path]) => path === "/api/agent/skill-runs/run-A").length).toBeGreaterThan(before));
    expect(screen.getByText(artifact.markdown, { normalizer: text => text })).toBeTruthy();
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
      renderReportPanel={() => <p>PRIVATE REPORT PREVIEW</p>} renderNotesAndArtifacts={() => <textarea defaultValue="PRIVATE DRAFT PREVIEW" />} />);
    clickSkillTab(); await screen.findByText(artifact.markdown, { normalizer: text => text });
    await waitFor(() => expect(mock.streams.length).toBe(1));
    act(() => mock.streams[0].send(encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 7))
      + encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 8))));
    await screen.findByText(/访问已撤销/);
    expect(container.textContent).not.toContain(artifact.markdown); expect(container.textContent).not.toContain("PRIVATE REPORT");
    expect(container.querySelector("textarea")).toBeNull(); expect(onInvalidated).toHaveBeenCalledTimes(1);
  });
  it("a pending artifact GET never delays source revocation and cannot refill its erased cache", async () => {
    const mock = server(); const original = mock.fetchImpl.getMockImplementation()!;
    let finish!: (response: Response) => void, delayed = false;
    mock.fetchImpl.mockImplementation((path, init) => {
      if (delayed && String(path).includes("/artifacts/")) return new Promise(resolve => { finish = resolve; });
      return original(path, init);
    });
    const { container } = render(standalone(mock.api)); await screen.findByText(artifact.markdown, { normalizer: text => text });
    await waitFor(() => expect(mock.streams.length).toBe(1)); delayed = true;
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))
      + encode(event("source.revoked", { sourceKey: "local_file:private-pdf", reason: "deleted" }, 8))));
    await screen.findByText(/已撤销：原始来源/);
    await act(async () => { finish(json({ ...artifact, revision: 2, markdown: "LATE PRIVATE BODY" })); });
    expect(container.textContent).not.toContain("LATE PRIVATE BODY"); expect(container.textContent).not.toContain(artifact.markdown);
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
    const { container } = render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} renderNotesAndArtifacts={() => <p>PRIVATE NOTE</p>} />);
    clickSkillTab(); await screen.findByText(artifact.markdown, { normalizer: text => text }); revoked = true;
    act(() => mock.streams[0].send(encode(event("artifact.updated", { artifactId: "reading-A", artifactRevision: 2, state: "ready" }, 7))));
    await screen.findByText(/访问已撤销/); expect(container.textContent).not.toContain("PRIVATE NOTE"); expect(container.textContent).not.toContain(artifact.markdown);
  });
  it("fast A to B switching drops an old promise, old stream and old draft", async () => {
    const mock = server(), original = mock.fetchImpl.getMockImplementation()!;
    let late!: (response: Response) => void;
    mock.fetchImpl.mockImplementation((path, init) => String(path).includes("/artifacts/")
      ? new Promise(resolve => { late = resolve; }) : original(path, init));
    const props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} renderNotesAndArtifacts={() => <textarea defaultValue="OLD DRAFT" />} />);
    await waitFor(() => expect(late).toBeTypeOf("function"));
    const projectB = { ...data, projectId: "p2", evidence: [], judgments: [], matrix: [], runIds: [] };
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} projectId="p2" data={projectB} />);
    await act(async () => { late(json({ ...artifact, markdown: "OLD PROJECT BODY" })); });
    expect(view.container.textContent).not.toContain("OLD PROJECT BODY"); expect(view.container.querySelector("textarea")).toBeNull();
    clickSkillTab(); expect(screen.getByText(/暂无运行记录/)).toBeTruthy();
  });
  it("switching projects rejects frames from an already open old stream", async () => {
    const mock = server(), props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} />); await waitFor(() => expect(mock.streams.length).toBe(1));
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} projectId="p2" data={{ ...data, projectId: "p2", runIds: [], evidence: [], judgments: [], matrix: [] }} />);
    act(() => mock.streams[0].send(encode(event("run.phase", { phase: "OLD PROJECT PHASE" }, 99))));
    expect(view.container.textContent).not.toContain("OLD PROJECT PHASE"); expect(view.container.textContent).not.toContain(artifact.markdown);
  });
  it.each(["authzEpoch", "revocationEpoch"] as const)("changing %s clears old data and slots synchronously", async field => {
    const mock = server(), props = panelProps(mock.api);
    const view = render(<WorkbenchResearchArtifactsPanel {...props} renderReportPanel={() => <p>SENSITIVE REPORT</p>} />);
    expect(view.container.textContent).toContain("SENSITIVE REPORT");
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} {...{ [field]: 2 }} renderReportPanel={() => <p>SENSITIVE REPORT</p>} />);
    expect(view.container.textContent).not.toContain("SENSITIVE REPORT"); expect(view.container.textContent).not.toContain(artifact.markdown);
    expect(screen.getByText(/等待当前项目的授权数据/)).toBeTruthy();
  });
  it("does not display foreign project evidence, judgments or an unjoined matrix", () => {
    const mock = server(); render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: [],
      evidence: data.evidence.map(item => ({ ...item, projectId: "p2" })), judgments: data.judgments.map(card => ({ ...card, projectId: "p2" })) }} />);
    fireEvent.click(screen.getByRole("tab", { name: "证据篮子" })); expect(screen.getByText(/还没有收藏证据/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "机制矩阵与探新卡" })); expect(screen.getByText(/暂无可访问的矩阵证据/)).toBeTruthy();
  });
  it("renders a scientific counterevidence revision in both views and replaces the older card draft", () => {
    const mock = server(), props = panelProps(mock.api), initial = { ...data, runIds: [] };
    const view = render(<WorkbenchResearchArtifactsPanel {...props} data={initial} />);
    fireEvent.click(screen.getByRole("tab", { name: "机制矩阵与探新卡" })); fireEvent.click(screen.getByRole("button", { name: "探新卡" }));
    const card = { ...data.judgments[0], revision: 2, epistemicStatus: "refuted" as const, claim: "合成反证：简单基线已消除收益", counterEvidenceIds: ["daily-pr"] };
    const revised = { ...initial, judgments: [card], matrix: data.matrix.map(entry => ({ ...entry, judgmentRevision: 2, epistemicStatus: "refuted" as const,
      relation: entry.evidenceId === "daily-pr" ? "refutes" as const : entry.relation })) };
    view.rerender(<WorkbenchResearchArtifactsPanel {...props} data={revised} />);
    expect(screen.getByDisplayValue(card.claim)).toBeTruthy(); expect(screen.queryByDisplayValue(data.judgments[0].claim)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "机制矩阵" })); expect(screen.getByText("反证")).toBeTruthy();
    expect(screen.getAllByText("判断已被反证")).toHaveLength(2);
  });
});

describe("independent rendering and narrow screens", () => {
  it("uses four accessible single-panel tabs and the same judgments for both views", () => {
    const mock = server(); render(<WorkbenchResearchArtifactsPanel {...panelProps(mock.api)} data={{ ...data, runIds: [] }} renderReportPanel={() => <p>当前报告</p>} />);
    expect(screen.getAllByRole("tab")).toHaveLength(4); expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.click(screen.getByRole("tab", { name: "机制矩阵与探新卡" }));
    expect(screen.getByText("尚未核查相同负载")).toBeTruthy();
    const matrixRegion = screen.getByRole("region", { name: "矩阵横向滚动区域" }); expect(within(matrixRegion).getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "探新卡" })); expect(screen.getByDisplayValue(data.judgments[0].claim)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull(); expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("tab", { name: "机制矩阵与探新卡" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Skill 产物与运行" }).getAttribute("aria-selected")).toBe("true");
  });
  it("has explicit 375/639px responsive rules and a dedicated matrix scroll container", () => {
    const css = readFileSync("src/pages/workbench-research-artifacts.css", "utf8");
    expect(css).toMatch(/@media\s*\(max-width: 375px\)/); expect(css).toMatch(/@media\s*\(max-width: 639px\)/);
    expect(css).toMatch(/\.wb-research-artifacts \.wb-mechanism-scroll\s*\{[^}]*overflow-x: auto/);
    expect(css).toMatch(/\.wb-research-tabpanel\[hidden\]\s*\{[^}]*display: none/);
    expect(css).toContain("minmax(0, 1fr)");
  });
  it("default markdown is inert text: no arbitrary HTML, script, iframe, link or remote image loading", async () => {
    const malicious = "<img src='https://evil.example/tracker.png' onerror='alert(1)'> <script>alert(1)</script> <iframe src='https://evil.example'></iframe> ![x](https://evil.example/x.png) [link](javascript:alert(1))";
    const mock = server({ artifacts: [{ ...artifact, markdown: malicious }] }); const view = render(standalone(mock.api));
    await screen.findByText(malicious); expect(view.container.querySelector("img, script, iframe, a")).toBeNull();
    for (const file of ["WorkbenchSkillRunPanel.tsx", "WorkbenchResearchArtifactsPanel.tsx"]) {
      const source = readFileSync(`src/pages/${file}`, "utf8"); expect(source).not.toContain("dangerouslySetInnerHTML"); expect(source).not.toContain("innerHTML");
    }
  });
  it("accepts an injected safe markdown renderer and never calls it for empty/expired bodies", async () => {
    const renderer = vi.fn((text: string) => <p>安全插槽：{text}</p>), mock = server();
    const view = render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={mock.api} renderMarkdown={renderer} />);
    await screen.findByText(`安全插槽：${artifact.markdown}`, { normalizer: text => text }); expect(renderer).toHaveBeenCalledWith(artifact.markdown);
    view.unmount(); renderer.mockClear();
    const empty = server({ artifacts: [{ ...artifact, markdown: "EXPIRED SECRET", readableUntil: "2020-01-01T00:00:00Z" }] });
    const next = render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={empty.api} renderMarkdown={renderer} />);
    await screen.findByText(/正文已撤销或超过保留期/); expect(renderer).not.toHaveBeenCalled(); expect(next.container.textContent).not.toContain("EXPIRED SECRET");
  });
  it("erases a retained body when its readableUntil deadline passes while the panel stays open", async () => {
    const mock = server({ artifacts: [{ ...artifact, readableUntil: new Date(Date.now() + 300).toISOString() }] });
    render(standalone(mock.api)); await screen.findByText(artifact.markdown, { normalizer: text => text });
    await screen.findByText(/正文已撤销或超过保留期/); expect(screen.queryByText(artifact.markdown, { normalizer: text => text })).toBeNull();
  });
  it("renders a friendly 503 and preserves the readable partial result", async () => {
    const mock = server({ resumeStatus: 503 }); render(standalone(mock.api)); await screen.findByText(artifact.markdown, { normalizer: text => text });
    fireEvent.click(screen.getByRole("button", { name: /Resume/ })); await screen.findByText(/科研执行器尚未接入/);
    expect(screen.getByText(artifact.markdown, { normalizer: text => text })).toBeTruthy();
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/resume"))).toHaveLength(1);
  });
  it("displays every receipt honestly and disables writes for a viewer", async () => {
    const run: SkillRunView = { ...partial, receipts: ["consumed", "not_sent", "excluded", "failed", "received"].map((status, index) => ({
      evidenceId: `material-${index}`, status: status as SkillRunView["receipts"][number]["status"], reason: null, consumedDigest: null, consumerStage: null,
    })) };
    const mock = server({ run }); render(<WorkbenchSkillRunPanel projectId="p1" authzEpoch={1} runIds={["run-A"]} api={mock.api} />);
    await screen.findByText(/已接收，尚未确认消费/); expect(screen.getByText(/已排除，未消费/)).toBeTruthy(); expect(screen.getByText(/处理失败/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Resume/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "取消运行" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it.each(["queued", "running", "partial", "completed", "failed", "cancelled"] as const)("displays durable state %s", async state => {
    const mock = server({ run: { ...partial, state } }); render(standalone(mock.api)); await screen.findByText(state);
  });
  it("erases a revoked snapshot before fetching any artifact body", async () => {
    const mock = server({ run: { ...partial, state: "revoked", sourceRedacted: true } }); render(standalone(mock.api));
    await screen.findByText(/已撤销：原始来源/);
    expect(mock.fetchImpl.mock.calls.filter(([path]) => String(path).includes("/artifacts/"))).toHaveLength(0);
    expect(screen.queryByText(artifact.markdown, { normalizer: text => text })).toBeNull();
  });
  it.each(["problem_definition", "method_design", "review_diagnosis", "deep_research"] as const)("supports %s records", async skillKey => {
    const mock = server({ run: { ...partial, skillKey } }); render(standalone(mock.api));
    await screen.findByText(artifact.markdown, { normalizer: text => text });
    if (skillKey === "deep_research") { expect(screen.getByText("@深度研究（运行记录）")).toBeTruthy(); expect(screen.queryByRole("button", { name: /Resume/ })).toBeNull(); }
    else expect(screen.getByRole("button", { name: /Resume/ })).toBeTruthy();
  });
});
