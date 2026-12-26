// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SiteLayout from "../src/shell/SiteLayout";
import WorkloadAnalysis from "../src/pages/WorkloadAnalysis";
import { analyzeTraffic } from "../src/features/workloads/Tools";

const start = vi.hoisted(() => vi.fn());
vi.mock("../src/features/workloads/studio", () => ({ createWorkspace: start }));
vi.mock("../src/shell/WorkbenchAccount", () => ({ default: () => null }));

function site(route = "/workloads") {
  return render(<MemoryRouter initialEntries={[route]}>
    <SiteLayout wide days={[]}>
      <Routes>
        <Route path="/workloads/*" element={<WorkloadAnalysis />} />
        <Route path="/topics" element={<h1>专题目录</h1>} />
      </Routes>
    </SiteLayout>
  </MemoryRouter>);
}

beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  start.mockReset();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("keeps the main navigation and restores the filtered directory when switching tabs", () => {
  site();
  const nav = within(screen.getByRole("navigation", { name: "主导航" }));
  const workspace = () => nav.getByRole("link", { name: "负载分析" });
  expect(workspace().getAttribute("aria-current")).toBe("page");
  fireEvent.click(screen.getByRole("link", { name: "负载库" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "GSM8K" } });
  fireEvent.click(nav.getByRole("link", { name: "技术专题" }));
  expect(screen.queryByRole("navigation", { name: "负载分析目录" })).toBeNull();
  fireEvent.click(workspace());
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("GSM8K");
  expect(screen.getByRole("link", { name: "负载库" }).getAttribute("aria-current")).toBe("page");
  expect(start).not.toHaveBeenCalled();
});

it("routes the full builder, selective collection, returned records and guide through the site", async () => {
  const attach = vi.fn();
  start.mockResolvedValue({ attach });
  site();
  const nav = within(screen.getByRole("navigation", { name: "负载分析目录" }));
  for (const route of ["recipe", "report", "runs", "guide"]) {
    const link = nav.getAllByRole("link").find(item => item.getAttribute("href") === "/workloads/" + route)!;
    fireEvent.click(link);
    await vi.waitFor(() => expect(attach).toHaveBeenLastCalledWith(
      expect.anything(), route, expect.any(Function), undefined,
    ));
    expect(link.getAttribute("aria-current")).toBe("page");
  }
  expect(start.mock.calls.map(([route]) => route)).toEqual(["recipe", "report", "runs", "guide"]);
  expect(start.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, true, true, false]);
});

it("counts the LongBench sampling entry without claiming a fixed configuration", () => {
  site("/workloads/instances?source=LONGBENCH");
  const main = within(screen.getByRole("main"));
  const destinations = () => main.queryAllByRole("link")
    .filter(link => link.hasAttribute("data-directory-item"))
    .map(link => link.getAttribute("href"));
  const count = () => Number.parseInt(main.getByRole("status").textContent!, 10);
  expect(destinations()).toEqual(["/workloads/profiles/LONGBENCH/lengths"]);
  expect(count()).toBe(1);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no-match" } });
  expect(destinations()).toEqual([]);
  expect(count()).toBe(0);
});

it("keeps the growth heading in the site as the topic loads and switches", async () => {
  const attach = vi.fn();
  start.mockResolvedValue({ attach });
  site("/workloads/growth/topic/agent");
  const main = within(screen.getByRole("main"));
  const title = main.getByRole("heading", { level: 1 });
  expect(main.getByRole("status")).toBeTruthy();
  await vi.waitFor(() => expect(attach).toHaveBeenCalledWith(expect.anything(), "growth/topic/agent", expect.any(Function), undefined));
  expect(main.queryByRole("status")).toBeNull();
  const [back, ...duplicates] = main.getAllByRole("link")
    .filter(link => link.getAttribute("href") === "/workloads/growth");
  expect(duplicates).toHaveLength(0);
  fireEvent.click(back);
  await vi.waitFor(() => expect(attach).toHaveBeenCalledWith(expect.anything(), "growth", expect.any(Function), undefined));
  expect(screen.getByRole("heading", { level: 1 })).toBe(title);
});

it("uses the selected source, validates parameters and preserves input after an engine failure", async () => {
  const attach = vi.fn();
  start.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ attach });
  vi.spyOn(console, "error").mockImplementation(() => {});
  site();
  fireEvent.click(screen.getByRole("link", { name: /长文档问答/ }));
  fireEvent.click(within(document.querySelector(".wk-title")!).getByRole("link"));
  expect((screen.getByRole("combobox", { name: "数据来源" }) as HTMLSelectElement).value).toBe("LONGBENCH");
  const count = screen.getByRole("spinbutton", { name: "请求数" });
  fireEvent.change(count, { target: { value: "0" } });
  const submit = screen.getByRole("button", { name: "生成实验方案" });
  fireEvent.click(submit);
  expect(start).not.toHaveBeenCalled();
  fireEvent.change(count, { target: { value: "17" } });
  fireEvent.click(submit);
  fireEvent.click(within(await screen.findByRole("alert")).getByRole("button"));
  await vi.waitFor(() => expect(attach).toHaveBeenCalledWith(expect.anything(), "recipe", expect.any(Function),
    expect.objectContaining({ pool: "LONGBENCH", count: 17 })));
  fireEvent.click(screen.getByRole("button", { name: "修改参数" }));
  expect((screen.getByRole("spinbutton", { name: "请求数" }) as HTMLInputElement).value).toBe("17");
});

it("uses earliest tied peaks and rejects sensitive or unsafe input fields", () => {
  const result = analyzeTraffic([3000, 20, 25, 3020].map((arrival_ms, i) =>
    JSON.stringify({ arrival_ms, input_tokens: i === 3 ? 150 : 1 })).join("\n"));
  expect(result.requests.start).toBe(0);
  expect(result.tokens.start).toBe(3);
  expect(result.overlap).toBe(true);
  expect(result.shared?.start).toBe(3);
  expect(result.tied).toBe(true);
  const split = analyzeTraffic([10, 10, 50].map((input_tokens, i) =>
    JSON.stringify({ arrival_ms: i * 500, input_tokens })).join("\n"));
  expect(split.shared).toBeUndefined();
  expect(split.tied).toBe(false);
  for (const input of [
    { arrival_ms: 0, input_tokens: 12, prompt: "private" },
    { arrival_ms: -1, input_tokens: 1 }, { arrival_ms: 0, input_tokens: 2 ** 54 },
  ]) expect(() => analyzeTraffic(JSON.stringify(input))).toThrow();
});

it.each([
  ["library/explore", "library/F-AGENT-05@2"],
  ["catalog/mods", "catalog/mods/stateaxis-automatic-prefix-cache"],
])("preserves active filters during %s URL replacement", async (initial, selected) => {
  const detach = vi.fn();
  const attach = vi.fn((host: HTMLElement, _route: string, change: (to: string, replace: boolean) => void) => {
    const input = document.createElement("input");
    input.setAttribute("aria-label", "filter");
    input.oninput = () => change("/workloads/" + selected, true);
    host.replaceChildren(input);
    return detach;
  });
  start.mockResolvedValue({ attach });
  site("/workloads/" + initial);
  const input = await screen.findByLabelText("filter") as HTMLInputElement;
  input.focus();
  fireEvent.input(input, {target: {value: "kv"}});
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("kv");
  expect(attach).toHaveBeenCalledTimes(1);
  expect(detach).not.toHaveBeenCalled();
  const nav = within(screen.getByRole("navigation", { name: "主导航" }));
  fireEvent.click(nav.getByRole("link", { name: "技术专题" }));
  expect(detach).toHaveBeenCalledTimes(1);
});

it("finds project datasets by their display names and stable source IDs", () => {
  site("/workloads/library");
  const search = screen.getByRole("searchbox");
  for (const [label, id] of [
    ["MMLU-Pro", "MMLU_PRO"], ["HLE-Verified", "HLE_VERIFIED"], ["FrontierScience", "FRONTIERSCIENCE"],
    ["SWE-bench Pro", "SWE_BENCH_PRO"], ["Terminal-Bench 2.1", "TERMINAL_BENCH_2_1"],
  ]) {
    for (const value of [label, id]) {
      fireEvent.change(search, { target: { value } });
      const rows = document.querySelectorAll("[data-directory-item]");
      expect(rows).toHaveLength(1);
      expect(rows[0].getAttribute("href")).toBe("/workloads/profiles/" + id);
      expect(rows[0].textContent).toContain(label);
    }
  }
});

it("separates file-backed MOD matches from the remaining use-only hits", () => {
  site("/workloads/instances");
  const query = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
  query("PyramidKV");
  const status = () => within(screen.getByRole("main")).getByRole("status").textContent;
  expect(status()).toContain("299 份配置");
  fireEvent.click(screen.getByRole("button", {name:/仅用途相关/}));
  expect(status()).toContain("7 份配置");
  query("pyramidkv-ascend-migration");
  expect(status()).toContain("299 份配置");
  query("SWE-bench Pro");
  expect(status()).toBe("1 份配置");
  query("HLE-Verified");
  expect(screen.getByRole("link", {name:/查看 HLE-Verified/}).getAttribute("href")).toBe("/workloads/profiles/HLE_VERIFIED");
});
