// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WorkbenchAgentConversation, { prepareConversation, type WorkbenchAgentConversationProps } from "./WorkbenchAgentConversation";
import { agentTurnErrorMessage, type AgentSSEEvent, type AgentTurn } from "./workbench-agent-contracts";
import { agentWorkspaceReducer, createInitialAgentWorkspaceState, type AgentWorkspaceState } from "./workbench-agent-state";
import { normalizeAgentTurn } from "./workbench-agent-api";
import { parseAgentSSEFrame } from "./workbench-agent-stream";
import { useConversationMaterials } from "./workbench/useConversationMaterials";
import type { WorkbenchAgentApi } from "./workbench-agent-api";

const at = "2026-12-28T00:00:00Z";
const receipt: AgentTurn = { turnId: "qa-turn", sessionId: "qa-session", state: "failed", errorCode: "provider_unavailable",
  settlementState: "pending", retryable: false, retryInput: null, lastEventId: null, eventsUrl: "/api/agent/turns/qa-turn/events",
  createdAt: at, completedAt: at, userMessageId: "qa-user", references: [], referencesUnavailable: false, replayStartSeq: 1 };
function stateFor(patch: Partial<AgentTurn> = {}) {
  const turn = { ...receipt, ...patch }, state = createInitialAgentWorkspaceState();
  state.activeSessionId = turn.sessionId; state.activeProjectId = "qa-project";
  state.sessionDetail = { sessionId: turn.sessionId, studyId: "qa-project", title: "测试对话", memoryMode: "confirm_first",
    messages: [{ messageId: "qa-user", turnId: turn.turnId, sessionId: turn.sessionId, role: "user", body: "QUESTION_PRIVATE_CANARY", sourceRefs: [], createdAt: at }], turns: [turn] };
  return state;
}
function conversation(state: AgentWorkspaceState, patch: Partial<WorkbenchAgentConversationProps> = {}) {
  const noop = () => {};
  const props: WorkbenchAgentConversationProps = { state, examples: null, knowledgeCount: 0,
    onOpenReport: noop, onToggleReader: noop, onAvailableSources: noop, onRenameTitle: async () => {},
    onToggleDrawer: noop, onRefresh: noop, onRefreshFailure: noop, onRetrySupersede: noop,
    onRetryUncertainTurn: noop, onPrepareResearch: noop, onConfirmResearch: noop, onRejectResearch: noop,
    onRefreshResearch: noop, onStartResearch: noop, onStartNewSession: noop, onRestoreTurnQuestion: noop,
    memoryProposalProps: () => { throw new Error("Unexpected proposal"); } };
  return <MemoryRouter><WorkbenchAgentConversation {...props} {...patch} /></MemoryRouter>;
}
const card = () => screen.getByRole("region", { name: "请求状态" });
function event(type: AgentSSEEvent["event"], seq: number, payload: unknown) {
  return parseAgentSSEFrame(`id: qa-turn:${seq}\nevent: ${type}\ndata: ${JSON.stringify({ v: 1, turnId: "qa-turn", seq, at, payload })}\n\n`, "qa-turn")!;
}
beforeEach(async () => { await prepareConversation(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, "clipboard"); });

describe("ordinary QA recovery actions and safe diagnostics", () => {
  it.each([
    [false, "failed", "provider_unavailable"], [true, "failed", "provider_unavailable"],
    [false, "cancelled", "cancelled"], [true, "cancelled", "cancelled"],
    [false, "failed", "usage_pending"], [true, "failed", "usage_pending"],
  ] as const)("shares safe actions for floating=%s, state=%s, code=%s", (floating, state, errorCode) => {
    const onStartNewSession = vi.fn(), onRestoreTurnQuestion = vi.fn(), onRefreshTurn = vi.fn(), onRetryTurn = vi.fn();
    const model = stateFor({ state, errorCode, retryable: true, retryInput: { message: "QUESTION_PRIVATE_CANARY", references: [] } });
    const props = { floating, onStartNewSession, onRestoreTurnQuestion, onRefreshTurn, onRetryTurn };
    const view = render(conversation(model, props));
    const actions = within(card());
    const refresh = actions.getByRole("button", { name: "刷新状态" });
    expect(refresh.textContent).toBe("刷新状态");
    expect(actions.queryByRole("button", { name: /^重试/ })).toBeNull();
    fireEvent.click(actions.getByRole("button", { name: "新建对话继续提问" }));
    fireEvent.click(actions.getByRole("button", { name: "恢复问题到输入框" }));
    fireEvent.click(refresh);
    expect(onStartNewSession).toHaveBeenCalledTimes(1);
    expect(onRestoreTurnQuestion).toHaveBeenCalledExactlyOnceWith(receipt.turnId);
    expect(onRefreshTurn).toHaveBeenCalledExactlyOnceWith(receipt.turnId);
    expect(onRetryTurn).not.toHaveBeenCalled();
    expect(actions.getByText(errorCode)).toBeTruthy(); expect(actions.getByText(receipt.turnId)).toBeTruthy();
    view.rerender(conversation(model, { ...props, busy: true }));
    for (const name of ["新建对话继续提问", "恢复问题到输入框", "刷新状态"]) {
      const button = within(card()).getByRole("button", { name }) as HTMLButtonElement;
      expect(button.disabled).toBe(true); fireEvent.click(button);
    }
    expect(onStartNewSession).toHaveBeenCalledTimes(1); expect(onRestoreTurnQuestion).toHaveBeenCalledTimes(1); expect(onRefreshTurn).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("copies only visible safe identifiers (floating=%s)", async floating => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const state = stateFor({ traceId: "trace-safe" });
    state.sessionDetail!.messages.push({ ...state.sessionDetail!.messages[0], messageId: "qa-answer", role: "assistant", body: "ANSWER_PRIVATE_CANARY" });
    render(conversation(state, { floating }));
    expect(within(card()).getByText("trace-safe")).toBeTruthy();
    fireEvent.click(within(card()).getByRole("button", { name: "复制反馈信息" }));
    await screen.findByText("反馈信息已复制");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("code=provider_unavailable\nturnId=qa-turn\ntraceId=trace-safe");
    expect(writeText.mock.calls[0][0]).not.toMatch(/QUESTION|ANSWER|PRIVATE|credential/i);
  });

  it("keeps identifiers selectable when clipboard access fails and omits unsafe fields", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(conversation(stateFor({ errorCode: "RAW PRIVATE BODY", traceId: "Authorization: Bearer PRIVATE" })));
    fireEvent.click(within(card()).getByRole("button", { name: "复制反馈信息" }));
    await screen.findByText("复制失败，请手动选取上方编号。");
    expect(within(card()).getByText("qa-turn").tagName).toBe("CODE");
    expect(card().textContent).not.toMatch(/RAW PRIVATE|Bearer PRIVATE/);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("code=usage_pending\nturnId=qa-turn");
  });

  it("does not offer original text recovery for a redacted question", () => {
    const state = stateFor(); state.sessionDetail!.messages[0].sourceRedacted = true;
    render(conversation(state));
    expect(within(card()).queryByRole("button", { name: "恢复问题到输入框" })).toBeNull();
  });

  it.each([false, true])("keeps a completed answer readable alongside pending fees (floating=%s)", async floating => {
    const state = stateFor({ state: "completed", errorCode: null });
    state.sessionDetail!.messages.push({ ...state.sessionDetail!.messages[0], messageId: "qa-answer", role: "assistant", body: "完整回答第一段\n\n完整回答第二段" });
    const onRefreshTurn = vi.fn(); render(conversation(state, { floating, onRefreshTurn }));
    const answer = await screen.findByText(/完整回答第一段/); expect(answer.textContent).toBe("完整回答第一段\n\n完整回答第二段");
    expect(within(card()).getByRole("heading", { name: "回答已完成" })).toBeTruthy();
    expect(within(card()).getByText(/前置费用核对中/)).toBeTruthy();
    expect(within(card()).queryByRole("heading", { name: "失败" })).toBeNull();
    expect(within(card()).getByText("usage_pending")).toBeTruthy();
    expect(within(card()).getByText("qa-turn")).toBeTruthy();
    fireEvent.click(within(card()).getByRole("button", { name: "刷新状态" }));
    expect(onRefreshTurn).toHaveBeenCalledExactlyOnceWith("qa-turn");
  });

  it("renders the same diagnostics for a terminal live turn before history arrives", async () => {
    const state = stateFor(); state.sessionDetail!.turns = [];
    state.activeTurn = { turnId: "qa-turn", sessionId: "qa-session", messageId: "qa-answer", terminalStatus: "completed", settlementState: "pending",
      streamState: "completed", streamingBody: "尚未刷新历史的完整回答", citations: [], toolCalls: [], memoryProposals: [], usageRecords: [], lastEventId: null, lastSeq: 1 };
    render(conversation(state));
    await screen.findByText("尚未刷新历史的完整回答");
    expect(within(card()).getByRole("heading", { name: "回答已完成" })).toBeTruthy();
    expect(within(card()).getByText(/前置费用核对中/)).toBeTruthy();
    expect(within(card()).getByRole("button", { name: "复制反馈信息" })).toBeTruthy();
  });
});

describe("real phase events and elapsed time", () => {
  function running() {
    const state = stateFor({ state: "running", completedAt: null, errorCode: null });
    return agentWorkspaceReducer(state, { type: "TURN_START", turn: state.sessionDetail!.turns![0] });
  }
  it.each(["completed", "failed", "cancelled"] as const)("advances across phases and clears the interval on %s", status => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(at));
    const clear = vi.spyOn(globalThis, "clearInterval");
    let state = running(); const view = render(conversation(state));
    expect(screen.getByText("正在连接助手…")).toBeTruthy(); expect(screen.getByText("已用时 0s")).toBeTruthy();
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("thinking.delta", 1, { phase: "classifying", status: "started" }) });
    view.rerender(conversation(state)); expect(screen.getByText("正在分析问题意图…")).toBeTruthy();
    act(() => vi.advanceTimersByTime(3000)); expect(screen.getByText("已用时 3s")).toBeTruthy();
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("thinking.delta", 2, { phase: "retrieving", status: "in_progress" }) });
    view.rerender(conversation(state)); expect(screen.getByText("检索知识来源…")).toBeTruthy();
    act(() => vi.advanceTimersByTime(2000)); expect(screen.getByText("已用时 5s")).toBeTruthy();
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("turn.completed", 3, { status, settlementState: "pending" }) });
    view.rerender(conversation(state)); expect(screen.queryByText(/已用时/)).toBeNull(); expect(clear).toHaveBeenCalledTimes(1);
    view.unmount(); expect(vi.getTimerCount()).toBe(0);
  });
  it("uses safe fixed fallback copy for a future phase, then clears its timer on unmount", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(at)); const clear = vi.spyOn(globalThis, "clearInterval");
    let state = running();
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("thinking.delta", 1, { phase: "future_private_phase", status: "started" }) });
    expect(state.activeTurn?.lastEventId).toBe("qa-turn:1");
    const view = render(conversation(state)); expect(screen.getByText("助手处理中…")).toBeTruthy();
    expect(document.body.textContent).not.toContain("future_private_phase");
    act(() => vi.advanceTimersByTime(2000)); expect(screen.getByText("已用时 2s")).toBeTruthy();
    view.unmount(); expect(clear).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it("treats usage_pending plus turn.completed(failed) as a failure with stable copy and no retry grant", () => {
    let state = running();
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("error", 1, { code: "usage_pending", message: "RAW_PROVIDER_MESSAGE", retryable: false, traceId: "trace-pending" }) });
    state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event: event("turn.completed", 2, { status: "failed", settlementState: "pending" }) });
    expect(state.activeTurn?.failure?.message).toBe(agentTurnErrorMessage("usage_pending"));
    expect(state.sessionDetail!.turns![0]).toMatchObject({ state: "failed", settlementState: "pending", errorCode: "usage_pending", retryable: false, retryInput: null });
    render(conversation(state));
    expect(within(card()).getByRole("heading", { name: "失败" })).toBeTruthy(); expect(within(card()).getByText("trace-pending")).toBeTruthy();
    expect(screen.queryByText("回答完成")).toBeNull(); expect(document.body.textContent).not.toContain("RAW_PROVIDER_MESSAGE");
  });
  it("retains only safe trace identifiers from a refreshed recovery DTO", () => {
    expect(normalizeAgentTurn({ ...receipt, traceId: "trace-safe" }).traceId).toBe("trace-safe");
    expect(normalizeAgentTurn({ ...receipt, traceId: "raw provider body\ncredential" }).traceId).toBeUndefined();
  });
});

it.each([false, true])("distinguishes reading the material list from restoring a known selection: selected=%s", selected => {
  const state = stateFor();
  if (selected) state.composer.references = [{ id: "note:one", kind: "note", label: "已选笔记", noteId: "one" }];
  const materials = vi.fn(() => new Promise<never>(() => {})), dispatch = vi.fn();
  const api = { materials } as unknown as WorkbenchAgentApi;
  const view = renderHook(() => useConversationMaterials({ api,
    state, workspace: { current: state }, enabled: true, auth: "test-owner", revision: "0", dispatch,
    create: async () => {}, deferCreate: true }));
  expect(view.result.current.loading).toBe(true); expect(view.result.current.restoringSelection).toBe(selected);
  expect(view.result.current.ready).toBe(false); expect(dispatch).not.toHaveBeenCalled(); view.unmount();
});

import { projectAgentDiagnostics } from "./workbench-agent-contracts";
import { parseAgentApiError } from "./workbench-agent-http";
import { AgentFailureCard } from "./WorkbenchAgentToolCard";
import { agentFailure } from "./workbench-agent-state";

describe("PR499 Fix1 shared diagnostic projection", () => {
  it.each([undefined, "/synthetic/path", "synthetic\\path", "Bearer:synthetic-canary", "Bearer-canary", "Basic_canary",
    "token-canary", "sk-canary", "ghp_canary", "auth-canary", " has-space", "line\nbreak"])("omits an invalid diagnostic ID at every boundary: %s", id => {
    const projected = projectAgentDiagnostics({ code: "provider_unavailable", turnId: id, traceId: id });
    expect(projected).toEqual({ code: "provider_unavailable" });
    const http = parseAgentApiError(new Response(null, { status: 409 }), { detail: { code: "usage_pending", traceId: id } });
    expect(http.traceId).toBeUndefined(); expect(http.details?.traceId).toBeUndefined();
    const frame = event("error", 1, { code: "usage_pending", message: "RAW", traceId: id, retryable: true });
    expect(frame.payload).toEqual({ code: "usage_pending", message: "RAW", retryable: false });
    expect(normalizeAgentTurn({ ...receipt, traceId: id }).traceId).toBeUndefined();
    render(<AgentFailureCard failure={agentFailure(http)} />);
    expect(screen.queryByText(/synthetic|canary|has-space|line.*break/)).toBeNull();
    cleanup(); render(conversation(stateFor({ turnId: id || "qa-turn", traceId: id })));
    expect(within(card()).queryByText(/synthetic|canary|has-space|line.*break/)).toBeNull();
  });
  it.each(["dcaab58c-f048-4dba-8daf-66e9d49bc267", "trace-safe", "qa_123"])("retains documented UUID or short legacy identifiers: %s", id => {
    expect(projectAgentDiagnostics({ code: "usage_pending", turnId: id, traceId: id })).toEqual({ code: "usage_pending", turnId: id, traceId: id });
  });
  it("replaces an unknown error code in HTTP, SSE, DTO, rendering and copy", async () => {
    const unsafe = "unknown_synthetic_canary", writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const http = parseAgentApiError(new Response(null, { status: 409 }), { detail: { code: unsafe } });
    expect(http.code).toBe("request_failed"); expect(http.details?.code).toBe("request_failed");
    const frame = event("error", 1, { code: unsafe, message: "RAW", retryable: false });
    expect((frame.payload as { code: string }).code).toBe("request_failed");
    expect(normalizeAgentTurn({ ...receipt, errorCode: unsafe }).errorCode).toBe("request_failed");
    render(<AgentFailureCard failure={{ ...agentFailure(http), code: unsafe, traceId: "Bearer:synthetic-canary" }} />);
    fireEvent.click(screen.getByRole("button", { name: "复制反馈信息" })); await screen.findByText("反馈信息已复制");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("code=request_failed");
    expect(screen.getByRole("alert").textContent).not.toContain(unsafe);
  });
  it.each(["missing", "denied"])("provides selectable safe fields when clipboard is %s", async mode => {
    if (mode === "denied") Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    const http = parseAgentApiError(new Response(null, { status: 409 }), { detail: { code: "usage_pending" } });
    render(<AgentFailureCard failure={agentFailure(http)} />);
    fireEvent.click(screen.getByRole("button", { name: "复制反馈信息" }));
    await screen.findByText("复制失败，请手动选取上方编号。");
    expect(screen.getByText("usage_pending").tagName).toBe("CODE"); expect(screen.queryByText(/任务编号/)).toBeNull();
  });
  it("rejects contradictory usage_pending retry grants in both normalization and the component", () => {
    const contradictory: AgentTurn = { ...receipt, settlementState: "settled", errorCode: "usage_pending", retryable: true, retryInput: { message: "synthetic retry", references: [] } };
    expect(normalizeAgentTurn(contradictory)).toMatchObject({ retryable: false, retryInput: null });
    const onRetryTurn = vi.fn(); render(conversation(stateFor(contradictory), { onRetryTurn }));
    expect(within(card()).queryByRole("button", { name: /^重试/ })).toBeNull(); expect(onRetryTurn).not.toHaveBeenCalled();
  });
});

it.each(["/synthetic/path", "Bearer:synthetic-canary", "auth-canary"])("rejects an unusable functional turn ID while omitting it from diagnostics: %s", turnId => {
  expect(projectAgentDiagnostics({ turnId }).turnId).toBeUndefined();
  expect(() => normalizeAgentTurn({ ...receipt, turnId })).toThrow();
  expect(() => parseAgentSSEFrame(`id: ${turnId}:1\nevent: error\ndata: ${JSON.stringify({ v: 1, turnId, seq: 1, at, payload: { code: "usage_pending", message: "RAW" } })}\n\n`, turnId)).toThrow();
});

it("applies the shared busy lock to failure recovery without copying unsafe optional IDs", async () => {
  const onStartNewSession = vi.fn(), onRefresh = vi.fn(), writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const failure = { ...agentFailure(parseAgentApiError(new Response(null, { status: 409 }), { detail: { code: "usage_pending" } })), turnId: "token-canary", traceId: "Bearer:synthetic-canary" };
  const view = render(<AgentFailureCard failure={failure} onStartNewSession={onStartNewSession} onRefresh={onRefresh} disabled />);
  for (const name of ["新建对话继续提问", "刷新状态"]) { const button = screen.getByRole("button", { name }); expect((button as HTMLButtonElement).disabled).toBe(true); fireEvent.click(button); }
  expect(onStartNewSession).not.toHaveBeenCalled(); expect(onRefresh).not.toHaveBeenCalled();
  view.rerender(<AgentFailureCard failure={failure} onStartNewSession={onStartNewSession} onRefresh={onRefresh} />);
  fireEvent.click(screen.getByRole("button", { name: "复制反馈信息" })); await screen.findByText("反馈信息已复制");
  expect(writeText).toHaveBeenCalledExactlyOnceWith("code=usage_pending"); expect(document.body.textContent).not.toMatch(/token-canary|Bearer|synthetic/);
});
