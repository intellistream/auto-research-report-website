// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchAgentApi } from "./workbench-agent-api";
import { AgentHttpClient } from "./workbench-agent-http";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const auth = { getCsrfToken: () => "synthetic-csrf" };
const voidDecision = { status: "not_admitted_final", chargeStatus: "not_charged", amountNusd: "0", safeToRestore: true };
const turn = {
  turnId: "turn-a", sessionId: "session-a", state: "running", eventsUrl: "/api/agent/turns/turn-a/events",
  errorCode: null, retryable: false, settlementState: "pending", lastEventId: null,
  createdAt: "2026-12-01T00:00:00Z", completedAt: null, userMessageId: null,
  references: [], referencesUnavailable: false, replayStartSeq: 1, retryInput: null, requestedSkill: null,
};
it("rejects a known offline write before fetch and sends only after an explicit online attempt", async () => {
  const network = { onLine: false };
  vi.stubGlobal("navigator", network);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(turn), {
    headers: { "Content-Type": "application/json" },
  }));
  const api = new WorkbenchAgentApi(auth, { fetchImpl: fetcher });
  const input = { message: "Offline draft" }, options = { idempotencyKey: "offline-draft" };
  await expect(api.createTurn("session-a", input, options)).rejects.toMatchObject({
    code: "offline", status: 0, failureCategory: "not_sent",
  });
  expect(fetcher).not.toHaveBeenCalled();
  network.onLine = true;
  await api.createTurn("session-a", input, options);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("keeps an already dispatched write unknown when the browser goes offline", async () => {
  const network = { onLine: true };
  vi.stubGlobal("navigator", network);
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
    network.onLine = false;
    throw new TypeError("ERR_INTERNET_DISCONNECTED");
  });
  const api = new WorkbenchAgentApi(auth, { fetchImpl: fetcher });
  await expect(api.createTurn("session-a", { message: "In flight" }, { idempotencyKey: "in-flight" }))
    .rejects.toMatchObject({ code: "network_error", failureCategory: "status_unknown" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

class SharedTransport extends AgentHttpClient {
  send(path: string, method: "GET" | "POST") { return this.request(path, { method }); }
}
it.each([
  ["GET", "/api/agent/skill-runs/run-a"],
  ["GET", "/api/agent/sessions/session-a/turns"],
  ["POST", "/api/agent/skill-runs/run-a/cancel"],
  ["POST", "/api/agent/workspace"],
] as const)("never reads online state for shared %s %s requests", async (method, path) => {
  const readOnline = vi.fn(() => { throw new TypeError("incompatible navigator receiver"); });
  vi.stubGlobal("navigator", Object.create({ get onLine() { return readOnline(); } }));
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  await new SharedTransport(auth, { fetchImpl: fetcher }).send(path, method);
  expect(readOnline).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ method }));
});
it.each(["offline", "derived"])("preserves shared GET and non-turn POST behavior with %s navigator", async kind => {
  const network = kind === "derived" ? Object.create(navigator) : { onLine: false };
  expect(Object.hasOwn(network, "onLine")).toBe(kind !== "derived");
  vi.stubGlobal("navigator", network);
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}"));
  const transport = new SharedTransport(auth, { fetchImpl: fetcher });
  await transport.send("/api/agent/skill-runs/run-a", "GET");
  await transport.send("/api/agent/skill-runs/run-a/cancel", "POST");
  expect(fetcher).toHaveBeenCalledTimes(2);
});
const submissions = [
  { first: true, receiptOnly: false, path: "/api/agent/turns" },
  { first: false, receiptOnly: false, path: "/api/agent/sessions/session-a/turns" },
  { first: true, receiptOnly: true, path: "/api/agent/turn-receipt" },
  { first: false, receiptOnly: true, path: "/api/agent/sessions/session-a/turn-receipt" },
];
it.each(submissions)("blocks the exact POST $path before fetch but never relabels a dispatched attempt", async ({ first, receiptOnly, path }) => {
  const network = { onLine: false };
  vi.stubGlobal("navigator", network);
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network lost"));
  const api = new WorkbenchAgentApi(auth, { fetchImpl: fetcher });
  const input = { message: "Synthetic question" }, options = { idempotencyKey: "original-key", receiptOnly };
  const send = () => first ? api.startConversation(null, input, options) : api.createTurn("session-a", input, options);
  await expect(send()).rejects.toMatchObject({ code: "offline", status: 0, failureCategory: "not_sent" });
  expect(fetcher).not.toHaveBeenCalled();
  network.onLine = true;
  await expect(send()).rejects.toMatchObject({ code: "network_error", status: 0, failureCategory: "status_unknown" });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ method: "POST" }));
});
it.each(["missing", "undefined", "derived"])("treats %s online information as unknown and still dispatches a turn", async kind => {
  const network = kind === "missing" ? undefined : kind === "derived" ? Object.create(navigator) : {};
  vi.stubGlobal("navigator", network);
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network lost"));
  const api = new WorkbenchAgentApi(auth, { fetchImpl: fetcher });
  await expect(api.createTurn("session-a", { message: "Synthetic question" }, { idempotencyKey: "original-key" }))
    .rejects.toMatchObject({ code: "network_error", failureCategory: "status_unknown" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([true, false])("voids only the original snapshot with strict decision parsing: first=%s", async first => {
  const network = { onLine: false };
  vi.stubGlobal("navigator", network);
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(voidDecision)));
  const api = new WorkbenchAgentApi(auth, { fetchImpl: fetcher });
  const input = { message: "Original synthetic question", references: [] }, options = { idempotencyKey: "original-key" };
  const send = () => api.voidTurnSubmission(first ? { studyId: "project-a" } : { sessionId: "session-a", studyId: "project-a" }, input, options);
  await expect(send()).rejects.toMatchObject({ code: "offline", failureCategory: "not_sent" });
  expect(fetcher).not.toHaveBeenCalled();
  network.onLine = true;
  await expect(send()).resolves.toEqual(voidDecision);
  const [path, init] = fetcher.mock.calls[0];
  expect(path).toBe(first ? "/api/agent/turn-receipt/void" : "/api/agent/sessions/session-a/turn-receipt/void");
  expect(init?.method).toBe("POST");
  expect(new Headers(init?.headers).get("Idempotency-Key")).toBe("original-key");
  expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("synthetic-csrf");
  expect(JSON.parse(String(init?.body))).toEqual({ ...input, studyId: "project-a" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it.each([true, false].flatMap(first => [
  {}, { ...voidDecision, status: "not_found_yet" }, { ...voidDecision, chargeStatus: "pending" },
  { ...voidDecision, amountNusd: 0 }, { ...voidDecision, amountNusd: "00" },
  { ...voidDecision, safeToRestore: "true" }, { ...voidDecision, safeToRestore: false },
  { ...voidDecision, turnId: "fabricated-turn" },
].map(value => ({ first, value }))))("rejects malformed void decisions without retry: first=$first value=$value", async ({ first, value }) => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(value)));
  const api = new WorkbenchAgentApi(auth, { fetchImpl: fetcher });
  await expect(api.voidTurnSubmission(first ? { studyId: null } : { sessionId: "session-a", studyId: "project-a" }, { message: "original" }, { idempotencyKey: "same-key" }))
    .rejects.toMatchObject({ code: "invalid_response" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("matches the original report-tool wire normalization when voiding", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(voidDecision)));
  const api = new WorkbenchAgentApi(auth, { fetchImpl: fetcher });
  await api.voidTurnSubmission({ sessionId: "session-a", studyId: "project-a" }, { message: "Original", tool: "decompose_report", references: [{ kind: "report", id: "report-a", label: "Report", reportId: "report-a" }] }, { idempotencyKey: "original" });
  expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).arguments).toEqual({});
});
