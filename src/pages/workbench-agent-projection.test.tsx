// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import WorkbenchAgentConversation, { prepareConversation, type WorkbenchAgentConversationProps } from "./WorkbenchAgentConversation";
import { AgentFailureCard, ResearchProgressCard } from "./WorkbenchAgentToolCard";
import { AgentApiError, type AgentSSEEvent, type AgentTurn, type ResearchCard } from "./workbench-agent-contracts";
import { agentFailure, receiptFailure, requestedTurnSkill, agentWorkspaceReducer, createInitialAgentWorkspaceState, type AgentWorkspaceState } from "./workbench-agent-state";
import { parseAgentSSEFrame, streamAgentTurn } from "./workbench-agent-stream";

beforeAll(prepareConversation);
afterEach(cleanup);
const at = "2026-12-19T00:00:00Z";
const receipt: AgentTurn = { turnId: "t", sessionId: "s", state: "running", errorCode: null, retryable: false,
  settlementState: "pending", lastEventId: null, eventsUrl: "/api/agent/turns/t/events", createdAt: at, completedAt: null,
  userMessageId: null, references: [], referencesUnavailable: false, replayStartSeq: 1, retryInput: null, requestedSkill: null };
describe("local failure request category and receipt metadata", () => {
  it.each([
    { input: { message: "Q", tool: "auto_retrieval" as const, arguments: { automatic: true } }, badge: null },
    { input: { message: "Q", tool: "auto_retrieval" as const }, badge: "@自动检索" },
    { input: { message: "Q", tool: "note_lookup" as const }, badge: "@检索笔记" },
  ])("keeps automatic QA distinct from explicit skill failures: $badge", ({ input, badge }) => {
    const failure = { ...agentFailure(new AgentApiError("network", "network_error", 0, { write: true })), requestedSkill: requestedTurnSkill(input) };
    render(<AgentFailureCard failure={failure} onRetryUncertainTurn={noop} />);
    if (badge) expect(screen.getByText(badge)).toBeTruthy();
    else expect(screen.queryByText("@自动检索")).toBeNull();
  });
  it.each([
    ["receipt_not_found", "not_found_yet"], ["idempotency_conflict", "conflict"], ["state_conflict", "not_started"],
    ["not_found", "error"], ["internal_error", "error"], ["offline", "error"], ["PRIVATE_CODE", "error"],
  ] as const)("retains the original failure and only records safe lookup metadata for %s", (code, status) => {
    const original = { ...agentFailure(new AgentApiError("network", "network_error", 0, { write: true })),
      key: "turn:new", idempotencyKey: "original-key", verifying: true };
    const updated = receiptFailure(original, new AgentApiError("PRIVATE_LOOKUP_DETAIL", code, 404, { dispatched: false }));
    expect(updated).toMatchObject({ key: original.key, idempotencyKey: original.idempotencyKey,
      category: "status_unknown", code: "network_error", canResendDraft: false, inspected: false, verifying: false, receiptLookupStatus: status });
    expect(updated.receiptLookupCode).toBe(status === "error" ? undefined : code);
    expect(updated.message).not.toContain("PRIVATE_LOOKUP_DETAIL");
  });
});
function start() {
  let state = agentWorkspaceReducer(createInitialAgentWorkspaceState(), { type: "SELECT_SESSION", projectId: "p", sessionId: "s" });
  state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: {
    sessionId: "s", title: "离线测试", studyId: "p", memoryMode: "confirm_first", messages: [], turns: [receipt],
  } });
  return agentWorkspaceReducer(state, { type: "TURN_START", turn: receipt });
}
function wire(event: AgentSSEEvent["event"], seq: number, payload: unknown) {
  return `id: t:${seq}\nevent: ${event}\ndata: ${JSON.stringify({ v: 1, turnId: "t", seq, at, payload })}\n\n`;
}
function apply(state: AgentWorkspaceState, event: AgentSSEEvent["event"], seq: number, payload: unknown) {
  return agentWorkspaceReducer(state, { type: "SSE_EVENT", event: parseAgentSSEFrame(wire(event, seq, payload), "t")! });
}
const noop = vi.fn();
function conversation(state: AgentWorkspaceState, overrides: Partial<WorkbenchAgentConversationProps> = {}) {
  const props: WorkbenchAgentConversationProps = { state, onOpenReport: noop, onToggleReader: noop, examples: null,
    knowledgeCount: 0, onAvailableSources: noop, onRenameTitle: async () => {}, onToggleDrawer: noop, onRefresh: noop,
    onRefreshFailure: noop, onRetrySupersede: noop, onRetryUncertainTurn: noop, onPrepareResearch: noop,
    onConfirmResearch: noop, onRejectResearch: noop, onRefreshResearch: noop, onStartResearch: noop,
    memoryProposalProps: () => { throw new Error("Unexpected memory"); } };
  return <MemoryRouter><WorkbenchAgentConversation {...props} {...overrides} /></MemoryRouter>;
}
function response(text: string) {
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode(text)); controller.close();
  } }), { headers: { "Content-Type": "text/event-stream" } });
}

it("rechecks role, cancellation and callbacks even when the stored conversation is unchanged", () => {
  const state = start();
  const first = vi.fn(), next = vi.fn();
  const view = render(conversation(state, { onStopTurn: first }));
  const stop = () => screen.getByRole("button", { name: "停止" });
  view.rerender(conversation(state, { memberRole: "viewer", onStopTurn: first }));
  fireEvent.click(stop());
  expect(first).not.toHaveBeenCalled();
  view.rerender(conversation(state, { onStopTurn: next }));
  fireEvent.click(stop());
  expect(next).toHaveBeenCalledWith(receipt.turnId);
  expect(first).not.toHaveBeenCalled();
});

it.each([false, true])("keeps the question visible after not_found and history refresh (explicit denial=%s)", referencesUnavailable => {
  const turn: AgentTurn = { ...receipt, state: "failed", errorCode: "not_found", settlementState: "settled",
    userMessageId: "question", referencesUnavailable };
  const detail = { sessionId: "s", title: "离线测试", studyId: "p", memoryMode: "confirm_first" as const,
    turns: [turn], messages: [
      { messageId: "question", turnId: "t", sessionId: "s", role: "user" as const, body: "解释 KV cache", sourceRefs: [], createdAt: at },
      { messageId: "answer", turnId: "t", sessionId: "s", role: "assistant" as const, body: "旧回答草稿", sourceRefs: [], createdAt: at },
    ] };
  let state = start();
  state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail });
  state = agentWorkspaceReducer(state, { type: "TURN_STATUS", turn });
  state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail });
  expect(state.sessionDetail?.turns?.[0].referencesUnavailable).toBe(referencesUnavailable);
  render(conversation({ ...state, activeTurn: null }));
  expect(screen.getByText("解释 KV cache")).toBeTruthy();
  expect(screen.queryByText("旧回答草稿")).toBeNull();
  if (!referencesUnavailable) expect(screen.queryByText(/部分引用已不可用/)).toBeNull();
});

it("keeps explicit server redaction of the question even when its receipt is readable", () => {
  let state = start();
  state = agentWorkspaceReducer(state, { type: "SESSION_DETAIL", detail: {
    sessionId: "s", title: "离线测试", studyId: "p", memoryMode: "confirm_first", turns: [receipt],
    messages: [{ messageId: "question", turnId: "t", sessionId: "s", role: "user", body: "撤销的选文",
      sourceRefs: [], sourceRedacted: true, createdAt: at }],
  } });
  render(conversation({ ...state, activeTurn: null }));
  expect(screen.queryByText("撤销的选文")).toBeNull();
  expect(screen.getByText(/正文已隐藏/)).toBeTruthy();
});

describe("ordinary QA consecutive failure recovery", () => {
  const failed = (turnId: string, patch: Partial<AgentTurn> = {}): AgentTurn => ({ ...receipt, turnId,
    state: "failed", errorCode: "provider_unavailable", userMessageId: `${turnId}-question`, ...patch });
  function history(turns: AgentTurn[]) {
    return { ...start(), activeTurn: null, sessionDetail: { sessionId: "s", title: "离线测试", studyId: "p", memoryMode: "confirm_first" as const,
      turns, messages: turns.map(turn => ({ messageId: turn.userMessageId!, turnId: turn.turnId, sessionId: turn.sessionId,
        role: "user" as const, body: `原题 ${turn.turnId}`, sourceRefs: [], sourceRedacted: false, createdAt: turn.createdAt })) } };
  }
  const notice = () => screen.queryByRole("status", { name: "连续问答失败" });

  it("uses chronological receipts after reload, preserves sub-millisecond ordering and links without private payloads", () => {
    const turns = [failed("new", { createdAt: "2026-12-19T00:00:00.000003Z" }),
      failed("old", { createdAt: "2026-12-19T00:00:00.000001Z" }),
      failed("middle", { createdAt: "2026-12-19T00:00:00.000002Z" })];
    const state = history(turns), view = render(conversation(state));
    expect(notice()?.closest("[data-turn-id]")?.getAttribute("data-turn-id")).toBe("new");
    expect(notice()?.textContent).toMatch(/3 次/);
    expect(notice()?.textContent).toMatch(/无法预计恢复时间/);
    const link = within(notice()!).getByRole("link", { name: /反馈此故障/ });
    expect(link.getAttribute("href")).toBe("https://github.com/intellistream/auto-research-report-website/issues/494");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noreferrer");
    view.unmount(); render(conversation(history([...turns].reverse())));
    expect(screen.getAllByRole("status", { name: "连续问答失败" })).toHaveLength(1);
    expect(notice()?.closest("[data-turn-id]")?.getAttribute("data-turn-id")).toBe("new");
  });

  it.each(["completed", "cancelled", "running", "prepared"] as const)("does not carry failures past a newer %s turn", state => {
    render(conversation(history([failed("a"), failed("b"), failed("c", { state })])));
    expect(notice()).toBeNull();
  });

  it.each(["note_lookup", "public_daily_search", "auto_retrieval", "research_query"] as const)("keeps explicit %s outside ordinary QA failures", requestedSkill => {
    render(conversation(history([failed("a"), failed("b", { requestedSkill }), failed("c")])));
    expect(notice()).toBeNull();
  });

  it("does not count a failed turn from another conversation or count a lone failure twice", () => {
    const state = history([failed("other", { sessionId: "other" }), failed("t")]);
    render(conversation({ ...state, activeTurn: { ...start().activeTurn!, terminalStatus: "failed", streamState: "failed" } }));
    expect(notice()).toBeNull();
  });

  it("does not mistake automatic default retrieval for an explicitly requested skill", () => {
    render(conversation(history([failed("a"), failed("b", { retryInput: {
      message: "原题", references: [], tool: "auto_retrieval", arguments: { automatic: true },
    } })])));
    expect(notice()).toBeTruthy();
  });

  it("treats an unrecorded current request and session switches as barriers", () => {
    const state = history([failed("a"), failed("b")]);
    const view = render(conversation({ ...state, activeTurn: start().activeTurn }));
    expect(notice()).toBeNull();
    view.rerender(conversation({ ...state, activeSessionId: "another" }));
    expect(notice()).toBeNull();
  });

  it.each([
    ["pending", false, "provider_unavailable", false], ["settled", true, "provider_unavailable", false],
    ["settled", false, "provider_unavailable", true], ["settled", false, "usage_pending", false],
  ] as const)("requires a settled, authorized retry grant (%s, revoked=%s, code=%s)", (settlementState, referencesUnavailable, errorCode, allowed) => {
    const input = { message: "原题", references: [] };
    const state = history([failed("a"), failed("b", { settlementState, referencesUnavailable, errorCode, retryable: true, retryInput: input })]);
    const retry = vi.fn(), restore = vi.fn();
    render(conversation(state, { onRetryTurn: retry, onRestoreTurnQuestion: restore }));
    expect(!!notice()).toBe(!referencesUnavailable); expect(retry).not.toHaveBeenCalled();
    const card = document.querySelector('[data-turn-id="b"]') as HTMLElement;
    const button = within(card).queryByRole("button", { name: /^重试$/ });
    expect(!!button).toBe(allowed);
    if (button) { fireEvent.click(button); expect(retry).toHaveBeenCalledExactlyOnceWith("b"); }
    else { fireEvent.click(within(card).getByRole("button", { name: "恢复问题到输入框" })); expect(restore).toHaveBeenCalledExactlyOnceWith("b"); }
  });

  it("never offers text recovery or retry for a redacted question even with an inconsistent retry snapshot", () => {
    const state = history([failed("a"), failed("b", { settlementState: "settled", retryable: true,
      retryInput: { message: "REVOKED_QUESTION", references: [] } })]);
    state.sessionDetail.messages[1] = { ...state.sessionDetail.messages[1], sourceRedacted: true };
    render(conversation(state, { onRestoreTurnQuestion: vi.fn() }));
    const card = notice()!.closest("section")!;
    expect(within(card).queryByRole("button", { name: /重试|重新编辑|恢复问题/ })).toBeNull();
    expect(document.body.textContent).not.toContain("REVOKED_QUESTION");
  });
});

describe("real v1 tool event projection", () => {
  it("keeps old streams without tools compatible", () => {
    let state = apply(start(), "message.delta", 1, { messageId: "a", text: "旧版正文" });
    state = apply(state, "turn.completed", 2, { status: "completed", settlementState: "settled" });
    expect(state.activeTurn).toMatchObject({ streamingBody: "旧版正文", terminalStatus: "completed", toolCalls: [] });
    render(conversation(state));
    expect(screen.getByText("旧版正文")).toBeTruthy();
    expect(screen.queryByText(/费用待结算/)).toBeNull();
  });

  it("renders a live local search and its returned step without exposing extra payload fields", () => {
    let state = apply(start(), "tool.called", 1, { callId: "search", tool: "kb_decision_search", status: "started",
      raw: "PRIVATE_CANARY", apiKey: "KEY_CANARY" });
    const view = render(conversation(state));
    expect(screen.getByText(/检索知识库 · 进行中/)).toBeTruthy();
    // Legacy frames can omit sourceArchived; the current producer includes it.
    state = apply(state, "tool.result", 2, { callId: "search", status: "completed", result: { hits: [] } });
    view.rerender(conversation(state));
    expect(screen.getByText(/检索知识库 · 已返回/)).toBeTruthy();
    expect(screen.queryByText(/检索知识库 · 进行中/)).toBeNull();
    expect(JSON.stringify(state.activeTurn)).not.toContain("CANARY");
  });

  it.each(["completed", "timeout", "skipped", "unavailable"])("keeps %s receipt fields without provider data", status => {
    const lane = { tool: "public_daily_search", label: "公开资料", status, ...(status === "completed" ? { matchCount: 0 } : {}) };
    let state = apply(start(), "tool.called", 1, { callId: "a", tool: "auto_retrieval", status: "started" });
    state = apply(state, "tool.result", 2, { callId: "a", status: "completed", result: {
      summary: "公开资料检索范围", sources: [{ ...lane, data: { raw: "CANARY" } }],
    } });
    const call = state.activeTurn?.toolCalls[0];
    expect(call?.sources).toEqual([lane]);
    expect(call?.resultSummary).toBe("公开资料检索范围");
    expect(JSON.stringify(call)).not.toContain("CANARY");
  });

  it("projects future execution tools through the existing envelope with fixed, safe copy", () => {
    // Synthetic future tool, not a claim that the frozen backend registers it.
    let state = apply(start(), "tool.called", 1, { callId: "range", tool: "PRIVATE_TOOL_CANARY", status: "started", arguments: { page: 3 } });
    state = apply(state, "tool.result", 2, { callId: "range", status: "completed", sourceArchived: false,
      result: { summary: "PRIVATE_OUTPUT_CANARY", raw: "PRIVATE_BODY_CANARY", hits: [{ title: "PRIVATE_HIT_CANARY" }] } });
    const view = render(conversation(state));
    expect(screen.getByText(/读取资料 · 已返回/)).toBeTruthy();
    expect(view.container.textContent).not.toContain("CANARY");
    expect(state.activeTurn?.toolCalls[0].resultSummary).toBeUndefined();
    expect(state.activeTurn?.toolCalls[0].hits).toBeUndefined();
  });

  it.each([
    ["tool.called", { callId: "c", tool: "kb_decision_search", status: "failed" }],
    ["tool.result", { callId: "c", status: "completed", result: [], sourceArchived: false }],
    ["tool.result", { callId: "c", status: "completed", result: {}, sourceArchived: "false" }],
    ["turn.completed", { status: "failed", settlementState: "sent_unknown" }],
  ] as const)("rejects non-contract %s fields rather than inventing states", (event, payload) => {
    expect(() => parseAgentSSEFrame(wire(event, 1, payload), "t")).toThrow();
  });

  it("reconnects with a monotonic cursor, deduplicates tool/message replay and applies the terminal once", async () => {
    let state = start();
    const called = wire("tool.called", 1, { callId: "c", tool: "kb_decision_search", status: "started" });
    const result = wire("tool.result", 2, { callId: "c", status: "completed", result: { hits: [] }, sourceArchived: false });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response(called + result)).mockResolvedValueOnce(response(
      called + result + wire("message.delta", 3, { messageId: "a", text: "恢复正文" })
      + wire("turn.completed", 4, { status: "completed", settlementState: "settled" })));
    const seqs: number[] = [];
    const handle = streamAgentTurn({ getCsrfToken: () => "offline" }, { turnId: "t", fetchImpl,
      sleep: async () => {}, onEvent: event => { seqs.push(event.seq); state = agentWorkspaceReducer(state, { type: "SSE_EVENT", event }); } });
    await expect(handle.done).resolves.toMatchObject({ lastEventId: "t:4" });
    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(fetchImpl.mock.calls[1][1]?.headers).toMatchObject({ "Last-Event-ID": "t:2" });
    expect(state.activeTurn).toMatchObject({ lastSeq: 4, terminalStatus: "completed", streamingBody: "恢复正文" });
    expect(state.activeTurn?.toolCalls).toHaveLength(1);
    expect(apply(state, "tool.called", 1, { callId: "c", tool: "kb_decision_search", status: "started" })).toBe(state);
    expect(fetchImpl.mock.calls.every(([, init]) => !init?.body)).toBe(true);
  });

  it("does not conceal missing deltas after a seq gap", () => {
    const state = apply(start(), "message.delta", 3, { messageId: "a", text: "不能假装完整" });
    expect(state.activeTurn).toMatchObject({ replayIncomplete: true, streamingBody: "", lastEventId: null });
    render(conversation(state));
    expect(screen.getByText(/部分过程无法回放/)).toBeTruthy();
    expect(screen.queryByText("不能假装完整")).toBeNull();
  });

  it("cancels once, keeps the terminal receipt and drops unfinished progress", () => {
    let state = apply(start(), "tool.called", 1, { callId: "c", tool: "report_section_reader", status: "started" });
    state = apply(state, "turn.completed", 2, { status: "cancelled", settlementState: "pending" });
    render(conversation(state));
    expect(state.activeTurn?.terminalStatus).toBe("cancelled");
    expect(state.activeTurn?.toolCalls).toEqual([]);
    expect(screen.getByRole("heading", { name: "已取消" })).toBeTruthy();
    expect(screen.getByText(/实际消费暂未知/)).toBeTruthy();
    expect(screen.queryByText(/进行中/)).toBeNull();
  });

  it("shows failed execution with pending fees (including internal sent_unknown) despite a settled usage receipt", () => {
    // The real backend exposes unresolved calls as settlementState=pending, not sent_unknown.
    let state = apply(start(), "usage.recorded", 1, { usageId: "u1", inputTokens: 1, outputTokens: 1, cachedTokens: 0,
      tokens: 2, costNusd: 100, currency: "USD", priceVersion: "offline", state: "settled" });
    state = apply(state, "turn.completed", 2, { status: "failed", settlementState: "pending" });
    render(conversation(state));
    const status = screen.getByRole("region", { name: "请求状态" });
    expect(within(status).getByRole("heading", { name: "失败" })).toBeTruthy();
    expect(within(status).getByText(/费用待结算.*实际消费暂未知/)).toBeTruthy();
    expect(within(status).queryByRole("button", { name: "重试" })).toBeNull();
    expect(within(status).queryByText("已结算")).toBeNull();
    expect(state.activeTurn?.usageRecords[0].costNusd).toBe(100);
  });
});

const card: ResearchCard = {
  callId: "c", sessionId: "s", turnId: "t", toolName: "research_query", createdAt: 1,
  projectId: "p", query: "公开问题", days: 30, draft: { projectId: "p", query: "公开问题", days: 30 },
  status: "confirmed", draftVersion: 1, authzVersion: 1, argumentsDigest: "digest", confirmationExpiresAt: 2,
  confirmationHash: "hash", researchIdempotencyKey: "key", quota: { dailyGenerationLimit: 1, charged: 1, active: 0,
    activeJobLimit: 1, day: "2026-12-19", resetsAt: at, remainingDaily: 0, remainingActive: 1, timezone: "Asia/Shanghai" },
  jobId: "job", jobStatus: "complete", reportReady: true, qualityStatus: "sufficient", bodyProduced: true,
  evidence: { papersRetrieved: 1, papersRead: 1, directSources: 1, relatedSources: 0 }, missingRequirements: [], reasonCodes: [], nextActions: [],
};
describe("delivery is separate from review", () => {
  it.each(["top", "job"])("keeps %s needs_revision distinct even with sufficient coverage", placement => {
    const input = placement === "top" ? { ...card, resultState: "needs_revision" as const }
      : { ...card, job: { resultState: "needs_revision" } };
    render(<ResearchProgressCard card={input} onOpenReport={vi.fn()} />);
    expect(screen.getByText("正文待修订")).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看待修订稿" })).toBeTruthy();
    expect(screen.queryByText("研究完成，可打开报告")).toBeNull();
  });
  it("keeps ready delivery and old cards working", () => {
    const view = render(<ResearchProgressCard card={{ ...card, resultState: "ready" }} onOpenReport={vi.fn()} />);
    expect(screen.getByText("研究完成，可打开报告")).toBeTruthy();
    view.rerender(<ResearchProgressCard card={card} onOpenReport={vi.fn()} />);
    expect(screen.getByRole("button", { name: "打开报告" })).toBeTruthy();
  });
  it.each(["evidence_only", "quality_unverified"] as const)("does not promote %s to an approved result", resultState => {
    render(<ResearchProgressCard card={{ ...card, resultState }} onOpenReport={vi.fn()} />);
    expect(screen.queryByText("研究完成，可打开报告")).toBeNull();
    expect(screen.getByRole("button", { name: /查看已有/ })).toBeTruthy();
  });
});
