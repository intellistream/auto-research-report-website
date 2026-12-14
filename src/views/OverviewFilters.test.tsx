// @vitest-environment jsdom
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OverviewFilters from "./OverviewFilters";

const days = ["2026-11-30", "2026-11-28", "2026-11-23", "2026-11-20", "2026-11-18", "2026-11-13", "2026-11-06",
  "2026-10-29", "2026-10-02", "2026-09-17", "2026-08-16", "2026-07-08", "2026-06-13", "2026-05-25", "2025-12-31", "2025-03-04"];
let gutter = 80;
function Harness({ reports = days }: { reports?: string[] }) {
  const content = useRef<HTMLDivElement>(null);
  const location = useLocation();
  return <><div ref={content} className="filter-test-content">
    <OverviewFilters contentRef={content} days={reports} reportCount={reports.length} prCount={42} />
  </div><output data-testid="query">{location.search}</output><button type="button">外部按钮</button></>;
}
const show = (query = "", reports = days) => render(<MemoryRouter initialEntries={["/" + query]}><Harness reports={reports} /></MemoryRouter>);
const query = () => new URLSearchParams(screen.getByTestId("query").textContent ?? "");
const trigger = () => screen.getByRole("button", { name: "总览筛选" });
const open = () => { fireEvent.click(trigger()); return screen.getByRole("dialog", { name: "总览筛选" }); };
const picker = () => screen.getByRole("group", { name: "选择起始日期" });

beforeEach(() => {
  gutter = 80;
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("PointerEvent", class extends MouseEvent {
    pointerId: number; isPrimary: boolean; pointerType: string;
    constructor(type: string, options: PointerEventInit = {}) {
      super(type, options);
      this.pointerId = options.pointerId ?? 1;
      this.isPrimary = options.isPrimary ?? true;
      this.pointerType = options.pointerType ?? "touch";
    }
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("filter-test-content")) return new DOMRect(gutter, 0, 1000, 1000);
    if (this.classList.contains("overview-filter-trigger")) {
      const rail = this.dataset.rail === "true", width = rail ? 44 : 220, height = rail ? 146 : 46;
      return new DOMRect(parseFloat(this.style.left) || (rail ? (gutter - width) / 2 : 12),
        parseFloat(this.style.top) || window.innerHeight - height - 22, width, height);
    }
    return new DOMRect();
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("floating overview scope controls", () => {
  it("opens without native popovers, supports Escape, close, outside click and focus dismissal", () => {
    show();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();
    const panel = open();
    expect(trigger().getAttribute("aria-controls")).toBe(panel.id);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(within(panel).getByRole("button", { name: "收起总览筛选" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger());
    open();
    fireEvent.click(screen.getByRole("button", { name: "收起总览筛选" }));
    expect(document.activeElement).toBe(trigger());
    open();
    fireEvent.pointerDown(document.body);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    open();
    act(() => screen.getByRole("button", { name: "外部按钮" }).focus());
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger(), { detail: 0 });
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(trigger());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([[59, "false"], [60, "true"], [120, "true"]])("chooses rail mode at gutter %s using the actual rail width and insets", (left, rail) => {
    gutter = Number(left);
    show();
    expect(trigger().getAttribute("data-rail")).toBe(rail);
    expect(trigger().getAttribute("data-docked")).toBe(rail);
    expect(trigger().getAttribute("data-inline")).toBe(String(rail === "false"));
  });

  it("applies source and 7/14 published-report windows while preserving other URL context", () => {
    show("?stage=decode&distribution=compare");
    open();
    fireEvent.click(screen.getByRole("button", { name: "vLLM Ascend" }));
    expect(query().get("source")).toBe("github:vllm-project/vllm-ascend");
    for (const size of [7, 14]) {
      fireEvent.click(screen.getByRole("button", { name: `近 ${size} 期` }));
      expect(query().get("from")).toBe(days[size - 1]);
      expect(query().get("to")).toBe(days[0]);
      expect(screen.getByRole("button", { name: `近 ${size} 期` }).getAttribute("aria-pressed")).toBe("true");
    }
    fireEvent.click(screen.getByRole("button", { name: "全部期次" }));
    expect(query().has("from")).toBe(false);
    expect(query().has("to")).toBe(false);
    expect(query().has("source")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "重置" }));
    expect(query().toString()).toBe("stage=decode&distribution=compare");
    expect((screen.getByRole("button", { name: "重置" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("offers a preset when exactly that many reports have been published", () => {
    show("", days.slice(0, 7));
    open();
    fireEvent.click(screen.getByRole("button", { name: "近 7 期" }));
    expect(query().get("from")).toBe(days[6]);
    expect(query().get("to")).toBe(days[0]);
    expect(screen.queryByRole("button", { name: "近 14 期" })).toBeNull();
  });

  it("only lists published years, months and days and keeps both date boundaries ordered", () => {
    show("?from=2026-11-13&to=2026-11-20");
    open();
    fireEvent.click(screen.getByRole("button", { name: /起始日期/ }));
    const dateGroup = within(picker());
    expect(dateGroup.getAllByRole("combobox")).toHaveLength(2);
    fireEvent.change(dateGroup.getByRole("combobox", { name: "年" }), { target: { value: "2025" } });
    expect(within(dateGroup.getByRole("combobox", { name: "月" })).getAllByRole("option").map(option => (option as HTMLOptionElement).value)).toEqual(["12", "03"]);
    fireEvent.change(dateGroup.getByRole("combobox", { name: "月" }), { target: { value: "03" } });
    expect(dateGroup.getAllByRole("button").map(button => button.getAttribute("aria-label")).filter(Boolean)).toEqual(["2025-03-04"]);
    fireEvent.click(dateGroup.getByRole("button", { name: "2025-03-04" }));
    expect(query().get("from")).toBe("2025-03-04");
    fireEvent.change(dateGroup.getByRole("combobox", { name: "年" }), { target: { value: "2026" } });
    fireEvent.click(dateGroup.getByRole("button", { name: days[0] }));
    expect(query().get("from")).toBe(days[0]);
    expect(query().get("to")).toBe(days[0]);
    fireEvent.click(screen.getByRole("button", { name: /截止日期/ }));
    fireEvent.click(screen.getByRole("button", { name: days[6] }));
    expect(query().get("from")).toBe(days[6]);
    expect(query().get("to")).toBe(days[6]);
  });

  it("syncs the open picker's displayed month/year after preset and reset changes", () => {
    show("?from=2025-03-04");
    open();
    fireEvent.click(screen.getByRole("button", { name: /起始日期/ }));
    const year = () => within(picker()).getByRole("combobox", { name: "年" }) as HTMLSelectElement;
    const month = () => within(picker()).getByRole("combobox", { name: "月" }) as HTMLSelectElement;
    expect(year().value).toBe("2025");
    expect(month().value).toBe("03");
    fireEvent.click(screen.getByRole("button", { name: "近 7 期" }));
    expect(year().value).toBe("2026");
    expect(month().value).toBe("11");
    expect(within(picker()).getByRole("button", { name: days[6] }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(year(), { target: { value: "2025" } });
    fireEvent.click(screen.getByRole("button", { name: "重置" }));
    expect(year().value).toBe("2026");
    expect(month().value).toBe("11");
    expect(within(picker()).getByRole("button", { name: "不限" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("handles an empty report set without creating unpublished dates", () => {
    show("", []);
    open();
    fireEvent.click(screen.getByRole("button", { name: /起始日期/ }));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(query().toString()).toBe("");
  });

  it("suppresses drag clicks, clamps touch dragging and re-constrains after desktop-to-mobile resize", () => {
    show();
    const button = trigger();
    const drag = (x: number, y: number) => {
      fireEvent.pointerDown(button, { clientX: 30, clientY: 650, pointerId: 2, isPrimary: true, button: 0, pointerType: "touch" });
      fireEvent.pointerMove(button, { clientX: x, clientY: y, pointerId: 2 });
      fireEvent.pointerUp(button, { pointerId: 2 });
      fireEvent.click(button, { detail: 1 });
    };
    drag(-5000, -5000);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(parseFloat(button.style.left)).toBe(12);
    expect(parseFloat(button.style.top)).toBe(12);
    drag(5000, 5000);
    expect(parseFloat(button.style.left) + 44).toBeLessThanOrEqual(1280 - 12);
    gutter = 16;
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 240);
    fireEvent(window, new Event("resize"));
    expect(button.getAttribute("data-rail")).toBe("false");
    expect(parseFloat(button.style.left) + 220).toBeLessThanOrEqual(390 - 12);
    expect(parseFloat(button.style.top) + 46).toBeLessThanOrEqual(240 - 12);
    const panel = open();
    expect(parseFloat(panel.style.left)).toBeGreaterThanOrEqual(12);
    expect(parseFloat(panel.style.left) + parseFloat(panel.style.width)).toBeLessThanOrEqual(390 - 12);
    expect(panel.style.top).toBe("12px");
    expect(panel.style.maxHeight).toBe("216px");
  });

  it("keeps an already-open panel open when dragging and never moves on a small tap", () => {
    show();
    open();
    fireEvent.pointerDown(trigger(), { clientX: 30, clientY: 650, pointerId: 1, isPrimary: true, button: 0 });
    fireEvent.pointerMove(trigger(), { clientX: 32, clientY: 652, pointerId: 1 });
    fireEvent.pointerUp(trigger(), { pointerId: 1 });
    expect(trigger().getAttribute("data-docked")).toBe("true");
    fireEvent.pointerDown(trigger(), { clientX: 30, clientY: 650, pointerId: 1, isPrimary: true, button: 0 });
    fireEvent.pointerMove(trigger(), { clientX: 200, clientY: 500, pointerId: 1 });
    fireEvent.pointerUp(trigger(), { pointerId: 1 });
    fireEvent.click(trigger(), { detail: 1 });
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(trigger().getAttribute("data-docked")).toBe("false");
  });
});
