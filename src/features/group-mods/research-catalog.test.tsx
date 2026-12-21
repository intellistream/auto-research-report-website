// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

let Atlas: typeof import("./ResearchAtlas").default;
beforeAll(async () => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  try {
    Atlas = (await import("./ResearchAtlas")).default;
  } finally {
    vi.unstubAllEnvs();
  }
}, 20000);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function directory(query = "") {
  return render(<MemoryRouter initialEntries={["/group-mods" + query]}><Atlas /></MemoryRouter>).container;
}

describe("workbench MOD catalog", () => {
  it.each(["", "?view=research-community"])("keeps the MOD ring in sync with its direction rows for %s", query => {
    const container = directory(query);
    const center = () => container.querySelector(".gm-stage-ring-label")?.textContent;
    const segments = container.querySelectorAll(".gm-stage-ring path");
    expect(segments).toHaveLength(10);
    expect(center()).toContain("84");
    fireEvent.click(segments[2]);
    const row = container.querySelector('.direction-line[aria-pressed="true"]')!;
    expect(center()).toContain(row.querySelector(".direction-label")?.textContent);
    expect(center()).toContain("4.8%");
    expect(container.querySelector(".gm-result")?.textContent).toContain("共 4 项");
    fireEvent.click(row);
    expect(container.querySelector(".direction-go")).toBeNull();
    expect(center()).toBe("84项组件");
  });
  it("filters and clears from one distribution table without changing its denominator", () => {
    const container = directory();
    const rows = [...container.querySelectorAll<HTMLButtonElement>(".direction-line")];
    expect(rows).toHaveLength(10);
    expect(rows.reduce((sum, row) => sum + parseInt(row.querySelector("strong")!.textContent!), 0)).toBe(84);
    const value = rows[0].querySelector("strong")!.textContent;
    fireEvent.click(rows[0]);
    expect(rows[0].getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".direction-go")?.textContent).toContain(value);
    expect(container.querySelector(".direction-table footer")?.textContent).toContain("共 84 项");
    fireEvent.click(rows[0]);
    expect(container.querySelector(".direction-go")).toBeNull();
    expect(container.querySelector(".gm-result")?.textContent).toContain("共 84 项");
  });
  it("preserves a home stage across paging, details and directory return", async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const GroupMods = (await import("../../pages/GroupMods")).default;
    const { container } = render(<MemoryRouter initialEntries={["/group-mods?stage=decode"]}><GroupMods /></MemoryRouter>);
    expect(container.querySelector(".gm-stage-scope")?.textContent).toContain("循环生成 · 已关联 17 项");
    expect(container.querySelector('[aria-label="下一页"]')?.getAttribute("href")).toContain("stage=decode");
    fireEvent.click(container.querySelector('[aria-label="下一页"]')!);
    expect(container.querySelectorAll(".gm-directory summary")).toHaveLength(7);
    fireEvent.click(container.querySelector(".gm-directory summary")!);
    fireEvent.click(container.querySelector(".gm-directory details[open] .gm-card-bottom a")!);
    expect(container.querySelector(".gm-back")?.getAttribute("href")).toContain("stage=decode");
    fireEvent.click(container.querySelector(".gm-back")!);
    expect(container.querySelectorAll(".gm-directory summary")).toHaveLength(7);
    fireEvent.change(container.querySelector(".gm-stage-scope select")!, { target: { value: "speculative" } });
    expect(container.querySelectorAll(".gm-directory summary")).toHaveLength(1);
    expect(container.querySelector(".gm-directory summary")?.id).toBe("entry-diffspec");
    fireEvent.change(container.querySelector(".gm-stage-scope select")!, { target: { value: "pd_transfer" } });
    expect(container.textContent).toContain("本环节暂无已标注的关联");
    expect(container.querySelector(".gm-directory")).toBeNull();
    fireEvent.click(container.querySelector(".gm-stage-scope button")!);
    expect(container.querySelector(".gm-result")?.textContent).toContain("共 84 项");
  });
  it("keeps each MOD reachable exactly once, with short last page", () => {
    const container = directory();
    const ids = new Set<string>();
    for (let page = 1; page <= 9; page++) {
      const entries = container.querySelectorAll(".gm-directory summary");
      expect(entries.length).toBe(page === 9 ? 4 : 10);
      entries.forEach(entry => ids.add(entry.id));
      if (page !== 9) fireEvent.click(container.querySelector('[aria-label="下一页"]')!);
    }
    expect(ids.size).toBe(84);
    expect(container.querySelector('[aria-label="下一页"]')).toBeNull();
  });
  it("returns to the expanded MOD, then searches the entire catalog", () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const container = directory("?page=9");
    const first = container.querySelector(".gm-directory summary")!;
    fireEvent.click(first);
    fireEvent.click(container.querySelector(".gm-directory details[open] .gm-card-bottom a")!);
    fireEvent.click(container.querySelector(".gm-back")!);
    expect(container.querySelector(".gm-directory details[open] summary")?.id).toBe(first.id);
    fireEvent.change(container.querySelector(".gm-filters input[type=search]")!, { target: { value: "BidKV" } });
    expect(container.querySelectorAll(".gm-directory summary")).toHaveLength(1);
    expect(container.querySelector(".gm-directory summary")?.textContent).toContain("BidKV");
    expect(container.querySelector(".gm-pages")).toBeNull();
    fireEvent.click(container.querySelector(".gm-filters .active-filters button:last-child")!);
    expect(container.querySelector('.gm-pages [aria-current="page"]')?.textContent).toBe("1");
  });
  it("preserves comparison filters in page links and clamps invalid pages", () => {
    const container = directory("?view=research-community&team=ours&page=999");
    expect(container.querySelector(".gm-directory summary")).toBeTruthy();
    const previous = container.querySelector('[aria-label="上一页"]')?.getAttribute("href");
    expect(previous).toContain("view=research-community");
    expect(previous).toContain("team=ours");
    expect(container.querySelector('[aria-label="下一页"]')).toBeNull();
  });
});
