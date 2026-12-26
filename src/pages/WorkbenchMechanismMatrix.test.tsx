// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchMechanismMatrix } from "./WorkbenchMechanismMatrix";
import { matrixFixture as entry } from "./workbench-project-judgments-fixtures";

afterEach(cleanup);
describe("mechanism matrix", () => {
  it("keeps support, refutation and unknown in separate condition rows", async () => {
    render(<WorkbenchMechanismMatrix entries={[
      { ...entry, evidenceId: "support", relation: "supports", unknownReason: null },
      { ...entry, evidenceId: "refutation", relation: "refutes", unknownReason: null, evidenceConditions: { ...entry.evidenceConditions, hardware: "different GPU" }, conditionMismatch: ["hardware"] },
      { ...entry, evidenceId: "unmeasured", relation: "unknown", unknownReason: "No measurement yet" },
    ]} />);
    expect(screen.getAllByRole("row")).toHaveLength(4);
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map(row => row.querySelector("[data-relation]")?.getAttribute("data-relation")))
      .toEqual(["supports", "refutes", "unknown"]);
    expect(screen.queryByText("No measurement yet")).toBeNull();
    fireEvent.click(rows[1].querySelector("summary")!);
    expect(await within(rows[1]).findByText(/different GPU/)).toBeTruthy();
    expect(within(rows[1]).getByRole("note").textContent).toContain("hardware");
    expect(screen.queryByText("No measurement yet")).toBeNull();
    fireEvent.click(rows[2].querySelector("summary")!);
    expect(await within(rows[2]).findByText("No measurement yet")).toBeTruthy();
  });
  it("lets keyboard users reach the scrollable table", () => {
    render(<WorkbenchMechanismMatrix entries={[entry]} />);
    const region = screen.getByRole("region", { name: "矩阵横向滚动区域" });
    expect(region.tabIndex).toBe(0);
    expect(within(region).getByRole("table")).toBeTruthy();
  });
  it("removes previously opened details when switching to an empty comparison", async () => {
    const { container, rerender } = render(<WorkbenchMechanismMatrix entries={[entry]} />);
    fireEvent.click(container.querySelector("summary")!);
    await screen.findByText(new RegExp(entry.evidenceId));
    rerender(<WorkbenchMechanismMatrix entries={[]} />);
    expect(container.textContent).not.toContain(entry.evidenceId);
    expect(screen.queryAllByRole("cell")).toHaveLength(0);
  });
});
