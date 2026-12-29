// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import { WorkbenchProjectJudgmentsApi, type JudgmentPage, type JudgmentHistoryEvidence } from "./workbench-project-judgments-api";
import { AgentApiError } from "./workbench-agent-contracts";
import { judgmentFixture as base, judgmentEvidenceFixture as pin } from "./workbench-project-judgments-fixtures";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem } from "./workbench-research-contracts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const paper = (id: string, version: number, page: number): ProjectEvidenceItem => ({ ...pin, id, projectId: base.projectId, kind: "arxiv",
  sourceKey: "arxiv:2609.12978", pinnedRevision: "v" + version, displayName: "SeqMoE",
  paperIdentity: { ...pin.paperIdentity, arxivId: "2609.12978", version },
  locator: { page, section: version === 1 ? "8.3" : "9", locationId: null, parseVersion: null } });
const v1 = paper("paper-v1", 1, 8), v2 = paper("paper-v2", 2, 9), unknown = paper("unknown", 1, 10);
const file: ProjectEvidenceItem = { ...pin, id: "file-pin", projectId: base.projectId, kind: "local_file", sourceKey: "local_file:private-file",
  pinnedRevision: "parse-v1", locator: { page: 1, section: null, locationId: "loc-1", parseVersion: "parse-v1" } };
const old: FalsifiableJudgmentCard = { ...base, revision: 1, claim: "old authorized claim", lifecycle: "superseded",
  supportingEvidenceIds: [v1.id], counterEvidenceIds: [file.id] };
const current: FalsifiableJudgmentCard = { ...base, revision: 2, claim: "current claim", lifecycle: "active", epistemicStatus: "refuted",
  supportingEvidenceIds: [], counterEvidenceIds: [v2.id] };
const source1: JudgmentHistoryEvidence = { judgmentId: old.id, judgmentRevision: 1, evidence: [v1, file, unknown], relations: [
  { evidenceId: v1.id, relation: "supports" }, { evidenceId: file.id, relation: "refutes" }, { evidenceId: unknown.id, relation: "unknown", unknownReason: "revision one: EP not checked" },
] };
const source2: JudgmentHistoryEvidence = { judgmentId: old.id, judgmentRevision: 2, evidence: [v2, unknown], relations: [
  { evidenceId: v2.id, relation: "refutes" }, { evidenceId: unknown.id, relation: "unknown", unknownReason: "revision two: different hardware" },
] };
function page(cursor?: string): JudgmentPage {
  return cursor ? { items: [current], nextCursor: null, historyEvidence: [source2] } : { items: [old], nextCursor: "second", historyEvidence: [source1] };
}
async function setup(history = vi.fn(async (_id: string, cursor?: string) => page(cursor))) {
  const onOriginal = vi.fn(), open = vi.spyOn(window, "open").mockReturnValue(null);
  const props = { card: current, evidence: [v2], loadHistory: history, onOriginal, onSave: vi.fn(), onDelete: vi.fn() };
  const view = render(<WorkbenchFalsifiableCard {...props} />);
  const summary = [...view.container.querySelectorAll("summary")].find(node => node.textContent === "科学修订历史")!;
  fireEvent.click(summary); await screen.findByText("old authorized claim");
  return { ...view, props, history, onOriginal, open, summary };
}
it("renders each historical version, counterevidence and unknown reason, and rechecks the exact page before opening", async () => {
  const { history, open, onOriginal } = await setup();
  const first = screen.getByLabelText("修订 1 的证据关系");
  expect(first.textContent).toContain("版本 v1"); expect(first.textContent).toContain("第 8 页"); expect(first.textContent).toContain("8.3");
  expect(first.textContent).toContain("revision one: EP not checked");
  fireEvent.click(within(first).getByRole("button", { name: "打开历史原文 · 支持证据" }));
  await waitFor(() => expect(open).toHaveBeenCalledWith("https://arxiv.org/pdf/2609.12978v1#page=8", "_blank", "noopener,noreferrer"));
  expect(history).toHaveBeenLastCalledWith(current.id, undefined);
  fireEvent.click(within(first).getByRole("button", { name: "打开历史原文 · 反证" }));
  await waitFor(() => expect(onOriginal).toHaveBeenCalledWith({ fileId: "private-file", parseVersion: "parse-v1", locationId: "loc-1", useSegmentBounds: true, location: { kind: "pdf", page: 1 } }));
  fireEvent.click(screen.getByRole("button", { name: "加载更多修订记录" }));
  const second = await screen.findByLabelText("修订 2 的证据关系");
  expect(second.textContent).toContain("revision two: different hardware");
  expect(first.textContent).not.toContain("revision two"); expect(second.textContent).not.toContain("revision one");
  fireEvent.click(within(second).getByRole("button", { name: "打开历史原文 · 反证" }));
  await waitFor(() => expect(open).toHaveBeenCalledWith("https://arxiv.org/pdf/2609.12978v2#page=9", "_blank", "noopener,noreferrer"));
  expect(history).toHaveBeenLastCalledWith(current.id, "second");
  expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(false);
});
it.each([401, 403, 404, 409, 410])("clears every historical body and never navigates after a %i recheck", async status => {
  const { history, open, onOriginal } = await setup();
  history.mockRejectedValue(new AgentApiError("Unavailable", "not_found", status));
  fireEvent.click(screen.getByRole("button", { name: "打开历史原文 · 支持证据" }));
  await screen.findByLabelText("判断来源不可用");
  expect(screen.queryByText("old authorized claim")).toBeNull(); expect(screen.queryByText("revision one: EP not checked")).toBeNull();
  expect(open).not.toHaveBeenCalled(); expect(onOriginal).not.toHaveBeenCalled();
});
it.each(["version", "locator", "missing revision"])("rejects a %s change instead of using current evidence", async kind => {
  const { history, open } = await setup();
  const next = structuredClone(page());
  if (kind === "missing revision") next.items = [];
  else next.historyEvidence![0].evidence[0] = kind === "version" ? { ...v2, id: v1.id } : { ...v1, locator: { ...v1.locator, page: 99 } };
  history.mockResolvedValue(next);
  fireEvent.click(screen.getByRole("button", { name: "打开历史原文 · 支持证据" }));
  await screen.findByLabelText("判断来源不可用"); expect(open).not.toHaveBeenCalled();
});
it("does not open from a late recheck after a project switch", async () => {
  const { history, rerender, props, open, onOriginal } = await setup();
  let finish!: (value: JudgmentPage) => void;
  history.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "打开历史原文 · 支持证据" }));
  rerender(<WorkbenchFalsifiableCard {...props} card={{ ...current, id: "other", projectId: "other", claim: "other project" }} />);
  await act(async () => finish(page()));
  expect(screen.queryByText("old authorized claim")).toBeNull(); expect(open).not.toHaveBeenCalled(); expect(onOriginal).not.toHaveBeenCalled();
});
it("clears closed history and reauthorizes when reopened", async () => {
  const { history, summary } = await setup();
  fireEvent.click(summary);
  await waitFor(() => expect(screen.queryByText("old authorized claim")).toBeNull());
  history.mockRejectedValue(new AgentApiError("Revoked", "not_found", 404));
  fireEvent.click(summary);
  await screen.findByLabelText("判断来源不可用");
});
it.each(["first", "later"])("clears cached card content when the %s history page filters a revoked lineage to empty", async phase => {
  const empty: JudgmentPage = { items: [], nextCursor: null, historyEvidence: [] };
  const history = vi.fn(async (_id: string, _cursor?: string) => phase === "first" ? empty : page());
  const view = render(<WorkbenchFalsifiableCard card={current} evidence={[v2]} loadHistory={history} onSave={vi.fn()} onDelete={vi.fn()} />);
  fireEvent.click([...view.container.querySelectorAll("summary")].find(node => node.textContent === "科学修订历史")!);
  if (phase === "later") {
    await screen.findByText("old authorized claim");
    history.mockResolvedValue(empty);
    fireEvent.click(screen.getByRole("button", { name: "加载更多修订记录" }));
  }
  await screen.findByLabelText("判断来源不可用");
  expect(screen.queryByText("current claim")).toBeNull(); expect(screen.queryByText("old authorized claim")).toBeNull();
});
it("keeps an unlink's original locator and unknown reason readable while disabling jumps", async () => {
  const history = vi.fn(async () => ({ items: [{ ...old, needsReview: true, unlinkedEvidence: [unknown] }, current], nextCursor: null,
    historyEvidence: [source1, source2] }));
  const { open } = await setup(history);
  expect(screen.getByText("revision one: EP not checked")).toBeTruthy();
  expect(screen.getByLabelText("修订 1 的证据关系").textContent).toContain("第 8 页");
  expect(within(screen.getByLabelText("修订 1 的证据关系")).queryByRole("button")).toBeNull(); expect(open).not.toHaveBeenCalled();
});
it("does not manufacture historical locators from the current pin page on an older server", async () => {
  const history = vi.fn(async () => ({ items: [old, current], nextCursor: null }));
  await setup(history);
  expect(screen.queryByRole("button", { name: /打开历史原文/ })).toBeNull();
  expect(screen.getAllByText(/历史来源详情尚未载入/)).toHaveLength(2);
});
it("keeps a legacy card editable without inventing its missing locator", async () => {
  const unlocated = { ...v1, locator: { page: null, section: null, locationId: null, parseVersion: null } };
  const history = vi.fn(async () => ({ items: [old, current], nextCursor: null,
    historyEvidence: [{ ...source1, evidence: [unlocated, file, unknown] }, source2] }));
  const { open } = await setup(history);
  const sources = within(screen.getByLabelText("修订 1 的证据关系"));
  expect((sources.getByRole("button", { name: "打开历史原文 · 支持证据" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  expect(screen.getByRole("button", { name: "保存草稿" })).toBeTruthy();
  expect(open).not.toHaveBeenCalled();
});
it("clears cached history when the fresh provenance response fails validation", async () => {
  const { history, open } = await setup();
  history.mockRejectedValue(new AgentApiError("Invalid response", "invalid_response", 200));
  fireEvent.click(screen.getByRole("button", { name: "打开历史原文 · 支持证据" }));
  await screen.findByLabelText("判断来源不可用");
  expect(screen.queryByText("old authorized claim")).toBeNull(); expect(open).not.toHaveBeenCalled();
});
it.each(["foreign", "wrong revision", "missing relation", "duplicate"])("rejects %s provenance in the authenticated API client", async mode => {
  const sources = structuredClone([source1, source2]);
  if (mode === "foreign") sources[0].evidence[0].projectId = "other";
  if (mode === "wrong revision") sources[0].judgmentRevision = 7;
  if (mode === "missing relation") sources[0].relations = [];
  if (mode === "duplicate") sources[1] = sources[0];
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ items: [old, current], nextCursor: null, historyEvidence: sources }), { status: 200 }));
  const api = new WorkbenchProjectJudgmentsApi({ getCsrfToken: () => "csrf", currentAuthEpoch: () => 1 }, { fetchImpl });
  await expect(api.list(base.projectId, { judgmentId: old.id, includeHistory: true })).rejects.toMatchObject({ code: "invalid_response" });
});
it("accepts the server's per-revision history projection using existing evidence and relation contracts", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
    items: [old, current], nextCursor: null, historyEvidence: [source1, source2],
  }), { status: 200 }));
  const api = new WorkbenchProjectJudgmentsApi({ getCsrfToken: () => "csrf", currentAuthEpoch: () => 1 }, { fetchImpl });
  const result = await api.list(base.projectId, { judgmentId: old.id, includeHistory: true });
  expect(result.historyEvidence).toEqual([source1, source2]);
});
