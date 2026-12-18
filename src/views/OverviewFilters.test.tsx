// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import OverviewFilters from "./OverviewFilters";

const days = ["2026-11-30", "2026-11-28", "2026-11-23", "2026-11-20", "2026-11-18", "2026-11-13", "2026-11-06",
  "2026-10-29", "2026-10-02", "2026-09-17", "2026-08-16", "2026-07-08", "2026-06-13", "2026-05-25", "2025-12-31", "2025-03-04"];
function Harness({ reports = days }: { reports?: string[] }) {
  const location = useLocation();
  return <><OverviewFilters days={reports} /><output data-testid="query">{location.search}</output></>;
}
const show = (query = "", reports = days) => render(<MemoryRouter initialEntries={["/" + query]}><Harness reports={reports} /></MemoryRouter>);
const query = () => new URLSearchParams(screen.getByTestId("query").textContent ?? "");
const picker = () => screen.getByRole("group", { name: "选择起始日期" });
afterEach(cleanup);

describe("inline overview scope controls", () => {
  it("exposes both filters without floating controls or a dialog", () => {
    show();
    expect(screen.getByRole("group", { name: "社区来源" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "快捷日期窗口" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    fireEvent.click(screen.getByRole("button", { name: /起始日期/ }));
    fireEvent.keyDown(picker(), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "选择起始日期" })).toBeNull();
  });

  it("applies source and 7/14 published-report windows while preserving other URL context", () => {
    show("?stage=decode&distribution=compare");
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
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers a preset when exactly that many reports have been published", () => {
    show("", days.slice(0, 7));
    fireEvent.click(screen.getByRole("button", { name: "近 7 期" }));
    expect(query().get("from")).toBe(days[6]);
    expect(query().get("to")).toBe(days[0]);
    expect(screen.queryByRole("button", { name: "近 14 期" })).toBeNull();
  });

  it("only lists published years, months and days and keeps both date boundaries ordered", () => {
    show("?from=2026-11-13&to=2026-11-20");
    fireEvent.click(screen.getByRole("button", { name: /起始日期/ }));
    const dateGroup = within(picker());
    expect(dateGroup.getAllByRole("combobox")).toHaveLength(2);
    fireEvent.change(dateGroup.getByRole("combobox", { name: "年" }), { target: { value: "2025" } });
    expect(within(dateGroup.getByRole("combobox", { name: "月" })).getAllByRole("option").map(option => (option as HTMLOptionElement).value)).toEqual(["12", "03"]);
    fireEvent.change(dateGroup.getByRole("combobox", { name: "月" }), { target: { value: "03" } });
    expect(dateGroup.getAllByRole("button").map(button => button.getAttribute("aria-label")).filter(Boolean)).toEqual(["2025-03-04"]);
    fireEvent.click(dateGroup.getByRole("button", { name: "2025-03-04" }));
    expect(query().get("from")).toBe("2025-03-04");
    fireEvent.click(screen.getByRole("button", { name: /起始日期/ }));

    const reopened = within(picker());
    fireEvent.change(reopened.getByRole("combobox", { name: "年" }), { target: { value: "2026" } });
    fireEvent.click(reopened.getByRole("button", { name: days[0] }));
    expect(query().get("from")).toBe(days[0]);
    expect(query().get("to")).toBe(days[0]);
    fireEvent.click(screen.getByRole("button", { name: /截止日期/ }));
    fireEvent.click(screen.getByRole("button", { name: days[6] }));
    expect(query().get("from")).toBe(days[6]);
    expect(query().get("to")).toBe(days[6]);
  });

  it("does not offer unpublished dates for an empty index", () => {
    show("", []);
    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    fireEvent.click(screen.getByRole("button", { name: /起始日期/ }));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(query().toString()).toBe("");
  });
});
