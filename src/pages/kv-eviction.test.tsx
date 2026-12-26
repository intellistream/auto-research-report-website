// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import actualIndex from "../../public/word-reports/topics.json";
import { computeCommandSearchResults } from "../shell/command-search.fixtures";
import { filterAclGraphProblems } from "./AclGraphAnalysis";
import { planEviction, simulate, type Engine, type Scenario } from "./KvEvictionGuide";
import { kvEvictionStats } from "./KvEvictionTopic";
import TopicPages, { type TopicIndex } from "./TopicPages";
import { getAclGraphRepositoryCounts, validateAclGraphProblems } from "./aclgraph-analysis";
import { KV_EVICTION_PATH, KV_EVICTION_PROBLEMS, KV_EVICTION_SOURCES } from "./kv-eviction-data";

function CurrentLocation() {
  return <output aria-label="当前链接">{useLocation().search}</output>;
}

function renderTopic(search = "") {
  return render(<MemoryRouter initialEntries={[`${KV_EVICTION_PATH}${search}`]}>
    <Routes><Route path="/topics/:topicId" element={<TopicPages index={actualIndex as unknown as TopicIndex} />} /></Routes>
    <CurrentLocation />
  </MemoryRouter>);
}

beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

describe("KV 缓存驱逐专题", () => {
  it("uses valid, public source cards with consistent evidence and CCF-A venue metadata", () => {
    expect(validateAclGraphProblems(KV_EVICTION_PROBLEMS)).toEqual([]);
    expect(kvEvictionStats).toMatchObject({ problems: 3, papers: 14, fulltextPapers: 0, prs: 2, totalCards: 16 });
    expect(getAclGraphRepositoryCounts(KV_EVICTION_PROBLEMS)).toEqual({
      "sgl-project/sglang": 1,
      "vllm-project/vllm": 1,
    });

    for (const [key, href] of Object.entries(KV_EVICTION_SOURCES)) {
      expect(href).toMatch(/^https:\/\/github\.com\//);
      if (key.startsWith("vllm")) expect(href).toContain("e634a0db6740950448dad3d682c399db26d175e2");
      if (key.startsWith("sglang")) expect(href).toContain("5bd6a3dd0c7dc0cfe5635fa03a727c4dc6a40f34");
    }

    for (const problem of KV_EVICTION_PROBLEMS) {
      for (const card of [...problem.papers, ...problem.prs]) {
        expect(card.url).toMatch(/^https:\/\//);
        expect(card.evidenceRefs.every(ref => ref.sourceUrl?.startsWith("https://") && ref.quoteExcerpt.startsWith("摘要："))).toBe(true);
        if (card.kind === "paper") {
          expect(card.venueTier).toBe(card.publicationStatus === "preprint" ? "preprint" : "ccf_a");
        }
      }
    }
  });

  it("preserves slot invariants across every engine, scenario and slider combination", () => {
    const engines: Engine[] = ["vllm", "sglang"];
    const scenarios: Scenario[] = ["prefill", "decode"];

    expect(planEviction("vllm", "decode", 0, 0).evicted).toBe(0);

    for (const engine of engines) {
      for (const scenario of scenarios) {
        for (let free = 0; free <= 4; free++) {
          for (let prefix = 0; prefix <= 4; prefix++) {
            const plan = planEviction(engine, scenario, free, prefix);
            expect(plan.evicted).toBeGreaterThanOrEqual(0);
            expect(plan.evicted).toBeLessThanOrEqual(prefix);

            const frames = simulate(engine, scenario, free, prefix);
            expect(frames).toHaveLength(4);
            for (const frame of frames) expect(frame.slots).toHaveLength(12);

            const initial = frames[0].slots;
            expect(initial.filter(slot => slot.kind === "empty")).toHaveLength(free);
            expect(initial.filter(slot => slot.kind === "prefix")).toHaveLength(prefix);
            expect(initial.slice(0, 4).map(slot => `${slot.owner}:${slot.kind}`)).toEqual([
              "A:active", "A:active", "B:active", "B:active",
            ]);

            const finalSlots = frames[3].slots;
            const available = free + prefix;
            if (scenario === "prefill") {
              if (available < 3) {
                expect(frames[2].label).toBe("C 留在等待队列");
                expect(finalSlots).toEqual(initial);
              } else {
                const expectedEvicted = Math.max(0, 3 - free);
                expect(finalSlots.filter(slot => slot.kind === "new" && slot.owner === "C")).toHaveLength(3);
                expect(finalSlots.filter(slot => slot.kind === "prefix")).toHaveLength(prefix - expectedEvicted);
                if (engine === "sglang") {
                  expect(frames[2].slots.filter(slot => slot.kind === "new")).toHaveLength(0);
                } else {
                  expect(frames[2].slots).toEqual(finalSlots);
                }
              }
            } else if (available < 2) {
              expect(frames[2].label).toBe(engine === "sglang" ? "回撤 B" : "抢占 B");
              expect(finalSlots.slice(0, 2).every(slot => slot.kind === "active" && slot.owner === "A")).toBe(true);
              expect(finalSlots.filter(slot => slot.owner === "B")).toHaveLength(0);
              expect(finalSlots.filter(slot => slot.kind === "new" && slot.owner === "A")).toHaveLength(1);
              expect(finalSlots.filter(slot => slot.kind === "prefix")).toHaveLength(0);
              if (engine === "sglang") {
                expect(frames[2].slots.filter(slot => slot.kind === "new")).toHaveLength(0);
                expect(frames[2].slots.filter(slot => slot.owner === "B")).toHaveLength(0);
              }
            } else {
              const expectedEvicted = Math.max(0, 2 - free);
              expect(finalSlots.filter(slot => slot.kind === "new" && slot.owner === "A")).toHaveLength(1);
              expect(finalSlots.filter(slot => slot.kind === "new" && slot.owner === "B")).toHaveLength(1);
              expect(finalSlots.filter(slot => slot.kind === "prefix")).toHaveLength(prefix - expectedEvicted);
            }
          }
        }
      }
    }
  });

  it("drives the guide simulator across scenarios, engines, steps and opens source links in new tabs", () => {
    renderTopic();
    expect(screen.getByRole("heading", { level: 1, name: "KV 缓存驱逐" })).toBeTruthy();

    for (const link of screen.getAllByRole("link").filter(el => el.getAttribute("href")?.startsWith("https://"))) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }

    fireEvent.click(screen.getByRole("button", { name: "运行中请求准备下一轮 Decode" }));
    fireEvent.click(screen.getByRole("button", { name: "SGLang" }));
    expect(screen.getByText(/初始状态 · 0 格空闲 · 1 格可驱逐/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByRole("heading", { level: 3, name: "回撤 B" })).toBeTruthy();
    expect(screen.getByText("驱逐 1 格前缀")).toBeTruthy();
    expect(screen.getByText("回收 B 的 2 格")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByRole("heading", { level: 3, name: "提交模型计算" })).toBeTruthy();
    expect(screen.getByText("分配 1 格")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "回到开头" }));
    expect(screen.getByRole("heading", { level: 3, name: "运行批次继续推进" })).toBeTruthy();
  });

  it("manages playback timers across play, pause, completion, and control switches", () => {
    vi.useFakeTimers();
    renderTopic();

    const stepButton = (name: RegExp) => screen.getByRole("button", { name });
    const currentStepNumber = () => screen.getByRole("button", { current: "step" }).textContent;

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(screen.getByRole("button", { name: "暂停" })).toBeTruthy();

    act(() => { vi.advanceTimersByTime(4200); });
    expect(currentStepNumber()).toContain("2检查容量");

    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(10000); });
    expect(currentStepNumber()).toContain("2检查容量");

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    act(() => { vi.advanceTimersByTime(4200); });
    expect(currentStepNumber()).toContain("3分配决策");
    act(() => { vi.advanceTimersByTime(4200); });
    expect(currentStepNumber()).toContain("4执行结果");
    expect(screen.getByRole("button", { name: "重播" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(10000); });
    expect(currentStepNumber()).toContain("4执行结果");

    fireEvent.click(screen.getByRole("button", { name: "重播" }));
    expect(currentStepNumber()).toContain("1进入调度");
    act(() => { vi.advanceTimersByTime(4200); });
    expect(currentStepNumber()).toContain("2检查容量");

    fireEvent.click(screen.getByRole("button", { name: "SGLang" }));
    expect(currentStepNumber()).toContain("1进入调度");
    expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(10000); });
    expect(currentStepNumber()).toContain("1进入调度");

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    act(() => { vi.advanceTimersByTime(4200); });
    expect(currentStepNumber()).toContain("2检查容量");
    fireEvent.click(screen.getByRole("button", { name: "运行中请求准备下一轮 Decode" }));
    expect(currentStepNumber()).toContain("1进入调度");
    expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(10000); });
    expect(currentStepNumber()).toContain("1进入调度");

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    act(() => { vi.advanceTimersByTime(4200); });
    expect(currentStepNumber()).toContain("2检查容量");
    const freeSlider = screen.getByRole("slider", { name: /空闲/ });
    fireEvent.change(freeSlider, { target: { value: "2" } });
    expect(currentStepNumber()).toContain("1进入调度");
    expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(10000); });
    expect(currentStepNumber()).toContain("1进入调度");

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    act(() => { vi.advanceTimersByTime(4200); });
    expect(currentStepNumber()).toContain("2检查容量");
    const prefixSlider = screen.getByRole("slider", { name: /可驱逐前缀/ });
    fireEvent.change(prefixSlider, { target: { value: "3" } });
    expect(currentStepNumber()).toContain("1进入调度");
    expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(10000); });
    expect(stepButton(/1\s*进入调度/).getAttribute("aria-current")).toBe("step");
  });

  it("renders general-topic analysis stats, opens paper and PR deep links, and filters cards", () => {
    renderTopic("?view=analysis");
    const stats = screen.getByLabelText("专题剖析统计");
    expect(stats.textContent).toContain("3 大核心问题");
    expect(stats.textContent).toContain("14 篇论文");
    expect(stats.textContent).not.toContain("全文 0");
    expect(stats.textContent).toContain("2 条工程 PR");
    expect(stats.textContent).toContain("SGLang 1");
    expect(stats.textContent).toContain("vLLM 上游 1");
    expect(stats.textContent).not.toContain("vLLM Ascend");

    for (const label of ["vLLM 块池 ↗", "SGLang 扩展分配 ↗", "vLLM 运行分支 ↗", "SGLang 回撤逻辑 ↗"]) {
      const link = screen.getByRole("link", { name: label });
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }

    fireEvent.click(screen.getByRole("button", { name: /^工程 PR$/ }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "#44594" } });
    expect(screen.queryByRole("button", { name: /同步 Rust TreeCore/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /用 KV 容量余量降低反复抢占/ }));

    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("已合入 2026-06-11")).toBeTruthy();
    expect(dialog.getByText("vLLM 调度器 · GB200 验证")).toBeTruthy();
    expect(dialog.queryByText("主干已合入")).toBeNull();
    expect(dialog.queryByText("待验证")).toBeNull();
    expect(screen.getByLabelText("当前链接").textContent).toContain("problem=running&card=pr-vllm-44594");
  });

  it("opens paper and SGLang PR deep links directly and stays discoverable in global search", () => {
    renderTopic("?view=analysis&problem=running&card=paper-bidkv");
    const paperDialog = within(screen.getByRole("dialog"));
    expect(paperDialog.getByRole("heading", { name: /BidKV:/ })).toBeTruthy();
    expect(paperDialog.getByText("CCF-A · SC")).toBeTruthy();
    expect(paperDialog.getByText("基于摘要")).toBeTruthy();
    cleanup();

    renderTopic("?view=analysis&problem=prefix&card=pr-sglang-39627");
    const prDialog = within(screen.getByRole("dialog"));
    expect(prDialog.getByText("已合入 2026-09-29")).toBeTruthy();
    expect(prDialog.getByText("CPU 树后端 · NVIDIA CI")).toBeTruthy();
    expect(prDialog.queryByText("主干已合入")).toBeNull();
    expect(prDialog.queryByText("待验证")).toBeNull();

    const filtered = filterAclGraphProblems(KV_EVICTION_PROBLEMS, "pr", "SGLang #39627", false, true);
    expect(filtered.flatMap(row => row.prs.map(card => card.id))).toEqual(["pr-sglang-39627"]);

    for (const query of ["KV 驱逐", "preemption"]) {
      const results = computeCommandSearchResults({
        query,
        category: "topic",
        topics: (actualIndex as unknown as TopicIndex).topics,
        days: [],
        deduplicatedPRs: [],
        mods: [],
        aclProblems: [],
      });
      expect(results.some(item => item.to === KV_EVICTION_PATH)).toBe(true);
    }
  });
});
