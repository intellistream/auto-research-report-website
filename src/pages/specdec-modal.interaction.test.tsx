// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Link } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SpecDecAnalysis from "./SpecDecAnalysis";
import { specDecProblems } from "./specdec-analysis";
import { specDecProblemLanes } from "./specdec-navigation";

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("SpecDec evidence reading focus", () => {
  it("locks background, resets inner scroll on card navigation, and returns to the opening card", () => {
    render(<MemoryRouter initialEntries={["/topics/speculative-decoding?view=analysis"]}><SpecDecAnalysis /></MemoryRouter>);
    const opener = screen.getAllByRole("button", { name: /查看完整分析/ })[0];
    opener.focus();
    fireEvent.click(opener);
    const modal = screen.getByRole("dialog");
    expect(document.documentElement.style.overflow).toBe("hidden");
    expect(document.body.style.overflow).toBe("hidden");
    const body = modal.querySelector<HTMLElement>(".sd-dialog-body")!;
    body.scrollTop = 120;
    fireEvent.click(within(modal).getByRole("button", { name: /下一张/ }));
    expect(body.scrollTop).toBe(0);
    fireEvent.click(within(modal).getByRole("button", { name: "关闭证据详情" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(document.body.style.overflow).not.toBe("hidden");
    expect(document.documentElement.style.overflow).not.toBe("hidden");
  });

  it("does not dismiss on a pointer drag from the card to the backdrop; Escape unlocks", () => {
    render(<MemoryRouter initialEntries={["/topics/speculative-decoding?view=analysis&problem=physical-budget&card=paper%3ALightSpec"]}><SpecDecAnalysis /></MemoryRouter>);
    const modal = screen.getByRole("dialog");
    fireEvent.pointerDown(modal.querySelector(".sd-dialog-body")!);
    fireEvent.click(modal);
    expect(screen.getByRole("dialog")).toBe(modal);
    fireEvent(modal, new Event("cancel", { cancelable: true }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.documentElement.style.overflow).not.toBe("hidden");
  });

  it("does not propagate the site-search shortcuts and unlocks on unmount", () => {
    const { unmount } = render(<MemoryRouter initialEntries={["/topics/speculative-decoding?view=analysis&problem=physical-budget&card=paper%3ALightSpec"]}><SpecDecAnalysis /></MemoryRouter>);
    const keydown = vi.fn();
    window.addEventListener("keydown", keydown);
    try {
      const modal = screen.getByRole("dialog");
      fireEvent.keyDown(modal, { key: "k", ctrlKey: true });
      fireEvent.keyDown(modal, { key: "/" });
      expect(keydown).not.toHaveBeenCalled();
      unmount();
      expect(document.documentElement.style.overflow).not.toBe("hidden");
      expect(document.body.style.overflow).not.toBe("hidden");
    } finally { window.removeEventListener("keydown", keydown); }
  });

  it("exposes nine problem navigation targets, and reveals a linked problem hidden by search", () => {
    render(<MemoryRouter initialEntries={["/topics/speculative-decoding?view=analysis&problem=physical-budget"]}><SpecDecAnalysis /><Link to="?view=analysis&problem=history">打开历史问题</Link></MemoryRouter>);
    expect(specDecProblemLanes.flatMap(lane => lane.items.map(([id]) => id)).slice().sort()).toEqual(specDecProblems.map(problem => problem.id).sort());
    expect(within(screen.getByRole("navigation", { name: "技术问题导航" })).getAllByRole("button")).toHaveLength(specDecProblems.length);
    const search = screen.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "nonexistent-xyz987" } });
    fireEvent.click(screen.getByRole("link", { name: "打开历史问题" }));
    expect(search.value).toBe("");
    expect(document.activeElement?.id).toBe("sd-heading-history");
  });

  it("restores the correct problem heading when closing a direct card link", () => {
    render(<MemoryRouter initialEntries={["/topics/speculative-decoding?view=analysis&problem=physical-budget&card=paper%3ALightSpec"]}><SpecDecAnalysis /></MemoryRouter>);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭证据详情" }));
    expect(document.activeElement?.id).toBe("sd-heading-physical-budget");
  });
});
