// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import WorkbenchAgentMenu from "./WorkbenchAgentMenu";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("moves a clipped sidebar menu to the right and keeps it on screen when resizing or scrolling", () => {
  let width = 184, top = 180;
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 600);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("wb-agent-sidebar")) return new DOMRect(16, 0, width, 600);
    if (this.classList.contains("wb-agent-sidebar-scroll")) return new DOMRect(16, 140, width, 440);
    if (this.getAttribute("role") === "menu") return new DOMRect(0, 0, 218, 112);
    return new DOMRect(16 + width - 40, top, 30, 34);
  });
  render(<aside className="wb-agent-sidebar">
    <div className="wb-agent-sidebar-scroll" data-testid="list">
      <WorkbenchAgentMenu label="操作"><button role="menuitem">改名</button></WorkbenchAgentMenu>
    </div>
  </aside>);
  const trigger = screen.getByRole("button");
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu");
  const left = () => Number.parseFloat(menu.style.left);
  const y = () => Number.parseFloat(menu.style.top);
  expect(left()).toBeGreaterThan(16 + width);
  expect(y()).toBe(top);
  expect(document.activeElement).toBe(screen.getByRole("menuitem"));

  width = 280;
  fireEvent.resize(window);
  expect(left() + 218).toBe(trigger.getBoundingClientRect().right);
  expect(y()).toBe(trigger.getBoundingClientRect().bottom);

  width = 184;
  top = 535;
  fireEvent.scroll(screen.getByTestId("list"));
  expect(left()).toBeGreaterThan(16 + width);
  expect(y() + 112).toBeLessThanOrEqual(window.innerHeight);

  vi.stubGlobal("innerWidth", 320);
  fireEvent.resize(window);
  expect(left()).toBeGreaterThanOrEqual(0);
  expect(left() + 218).toBeLessThanOrEqual(window.innerWidth);
  expect(y() + 112).toBeLessThanOrEqual(top);
  top = 80;
  fireEvent.scroll(screen.getByTestId("list"));
  expect(screen.queryByRole("menu")).toBeNull();
});
