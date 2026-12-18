// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import atlas from "../../data/group-research/research-atlas.v1.json";
import stageNames from "../inference-stages.json";
import OverviewPage from "./OverviewPage";
import type { IndexedPR } from "../pages/InferenceMap";
import type { FlowIndex } from "../pages/chapter-intros";
import type { Catalog } from "../pages/report-preview-data";

const upstream = "github:vllm-project/vllm",
  ascend = upstream + "-ascend",
  version = "a".repeat(64);
// Sparse published dates exercise report-count presets without generating years of unrelated trend columns.
const days = [
  "2026-11-30",
  "2026-11-28",
  "2026-11-23",
  "2026-11-20",
  "2026-11-18",
  "2026-11-13",
  "2026-11-06",
  "2026-10-29",
  "2026-10-25",
  "2026-10-23",
  "2026-10-20",
  "2026-10-16",
  "2026-10-13",
  "2026-10-08",
  "2026-10-05",
  "2026-10-02",
];
const catalog = {
  days: Object.fromEntries(
    days.map((day) => [
      day,
      { current: version, versions: [{ sha256: version, counts: { upstream: 1, ascend: 1, papers: 0 } }] },
    ]),
  ),
} as unknown as Catalog;
const pr = (number: number, stage: string, repo = upstream, day = days[0]): IndexedPR => ({
  workId: `${repo}#${number}`,
  number: `V${number}`,
  stage,
  day,
  version,
  title: `保留的真实 PR ${number}`,
});
const decode = Array.from({ length: 12 }, (_, i) => pr(i + 1, "decode"));
const prefill = pr(20, "prefill", upstream, days[1]);
const entries = [
  ...decode,
  { ...decode[0], day: days[1] },
  prefill,
  pr(30, "decode", ascend, days[1]),
  pr(31, "decode", ascend, days[13]),
  pr(32, "startup", ascend, days[14]),
  pr(33, "classification_conflict", ascend, days[2]),
];
const flow = {
  schemaVersion: 1,
  entries,
  chapters: [
    {
      day: prefill.day,
      version,
      stage: "prefill",
      title: "Prefill 输入处理",
      intro: "本章关注输入计算的实际开销。",
      sources: [upstream],
      workIds: [prefill.workId],
    },
  ],
} as unknown as FlowIndex;
function Location() {
  return <output data-testid="query">{useLocation().search}</output>;
}
const query = () => new URLSearchParams(screen.getByTestId("query").textContent ?? "");
const show = (params: Record<string, string> = {}) => {
  const view = render(
    <MemoryRouter initialEntries={["/?" + new URLSearchParams(params)]}>
      <OverviewPage catalog={catalog} days={days} result={{ data: flow }} />
      <Location />
    </MemoryRouter>,
  );
  const map = view.container.querySelector<HTMLElement>(".panorama")!;
  // jsdom does not implement the native dialog methods.
  const dialog = map.querySelector<HTMLDialogElement>(".mx-dialog")!;
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  const toggle = within(map).getByRole("button", { name: "完整连线" });
  return { ...view, toggle, map };
};
const fullNode = (diagram: HTMLElement, stage: string) =>
  diagram.querySelector<HTMLButtonElement>('.complete-flow-card[data-stage="' + stage + '"]')!;
const compactNode = (map: HTMLElement, stage: string) =>
  map.querySelector<HTMLButtonElement>(
    '.mx-node[data-stage="' + stage + '"],.mx-exception[data-stage="' + stage + '"]',
  )!;
const button = (name: string) => screen.getByRole("button", { name });
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("integrated inference overview", () => {
  it("distinguishes the homepage research prompt from the table search", () => {
    const { map } = show();
    const ask = screen.getByRole("searchbox", { name: "研究问题" });
    fireEvent.change(ask, { target: { value: "KV Cache" } });
    fireEvent.click(compactNode(map, "decode"));
    expect((ask as HTMLInputElement).value).toBe("KV Cache");
    const issues = [...map.querySelectorAll(".research-day")];
    expect(issues.map(a => a.getAttribute("href"))).toEqual(days.slice(0, 4).map(day => "/reports/" + day));
    expect(issues[0].querySelector(".issue-tag")?.textContent).toBe("最新一期");
    expect(map.querySelectorAll(".issue-print")).toHaveLength(1);
    expect(issues[0].querySelector(".issue-heading")?.textContent).toContain(entries[0].title);
    expect(issues[0].querySelectorAll(".issue-stats span")).toHaveLength(2);
    expect(map.querySelectorAll(".topic-feature")).toHaveLength(3);
    expect(map.querySelectorAll(".topic-feature .topic-plate[aria-hidden=true] svg")).toHaveLength(3);
    expect(map.querySelector(".analysis-landing")?.previousElementSibling?.className).toBe("engine-runway");
  });
  it("links every in-house implementation once and keeps the ribbon paused with reduced motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion") }));
    const { map } = show();
    const links = Array.from(map.querySelectorAll<HTMLAnchorElement>(".mod-tile:not([aria-hidden])"));
    const expected = atlas.mods.filter(m => m.team === "ours" && ["implemented", "implemented_restricted"].includes(m.registryStatus));
    expect(links.map(a => a.getAttribute("href")).sort()).toEqual(
      expected.map(m => "/group-mods?researchMod=" + encodeURIComponent(m.id)).sort(),
    );
    const marks = links.map(link => link.querySelector(".mod-emblem[aria-hidden=true]")?.innerHTML);
    expect(marks.every(Boolean)).toBe(true);
    expect(new Set(marks).size).toBe(links.length);
    expect(map.querySelectorAll(".mod-tile[tabindex='0']")).toHaveLength(1);
    expect(map.querySelectorAll(".mod-tile[aria-hidden][tabindex='0']")).toHaveLength(0);
    fireEvent.keyDown(links[0], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(links.at(-1));
    fireEvent.keyDown(links.at(-1)!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(links[0]);
    fireEvent.click(button("播放插件滚动"));
    fireEvent.click(button("暂停插件滚动"));
    expect(button("播放插件滚动")).toBeTruthy();
  });
  it("respects reduced motion and keeps the same engine and controls while filtering or reading", () => {
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: media === "(prefers-reduced-motion: reduce)" }));
    const { map } = show();
    const engine = screen.getByRole("img", { name: /推理引擎示意图/ });
    expect(engine.getAttribute("aria-label")).not.toMatch(/KV/i);
    expect(Array.from(engine.querySelectorAll(".engine-marks text"), (el) => el.textContent)).toEqual([
      "INPUT TOKENS", "OUTPUT TOKENS",
    ]);
    const play = button("播放推理引擎动画");
    expect(map.querySelector(".engine-head .mx-range")?.textContent).toContain("16 期日报");
    fireEvent.click(play);
    fireEvent.click(button("近 14 期"));
    expect(map.querySelector(".engine-head .mx-range")?.textContent).toContain("14 期日报");
    expect(button("暂停推理引擎动画")).toBe(play);
    fireEvent.click(play);
    fireEvent.click(compactNode(map, "scheduling"));
    expect(screen.getByRole("img", { name: /推理引擎示意图/ })).toBe(engine);
    expect(button("播放推理引擎动画")).toBe(play);
    expect(map.querySelectorAll(".mx-axis time")).toHaveLength(14);
    expect(map.querySelectorAll(".research-mark")).toHaveLength(3);
  });
  it("plays all eight guides inside the reader without changing the masthead", () => {
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: media.includes(": reduce") }));
    const { map } = show();
    const hero = map.querySelector(".inference-engine")!;
    const stages = ["startup", "scheduling", "prefill", "pd_transfer", "decode", "speculative", "output_return", "resource_reclaim"];
    const mark = hero.querySelector(".engine-marks");
    const card = () => map.querySelector(".mx-inspector .reader-engine")!;
    for (const [index, stage] of stages.entries()) {
      const row = compactNode(map, stage);
      fireEvent.click(row);
      expect(hero.querySelector(".engine-marks")).toBe(mark);
      expect(card().querySelector("[data-scene]")?.getAttribute("data-scene")).toBe(stage);
      expect(hero.querySelector("[data-scene]")).toBeNull();
      expect(card().querySelectorAll("animateTransform").length).toBeGreaterThan(0);
      expect(map.querySelector(".mx-rows")?.getAttribute("data-selected")).toBe(stage);
      for (const step of map.querySelectorAll<HTMLButtonElement>(".flow-demo-steps button")) {
        fireEvent.click(step);
        expect(step.getAttribute("aria-current")).toBe("step");
        expect(card().closest(".flow-demo-scene")?.getAttribute("aria-label")).toBe(step.querySelector("strong")?.textContent);
      }
      fireEvent.mouseMove(compactNode(map, stages[(index + 1) % stages.length]));
      expect(map.querySelector(".mx-ring")?.getAttribute("aria-label")).toContain(row.getAttribute("aria-label"));
      expect(hero.querySelector(".engine-marks")).toBe(mark);
    }
    fireEvent.click(map.querySelector('.flow-demo-seek [aria-label="重播"]')!);
    expect(hero.querySelector("button")?.getAttribute("aria-label")).toBe("播放推理引擎动画");
    expect(map.querySelector(".flow-demo")?.getAttribute("data-playback")).toBe("playing");
    expect(map.querySelector(".flow-demo-position")?.textContent).toBe("1 / 3");
    fireEvent.click(map.querySelector(".flow-demo-play")!);
    expect(hero.querySelector("button")?.getAttribute("aria-label")).toBe("播放推理引擎动画");
    fireEvent.click(compactNode(map, "resource_reclaim"));
    expect(hero.querySelector("[data-scene]")).toBeNull();
    expect(hero.querySelector(".engine-marks")).toBeTruthy();
    expect(map.querySelector(".mx-inspector")).toBeNull();
  });
  it("synchronizes direct stage links with daily PR, distribution, and the guide", () => {
    const { map } = show({ stage: "speculative" });
    const scene = () => map.querySelector(".mx-inspector .reader-engine [data-scene]")?.getAttribute("data-scene") ?? null;
    expect(scene()).toBe("speculative");
    fireEvent.click(map.querySelector(".mx-row:nth-child(5) .mx-cell")!);
    expect(scene()).toBe("decode");
    fireEvent.click(map.querySelector(".mx-row:nth-child(2) .mx-dist")!);
    expect(scene()).toBe("scheduling");
    fireEvent.click(map.querySelector(".mx-guide")!);
    expect(scene()).toBe("scheduling");
    fireEvent.click(map.querySelector(".mx-volume button")!);
    expect(scene()).toBeNull();
  });
  it("shares eight rows and one time axis, opening on the most recent reports", () => {
    const { map } = show();
    expect(map.querySelector('[role="tab"]')).toBeNull();
    expect(map.querySelectorAll(".mx-row")).toHaveLength(8);
    const stages = Array.from(map.querySelectorAll<HTMLButtonElement>(".mx-row .mx-node"));
    expect(stages.map(node => [node.dataset.stage, node.getAttribute("aria-label")])).toEqual(Object.entries(stageNames));
    expect(stages.map(node => node.textContent)).toEqual(Object.values(stageNames));
    expect(map.querySelectorAll(".mx-dist")).toHaveLength(8);
    expect(map.querySelectorAll(".mx-volume button")).toHaveLength(14);
    expect(map.querySelectorAll(".mx-cell")).toHaveLength(8 * 14);
    expect(map.querySelector(".mx-value strong")?.textContent).toBe("17");
    expect(map.querySelector(".mx-ring .mx-share")?.textContent).toBe("82.4%");
    expect(map.querySelector(".mx-covered,.mx-action-note,.mx-inspector,.flow-demo")).toBeNull();
    expect(compactNode(map, "scheduling").textContent).toBe("请求调度");
    expect(compactNode(map, "decode").textContent).toBe("循环生成");
    expect(map.querySelector(".map-v2-evidence[open]")).toBeNull();
    const dates = () => Array.from(map.querySelectorAll("time[datetime]"), (e) => e.getAttribute("datetime"));
    expect(dates().slice(0, 14)).toEqual(days.slice(0, 14).reverse());
    fireEvent.click(button("更早日期"));
    expect(dates()[0]).toBe(days.at(-1));
    fireEvent.click(button("最新日期"));
    expect(dates()[0]).toBe(days[13]);
  });
  it("reads only the selected guide in place, keeping the chart and page position intact", () => {
    const { map } = show();
    const scroll = vi.fn();
    vi.stubGlobal("scrollTo", scroll);
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      const row = compactNode(map, "scheduling");
      fireEvent.click(row);
      const reader = map.querySelector<HTMLElement>(".mx-inspector")!;
      expect(reader.closest(".mx-reading-area")).toBe(map.querySelector(".research-index")?.parentElement);
      expect(reader.tagName).toBe("ASIDE");
      expect(row.getAttribute("aria-expanded")).toBe("true");
      expect(reader.querySelector(".mx-stage-number")?.textContent).toBe("02");
      expect(reader.closest(".mx-detail-slot")?.nextElementSibling).toBe(map.querySelector(".research-index"));
      expect(map.querySelector(".mx-layout > .mx-main .mx-table")).toBeTruthy();
      expect(map.querySelectorAll(".mx-row")).toHaveLength(8);
      expect(screen.getByRole("region", { name: "环节原理" })).toBeTruthy();
      expect(reader.querySelector(".flow-demo")?.getAttribute("data-stage")).toBe("scheduling");
      fireEvent.click(compactNode(map, "prefill"));
      expect(map.querySelector(".mx-inspector")).toBe(reader);
      expect(query().get("stage")).toBe("prefill");
      fireEvent.click(compactNode(map, "prefill"));
      expect(map.querySelector(".mx-inspector")).toBeNull();
      expect(query().has("stage")).toBe(false);
      expect(document.activeElement).toBe(compactNode(map, "prefill"));
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
  it("opens the busiest explanation from the footer and keeps the steps in sync with playback", () => {
    const { map } = show();
    fireEvent.click(button("流程详解"));
    expect(query().get("stage")).toBe("decode");
    fireEvent.click(button("下一步"));
    expect(map.querySelector('.flow-demo-steps [aria-current="step"]')?.textContent).toContain(
      "用「春」得到「风」",
    );
    fireEvent.change(screen.getByRole("combobox", { name: "选择讲解环节" }), { target: { value: "speculative" } });
    expect(query().get("stage")).toBe("speculative");
    expect(map.querySelector(".mx-guide-content .mx-purpose")?.textContent).toContain("提出多个候选");
    expect(map.querySelectorAll(".guide-step")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: /PR 明细/ }));
    expect(query().get("detail")).toBe("pr");
    expect(screen.getByRole("region", { name: "查看 0 条实际 PR" })).toBeTruthy();
    fireEvent.click(map.querySelector(".mx-guide")!);
    expect(query().get("stage")).toBe("speculative");
    expect(query().has("detail")).toBe(false);
  });
  it("inserts one collapsible card ahead of the live report and topic links, including on narrow screens", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    const { map } = show({ from: days[13], to: days[0] });
    const directory = map.querySelector(".research-index")!;
    const report = directory.querySelector("a.research-day")!;
    const topic = directory.querySelector(".research-topics a")!;
    const row = compactNode(map, "scheduling");
    const slot = document.getElementById(row.getAttribute("aria-controls")!)!;
    const check = (expanded: boolean) => {
      expect(slot.nextElementSibling).toBe(directory);
      expect(slot.hasAttribute("inert")).toBe(!expanded);
      expect(slot.querySelectorAll(".mx-inspector")).toHaveLength(expanded ? 1 : 0);
      expect(row.getAttribute("aria-expanded")).toBe(String(expanded));
      expect(map.querySelector("dialog[open]")).toBeNull();
      expect(directory.querySelector("a.research-day")).toBe(report);
      expect(directory.querySelector(".research-topics a")).toBe(topic);
      expect(report.getAttribute("href")).toBe("/reports/" + days[0]);
      expect(topic.getAttribute("href")).toBe("/topics/speculative-decoding");
      expect(directory.closest("[hidden], [inert], [aria-hidden=true]")).toBeNull();
    };
    check(false);
    fireEvent.click(row);
    check(true);
    fireEvent.click(within(slot).getByRole("button", { name: /PR 明细/ }));
    check(true);
    fireEvent.click(row);
    check(false);
    fireEvent.click(row);
    fireEvent.click(button("收起详情"));
    check(false);
    expect(Object.fromEntries(query())).toEqual({ from: days[13], to: days[0] });
  });
  it("lets Escape dismiss a PR card while searching without affecting an open diagram", () => {
    const { map, toggle } = show();
    const bar = map.querySelector<HTMLButtonElement>(".mx-row .mx-dist")!;
    fireEvent.click(bar);
    const search = screen.getByRole("searchbox", { name: "搜索所选环节 PR" });
    fireEvent.click(toggle);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(map.querySelector(".mx-inspector")).toBeTruthy();
    fireEvent.click(within(map.querySelector<HTMLElement>(".mx-dialog")!).getByRole("button", { name: "关闭" }));
    fireEvent.keyDown(search, { key: "Escape" });
    expect(map.querySelector(".mx-inspector")).toBeNull();
    expect(document.activeElement).toBe(bar);
  });
  it("reopens a day with the same filter when switching between related PRs and a step", () => {
    const { map } = show({ stage: "decode", chartDay: days[1] });
    const reader = within(map.querySelector<HTMLElement>(".mx-inspector")!);
    const search = reader.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "#30" } });
    fireEvent.click(reader.getByRole("button", { name: "流程详解" }));
    expect(query().get("detail")).toBe("guide");
    expect(query().get("chartDay")).toBe(days[1]);
    fireEvent.click(reader.getByRole("button", { name: /PR 明细/ }));
    expect(reader.getByRole("searchbox")).toBe(search);
    expect(search.value).toBe("#30");
    expect(query().get("chartDay")).toBe(days[1]);
  });
  it("opens all, then daily PRs, with no unrelated stage. Escape clears the reader only", () => {
    const { map } = show({ heat: "share", from: days[13] });
    fireEvent.click(map.querySelector(".mx-all")!);
    expect(screen.getByRole("region", { name: "查看 16 条实际 PR" })).toBeTruthy();
    const volume = button(days[1] + " 合计 3 PR");
    fireEvent.click(volume);
    expect(screen.getByRole("region", { name: "查看 3 条实际 PR" })).toBeTruthy();
    expect(map.querySelector(".mx-inspector .flow-demo")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(volume);
    expect(Object.fromEntries(query())).toEqual({ heat: "share", from: days[13] });
  });
  it("preserves one mounted search, pagination and selection through the complete diagram", () => {
    const scope = { detail: "pr", source: upstream, from: days[6], to: days[0], stage: "decode" };
    const { map, toggle } = show(scope);
    const search = screen.getByRole("searchbox", { name: "搜索所选环节 PR" });
    fireEvent.change(search, { target: { value: "保留" } });
    const scroll = map.querySelector<HTMLElement>(".mx-reader-scroll")!;
    scroll.scrollTop = 234;
    fireEvent.click(button("下一页 PR"));
    expect(scroll.scrollTop).toBe(0);
    expect(screen.getByText("共 12 个 · 第 2 / 2 页")).toBeTruthy();
    fireEvent.click(toggle);
    const diagram = within(map).getByRole("region", { name: "完整推理生命周期连线" });
    expect(diagram.querySelectorAll(".complete-flow-card")).toHaveLength(8);
    expect(fullNode(diagram, "decode").getAttribute("aria-pressed")).toBe("true");
    expect(fullNode(diagram, "decode").getAttribute("aria-label")).toContain("12 个 PR");
    fireEvent.click(
      within(map.querySelector<HTMLDialogElement>(".mx-dialog")!).getByRole("button", { name: "关闭" }),
    );
    expect(map.querySelector<HTMLDialogElement>(".mx-dialog")?.open).toBe(false);
    expect(screen.getByRole("searchbox", { name: "搜索所选环节 PR" })).toBe(search);
    expect((search as HTMLInputElement).value).toBe("保留");
    expect(screen.getByText("共 12 个 · 第 2 / 2 页")).toBeTruthy();
    expect(Object.fromEntries(query())).toEqual(scope);
  });
  it("syncs compact nodes, full nodes, demo stage links, workbench, MOD link and URL in both directions", () => {
    const { container, toggle, map } = show({ source: upstream, from: days[6], to: days[0], stage: "decode" });
    fireEvent.click(compactNode(container, "prefill"));
    expect(query().get("stage")).toBe("prefill");
    expect(container.querySelector(".flow-demo")?.getAttribute("data-stage")).toBe("prefill");
    expect(screen.getByText("当日聚焦：输入计算的实际开销。")).toBeTruthy();
    fireEvent.click(toggle);
    const diagram = within(map).getByRole("region", { name: "完整推理生命周期连线" });
    expect(fullNode(diagram, "prefill").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(fullNode(diagram, "scheduling"));
    expect(query().get("stage")).toBe("scheduling");
    expect(fullNode(diagram, "scheduling").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".flow-demo")?.getAttribute("data-stage")).toBe("scheduling");
    const workbench = within(container.querySelector<HTMLElement>(".mx-inspector")!);
    expect(workbench.getByRole("heading", { level: 3 }).textContent).toContain("请求调度");
    expect(workbench.getByText("查看本轮预算")).toBeTruthy();
    expect(workbench.getByText(/A、B、C 等待处理/)).toBeTruthy();
    fireEvent.click(workbench.getByRole("button", { name: "继续看：输入处理" }));
    expect(query().get("stage")).toBe("prefill");
    expect(fullNode(diagram, "prefill").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("link", { name: "查看本环节的组内 MOD 与社区对照" }).getAttribute("href")).toBe(
      "/group-mods?stage=prefill",
    );
    fireEvent.click(workbench.getByRole("button", { name: /PR 明细/ }));
    expect(workbench.getByRole("region", { name: "查看 1 条实际 PR" })).toBeTruthy();
    expect(diagram.closest("dialog")?.open).toBe(false);
    expect(compactNode(container, "prefill").getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(workbench.getByRole("button", { name: "收起详情" }));
    expect(document.activeElement).toBe(toggle);
    expect(Object.fromEntries(query())).toEqual({ source: upstream, from: days[6], to: days[0] });
  });
  it("updates the diagram, rows and evidence on source and period changes", () => {
    const { map, toggle } = show({ stage: "prefill", detail: "pr" });
    fireEvent.click(button("vLLM Ascend"));
    expect(screen.getByText("当前日期与来源范围内没有匹配的 PR。")).toBeTruthy();
    expect(fullNode(map, "decode").getAttribute("aria-label")).toContain("2 个 PR");
    fireEvent.click(button("近 7 期"));
    fireEvent.click(toggle);
    expect(fullNode(map, "prefill").getAttribute("aria-pressed")).toBe("true");
    expect(fullNode(map, "decode").getAttribute("aria-label")).toContain("1 个 PR");
    expect(fullNode(map, "startup").getAttribute("aria-label")).toContain("0 个 PR");
    expect(query().get("from")).toBe(days[6]);
    expect(query().get("to")).toBe(days[0]);
    fireEvent.click(
      within(map.querySelector<HTMLDialogElement>(".mx-dialog")!).getByRole("button", { name: "关闭" }),
    );
    fireEvent.click(button("重置"));
    expect(fullNode(map, "decode").getAttribute("aria-label")).toContain("14 个 PR");
    expect(Object.fromEntries(query())).toEqual({ stage: "prefill", detail: "pr" });
  });
  it("counts conflicts outside the eight stages and returns focus to the conflict button", () => {
    const { map } = show();
    const chip = compactNode(map, "classification_conflict");
    fireEvent.click(chip);
    expect(query().get("stage")).toBe("classification_conflict");
    expect(map.querySelector(".flow-demo")).toBeNull();
    expect(screen.getByRole("region", { name: "查看 1 条实际 PR" })).toBeTruthy();
    fireEvent.click(button("收起详情"));
    expect(document.activeElement).toBe(chip);
  });
  it.each([["", "--color-total"], [upstream, "--color-vllm"], [ascend, "--color-ascend"]])(
    "uses the same distinct source tone for the ring, daily trend and heatmap for %s", (source, tone) => {
      const { map } = show({source});
      expect(map.style.getPropertyValue("--tone")).toBe("var(" + tone + ")");
      expect(map.querySelector(".mx-ring path")?.getAttribute("stroke")).toBe("var(" + tone + ")");
      expect(map.querySelectorAll(".mx-axis time")).toHaveLength(14);
      expect(map.querySelector(".mx-overall .mx-key")).toBeNull();
    }
  );
  it("previews, selects and clears directions from either ring without changing the trend window", () => {
    const { map } = show();
    const prefill = map.querySelector('.mx-ring path[data-stage="prefill"]')!;
    fireEvent.mouseMove(prefill);
    expect(map.querySelector(".mx-ring")?.getAttribute("aria-label")).toContain("输入处理");
    expect(map.querySelector(".mx-ring .mx-share")?.textContent).toBe("5.9%");
    fireEvent.mouseLeave(map.querySelector(".mx-ring")!);
    expect(map.querySelector(".mx-ring .mx-share")?.textContent).toBe("82.4%");
    fireEvent.click(prefill);
    expect(query().get("stage")).toBe("prefill");
    fireEvent.click(button("社区对比"));
    const segments = map.querySelectorAll('.mx-comparison path[data-stage="decode"]');
    expect(segments).toHaveLength(2);
    fireEvent.click(segments[1]);
    expect(query().get("stage")).toBe("decode");
    expect(map.querySelectorAll(".mx-axis time")).toHaveLength(14);
    fireEvent.click(segments[0]);
    expect(query().has("stage")).toBe(false);
    expect(map.querySelectorAll(".mx-axis time")).toHaveLength(14);
  });
  it("links the cumulative summary and horizontal bars, retaining the same search through comparison and share modes", () => {
    const { map } = show();
    expect(map.querySelector(".mx-highlight")).toBeNull();
    fireEvent.click(map.querySelector('.mx-ring-center')!);
    const search = screen.getByRole("searchbox", { name: "搜索所选环节 PR" });
    fireEvent.change(search, { target: { value: "#30" } });
    fireEvent.click(button("社区对比"));
    fireEvent.click(button("占比"));
    expect(map.querySelectorAll(".mx-comparison .mx-ring")).toHaveLength(2);
    expect(map.querySelectorAll(".mx-row .mx-group")).toHaveLength(16);
    expect(map.querySelector(".mx-dist.mx-separate")?.getAttribute("title")).toContain("个百分点");
    expect([...map.querySelectorAll(".mx-ring .mx-share")].map(el => el.textContent)).toEqual(["92.3%", "50.0%"]);
    expect(map.querySelectorAll(".map-v2-pr-list")).toHaveLength(1);
    expect(screen.getByRole("searchbox", { name: "搜索所选环节 PR" })).toBe(search);
    expect((search as HTMLInputElement).value).toBe("#30");
    expect(map.querySelector(".mx-cell.zero")?.textContent).toBe("·");
    fireEvent.click(map.querySelector('.mx-dist[aria-label^="输入处理"]')!);
    expect(query().get("stage")).toBe("prefill");
    expect(screen.getByRole("region", { name: "查看 1 条实际 PR" })).toBeTruthy();
  });
  it("shows the selected daily reading and only navigates on an explicit request", () => {
    const { map } = show();
    const reading = map.querySelector<HTMLElement>(".mx-readout")!;
    expect(reading.querySelector("button")).toBeNull();
    fireEvent.click(compactNode(map, "decode"));
    expect(reading.textContent).toContain("查看详解");
    const reader = map.querySelector<HTMLElement>(".mx-inspector")!;
    reader.scrollIntoView = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(days[1] + " 循环生成") }));
    expect(reading.textContent).toContain("2 PR");
    expect(reading.textContent).toContain("66.7%");
    expect(reading.querySelector("time")?.dateTime).toBe(days[1]);
    expect(reader.scrollIntoView).not.toHaveBeenCalled();
    fireEvent.click(within(reading).getByRole("button", { name: "查看 PR" }));
    expect(reader.scrollIntoView).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(reader);
  });
  it("distinguishes the daily heatmap selection from cumulative counts and clears stale days", () => {
    const { container } = show();
    const chooseCell = (day: string) =>
      fireEvent.click(screen.getByRole("button", { name: new RegExp(day + " 循环生成") }));
    chooseCell(days[1]);
    expect(screen.getByRole("region", { name: "查看 2 条实际 PR" })).toBeTruthy();
    expect(compactNode(container, "decode").getAttribute("aria-expanded")).toBe("true");
    expect(query().get("chartDay")).toBe(days[1]);
    fireEvent.click(screen.getByRole("button", { name: "取消单日筛选" }));
    expect(screen.getByRole("region", { name: "查看 14 条实际 PR" })).toBeTruthy();
    chooseCell(days[13]);
    fireEvent.click(screen.getByRole("button", { name: "近 7 期" }));
    expect(query().has("chartDay")).toBe(false);
    expect(query().get("stage")).toBe("decode");
    expect(query().get("detail")).toBe("pr");
    fireEvent.click(screen.getByRole("button", { name: "vLLM Ascend" }));
    expect(container.querySelector(".mx-value strong")?.textContent).toBe("2");
    expect(screen.getByRole("region", { name: "查看 1 条实际 PR" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "社区对比" }));
    expect(query().has("source")).toBe(false);
    expect(query().get("from")).toBe(days[6]);
    expect(container.querySelectorAll(".mx-comparison .mx-ring")).toHaveLength(2);
  });

  it("keeps the fourteen-day time axis intact through stage and PR selections", () => {
    const { map } = show({ from: days[13], to: days[0] });
    const axis = map.querySelector(".mx-axis .mx-days")!;
    const expected = days.slice(0, 14).reverse();
    function stable() {
      expect(Array.from(axis.querySelectorAll("time"), (el) => el.dateTime)).toEqual(expected);
      expect(map.querySelectorAll(".mx-cell")).toHaveLength(8 * 14);
      expect(map.querySelectorAll(".mx-volume button")).toHaveLength(14);
      expect(map.querySelector(".mx-main .mx-inspector")).toBeNull();
    }
    stable();
    fireEvent.click(compactNode(map, "scheduling"));
    stable();
    fireEvent.click(compactNode(map, "decode"));
    stable();
    fireEvent.click(screen.getByRole("button", { name: /PR 明细/ }));
    stable();
    fireEvent.click(button("收起详情"));
    stable();
  });
  it("holds an older calendar page through stage selection, closing and cell inspection", () => {
    const { map } = show();
    const dates = () => Array.from(map.querySelectorAll<HTMLTimeElement>(".mx-axis time"), (e) => e.dateTime);
    fireEvent.click(button("更早日期"));
    const previous = days.slice(2).reverse();
    expect(dates()).toEqual(previous);
    fireEvent.click(compactNode(map, "prefill"));
    expect(dates()).toEqual(previous);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(days[14] + " 循环生成") }));
    expect(dates()).toEqual(previous);
    fireEvent.click(button("收起详情"));
    expect(dates()).toEqual(previous);
    fireEvent.click(button("最新日期"));
    expect(dates()).toEqual(days.slice(0, 14).reverse());
  });
  it("opens old links on the right day and supports keyboard navigation on both axes", () => {
    const { map } = show({ chartStage: "decode", chartDay: days[14], distribution: "compare" });
    expect(map.querySelectorAll(".mx-comparison .mx-ring")).toHaveLength(2);
    expect(compactNode(map, "decode").getAttribute("aria-expanded")).toBe("true");
    const cell = map.querySelector<HTMLButtonElement>('.mx-cell[aria-pressed="true"]')!;
    expect(cell.getAttribute("aria-label")).toContain(days[14]);
    cell.focus();
    fireEvent.keyDown(cell, { key: "ArrowRight" });
    expect(document.activeElement).toBe(cell.nextElementSibling);
    fireEvent.keyDown(cell, { key: "ArrowUp" });
    expect(document.activeElement?.getAttribute("aria-label")).toContain(days[14] + " P/D");
  });
});
