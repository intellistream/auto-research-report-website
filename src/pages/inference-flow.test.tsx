// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import InferenceFlow, { type FlowEntry } from "./InferenceFlow";
const { readFileSync } = await vi.importActual<{
  readFileSync: (path: string, encoding: "utf8") => string;
}>("node:fs");
const styles = readFileSync("src/pages/inference-flow.css", "utf8");

const entries: FlowEntry[] = [
  { stage: "decode", id: "1", label: "vLLM #1", title: "First optimization", to: "/reports/latest?section=entry-1" },
  { stage: "decode", id: "2", label: "vLLM #2", title: "Second optimization", to: "/reports/latest?section=entry-2" },
];
let resize: ResizeObserverCallback;
let vertical = false;
let offset = 0;
const disconnect = vi.fn();
const positions: Record<string, [number, number, number, number]> = {
  startup: [28, 16, 220, 112], pd_transfer: [256, 16, 220, 112], speculative: [484, 16, 220, 112],
  scheduling: [28, 160, 165, 196], prefill: [201, 160, 165, 196], decode: [374, 160, 165, 196],
  output_return: [547, 160, 165, 196], resource_reclaim: [201, 388, 338, 104],
};

beforeEach(() => {
  vertical = false;
  offset = 0;
  disconnect.mockClear();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
    observe() {}
    disconnect = disconnect;
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(callback, 0));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const stage = this.closest<HTMLElement>("[data-stage]")?.dataset.stage;
    const [x, y, width, height] = stage ? positions[stage] : [0, 0, 742, 510];
    return DOMRect.fromRect({ x: x + offset, y, width, height });
  });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation(element => {
    const style = computed(element);
    if (element.classList.contains("flow-board")) style.setProperty("--flow-vertical", vertical ? "1" : "0");
    return style;
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("responsive daily inference flow", () => {
  it("keeps all eight stages in an intrinsically sized grid without a fixed scrolling canvas", () => {
    const { container } = render(<MemoryRouter><InferenceFlow entries={entries} /></MemoryRouter>);
    expect(container.querySelectorAll(".flow-stage")).toHaveLength(8);
    expect(screen.getByRole("group", { name: "完整推理流程图" })).toBeTruthy();
    expect(styles).not.toMatch(/min-width:\s*920px|height:\s*460px|overflow-x:\s*auto/);
    expect(styles).toContain("grid-template-columns: repeat(12, minmax(0, 1fr))");
    expect(styles).toContain("@container (max-width: 700px)");
    expect(styles).toContain("--flow-vertical: 1");
    expect(container.querySelector(".flow-scroll")?.hasAttribute("tabindex")).toBe(false);
  });

  it("attaches arrows to measured cards and switches to downward arrows after a narrow resize", () => {
    const { container, unmount } = render(<MemoryRouter><InferenceFlow entries={entries} /></MemoryRouter>);
    expect(container.querySelector(".flow-main-path")?.getAttribute("d")).toBe("M193 258H197");
    // A viewport offset must not shift local arrow coordinates.
    offset = 50;
    act(() => resize([], {} as ResizeObserver));
    expect(container.querySelector(".flow-main-path")?.getAttribute("d")).toBe("M193 258H197");
    vertical = true;
    act(() => resize([], {} as ResizeObserver));
    expect(container.querySelector(".flow-main-path")?.getAttribute("d")).toBe("M138 130V156");
    expect(container.querySelectorAll(".flow-wire-label")).toHaveLength(0);
    unmount();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("preserves PR destinations, expanded lists and focus restoration", async () => {
    render(<MemoryRouter><InferenceFlow entries={entries} /></MemoryRouter>);
    const more = screen.getByRole("button", { name: "查看循环生成的全部 2 个 PR" });
    expect(screen.getByRole("link", { name: /vLLM #1/ }).getAttribute("href")).toBe("/reports/latest?section=entry-1");
    fireEvent.click(more);
    const panel = screen.getByRole("region", { name: "循环生成的 PR" });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    expect(document.activeElement).toBe(panel);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("link", { name: /vLLM #2/ }).getAttribute("href")).toBe("/reports/latest?section=entry-2");
    fireEvent.click(screen.getByRole("button", { name: "收起 PR 列表" }));
    expect(document.activeElement).toBe(more);
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });
});
