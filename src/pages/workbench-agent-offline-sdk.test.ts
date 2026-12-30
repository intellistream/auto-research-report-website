// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchAgentApi } from "./workbench-agent-api";

afterEach(() => { vi.unstubAllGlobals(); });
const auth = { getCsrfToken: () => "synthetic-csrf" };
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
