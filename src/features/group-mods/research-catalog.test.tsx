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
    fireEvent.change(container.querySelector(".gm-search input")!, { target: { value: "BidKV" } });
    expect(container.querySelectorAll(".gm-directory summary")).toHaveLength(1);
    expect(container.querySelector(".gm-directory summary")?.textContent).toContain("BidKV");
    expect(container.querySelector(".gm-pages")).toBeNull();
    fireEvent.click(container.querySelector(".gm-filters button")!);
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
