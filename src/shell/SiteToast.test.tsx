// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SiteToast from "./SiteToast";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const toast = (key = "expired", urgent = false) =>
  <SiteToast key={key} label="状态" urgent={urgent} action={<button>继续</button>}>通知</SiteToast>;

it("expires once per incident, ignoring rerenders and allowing a new incident", () => {
  const view = render(toast());
  advance(4000);
  view.rerender(toast());
  expect(screen.getByRole("status")).toBeTruthy();
  advance(1000);
  view.rerender(toast());
  expect(screen.queryByLabelText("状态")).toBeNull();
  view.rerender(toast("offline", true));
  advance(5000);
  expect(screen.getByRole("alert")).toBeTruthy();
  advance(3000);
  expect(screen.queryByLabelText("状态")).toBeNull();
});

it("gives keyboard users time to act and accepts Escape inside the toast", () => {
  render(toast());
  const action = screen.getByRole("button", { name: "继续" });
  act(() => action.focus());
  advance(12000);
  expect(document.activeElement).toBe(action);
  fireEvent.keyDown(action, { key: "Escape" });
  expect(screen.queryByLabelText("状态")).toBeNull();
});

it("pauses under the mouse, then restarts when the pointer leaves", () => {
  render(toast());
  const notice = screen.getByRole("status");
  const enter = new Event("pointerover", { bubbles: true });
  Object.defineProperty(enter, "pointerType", { value: "mouse" });
  fireEvent(notice, enter);
  advance(9000);
  expect(screen.getByRole("status")).toBe(notice);
  fireEvent.pointerLeave(notice);
  advance(5000);
  expect(screen.queryByLabelText("状态")).toBeNull();
});
