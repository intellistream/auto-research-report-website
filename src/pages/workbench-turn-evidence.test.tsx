// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import WorkbenchTurnEvidence from "./WorkbenchTurnEvidence";
import type { TurnEvidence } from "./workbench-agent-contracts";

afterEach(cleanup);
const hit = { resourceId: "n1", sourceId: "public-1", sourceType: "public_daily", title: "原始资料标题", text: "本轮原始证据片段", sourcePath: "2026-12-05 > V6", day: "2026-12-05", sourceArchived: false, score: 0.8, modelId: null, level: 3,
  url: "https://github.com/vllm-project/vllm/pull/67510", reportUrl: "/#/reports/2026-12-05?section=V6" };
const result: TurnEvidence = { turnId: "t1", sessionId: "s1", status: "ready", hits: [hit] };
function toggle(open: boolean) {
  const details = screen.getByText("查看本次依据").closest("details")!;
  act(() => { details.open = open; fireEvent(details, new Event("toggle")); });
}
it("lazily reads original evidence, identifies its source, and revalidates on reopen", async () => {
  const load = vi.fn().mockResolvedValue(result);
  render(<WorkbenchTurnEvidence turnId="t1" load={load} />); expect(load).not.toHaveBeenCalled();
  toggle(true); await screen.findByText("本轮原始证据片段");
  expect(screen.getByText("公开日报")).toBeTruthy(); expect(screen.getByText("原始资料标题")).toBeTruthy();
  expect(screen.getByRole("link", { name: "打开原始来源" }).getAttribute("href")).toBe(hit.url);
  const daily = screen.getByRole("link", { name: "打开公开日报" });
  expect(daily.getAttribute("href")).toBe(hit.reportUrl);
  expect(daily.getAttribute("target")).toBe("_blank");
  expect(daily.getAttribute("rel")).toBe("noopener noreferrer");
  toggle(false); toggle(true); await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(load.mock.calls.every(call => call[0] === "t1")).toBe(true);
});
it.each(["ready", "unavailable", "not_recorded"] as const)("explains the %s empty state", async status => {
  render(<WorkbenchTurnEvidence turnId="t1" load={vi.fn().mockResolvedValue({ ...result, status, hits: [] })} />);
  toggle(true);
  await screen.findByText(status === "ready" ? "本轮检索没有命中资料。" : status === "unavailable" ? /本次依据已不可用/ : /没有可恢复的检索记录/);
});
it("restores partial retrieval without reporting an empty search", async () => {
  const summary = "公开资料检索超时；本人笔记找到 1 条";
  render(<WorkbenchTurnEvidence turnId="t1" load={vi.fn().mockResolvedValue({ ...result, summary, hits: [] })} />);
  toggle(true);
  expect(await screen.findByText(summary)).toBeTruthy();
  expect(screen.queryByText(/没有命中|已不可用/)).toBeNull();
});
it("keeps failures retryable without submitting a new conversation turn", async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(result);
  render(<WorkbenchTurnEvidence turnId="t1" load={load} />); toggle(true);
  fireEvent.click(await screen.findByRole("button", { name: "重试读取依据" }));
  await screen.findByText("本轮原始证据片段"); expect(load).toHaveBeenCalledTimes(2);
});
it("aborts old-turn requests and never attaches a late result to the next answer", async () => {
  let resolve!: (value: TurnEvidence) => void;
  const load = vi.fn().mockReturnValueOnce(new Promise(yes => { resolve = yes; })).mockResolvedValue({ ...result, turnId: "t2", hits: [] });
  const view = render(<WorkbenchTurnEvidence key="t1" turnId="t1" load={load} />); toggle(true);
  const signal = load.mock.calls[0][1] as AbortSignal;
  view.rerender(<WorkbenchTurnEvidence key="t2" turnId="t2" load={load} />); expect(signal.aborted).toBe(true);
  await act(async () => resolve(result)); toggle(true); await screen.findByText("本轮检索没有命中资料。");
  expect(screen.queryByText("本轮原始证据片段")).toBeNull();
});
it("does not turn unsafe stored URLs into clickable links", async () => {
  render(<WorkbenchTurnEvidence turnId="t1" load={vi.fn().mockResolvedValue({ ...result, hits: [{ ...hit, url: "javascript:alert(1)", reportUrl: "//other.example/" }] })} />);
  toggle(true); await screen.findByText("本轮原始证据片段"); expect(screen.queryByRole("link")).toBeNull();
});

const sealed = {
  resourceId: "public:" + "a".repeat(64), sourceId: "sealed-public:" + "b".repeat(64),
  sourceType: "public_daily", sourceArchived: false, sourcePath: "", title: "专题",
  text: "同一段公开摘录", level: 3, modelId: null, score: 0.25,
};
const second = { ...sealed, sourceId: "sealed-public:" + "c".repeat(64), score: 0.75, cited: true };

it("groups a sealed excerpt once and keeps both retrieval records and the cited state", async () => {
  const hits = [sealed, hit, second];
  const load = vi.fn().mockResolvedValue({ ...result, hits });
  render(<WorkbenchTurnEvidence turnId="t1" load={load} />);
  toggle(true);
  await screen.findByText(sealed.text);
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByText(/本次依据：2/)).toBeTruthy();
  expect(screen.getAllByText(/回答已引用/)).toHaveLength(1);
  const disclosure = screen.getByText(/2 条检索记录/);
  fireEvent.click(disclosure);
  expect(disclosure.closest("details")!.open).toBe(true);
  expect(screen.getByText(/记录 1 .*0\.250/)).toBeTruthy();
  expect(screen.getByText(/记录 2 .*0\.750/)).toBeTruthy();
  expect(screen.getByText(sealed.title)).toBeTruthy();
  expect(disclosure.closest("li")!.outerHTML).not.toMatch(/sealed-public:|[0-9a-f]{64}/i);
  fireEvent.click(disclosure);
  expect(load).toHaveBeenCalledTimes(1);
  expect(hits).toHaveLength(3);
});

it("leaves other anchors, scope, unknown identities and private hits independent", async () => {
  const variants = [
    { resourceId: "public:" + "d".repeat(64) }, { level: 1 }, { sourcePath: "other" },
    { sourceId: "legacy" }, { sourceType: "note" }, { sourceArchived: true },
    { resourceId: "public:unknown" }, { text: "different" },
    { publicTarget: { dailyReportId: "other-version", anchor: "other-range" } },
  ];
  const hits = [sealed, ...variants.map(change => ({ ...second, ...change })), hit, hit];
  const load = vi.fn().mockResolvedValue({ ...result, hits, summary: "公开资料找到 35 条", truncated: true });
  render(<WorkbenchTurnEvidence turnId="t1" load={load} />);
  toggle(true);
  await screen.findByText(/找到 35 条/);
  expect(screen.getAllByRole("listitem")).toHaveLength(hits.length);
  expect(screen.getByText(/当前展示部分/)).toBeTruthy();
});

it("drops grouped text and provenance when access is lost on reopen", async () => {
  const load = vi.fn().mockResolvedValueOnce({ ...result, hits: [sealed, second] })
    .mockResolvedValueOnce({ ...result, status: "unavailable", hits: [] });
  render(<WorkbenchTurnEvidence turnId="t1" load={load} />);
  toggle(true);
  await screen.findByText(sealed.text);
  toggle(false);
  toggle(true);
  await screen.findByText(/本次依据已不可用/);
  expect(screen.queryByText(sealed.text)).toBeNull();
  expect(screen.queryByText(second.sourceId)).toBeNull();
});

it("does not reuse excerpts while a changed access context is loading", async () => {
  const load = vi.fn().mockResolvedValue({ ...result, hits: [sealed, second] });
  const view = render(<WorkbenchTurnEvidence turnId="t1" load={load} />);
  toggle(true);
  await screen.findByText(sealed.text);
  const pending = vi.fn().mockReturnValue(new Promise(() => {}));
  view.rerender(<WorkbenchTurnEvidence turnId="t1" load={pending} />);
  expect(screen.queryByText(sealed.text)).toBeNull();
  expect(screen.queryByText(sealed.sourceId)).toBeNull();
  expect(pending).toHaveBeenCalledTimes(1);
});

it("keeps internal identifiers out of the expanded receipt and its accessible labels", async () => {
  const turnId = "906b45ca-1ee1-403c-951b-20818bd1ea36";
  const hits = [sealed, second].map(record => ({ ...record, score: null, modelId: "db-key-494" }));
  const load = vi.fn().mockResolvedValue({ ...result, turnId, hits });
  const view = render(<WorkbenchTurnEvidence turnId={turnId} load={load} />);
  toggle(true);
  fireEvent.click(await screen.findByText(/2 条检索记录/));
  expect(screen.getAllByText(/检索相关性：未提供/)).toHaveLength(2);
  for (const id of [turnId, sealed.sourceId, second.sourceId, sealed.resourceId, "db-key-494"]) {
    expect(view.container.innerHTML).not.toContain(id);
  }
});
