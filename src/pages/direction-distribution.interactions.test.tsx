// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import DirectionDistribution from "./DirectionDistribution";
import { directionDefinitions } from "../optimization";
import type { IndexedPR } from "./InferenceMap";

const upstream = "github:vllm-project/vllm", ascend = upstream + "-ascend";
const pr = (repo: string, number: number, stage: string): IndexedPR => ({
  workId: `${repo}#${number}`, number: `V${number}`, stage, day: "2026-11-30", version: "a".repeat(64), title: `方向测试 PR ${number}`,
});
const entries = [pr(upstream, 1, "decode"), pr(upstream, 2, "decode"), pr(upstream, 3, "prefill"), pr(ascend, 4, "decode"), pr(ascend, 5, "prefill")];
const label = (key: string) => directionDefinitions.find(direction => direction.key === key)!.label;
const tree = (items = entries, path = "/") => <MemoryRouter initialEntries={[path]}><DirectionDistribution entries={items} /></MemoryRouter>;
const show = (items = entries, path = "/") => render(tree(items, path));
const legend = (key: string) => screen.getByRole("button", { name: label(key) });
const slice = (container: HTMLElement, key: string) => container.querySelector<SVGElement>(`.distribution-slice[data-direction="${key}"]`)!;
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("dynamic site ring previews", () => {
  it("keeps a tap preview after legend blur until the next outside press", () => {
    vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
    const { container } = show();
    const ring = container.querySelector<HTMLElement>(".distribution-ring")!;
    ring.getBoundingClientRect = () => new DOMRect(0, 0, 160, 160);
    fireEvent.focus(legend("decode"));
    fireEvent.pointerUp(ring, { pointerType: "touch" });
    fireEvent.blur(legend("decode"));
    fireEvent.click(ring, { clientX: 138, clientY: 80 });
    expect(slice(container, "prefill").getAttribute("data-raised")).toBe("true");
    fireEvent.pointerDown(document.body);
    expect(container.querySelector("[data-raised]")).toBeNull();
  });

  it("compares both communities without replacing the selected evidence", () => {
    vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
    vi.stubGlobal("PointerEvent", MouseEvent);
    const { container } = show(entries, "/?distribution=compare");
    fireEvent.click(legend("decode"));
    const rings = container.querySelectorAll<HTMLElement>(".distribution-ring");
    rings[0].getBoundingClientRect = () => new DOMRect(0, 0, 160, 160);
    fireEvent.pointerMove(rings[0], { clientX: 138, clientY: 80 });
    expect([...rings].map(r => r.querySelector("strong")?.textContent)).toEqual(["33.3%", "50.0%"]);
    expect(container.querySelectorAll('[data-raised="true"]')).toHaveLength(2);
    expect(legend("prefill").closest("tr")?.getAttribute("data-preview")).toBe("true");
    expect(legend("decode").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByRole("link")).toHaveLength(3);
    fireEvent.pointerMove(rings[0], { clientX: 80, clientY: 80 });
    expect(rings[0].querySelector("strong")?.textContent).toBe("66.7%");
    fireEvent.pointerEnter(legend("prefill").closest("tr")!);
    expect(slice(container, "prefill").getAttribute("data-raised")).toBe("true");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(container.querySelector("[data-raised]")).toBeNull();
  });
});

describe("display-only cumulative PR direction donuts", () => {
  it.each(["/", "/?distribution=compare"])("ignores pointer and keyboard events on every ring at %s", (path) => {
    const { container } = show(entries, path);
    const rings = container.querySelectorAll<HTMLElement>(".distribution-community");
    expect(rings).toHaveLength(path === "/" ? 1 : 2);
    const centers = () => [...rings].map(ring => ring.querySelector(".distribution-ring-label")?.textContent);
    const assertDisplayOnly = () => {
      for (const svg of container.querySelectorAll(".distribution-ring svg")) {
        expect(svg.getAttribute("role")).toBe("img");
        expect(svg.getAttribute("focusable")).toBe("false");
        expect(svg.hasAttribute("tabindex")).toBe(false);
        expect(svg.querySelector('[role="button"], [tabindex], [aria-pressed], [aria-controls], [aria-label]')).toBeNull();
      }
    };
    assertDisplayOnly();
    expect(container.querySelector(".distribution-heading p")?.textContent).toContain("点击右侧图例，查看该方向的 PR。");
    expect(container.textContent).not.toMatch(/点击扇区|点击环图|点选扇区/);
    const ignoreRingEvents = () => {
      const before = centers();
      const pressed = legend("decode").getAttribute("aria-pressed");
      const evidence = container.querySelector(".distribution-evidence")?.textContent;
      for (const svg of container.querySelectorAll(".distribution-ring svg")) {
        for (const target of [svg, ...svg.querySelectorAll("circle, path")]) {
          fireEvent.click(target);
          fireEvent.keyDown(target, { key: "Enter" });
          fireEvent.keyDown(target, { key: " " });
          (target as SVGElement).focus();
          expect(document.activeElement).not.toBe(target);
          expect(centers()).toEqual(before);
          expect(legend("decode").getAttribute("aria-pressed")).toBe(pressed);
          expect(container.querySelector(".distribution-evidence")?.textContent).toBe(evidence);
        }
      }
    };
    ignoreRingEvents();
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(legend("decode"));
    ignoreRingEvents();
    assertDisplayOnly();
    expect(screen.getAllByRole("link")).toHaveLength(3);
  });

  it("selects and clears a direction through its legend with matching PR evidence", () => {
    const { container } = show();
    const target = legend("decode");
    fireEvent.click(target);
    expect(legend("decode").getAttribute("aria-pressed")).toBe("true");
    expect(slice(container, "decode").getAttribute("stroke-width")).toBe("23");
    expect(slice(container, "prefill").getAttribute("opacity")).toBe("0.25");
    expect(legend("decode").closest("tr")?.classList.contains("is-selected")).toBe(true);
    expect(container.querySelector(".distribution-ring-label strong")?.textContent).toBe("60.0%");
    expect(container.querySelector(".distribution-ring-label span")?.textContent).toBe("3 / 5 个 PR");
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe(`${label("decode")} · 3 个 PR`);
    expect(screen.getByRole("searchbox", { name: "搜索所选方向 PR" })).toBeTruthy();
    expect(screen.queryByRole("searchbox", { name: "搜索所选环节 PR" })).toBeNull();
    expect(screen.getAllByRole("link").map(link => link.textContent)).toEqual(expect.arrayContaining([
      expect.stringContaining("方向测试 PR 1"), expect.stringContaining("方向测试 PR 2"), expect.stringContaining("方向测试 PR 4"),
    ]));
    expect(screen.queryByText("方向测试 PR 3")).toBeNull();
    fireEvent.click(target);
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(container.querySelector(".distribution-ring-label strong")?.textContent).toBe("5");
    expect(container.querySelector(".distribution-ring-label span")?.textContent).toBe("累计 PR");
    expect(legend("decode").getAttribute("aria-pressed")).toBe("false");
    expect(slice(container, "prefill").getAttribute("opacity")).toBe("1");
    expect(slice(container, "decode").getAttribute("stroke-width")).toBe("19");
  });

  it("shares selection across community rings while retaining independent denominators", () => {
    const { container } = show(entries, "/?distribution=compare");
    const rings = container.querySelectorAll<HTMLElement>(".distribution-community");
    expect(rings).toHaveLength(2);
    fireEvent.click(legend("decode"));
    expect(rings[0].querySelector(".distribution-ring-label")?.textContent).toBe("66.7%2 / 3 个 PR");
    expect(rings[1].querySelector(".distribution-ring-label")?.textContent).toBe("50.0%1 / 2 个 PR");
    for (const ring of rings) {
      expect(slice(ring, "decode").getAttribute("stroke-width")).toBe("23");
      expect(slice(ring, "decode").getAttribute("opacity")).toBe("1");
      expect(slice(ring, "prefill").getAttribute("opacity")).toBe("0.25");
    }
    expect(screen.getAllByRole("link")).toHaveLength(3);
    fireEvent.click(legend("decode"));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect([...rings].map(ring => ring.querySelector(".distribution-ring-label")?.textContent)).toEqual(["3累计 PR", "2累计 PR"]);
    for (const ring of rings) {
      expect(slice(ring, "decode").getAttribute("stroke-width")).toBe("19");
      expect(slice(ring, "prefill").getAttribute("opacity")).toBe("1");
    }
  });

  it("keeps the legend keyboard-focusable and shows a direction-specific empty state after filtering to zero", () => {
    const view = show();
    legend("decode").focus();
    expect(document.activeElement).toBe(legend("decode"));
    expect(legend("decode").tagName).toBe("BUTTON");
    fireEvent.click(legend("decode"));
    view.rerender(tree(entries.filter(entry => entry.stage === "prefill")));
    expect(legend("decode").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("0 / 2 个 PR")).toBeTruthy();
    expect(screen.getByText("0.0%", { selector: ".distribution-ring-label strong" })).toBeTruthy();
    expect(screen.getByText("当前日期与来源范围内，这个方向没有收录 PR。")).toBeTruthy();
    view.rerender(tree([]));
    expect(screen.getByText("0 / 0 个 PR")).toBeTruthy();
    expect(within(legend("decode").closest("tr")!).getByText("—")).toBeTruthy();
    fireEvent.click(legend("decode"));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByText("所选范围没有可统计的方向数据。")).toBeTruthy();
  });

  it("renders a complete display-only circle for a single direction, controlled by its legend", () => {
    const { container } = show([entries[0]]);
    const onlySlice = slice(container, "decode");
    expect((onlySlice.getAttribute("d")!.match(/A /g) ?? []).length).toBe(2);
    fireEvent.keyDown(onlySlice, { key: "Enter" });
    fireEvent.keyDown(onlySlice, { key: " " });
    fireEvent.click(onlySlice);
    expect(container.querySelector(".distribution-ring-label")?.textContent).toBe("1累计 PR");
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(legend("decode"));
    expect(screen.getByText("100.0%", { selector: ".distribution-ring-label strong" })).toBeTruthy();
    expect(screen.getByText("1 / 1 个 PR")).toBeTruthy();
  });

  it("keeps selection and both centers in sync when switching between overall and community modes", () => {
    const { container } = show();
    fireEvent.click(legend("prefill"));
    fireEvent.click(screen.getByRole("button", { name: "社区对比" }));
    expect([...container.querySelectorAll(".distribution-ring-label")].map(center => center.textContent)).toEqual(["33.3%1 / 3 个 PR", "50.0%1 / 2 个 PR"]);
    expect(screen.getAllByRole("link")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "整体" }));
    expect(container.querySelector(".distribution-ring-label")?.textContent).toBe("40.0%2 / 5 个 PR");
    fireEvent.click(legend("prefill"));
    expect(container.querySelector(".distribution-ring-label")?.textContent).toBe("5累计 PR");
    expect(screen.queryByRole("searchbox")).toBeNull();
  });
});
