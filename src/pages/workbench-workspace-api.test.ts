import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchApi, WorkbenchError, parseConversation } from "./workbench-api";
const time = "2026-12-01T08:00:00Z";
const member = { auth_provider: "local" as const, user_id: "owner-a", github_id: null, github_login: null, username: "owner_a", display_name: "owner", is_admin: false, status: "active", daily_generation_limit: 10, active_job_limit: 2 };
const conversation = { id: "conversation-a", name: "研究问题", description: "", createdAt: time, updatedAt: time, reportCount: 0, activeJobCount: 0, projectId: "project-a", storageStudyId: "project-a", requestCount: 0, legacy: false, latestJob: null };
const job = { id: "job-a", studyId: "project-a", number: 1, query: "研究问题", days: 90, status: "queued", createdAt: time, updatedAt: time };
let api: WorkbenchApi, fetcher: ReturnType<typeof vi.fn>;
const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
beforeEach(() => { api = new WorkbenchApi(); api.adoptSession({ authenticated: true, member, csrf_token: "controlled-csrf", expires_at: "2099-01-01T00:00:00Z" }); fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("conversation endpoint contracts", () => {
  it("creates a conversation under the existing project without creating a study", async () => {
    fetcher.mockResolvedValue(response(conversation)); await api.createConversation("研究问题", "project-a", "creation-key");
    expect(fetcher).toHaveBeenCalledTimes(1); const [path, options] = fetcher.mock.calls[0];
    expect(path).toBe("/api/research/conversations"); expect(JSON.parse(options.body)).toEqual({ name: "研究问题", projectId: "project-a" });
    expect(options.headers["X-CSRF-Token"]).toBe("controlled-csrf"); expect(options.headers["Idempotency-Key"]).toBe("creation-key");
    expect(options.credentials).toBe("same-origin"); expect(options.cache).toBe("no-store");
  });
  it("sends the original report query and days to the selected conversation", async () => {
    fetcher.mockResolvedValue(response(job)); const result = await api.generateInConversation("conversation-a", "研究问题", 90, "request-key");
    expect(result.studyId).toBe("project-a"); const [path, options] = fetcher.mock.calls[0];
    expect(path).toBe("/api/research/conversations/conversation-a/jobs"); expect(JSON.parse(options.body)).toEqual({ query: "研究问题", days: 90 });
    expect(options.headers["Idempotency-Key"]).toBe("request-key");
  });
  it("keeps malformed or mismatched creation receipts uncertain for idempotent recovery", async () => {
    fetcher.mockResolvedValue(response({ ...conversation, projectId: "wrong-project" }));
    await expect(api.createConversation("研究问题", "project-a", "same-key")).rejects.toMatchObject({ uncertain: true });
  });
  it("uses the owner report catalog and validates each existing same-origin artifact path", async () => {
    // Expired reports strip their URLs before the same-origin check.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(time));
    const report = { ...job, status: "complete", userReadableUntil: "2026-12-31T08:00:00Z", report: { html: "/api/research/studies/project-a/jobs/job-a/report.html" }, conversationId: "conversation-a", conversationName: "研究问题", projectId: "project-a", projectName: "项目" };
    fetcher.mockResolvedValue(response({ reports: [report], next_cursor: null })); const page = await api.ownerReports();
    expect(page.items[0].conversationId).toBe("conversation-a"); expect(fetcher.mock.calls[0][0]).toBe("/api/research/reports?limit=20");
    fetcher.mockResolvedValue(response({ ...report, report: { html: "/api/admin/research/reports/job-a/report.html" } }));
    await expect(api.ownerReport("job-a")).rejects.toBeInstanceOf(WorkbenchError);
  });
  it("rejects a latest job whose parent does not match the conversation storage", () => {
    expect(() => parseConversation({ ...conversation, latestJob: { ...job, studyId: "different-project" } })).toThrow(WorkbenchError);
  });
});
