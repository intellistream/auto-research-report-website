// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkbenchAgentConversation, { type WorkbenchAgentConversationProps } from "./WorkbenchAgentConversation";
import WorkbenchReportOutline from "./WorkbenchReportOutline";
import { type AgentSessionDetail, type AgentSSEEvent, type AgentTurn, type RetrievalTraceHit } from "./workbench-agent-contracts";
import { agentWorkspaceReducer, createInitialAgentWorkspaceState, type AgentWorkspaceState } from "./workbench-agent-state";
import { parseStructuredReport } from "./workbench-report-model";

afterEach(cleanup);
const at = "2026-12-01T08:00:00Z";
const draft = "已流出的部分正文，尚未完成核验。";
const detail: AgentSessionDetail = { sessionId: "s", studyId: "p", title: "测试", memoryMode: "confirm_first", messages: [] };
const receipt: AgentTurn = { turnId: "t", sessionId: "s", state: "running", errorCode: null, retryable: false,
  settlementState: "pending", lastEventId: null, eventsUrl: "/api/agent/turns/t/events", createdAt: at, completedAt: null,
  userMessageId: "u", references: [], referencesUnavailable: false, replayStartSeq: 1, retryInput: null };
function start() {
  let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", projectId: "p", sessionId: "s" });
  state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail });
  return agentWorkspaceReducer(state, { type: "TURN_START", turn: receipt });
}
function emit(state: AgentWorkspaceState, event: AgentSSEEvent["event"], payload: unknown) {
  const seq = state.activeTurn!.lastSeq + 1;
  return agentWorkspaceReducer(state, { type: "SSE_EVENT", event: { v: 1, id: `t:${seq}`, turnId: "t", seq, at, event, payload } as AgentSSEEvent });
}
function failedDraft() {
  let state = emit(start(), "message.delta", { messageId: "a", text: draft });
  state = emit(state, "error", { code: "answer_timeout", message: "The answer generation timed out.", retryable: false });
  return emit(state, "turn.completed", { status: "failed", settlementState: "pending" });
}
function sync(state: AgentWorkspaceState, overrides: Partial<AgentTurn> = {}, messages: AgentSessionDetail["messages"] = []) {
  return agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: { ...detail, messages,
    turns: [{ ...receipt, state: "failed", errorCode: "answer_timeout", ...overrides }] } });
}
function conversation(state: AgentWorkspaceState) {
  const noop = vi.fn();
  const props: WorkbenchAgentConversationProps = { state, onOpenReport: noop, onToggleReader: noop, examples: null,
    knowledgeCount: 4, onAvailableSources: noop, onRenameTitle: async () => {}, onToggleDrawer: noop, onRefresh: noop,
    onRefreshFailure: noop, onRetrySupersede: noop, onRetryUncertainTurn: noop, onPrepareResearch: noop,
    onConfirmResearch: noop, onRejectResearch: noop, onRefreshResearch: noop, onStartResearch: noop,
    memoryProposalProps: () => { throw new Error("No memory proposal expected"); } };
  return <MemoryRouter><WorkbenchAgentConversation {...props} /></MemoryRouter>;
}

describe("P2.5 retrieval result shapes", () => {
  const hit = (id: string): RetrievalTraceHit => ({ resourceId: id, text: `资料 ${id}`, title: `来源 ${id}`,
    sourceId: id, sourceArchived: false, score: 0.8, modelId: null, sourcePath: "", level: 2 });
  it.each([
    { name: "legacy hits", result: { hits: [hit("1"), hit("2")] } },
    { name: "public results", result: { results: [{ resourceId: "1", title: "来源 1", text: "资料 1" }, hit("2")] } },
    { name: "automatic sources", result: { sources: [{ data: { results: [hit("1")] } }, { data: { hits: [hit("2")] } }] } },
    { name: "mixed aliases", result: { hits: [hit("1")], results: [hit("1")], sources: [{ data: { hits: [hit("2")] } }] } },
  ])("counts and displays $name", ({ result }) => {
    let state = emit(start(), "tool.called", { callId: "c", tool: "auto_retrieval", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result, sourceArchived: false });
    render(conversation(state));
    const card = screen.getByLabelText("检索来源"); fireEvent.click(within(card).getByText("已检索 2 条资料"));
    expect(within(card).getAllByRole("listitem")).toHaveLength(2);
    expect(within(card).getByText("来源 1")).toBeTruthy(); expect(within(card).getByText("资料 2")).toBeTruthy();
  });
  it.each([{ summary: "公开资料暂不可用" }, { sources: [{ data: null }], summary: "来源待确认" }])("does not invent a zero count without result arrays", result => {
    let state = emit(start(), "tool.called", { callId: "c", tool: "auto_retrieval", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result, sourceArchived: false });
    render(conversation(state)); expect(screen.getByText("检索结果待确认")).toBeTruthy(); expect(screen.queryByText("已检索 0 条资料")).toBeNull();
  });
  it("reports an explicit empty result as zero", () => {
    let state = emit(start(), "tool.called", { callId: "c", tool: "public_daily_search", status: "started" });
    state = emit(state, "tool.result", { callId: "c", status: "completed", result: { results: [] }, sourceArchived: false });
    render(conversation(state)); expect(screen.getByText("已检索 0 条资料")).toBeTruthy();
  });
});

describe("P2.5 interrupted draft", () => {
  it("retains and labels partial output after a failed terminal sync with no replacement", () => {
    const state = sync(failedDraft()); render(conversation(state));
    expect(state.activeTurn?.streamingBody).toBe(draft);
    expect(state.sessionDetail?.messages).toEqual([]);
    expect(screen.getByText(draft)).toBeTruthy();
    expect(screen.getByText("未完成草稿（流式中断，不可作为最终结论）")).toBeTruthy();
    expect(screen.getByText("回答生成超时，已停止本次请求。")).toBeTruthy();
    expect(screen.getByText("结算确认中")).toBeTruthy(); expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(state.activeTurn?.failure?.retryable).toBe(false);
  });
  it("keeps the draft when status polling precedes the terminal SSE event", () => {
    const state = sync(emit(start(), "message.delta", { messageId: "a", text: draft }));
    render(conversation(state)); expect(screen.getByText(draft)).toBeTruthy(); expect(screen.getByRole("note").textContent).toContain("未完成草稿");
  });
  it("uses an authoritative replacement once it arrives", () => {
    const state = sync(failedDraft(), {}, [{ messageId: "a", turnId: "t", sessionId: "s", role: "assistant", body: "服务端未完成草稿", sourceRefs: [], createdAt: at }]);
    render(conversation(state)); expect(screen.getByText("服务端未完成草稿")).toBeTruthy(); expect(screen.queryByText(draft)).toBeNull();
    expect(state.activeTurn?.streamingBody).toBe("");
  });
  it.each(["forbidden", "authz_stale", "not_found"])("scrubs drafts after %s", errorCode => {
    const state = sync(failedDraft(), { errorCode }); render(conversation(state));
    expect(state.activeTurn?.streamingBody).toBe(""); expect(screen.queryByText(draft)).toBeNull();
  });
  it("scrubs a draft with unavailable references or redacted source messages", () => {
    expect(sync(failedDraft(), { referencesUnavailable: true }).activeTurn?.streamingBody).toBe("");
    expect(sync(failedDraft(), {}, [{ messageId: "u", turnId: "t", sessionId: "s", role: "user", sourceRedacted: true,
      body: "", sourceRefs: [], createdAt: at }]).activeTurn?.streamingBody).toBe("");
  });
  it("never restores replay suffixes or carries drafts into another session", () => {
    const failed = failedDraft();
    expect(sync({ ...failed, activeTurn: { ...failed.activeTurn!, replayIncomplete: true } }).activeTurn?.streamingBody).toBe("");
    expect(agentWorkspaceReducer(failed, { type: "SELECT_SESSION", projectId: "p", sessionId: "other" }).activeTurn).toBeNull();
  });
});

it("shows Chinese outline names and keeps pointers inside collapsed report information", () => {
  const parsed = parseStructuredReport({ abstract: "摘要内容", sections: [{ title: "技术比较", paragraphs: ["正文"],
    subsections: [{ title: "验证方法", paragraphs: ["验证正文"] }] }] }, { reportId: "r" });
  if (!parsed.ok) throw new Error(parsed.error);
  const jump = vi.fn(); render(<WorkbenchReportOutline report={parsed.report} onJumpToSection={jump} />);
  const toc = screen.getByRole("region", { name: "目录（TOC）" });
  const visible = toc.cloneNode(true) as HTMLElement; visible.querySelectorAll("details").forEach(node => node.remove());
  expect(visible.textContent).toContain("摘要"); expect(visible.textContent).toContain("技术比较"); expect(visible.textContent).toContain("验证方法");
  expect(visible.textContent).not.toMatch(/\/abstract|\/sections\//);
  for (const code of toc.querySelectorAll("code")) {
    const information = code.closest("details")!; expect(information.open).toBe(false);
    expect(information.querySelector("summary")?.textContent).toBe("报告信息");
  }
  const path = within(toc).getByText("/sections/0/subsections/0");
  fireEvent.click(path.closest("details")!.querySelector("summary")!); expect(path.closest("details")!.open).toBe(true);
  fireEvent.click(within(toc).getByRole("button", { name: "验证方法" })); expect(jump).toHaveBeenCalledWith("/sections/0/subsections/0");
  expect(parsed.report.blocksByPointer["/abstract"].canonicalText).toBe("摘要内容");
});
