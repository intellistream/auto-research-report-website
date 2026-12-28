// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import WorkbenchTurnCharge, { budgetLabel } from "./WorkbenchTurnCharge";

const bill = { version: 1, turnId: "t", status: "charged", amountNusd: "1" };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(["", "0", "01", "+1", "-1", "1.2", " 1", "1e3", "1\n", "9223372036854775808", "10000000000000000000", 1, null, true])(
  "rejects noncanonical or out-of-range charges %j", amountNusd => {
    expect(budgetLabel({ ...bill, amountNusd }, "t")).toBeNull();
  });

it("requires an exact v1 status, amount and turn match", () => {
  for (const patch of [{ status: "not_charged" }, { status: "pending" }, { status: "unavailable" },
    { status: "estimated" }, { version: "1" }, { version: 2 }, { turnId: "other" }, { extra: 1 }]) {
    expect(budgetLabel({ ...bill, ...patch }, "t")).toBeNull();
  }
  expect(budgetLabel({ ...bill, status: "not_charged", amountNusd: "0" }, "t")).toContain("未扣费");
  expect(budgetLabel({ ...bill, status: "pending", amountNusd: null }, "t")).toContain("待核对");
  expect(budgetLabel({ ...bill, status: "unavailable", amountNusd: null }, "t")).toContain("金额未提供");
  expect(budgetLabel({ ...bill, amountNusd: "2000000000" }, "t")).toContain("2 USD");
});

it("waits for visible history and ignores repeated visibility notifications", async () => {
  let show!: () => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      show = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() {}
  });
  const read = vi.fn(async () => bill);
  render(<StrictMode><WorkbenchTurnCharge turnId="t" read={read} /></StrictMode>);
  expect(read).not.toHaveBeenCalled();
  await act(async () => { show(); show(); });
  expect(read).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/0\.000000001 USD/)).toBeTruthy();
});
