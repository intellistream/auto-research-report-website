// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OverviewPage from "./OverviewPage";
import type { IndexedPR } from "../pages/InferenceMap";
import type { FlowIndex } from "../pages/chapter-intros";
import type { Catalog } from "../pages/report-preview-data";

const upstream = "github:vllm-project/vllm", ascend = upstream + "-ascend", version = "a".repeat(64);
// Sparse published dates exercise report-count presets without generating years of unrelated trend columns.
const days = ["2026-11-30", "2026-11-28", "2026-11-23", "2026-11-20", "2026-11-18", "2026-11-13", "2026-11-06",
  "2026-10-29", "2026-10-25", "2026-10-23", "2026-10-20", "2026-10-16", "2026-10-13", "2026-10-08", "2026-10-05", "2026-10-02"];
const catalog = { days: Object.fromEntries(days.map(day => [day, { current: version,
  versions: [{ sha256: version, counts: { upstream: 1, ascend: 1, papers: 0 } }] }])) } as unknown as Catalog;
const pr = (number: number, stage: string, repo = upstream, day = days[0]): IndexedPR => ({
  workId: `${repo}#${number}`, number: `V${number}`, stage, day, version, title: `保留的真实 PR ${number}`,
});
const decode = Array.from({ length: 12 }, (_, i) => pr(i + 1, "decode"));
const prefill = pr(20, "prefill", upstream, days[1]);
const entries = [...decode, { ...decode[0], day: days[1] }, prefill, pr(30, "decode", ascend, days[1]),
  pr(31, "decode", ascend, days[13]), pr(32, "startup", ascend, days[14]), pr(33, "classification_conflict", ascend, days[2])];
const flow = { schemaVersion: 1, entries, chapters: [{ day: prefill.day, version, stage: "prefill", title: "Prefill 输入处理",
  intro: "本章关注输入计算的实际开销。", sources: [upstream], workIds: [prefill.workId] }] } as unknown as FlowIndex;
function Location() { return <output data-testid="query">{useLocation().search}</output>; }
const query = () => new URLSearchParams(screen.getByTestId("query").textContent ?? "");
const show = (params: Record<string, string> = {}) => {
  const view = render(<MemoryRouter initialEntries={["/?" + new URLSearchParams(params)]}>
    <OverviewPage catalog={catalog} days={days} result={{ data: flow }} /><Location />
  </MemoryRouter>);
  // Scope accessibility queries to the controls they verify, outside the demo's large tree.
  const title = within(view.container.querySelector<HTMLElement>(".map-v2-title-row")!);
  const heading = title.getByRole("heading", { name: "沿着推理流程，查看社区改动" });
  const toggle = title.getByRole("button", { name: "显示完整连线" });
  const map = heading.closest<HTMLElement>(".panorama")!;
  return { ...view, heading, toggle, map };
};
const fullNode = (diagram: HTMLElement, stage: string) => diagram.querySelector<HTMLButtonElement>(`.complete-flow-card[data-stage="${stage}"]`)!;
const compactNode = (container: HTMLElement, stage: string) => container.querySelector<HTMLButtonElement>(`.map-v2-node[data-stage="${stage}"]`)!;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("embedded complete lifecycle flow", () => {
  it("puts one discoverable toggle by the heading and preserves the mounted demo, PR search and pagination", () => {
    const scope = { source: upstream, from: days[6], to: days[0], stage: "decode" };
    const { container, heading, toggle, map } = show(scope);
    expect(heading.parentElement).toBe(toggle.parentElement);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText("展开完整推理生命周期连线全图")).toBeNull();
    expect(container.querySelector(".overview-flow-reference")).toBeNull();
    const workbench = container.querySelector(".map-v2-workbench");
    const demo = container.querySelector(".flow-demo");
    const workbenchQueries = within(workbench as HTMLElement);
    const search = workbenchQueries.getByRole("searchbox", { name: "搜索所选环节 PR" });
    fireEvent.change(search, { target: { value: "保留" } });
    fireEvent.click(workbenchQueries.getByRole("button", { name: "下一页 PR" }));
    expect(workbenchQueries.getByText("共 12 个 · 第 2 / 2 页")).toBeTruthy();
    fireEvent.click(toggle);
    const diagram = within(map).getByRole("region", { name: "完整推理生命周期连线" });
    expect(diagram.closest(".inference-map-v2")).toBeTruthy();
    expect(diagram.querySelector("h2")).toBeNull();
    expect(container.querySelectorAll(".map-v2-node")).toHaveLength(0);
    expect(diagram.querySelectorAll(".complete-flow-card")).toHaveLength(8);
    expect(fullNode(diagram, "decode").getAttribute("aria-pressed")).toBe("true");
    expect(fullNode(diagram, "decode").getAttribute("aria-label")).toContain("12 个 PR");
    expect(container.querySelector(".map-v2-workbench")).toBe(workbench);
    expect(container.querySelector(".flow-demo")).toBe(demo);
    expect(workbenchQueries.getByRole("searchbox", { name: "搜索所选环节 PR" })).toBe(search);
    expect((search as HTMLInputElement).value).toBe("保留");
    expect(workbenchQueries.getByText("共 12 个 · 第 2 / 2 页")).toBeTruthy();
    expect(Object.fromEntries(query())).toEqual(scope);
    fireEvent.click(toggle);
    expect(within(map).queryByRole("region", { name: "完整推理生命周期连线" })).toBeNull();
    expect(compactNode(container, "decode").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".map-v2-workbench")).toBe(workbench);
    expect(workbenchQueries.getByRole("searchbox")).toBe(search);
    expect(workbenchQueries.getByText("共 12 个 · 第 2 / 2 页")).toBeTruthy();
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
    const workbench = within(container.querySelector<HTMLElement>(".map-v2-workbench")!);
    expect(workbench.getByRole("heading", { level: 3 }).textContent).toContain("请求调度");
    fireEvent.click(screen.getByText(/流程示意 · 演示/));
    fireEvent.click(workbench.getByRole("button", { name: "原理说明" }));
    fireEvent.click(workbench.getByRole("button", { name: "继续看：输入处理" }));
    expect(query().get("stage")).toBe("prefill");
    expect(fullNode(diagram, "prefill").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("link", { name: "查看本环节的组内 MOD 与社区对照" }).getAttribute("href")).toBe("/group-mods?stage=prefill");
    expect(workbench.getByText("查看 1 条实际 PR")).toBeTruthy();
    fireEvent.click(workbench.getByRole("button", { name: "返回所选环节" }));
    expect(document.activeElement).toBe(fullNode(diagram, "prefill"));
    fireEvent.click(toggle);
    expect(compactNode(container, "prefill").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(workbench.getByRole("button", { name: "返回所选环节" }));
    expect(document.activeElement).toBe(compactNode(container, "prefill"));
    expect(Object.fromEntries(query())).toEqual({ source: upstream, from: days[6], to: days[0], stage: "prefill" });
  });

  it("updates full-diagram totals and selected-direction evidence on source/date changes without closing the diagram", () => {
    const { container, toggle, map } = show({ stage: "prefill" });
    const filterControls = within(container.querySelector<HTMLElement>(".overview-filters")!);
    const filters = filterControls;
    fireEvent.click(toggle);
    const diagram = within(map).getByRole("region", { name: "完整推理生命周期连线" });
    expect(fullNode(diagram, "decode").getAttribute("aria-label")).toContain("14 个 PR");
    expect(within(diagram).getByText("16")).toBeTruthy();
    const sourceButton = filters.getByRole("button", { name: "vLLM Ascend" });
    fireEvent.click(sourceButton);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(fullNode(diagram, "prefill").getAttribute("aria-pressed")).toBe("true");
    expect(fullNode(diagram, "prefill").getAttribute("aria-label")).toContain("0 个 PR");
    expect(fullNode(diagram, "decode").getAttribute("aria-label")).toContain("2 个 PR");
    expect(within(diagram).getByText("3")).toBeTruthy();
    expect(screen.getByText("当前日期与来源范围内没有匹配的 PR。")).toBeTruthy();
    const presetButton = filters.getByRole("button", { name: "近 7 期" });
    fireEvent.click(presetButton);
    expect(fullNode(diagram, "decode").getAttribute("aria-label")).toContain("1 个 PR");
    expect(fullNode(diagram, "startup").getAttribute("aria-label")).toContain("0 个 PR");
    expect(query().get("from")).toBe(days[6]);
    expect(query().get("to")).toBe(days[0]);
    expect(query().get("stage")).toBe("prefill");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const resetButton = filters.getByRole("button", { name: "重置" });
    fireEvent.click(resetButton);
    expect(fullNode(diagram, "decode").getAttribute("aria-label")).toContain("14 个 PR");
    expect(query().toString()).toBe("stage=prefill");
    expect(fullNode(diagram, "prefill").getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the classification-conflict chip usable alongside the full diagram and after collapsing", () => {
    const { container, toggle, map } = show({ stage: "classification_conflict" });
    fireEvent.click(toggle);
    const diagram = within(map).getByRole("region", { name: "完整推理生命周期连线" });
    const chip = compactNode(container, "classification_conflict");
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(diagram.querySelector('[aria-pressed="true"]')).toBeNull();
    fireEvent.click(fullNode(diagram, "decode"));
    fireEvent.click(chip);
    expect(query().get("stage")).toBe("classification_conflict");
    expect(container.querySelector(".flow-demo")).toBeNull();
    fireEvent.click(within(map).getByRole("button", { name: "返回所选环节" }));
    expect(document.activeElement).toBe(chip);
    fireEvent.click(toggle);
    expect(compactNode(container, "classification_conflict").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("combined inference panorama", () => {
  const tab = (name: string) => screen.getByRole("tab", { name });
  it("keeps a single list, its search and stage when switching visualisations", () => {
    const { container, toggle } = show();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(container.querySelector(".map-v2-evidence[open]")).toBeNull();
    fireEvent.click(compactNode(container, "decode"));
    const search = screen.getByRole("searchbox", { name: "搜索所选环节 PR" });
    fireEvent.change(search, { target: { value: "#30" } });
    fireEvent.click(toggle);
    fireEvent.click(tab("社区 PR 趋势"));
    expect(container.querySelector(".trend-selected")?.textContent).toContain("循环生成");
    fireEvent.click(tab("累计方向占比"));
    expect(screen.getByRole("button", { name: "Decode 常规生成" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "社区对比" }));
    expect(container.querySelectorAll(".distribution-ring")).toHaveLength(2);
    expect(container.querySelectorAll(".map-v2-pr-list")).toHaveLength(1);
    expect(screen.getByRole("searchbox")).toBe(search);
    expect((search as HTMLInputElement).value).toBe("#30");
    fireEvent.click(screen.getByRole("button", { name: "Prefill 输入上下文处理" }));
    expect(query().get("stage")).toBe("prefill");
    expect(screen.getByText("查看 1 条实际 PR")).toBeTruthy();
    fireEvent.click(tab("推理流程"));
    expect(fullNode(container, "prefill").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".distribution-ring")).toBeNull();
  });
  it("distinguishes the daily heatmap selection from cumulative counts and clears stale days", () => {
    const { container } = show();
    fireEvent.click(tab("社区 PR 趋势"));
    const chooseCell = (day: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(day + " 循环生成") }));
    chooseCell(days[1]);
    expect(screen.getByText("查看 2 条实际 PR")).toBeTruthy();
    fireEvent.click(tab("推理流程"));
    expect(compactNode(container, "decode").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("查看 2 条实际 PR")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消单日筛选" }));
    expect(screen.getByText("查看 14 条实际 PR")).toBeTruthy();
    fireEvent.click(tab("社区 PR 趋势"));
    chooseCell(days[13]);
    fireEvent.click(screen.getByRole("button", { name: "近 7 期" }));
    expect(query().has("chartDay")).toBe(false);
    expect(query().get("stage")).toBe("decode");
    fireEvent.click(screen.getByRole("button", { name: "vLLM Ascend" }));
    fireEvent.click(tab("累计方向占比"));
    expect(screen.getByText("1 / 2 个 PR")).toBeTruthy();
    expect(screen.getByText("查看 1 条实际 PR")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "社区对比" }));
    expect(query().has("source")).toBe(false);
    expect(query().get("from")).toBe(days[6]);
    expect(container.querySelectorAll(".distribution-ring")).toHaveLength(2);
  });
  it("opens old compare links and supports roving keyboard tabs", () => {
    render(<MemoryRouter initialEntries={["/?distribution=compare"]}>
      <OverviewPage catalog={catalog} days={days} result={{ data: flow }} />
    </MemoryRouter>);
    expect(tab("累计方向占比").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tab("累计方向占比"), { key: "ArrowRight" });
    expect(tab("推理流程").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("推理流程"));
  });
});
