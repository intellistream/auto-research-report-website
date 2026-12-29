// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchAgentApi } from "./workbench-agent-api";
import { AgentApiError } from "./workbench-agent-contracts";
import { PrivateResearchCardView, usePrivateResearchCards, type PrivateResearchClient } from "./WorkbenchPrivateResearchCard";
import { parsePrivateResearchCard, parsePrivateAttempt, revalidateProblemResearchParent, type PrivateResearchCard } from "./workbench-private-research";
import { privateResearchCardFixture, privateAttemptFixture } from "./workbench-private-research-fixtures";
import { skillRunCompletedFixture, skillRunArtifactFixture } from "./workbench-skill-runs-fixtures";

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const card = () => structuredClone(privateResearchCardFixture);
const runningCard = () => ({ ...card(), runId: "private-run-1", attemptId: "private-attempt-1" });
function client(patch: Partial<PrivateResearchClient> = {}): PrivateResearchClient {
  return { listPrivateResearchCards: vi.fn().mockResolvedValue([card()]),
    confirmPrivateResearchCard: vi.fn().mockResolvedValue({ runId: "private-run-1", attemptId: "private-attempt-1", status: "approved" }),
    privateResearchAttempt: vi.fn().mockResolvedValue(parsePrivateAttempt(privateAttemptFixture(), "private-run-1", "private-attempt-1", runningCard())),
    cancelPrivateResearch: vi.fn().mockResolvedValue({ runId: "private-run-1", attemptId: "private-attempt-1", status: "cancelled", feeStatus: "pending_verification", receipts: [], sources: [], findings: [] }), ...patch };
}
describe("private card boundary and safe projection", () => {
  it("strips execution powers, text and traces from card and history", () => {
    const parsed = parsePrivateResearchCard({ ...card(), trace: { hidden: true }, grant: "hidden", request_key: "hidden", materials: card().materials.map(m => ({ ...m, text: "hidden" })) });
    expect(JSON.stringify(parsed)).not.toContain("hidden");
    const view = parsePrivateAttempt({ ...privateAttemptFixture(), trace: "hidden", raw: { hidden: true } }, "private-run-1", "private-attempt-1", runningCard());
    expect(view.findings).toHaveLength(1); expect(view.sources).toHaveLength(1); expect(JSON.stringify(view)).not.toContain("hidden");
  });
  it.each(["javascript:alert(1)", "http://example.org", "https://user:password@example.org", "data:text/html,hi", "not a URL"])("excludes unsafe public source %s", url => {
    const view = parsePrivateAttempt({ ...privateAttemptFixture(), sources: [{ id: "source-1", title: "bad", url }] }, "private-run-1", "private-attempt-1", runningCard());
    expect(view.sources).toEqual([]); expect(view.findings[0].sourceIds).toEqual([]);
  });
  it.each(["received", "failed", "excluded", "not_sent"] as const)("never publishes findings for %s even when charged", status => {
    const value = privateAttemptFixture(); value.receipts[0] = { ...value.receipts[0], status };
    expect(parsePrivateAttempt(value, "private-run-1", "private-attempt-1", runningCard()).findings).toEqual([]);
  });
  it.each(["consumerStage", "consumedDigest"])("requires exact %s", field => {
    const value = privateAttemptFixture(); Object.assign(value.receipts[0], { [field]: field === "consumedDigest" ? "f".repeat(64) : "local_skill" });
    expect(parsePrivateAttempt(value, "private-run-1", "private-attempt-1", runningCard()).findings).toEqual([]);
  });
  it.each(["callId", "sessionId", "projectId", "manifestId", "revision", "digest"])("rejects mismatched historical %s", field => {
    expect(() => parsePrivateAttempt({ ...privateAttemptFixture(), [field]: field === "revision" ? 2 : "foreign" }, "private-run-1", "private-attempt-1", runningCard())).toThrow();
  });
  it("filters credential-shaped analysis, raw payloads and reasons without rendering them", () => {
    const value = privateAttemptFixture(); value.findings[0].analysis = "access_token=synthetic-sensitive-value";
    value.receipts[1] = { ...value.receipts[1], reason: "raw provider diagnostic" };
    const result = parsePrivateAttempt(value, "private-run-1", "private-attempt-1", runningCard());
    expect(result.findings).toEqual([]); expect(result.receipts[1].reason).toBeNull();
  });
  it("does not accept a public card as a private card", () => { expect(() => parsePrivateResearchCard({ ...card(), type: "research_query" })).toThrow(); });
});
describe("dedicated private HTTP routes", () => {
  it("sends only the five dedicated DTOs with no-store reads and no shared cache", async () => {
    const responses = [card(), { runId: "private-run-1", attemptId: "private-attempt-1", status: "approved" },
      { cards: [runningCard()] }, privateAttemptFixture(), { runId: "private-run-1", attemptId: "private-attempt-1", status: "cancelled", feeStatus: "pending_verification" }];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(responses.shift()), { headers: { "Content-Type": "application/json" } }));
    const api = new WorkbenchAgentApi({ getCsrfToken: () => "test-csrf", currentAuthEpoch: () => 1 }, { fetchImpl });
    await api.issuePrivateResearchCard("s1", { manifestId: "m-private", revision: 1, digest: card().digest, actionId: "action-1", parent: { artifactId: "artifact-1", revision: 2 } });
    await api.confirmPrivateResearchCard(card()); await api.listPrivateResearchCards("s1"); await api.privateResearchAttempt(runningCard()); await api.cancelPrivateResearch(runningCard());
    const calls = fetchImpl.mock.calls;
    expect(calls.map(([path]) => String(path))).toEqual(["/api/agent/sessions/s1/private-research/cards", "/api/agent/private-research/cards/private-card-1/confirm", "/api/agent/sessions/s1/private-research/cards", "/api/agent/private-research/runs/private-run-1/attempts/private-attempt-1", "/api/agent/private-research/runs/private-run-1/cancel"]);
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ challenge: card().challenge, confirmationHash: card().confirmationHash });
    expect(calls.every(([, init]) => init?.cache === "no-store")).toBe(true);
    expect(new Headers(calls[2][1]?.headers).get("Cache-Control")).toBe("no-store");
    expect(new Headers(calls[0][1]?.headers).get("X-CSRF-Token")).toBe("test-csrf");
    expect(JSON.parse(String(calls[4][1]?.body))).toEqual({}); api.clear();
  });
});
describe("private UI lifecycle", () => {
  it("requires a separate review, suppresses double clicks and treats 202 as approval only", async () => {
    let finish!: (v: { runId: string; attemptId: string; status: "approved" }) => void;
    const api = client({ confirmPrivateResearchCard: vi.fn<PrivateResearchClient["confirmPrivateResearchCard"]>(() => new Promise(resolve => { finish = resolve; })) }), changed = vi.fn();
    render(<PrivateResearchCardView card={card()} client={api} onChange={changed} />);
    const approve = screen.getByRole("button", { name: "批准私有研究" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true); fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(approve); fireEvent.click(approve);
    expect(api.confirmPrivateResearchCard).toHaveBeenCalledTimes(1);
    await act(async () => finish({ runId: "private-run-1", attemptId: "private-attempt-1", status: "approved" }));
    expect(changed).toHaveBeenCalledWith(runningCard()); expect(screen.queryByText(/已消费/)).toBeNull();
  });
  it("resolves a lost approval by the same card list without confirming again", async () => {
    const api = client({ confirmPrivateResearchCard: vi.fn().mockRejectedValue(new Error("lost ACK")), listPrivateResearchCards: vi.fn().mockResolvedValue([runningCard()]) }), changed = vi.fn();
    render(<PrivateResearchCardView card={card()} client={api} onChange={changed} />);
    fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(screen.getByRole("button", { name: "批准私有研究" }));
    await screen.findByRole("alert"); expect((screen.getByRole("button", { name: "批准私有研究" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("批准结果待核，发送与费用未知")).toBeTruthy();
    expect(screen.queryByText("尚未批准，材料未送")).toBeNull();
    expect(screen.getByLabelText("私有研究逐项回执").textContent).not.toContain("未发送");
    fireEvent.click(screen.getByRole("button", { name: "刷新私有回执" })); await waitFor(() => expect(changed).toHaveBeenCalledWith(runningCard()));
    expect(api.confirmPrivateResearchCard).toHaveBeenCalledTimes(1);
  });
  it("shows every manifest row and only validated findings on reopening; no export or public progress actions", async () => {
    render(<PrivateResearchCardView card={runningCard()} client={client()} onChange={vi.fn()} />);
    await screen.findByRole("article", { name: "私有比较结论" });
    expect(screen.getByLabelText("私有研究逐项回执").querySelectorAll("li")).toHaveLength(2);
    expect(screen.getByText(/已消费（摘要一致）/)).toBeTruthy(); expect(screen.getByText(/用户排除/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "公开来源" }).getAttribute("href")).toBe("https://example.org/paper");
    expect(screen.queryByText(/PDF|导出|下载|分享|开始研究/)).toBeNull();
  });
  it("clears stale results on revoked or missing evidence reads", async () => {
    const api = client(); render(<PrivateResearchCardView card={runningCard()} client={api} onChange={vi.fn()} />);
    await screen.findByRole("article"); vi.mocked(api.privateResearchAttempt).mockRejectedValue(new AgentApiError("hidden", "private_research_unavailable", 404));
    fireEvent.click(screen.getByRole("button", { name: "刷新私有回执" })); await screen.findByText(/当前无法读取/);
    expect(screen.queryByRole("article")).toBeNull(); expect(screen.queryByText("parseVersion:")).toBeNull();
    expect(screen.queryByText(/manifestDigest/)).toBeNull(); expect(screen.queryByText(card().query, { exact: true })).toBeNull();
    expect(screen.queryByText(/已退款/)).toBeNull();
  });
  it("cancels without claiming a refund for unknown delivery", async () => {
    const api = client({ privateResearchAttempt: vi.fn().mockResolvedValue({ runId: "private-run-1", attemptId: "private-attempt-1", status: "running", feeStatus: "pending_verification", receipts: [], sources: [], findings: [] }) });
    render(<PrivateResearchCardView card={runningCard()} client={api} onChange={vi.fn()} />); await screen.findByText("私有研究进行中");
    fireEvent.click(screen.getByRole("button", { name: "取消私有研究" })); await screen.findByText("已取消");
    expect(screen.getByText(/未知负债/)).toBeTruthy(); expect(screen.queryByText(/已退款/)).toBeNull();
  });
  it.each(["account", "project", "session", "route", "revocation"])("clears on %s changes and rejects a late list", async boundary => {
    let resolve!: (v: PrivateResearchCard[]) => void;
    const api = client({ listPrivateResearchCards: vi.fn<PrivateResearchClient["listPrivateResearchCards"]>(() => new Promise(done => { resolve = done; })) });
    const hook = renderHook(({ scope, session }) => usePrivateResearchCards(api, scope, session, "p1", true), { initialProps: { scope: "first", session: "s1" } });
    await act(async () => { hook.result.current.add(card()); }); expect(hook.result.current.cards).toHaveLength(1);
    const late = resolve; hook.rerender({ scope: boundary, session: "s2" }); expect(hook.result.current.cards).toEqual([]);
    await act(async () => late([card()])); expect(hook.result.current.cards).toEqual([]);
  });
  it("ignores a late history after leaving the private view", async () => {
    let resolve!: (v: ReturnType<typeof parsePrivateAttempt>) => void;
    const api = client({ privateResearchAttempt: vi.fn<PrivateResearchClient["privateResearchAttempt"]>(() => new Promise(done => { resolve = done; })) });
    const view = render(<PrivateResearchCardView card={runningCard()} client={api} onChange={vi.fn()} />); view.unmount();
    await act(async () => resolve(parsePrivateAttempt(privateAttemptFixture(), "private-run-1", "private-attempt-1", runningCard())));
    expect(screen.queryByRole("article")).toBeNull();
  });
});
describe("problem_definition current-parent gate", () => {
  const parent = { runId: "r1", artifactId: "a1", revision: 2, projectId: "p1", sessionId: "s1", evidenceIds: ["e1"] };
  function inputs() {
    const artifact = { ...structuredClone(skillRunArtifactFixture), runId: "r1", id: "a1", revision: 2, kind: "route_card" as const, state: "ready" as const, evidenceIds: ["e1"], judgmentIds: ["private-local-judgment"] };
    const run = { ...structuredClone(skillRunCompletedFixture), id: "r1", projectId: "p1", sessionId: "s1", skillKey: "problem_definition" as const,
      artifacts: [{ id: "a1", revision: 2, kind: "route_card" as const, state: "ready" as const }] };
    return { run, artifact, api: { getSkillRun: vi.fn().mockResolvedValue(run), getSkillArtifact: vi.fn().mockResolvedValue(artifact) } };
  }
  it("returns reselectable source IDs, never judgment IDs or artifact prose", async () => {
    const { api } = inputs(); expect(await revalidateProblemResearchParent(api, parent, "p1", "s1", new AbortController().signal)).toEqual(["e1"]);
  });
  it.each(["revoked", "partial", "old", "cross-session", "cross-project", "failed", "judgment-review"])("blocks %s before creating a draft", async mode => {
    const { api, run, artifact } = inputs();
    if (mode === "revoked") artifact.state = "revoked" as never;
    if (mode === "partial") artifact.state = "partial" as never;
    if (mode === "old") run.artifacts.push({ id: "a2", revision: 3, kind: "route_card", state: "ready" });
    if (mode === "cross-session") run.sessionId = "s2";
    if (mode === "cross-project") run.projectId = "p2";
    if (mode === "failed") run.state = "failed";
    if (mode === "judgment-review") run.judgmentsNeedReview = true;
    await expect(revalidateProblemResearchParent(api, parent, "p1", "s1", new AbortController().signal)).rejects.toThrow();
  });
});
