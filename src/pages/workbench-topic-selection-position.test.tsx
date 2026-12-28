// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentSelectionProvider } from "./AgentSelectionContext";
import WorkbenchTopicSelection from "./WorkbenchTopicSelection";
import type { PublicSelection } from "./public-content-source";

const selection: PublicSelection = {
  source: { kind: "daily", id: "2026-12-21", version: "a".repeat(64) },
  target: { dailyReportId: "daily:2026-12-21@" + "a".repeat(64), anchor: "pub-sel:v1?ptr=%2Fbody&s=0&e=4" },
  highlightText: "选中原文", blockPointer: "/body", start: 0, end: 4,
};

function rect(top: number, height = 48, width = 438) {
  return { x: 100, y: top, top, bottom: top + height, left: 100, right: 100 + width,
    width, height, toJSON() {} } as DOMRect;
}

let paragraph: HTMLParagraphElement;
let box: DOMRect;
let panelHeight: number;
beforeEach(() => {
  vi.stubGlobal("innerWidth", 1366);
  vi.stubGlobal("innerHeight", 768);
  vi.stubGlobal("visualViewport", undefined);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  panelHeight = 48;
  paragraph = document.createElement("p");
  paragraph.textContent = selection.highlightText;
  document.body.append(paragraph);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return rect(Number.parseFloat(this.style.top) || 0, panelHeight);
  });
});
afterEach(() => { cleanup(); paragraph.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function mount(top: number) {
  box = rect(top);
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  range.getBoundingClientRect = () => box;
  render(<MemoryRouter><AgentSelectionProvider value={{ openSelection: vi.fn() }}>
    <WorkbenchTopicSelection range={range} selection={selection} message="" onDismiss={vi.fn()} onCopy={vi.fn()} />
  </AgentSelectionProvider></MemoryRouter>);
  expect(screen.getByRole("button", { name: "问 AI" })).toBeTruthy();
  return screen.getByRole("complementary", { name: "日报选文" });
}

function expectVisible(panel: HTMLElement, offset = 0, height = window.innerHeight) {
  const top = Number.parseFloat(panel.style.top);
  expect(top).toBeGreaterThanOrEqual(offset + 8);
  if (height >= panelHeight + 20) expect(top + panelHeight).toBeLessThanOrEqual(offset + height - 12);
  else expect(top).toBe(offset + 8);
  return top;
}

it.each([
  [1668, 708],
  [-100, 8],
  [200, 258],
  [700, 642],
])("keeps a desktop selection at %s inside the viewport", (selectionTop, expectedTop) => {
  const panel = mount(selectionTop);
  expect(expectVisible(panel)).toBe(expectedTop);
});

it("repositions a retained selection when scrolling moves it outside either viewport edge", () => {
  const panel = mount(200);
  expect(expectVisible(panel)).toBe(258);
  for (const [top, expected] of [[1668, 708], [-100, 8], [700, 642], [200, 258]]) {
    box = rect(top);
    fireEvent.scroll(window);
    expect(expectVisible(panel)).toBe(expected);
  }
});

it("uses the visual viewport offsets and repositions on its scroll and resize events", () => {
  const viewport = Object.assign(new EventTarget(), { width: 1000, height: 500, offsetTop: 80, offsetLeft: 20 });
  vi.stubGlobal("visualViewport", viewport);
  const panel = mount(1668);
  expect(expectVisible(panel, 80, 500)).toBe(520);
  viewport.offsetTop = 120;
  viewport.dispatchEvent(new Event("scroll"));
  expect(expectVisible(panel, 120, 500)).toBe(560);
  viewport.height = 300;
  viewport.dispatchEvent(new Event("resize"));
  expect(expectVisible(panel, 120, 300)).toBe(360);
});

it.each([1366, 390])("safely docks at the top in a compact viewport of width %s", width => {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", 60);
  const panel = mount(1668);
  expectVisible(panel);
});
