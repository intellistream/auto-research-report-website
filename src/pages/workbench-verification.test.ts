// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchSkillRunPanel } from "./WorkbenchSkillRunPanel";
import { WorkbenchVerificationPanel } from "./WorkbenchVerificationPanel";
import { WorkbenchSkillRunsApi as VerificationApi, normalizeVerification, verificationBudget, verificationLocations, verificationNotice, verificationMessages, verificationSummary, type StageVerification, type WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { skillRunArtifactFixture, skillRunPartialFixture } from "./workbench-skill-runs-fixtures";
import type { ResearchFeed } from "./workbench-research-turns";
import { AgentApiError } from "./workbench-agent-contracts";
import { skillRunErrorMessage, stageFailureMessage } from "./workbench-skill-runs-api";

afterEach(cleanup);
const projection: StageVerification = {
  attempt: 1, stage: "ingest_evidence", finish: "stop", charsInBody: 10, charsStored: 10, elapsedMs: 10,
  groups: 40, atoms: 42, located: 40, supported: 0, flagged: 2, codes: [], issues: [], nextAction: "review",
};
it("separates locator rate from support and translates every warning", () => {
  expect(verificationSummary(projection)).toBe("正文已保存 · 引文核验 40/42 · 2 处页码待对照原文");
  expect(verificationSummary({ ...projection, located: 0, atoms: 0 })).toContain("无引文");
  for (const code of ["empty_output", "provider_error", "output_length", "transport_limit", "source_revoked",
    "lease_lost", "billing_unknown", "store_failed", "citation_syntax", "unknown_alias", "page_outside_packet",
    "ambiguous_locator", "missing_citation", "heading_missing", "subheading_missing", "ppt_pages_invalid", "ppt_points_invalid", "thin_section", "visual_unverified", "literal_sid", "packet_budget_exhausted",
    "reading_grounding_missing", "research_json_incomplete", "research_json_invalid", "research_json_ambiguous", "research_json_repaired"])
    expect(verificationMessages.get(code)).toMatch(/[一-龥]/);
});
it("explains minimum packet capacity and keeps billing recovery separate", () => {
  expect(skillRunErrorMessage(new AgentApiError("", "packet_budget_exhausted", 422))).toContain("缩短问题");
  expect(skillRunErrorMessage(new AgentApiError("", "billing_unknown", 422))).toContain("禁止自动重跑");
});
it.each(["packet_query_too_long", "packet_output_too_large", "packet_material_too_large"])("explains the actual packet capacity cause %s", reason => {
  const error = new AgentApiError("", "packet_budget_exhausted", 422, { details: { reason } });
  expect(skillRunErrorMessage(error)).toBe(verificationMessages.get(reason));
  expect(skillRunErrorMessage(error)).not.toContain("草稿");
});
it("shows a translated packet error in the expanded details", async () => {
  const run = { ...skillRunPartialFixture, state: "failed", errorCode: "packet_budget_exhausted" };
  const api = { getSkillRun: async () => run, getVerification: async () => null, getStageContent: async () => null } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, { api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true }));
  await screen.findByText("失败");
  const toggle = screen.getByRole("button", { name: /溯源与详情/ });
  fireEvent.click(toggle);
  const label = await screen.findByText("异常标识");
  expect(label.parentElement?.textContent).toContain(verificationMessages.get("packet_budget_exhausted"));
  expect(label.parentElement?.textContent).not.toContain("packet_budget_exhausted");
});
it.each([
  ["research_json_incomplete", "附录 JSON 未闭合"],
  ["subheading_missing", "三级标题不完整"],
  ["reading_grounding_missing", "核心机制或实验结论缺少可定位引文"],
] as const)("shows the specific format reason for stage_output_invalid (%s)", async (code, message) => {
  const run = { ...skillRunPartialFixture, workflowVersion: "research-v2", state: "failed", completedStages: [], artifacts: [], errorCode: "stage_output_invalid" };
  const api = {
    getSkillRun: async () => run,
    getVerification: async () => ({ ...projection, finish: "stage_output_invalid", charsStored: 120, nextAction: "retry", codes: [{ code, count: 1 }] }),
    getStageContent: async () => ({ markdown: "残稿正文".repeat(30), readableUntil: Date.now() / 1000 + 60 }),
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, { api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true }));
  expect((await screen.findByRole("alert")).textContent).toContain(message);
});
it("identifies missing reading sections without exposing raw labels or masking provider errors", () => {
  const check = { ...projection, stage: "causal_chain_reading", finish: "stage_output_invalid",
    codes: [{ code: "subheading_missing", count: 2 }], missingSubheadings: ["详细设计", "private text", "适用边界与反证"] };
  const label = stageFailureMessage("stage_output_invalid", check);
  expect(label).toContain("详细设计");
  expect(label).toContain("适用边界与反证");
  expect(label).not.toContain("private text");
  expect(stageFailureMessage("provider_error", check)).toBe(verificationMessages.get("provider_error"));
});
it.each(["output_length", "billing_unknown"])("first stage %s is red, revocation clears drafts", async errorCode => {
  const run = { ...skillRunPartialFixture, state: "failed", completedStages: [], artifacts: [], errorCode };
  const resumeSkillRun = vi.fn(async () => run);
  const api = {
    getSkillRun: vi.fn(async () => run),
    resumeSkillRun,
    getVerification: async () => ({ ...projection, finish: errorCode }),
    getStageContent: async () => ({ markdown: "受限残稿", readableUntil: Date.now() / 1000 + 60 }),
  } as unknown as WorkbenchSkillRunsApi;
  const panel = (epoch: number) => createElement(WorkbenchSkillRunPanel, {
    api, projectId: "p1", runIds: ["run-A"], authzEpoch: epoch, canWrite: true,
  });
  const view = render(panel(1));
  await screen.findByText("受限残稿");
  expect(screen.getByText("失败").dataset.state).toBe("failed");
  expect(screen.queryByRole("button", { name: "继续下一阶段" })).toBeNull();
  const retry = screen.getByRole("button", { name: "重试本阶段" }) as HTMLButtonElement;
  expect(retry.disabled).toBe(errorCode === "billing_unknown");
  fireEvent.click(retry);
  if (errorCode === "billing_unknown") expect(resumeSkillRun).not.toHaveBeenCalled();
  else await waitFor(() => expect(resumeSkillRun).toHaveBeenCalledOnce());
  run.state = "revoked";
  view.rerender(panel(2));
  expect(screen.queryByText("受限残稿")).toBeNull();
  expect(screen.queryByText(/截至第/)).toBeNull();
});

it.each(["503", "missing tail", "wrong length", "missing metadata", "lost records", "lost header", "NUL"])("blocks incomplete reports on %s and retries reads only", async mode => {
  const first = "🚀" + "x".repeat(199999), tail = mode === "NUL" ? "a\0b\n[待核对页码]" : "尾片🚀";
  const run = { ...skillRunPartialFixture, state: "completed", nextStage: null, errorCode: null };
  const total = 200000 + Array.from(tail).length, resumeSkillRun = vi.fn();
  let failed = true;
  const getVerification = vi.fn(async () => {
    if (failed && mode === "503") throw new Error("503");
    if (failed && ["missing metadata", "lost records", "lost header", "NUL"].includes(mode)) return null;
    return { ...projection, charsStored: failed && mode === "wrong length" ? total + 1 : total };
  });
  const getStageContent = vi.fn(async () => ({
    markdown: failed ? "" : tail, readableUntil: Date.now() / 1000 + 60,
  }));
  const api = {
    getSkillRun: async () => run, resumeSkillRun, getVerification, getStageContent,
    getSkillArtifact: async () => ({ ...skillRunArtifactFixture, markdown: first,
      contentLength: failed && mode === "lost header" ? undefined : failed && mode === "lost records" ? 200000 : total }),
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, {
    api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true,
    renderMarkdown: value => value.slice(first.length).replace("\0", "␀"),
  }));
  const retry = await screen.findByText("仅重试读取正文");
  expect(screen.getByText(/正文或核验信息读取失败/)).toBeTruthy();
  expect(screen.queryByText(/阶段草稿|导出 .md/)).toBeNull();
  expect(screen.queryByRole("button", { name: "复制 Markdown" })).toBeNull();
  expect(getStageContent).toHaveBeenCalledTimes(mode === "missing tail" ? 1 : 0);
  failed = false;
  fireEvent.click(retry);
  await screen.findByText(tail.replace("\0", "␀").replace("\n", " "));
  expect(screen.getByRole("button", { name: "阶段草稿 v1" })).toBeTruthy();
  expect(screen.getByText("导出 .md")).toBeTruthy();
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    fireEvent.click(screen.getByRole("button", { name: "复制 Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(first + tail));
  } finally { Reflect.deleteProperty(navigator, "clipboard"); }
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const createObjectURL = vi.fn(() => "blob:offline");
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
  try {
    fireEvent.click(screen.getByText("导出 .md"));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ size: new Blob([first + tail]).size }));
  } finally { download.mockRestore(); vi.unstubAllGlobals(); }
  expect(getVerification).toHaveBeenCalledTimes(2);
  expect(resumeSkillRun).not.toHaveBeenCalled();
});

it.each(["stage_execution_failed", "reconciliation_required"])("blocks ordinary retry when the durable diagnostic requires reconciliation: %s", async errorCode => {
  const run = { ...skillRunPartialFixture, state: "failed", completedStages: [], artifacts: [], errorCode };
  const resumeSkillRun = vi.fn();
  const api = {
    getSkillRun: async () => run,
    resumeSkillRun,
    getVerification: async () => ({ ...projection, charsStored: 0, finish: "billing_unknown", nextAction: "reconcile" }),
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, { api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true }));
  await screen.findByText(/费用待核销，已禁止自动重跑/);
  const retry = screen.getByRole("button", { name: "重试本阶段" }) as HTMLButtonElement;
  expect(retry.disabled).toBe(true);
  fireEvent.click(retry);
  expect(resumeSkillRun).not.toHaveBeenCalled();
});

it("blocks a v2 retry from the matching feed receipt when the legacy diagnostic is absent", async () => {
  const run = { ...skillRunPartialFixture, workflowVersion: "research-v2", state: "failed", artifacts: [], errorCode: "stage_timeout" };
  const resumeSkillRun = vi.fn();
  const api = {
    getSkillRun: async () => run, getVerification: async () => null, resumeSkillRun,
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  const feed = {
    epoch: 1, writable: true, options: { signal: new AbortController().signal }, reload: vi.fn(),
    items: [{ runId: run.id, projectId: run.projectId, sessionId: run.sessionId, revision: run.revision,
      nextAction: "retry", verification: { ...projection, finish: "timeout", nextAction: "reconcile" } }],
  } as unknown as ResearchFeed;
  render(createElement(WorkbenchSkillRunPanel, { api, feed, projectId: "p1", runIds: [run.id], authzEpoch: 1, canWrite: true }));
  const warning = await screen.findByText("费用待核销，已禁止自动重跑");
  expect(warning.closest("[role=alert]")?.textContent).toContain("实际费用暂未知");
  const retry = screen.getByRole("button", { name: "重试本阶段" }) as HTMLButtonElement;
  expect(retry.disabled).toBe(true);
  fireEvent.click(retry);
  expect(resumeSkillRun).not.toHaveBeenCalled();
});

it("exports a short legacy report with no length header and null verification", async () => {
  const getStageContent = vi.fn(), resumeSkillRun = vi.fn();
  const api = {
    getSkillRun: async () => ({ ...skillRunPartialFixture, state: "completed", nextStage: null, errorCode: null }),
    getSkillArtifact: async () => ({ ...skillRunArtifactFixture, markdown: "旧稿正文" }),
    getVerification: async () => null, getStageContent, resumeSkillRun,
    streamSkillRunEvents: () => new Promise(() => {}),
  } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, { api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true }));
  await screen.findByText("旧稿正文");
  expect(screen.getByRole("button", { name: "复制 Markdown" })).toBeTruthy();
  expect(screen.getByText("导出 .md")).toBeTruthy();
  expect(screen.queryByText("仅重试读取正文")).toBeNull();
  expect(getStageContent).not.toHaveBeenCalled();
  expect(resumeSkillRun).not.toHaveBeenCalled();
});

it.each(["1", "无"])("keeps historical coverage in the unified details, pending %s", async pending => {
  const reason = "程序扫描 1 页 · 实际已读 1 页（1/1 块） · 全文已读 · 视觉待核页 " + pending;
  const run = { ...skillRunPartialFixture, workflowVersion: "research-v2", artifacts: [],
    receipts: [{ ...skillRunPartialFixture.receipts[0], reason }] };
  const api = { getSkillRun: async () => run, getVerification: async () => null } as unknown as WorkbenchSkillRunsApi;
  render(createElement(WorkbenchSkillRunPanel, {
    api, projectId: "p1", runIds: ["run-A"], authzEpoch: 1, canWrite: true,
  }));
  await screen.findAllByText(/视觉待核页/);
  const drawer = screen.getByRole("button", { name: "溯源与详情" });
  expect(drawer.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(drawer);
  expect(screen.queryAllByText(/全文已读/)).toHaveLength(pending === "无" ? 1 : 0);
  expect(screen.queryAllByText(/仅核对文字层/)).toHaveLength(pending === "无" ? 0 : 1);
  expect(screen.getByRole("region", { name: "来源与阅读范围" }).textContent).toContain("视觉待核页");
});

it("explains the three structured diagnostics and safely translates future codes", () => {
  const codes = ["interval_insufficient", "single_source_scope", "review_requires_confirmation", "future_diagnostic"];
  const view = render(createElement(WorkbenchVerificationPanel, { check: { ...projection,
    codes: codes.map(code => ({ code, count: 1 })),
    issues: codes.map(code => ({ code, blockId: "b0", ordinal: 0, validSpanIds: [] })),
  } }));
  for (const label of ["区间跨零/证据不足", "仅基于当前单篇材料", "审稿结论建议人工核认"])
    expect(view.container.textContent).toContain(label);
  for (const explanation of ["不能直接当作确定收益", "未做外部全领域查新", "发出审稿意见前建议对照原文复核"])
    expect(view.container.textContent).toContain(explanation);
  expect(view.container.textContent).toContain("待复核 × 1");
  expect(view.container.textContent).toContain("请对照原文");
  expect(view.container.textContent).not.toContain("future_diagnostic");
});

it("projects complete and partial recheck coordinates without leaking arbitrary metadata", () => {
  const locations: unknown[] = [
    { sourceIndex: 1, page: 7, label: "Table 3", complete: true, sourceKey: "local_file:private-id" },
    { sourceIndex: 2, page: null, label: "图 2", complete: false },
    { sourceIndex: 3, complete: true },
    { sourceIndex: 4, page: 0, label: "", complete: false },
    ...["/Users/private/paper.pdf", "C:\\private\\paper.pdf", "local_file:hidden", "12345678-1234-1234-1234-123456789abc"].map(label => ({ sourceIndex: 5, page: "7", label, complete: true })),
    ...[0, -1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1].map(sourceIndex => ({ sourceIndex, page: 7, label: "Table 99", complete: true })),
    { sourceIndex: 6, complete: "false" }, null, {},
  ];
  const issue = { code: "unverified_absence", blockId: "b1", ordinal: 1, validSpanIds: [],
    recheckLocations: locations } as unknown as StageVerification["issues"][number];
  const view = render(createElement(WorkbenchVerificationPanel, { check: { ...projection, issues: [issue,
    { ...issue, recheckLocations: undefined }, { ...issue, recheckLocations: {} as never }] } }));
  const chips = [...view.container.querySelectorAll(".wb-recheck-locations > span")].map(node => node.textContent);
  expect(chips).toEqual(["来源 1 · p.7 · Table 3", "来源 2 · 图 2 · 部分定位", "来源 3", "来源 4 · 部分定位", ...Array(4).fill("来源 5")]);
  expect(view.container.textContent).not.toMatch(/local_file|private|12345678|Table 99|来源 6|p\.0/);
});

it.each([
  { status: "within_budget", executable: true, gpuHours: "3.0", maxGpuHours: "8", expected: "预算内 · 预计 3.0 / 8 GPU·h" },
  { status: "exceeded", executable: false, gpuHours: "16", maxGpuHours: "8", expected: "超出预算 · 预计 16 / 8 GPU·h" },
  { status: "unknown", executable: false, expected: "预算未知（待核算）· 预算明细未知" },
] as const)("renders the $status experiment budget separately from billing", ({ expected, ...experimentBudget }) => {
  const view = render(createElement(WorkbenchVerificationPanel, { check: { ...projection, experimentBudget:
    { ...experimentBudget, reduceRows: experimentBudget.status === "exceeded" ? [1, 3] : [] } } }));
  expect(view.container.querySelector(".wb-experiment-budget")?.textContent?.replace("） ·", "）·")).toContain(expected);
  expect(view.container.querySelector(".wb-experiment-budget")?.getAttribute("data-status")).toBe(experimentBudget.status);
  expect(view.container.querySelector(".wb-experiment-budget")?.textContent).not.toContain("可执行");
  if (experimentBudget.status === "exceeded") expect(view.container.textContent).toContain("建议优先缩减第 1 行、第 3 行");
  if (experimentBudget.status === "unknown") expect(view.container.textContent).not.toContain("0 GPU");
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});

it.each(["budget_exceeded", "budget_unknown"])("retains the legacy %s warning with unknown budget details", code => {
  const view = render(createElement(WorkbenchVerificationPanel, { check: { ...projection, codes: [{ code, count: 1 }] } }));
  expect(view.container.textContent).toContain(verificationMessages.get(code));
  expect(view.container.textContent).toContain("预算明细未知");
  expect(view.container.textContent).not.toContain("可执行");
  expect(view.container.textContent).not.toContain("0 GPU");
});

it("omits absent legacy budgets and rejects invalid budget values and unsafe row numbers", () => {
  const view = render(createElement(WorkbenchVerificationPanel, { check: projection }));
  expect(view.container.querySelector(".wb-experiment-budget")).toBeNull();
  view.rerender(createElement(WorkbenchVerificationPanel, { check: { ...projection,
    experimentBudget: { status: "exceeded", executable: true, gpuHours: "local_file:secret", maxGpuHours: "-8",
      reduceRows: [1, 1, 0, -1, 1.5, "2", null] as never } } }));
  expect(view.container.textContent).toContain("预算明细未知");
  expect(view.container.textContent).toContain("建议优先缩减第 1 行");
  expect(view.container.textContent).not.toMatch(/secret|第 0 行|第 2 行|第 -1 行/);
});

it.each([
  { codes: [{ code: "budget_exceeded", count: 1 }] },
  { issues: [{ code: "budget_unknown", blockId: "b1", ordinal: 1 }] },
  { codes: [null, 1, {}, { code: "heading_missing", count: 1 }], issues: [null, 2, {}, { code: "missing_citation", blockId: "b1", ordinal: 1 }] },
  { codes: {}, issues: 123 },
])("normalizes missing and dirty collections at the HTTP boundary and in direct render: %j", async collections => {
  const raw = { ...projection, codes: undefined, issues: undefined, ...collections } as unknown as StageVerification;
  const api = new VerificationApi({ getCsrfToken: () => "csrf" }, { fetchImpl: vi.fn(async () => new Response(JSON.stringify(raw))) });
  const parsed = await api.getVerification("run-A", "reading-A", {});
  expect(parsed?.codes).toEqual(normalizeVerification(raw).codes);
  expect(Array.isArray(parsed?.issues)).toBe(true);
  const view = render(createElement(WorkbenchVerificationPanel, { check: raw }));
  expect(view.container.querySelector("details")).toBeTruthy();
  expect(() => verificationNotice(raw)).not.toThrow();
});

it("normalizes known keys, merges positive counts and fills only missing codes from issues", () => {
  const check = { ...projection, codes: [
    { code: " BUDGET_EXCEEDED ", count: 2 }, { code: "budget_exceeded", count: 3 },
    ...[0, -1, 1.5, Infinity, NaN].map(count => ({ code: "budget_unknown", count })),
    { code: " unknown_future ", count: 1 },
  ], issues: ["budget_exceeded", "CONDITION_MISMATCH", " condition_mismatch "].map(code => ({ code, ordinal: 1, blockId: "b1", validSpanIds: [] })) };
  expect(normalizeVerification(check).codes).toEqual([
    { code: "budget_exceeded", count: 5 }, { code: "unknown_future", count: 1 }, { code: "condition_mismatch", count: 2 },
  ]);
  expect(verificationBudget(check)?.status).toBe("exceeded");
  const view = render(createElement(WorkbenchVerificationPanel, { check }));
  expect(view.container.textContent).toContain("超出实验预算 × 5");
  expect(view.container.textContent).toContain("比较条件不一致 × 2");
  expect(view.container.textContent).not.toContain("unknown_future");
  expect(verificationBudget({ ...projection, codes: [{ code: "budget_exceeded", count: 0 }] })).toBeNull();
  expect(verificationNotice({ ...projection, codes: [{ code: "budget_exceeded", count: 0 }] })).toBeNull();
});

it("accepts Tab locators while rejecting paths, UUIDs, scripts and long labels", () => {
  const issue = { blockId: "b1", ordinal: 1, code: "unverified_absence", validSpanIds: [], recheckLocations:
    ["Tab. 3", "Tab 3", "Tab. 3 /tmp/private", "<script>alert(1)</script>", "12345678-1234-1234-1234-123456789abc", "Tab 3" + "x".repeat(100)]
      .map(label => ({ sourceIndex: 1, page: 7, label, complete: true })) };
  expect(verificationLocations(issue)).toEqual(["来源 1 · p.7 · Tab. 3", "来源 1 · p.7 · Tab 3", ...Array(4).fill("来源 1 · p.7")]);
});

it("bounds scanning and rendering for 100000 diagnostic entries, coordinates and budget rows", () => {
  const limited = <T,>(values: T[], limit: number) => new Proxy(values, { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key) && Number(key) >= limit) throw new Error("unbounded scan");
    return Reflect.get(target, key, receiver);
  } });
  const issue = { code: "interval_insufficient", blockId: "b1", ordinal: 1, validSpanIds: [],
    recheckLocations: limited(Array.from({ length: 100000 }, (_, i) => ({ sourceIndex: i + 1, complete: true })), 96) };
  const check = { ...projection,
    codes: limited(Array.from({ length: 100000 }, (_, i) => ({ code: "future_" + i, count: 1 })), 256),
    issues: limited(Array(100000).fill(issue), 512),
    experimentBudget: { status: "exceeded" as const, executable: false,
      reduceRows: limited(Array.from({ length: 100000 }, (_, i) => i + 1), 512) } };
  const start = performance.now(), normalized = normalizeVerification(check);
  expect(normalized.codes).toHaveLength(64); expect(normalized.issues).toHaveLength(128);
  expect(verificationLocations(issue)).toHaveLength(12); expect(verificationBudget(check)?.reduceRows).toHaveLength(64);
  expect(verificationLocations({ ...issue, recheckLocations: limited(Array(100000).fill(null), 96) })).toEqual([]);
  const invalid = limited(Array(100000).fill(null), 512);
  expect(normalizeVerification({ ...projection, codes: invalid, issues: invalid }).codes).toEqual([]);
  expect(verificationBudget({ ...check, experimentBudget: { status: "unknown", executable: false, reduceRows: invalid } })?.reduceRows).toEqual([]);
  const view = render(createElement(WorkbenchVerificationPanel, { check }));
  expect(view.container.querySelectorAll(".wb-recheck-locations > span")).toHaveLength(128 * 12);
  expect(view.container.textContent?.length).toBeLessThan(50000);
  expect(performance.now() - start).toBeLessThan(2000);
});

it("shows only the artifact scope summary until the reader opens details", async () => {
  const summary = "阅读范围受限", detail = "材料 1 · 未选第 2–4 页";
  const run = { ...skillRunPartialFixture, workflowVersion: "research-v2", errorCode: null };
  const api = {
    getSkillRun: async () => run,
    getSkillArtifact: async () => ({ ...skillRunArtifactFixture, readLimitations: [summary, detail, "视觉未核查"] }),
    getVerification: async () => null,
  } as unknown as WorkbenchSkillRunsApi;
  const view = render(createElement(WorkbenchSkillRunPanel, {
    api, projectId: "p1", runIds: [run.id], authzEpoch: 1,
  }));
  await screen.findByText(detail);
  expect(screen.getByText(detail).closest("[hidden]")).toBeTruthy();
  expect(screen.getAllByText(summary).filter(node => !node.closest("[hidden]"))).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "溯源与详情" }));
  expect(screen.getByRole("region", { name: "来源与阅读范围" }).textContent).toContain(detail);
  expect(view.container.querySelector(".wb-skill-artifact")?.textContent).not.toContain(detail);
});
