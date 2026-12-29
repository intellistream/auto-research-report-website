// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchMechanismMatrix } from "./WorkbenchMechanismMatrix";
import { matrixFixture as entry, judgmentEvidenceFixture as pin } from "./workbench-project-judgments-fixtures";
import type { Conditions, MechanismMatrixEntry, ProjectEvidenceItem } from "./workbench-research-contracts";

afterEach(cleanup);
const conditions: Conditions = { hardware: "H100", model: "MoE", precision: "BF16", parallelism: "EP8", workload: "batch 32", memoryBudget: "80GB", baselineTuning: "same budget", metric: "throughput", unknownFields: [] };
const mechanisms = ["device_mapping", "tag_lifecycle", "continuous_batching", "EP"];
function paper(id: string, title: string, sourceKey: string, pinnedRevision: string, section = "§3.3"): ProjectEvidenceItem {
  return { ...pin, id, projectId: "project", displayName: title, kind: "arxiv", sourceKey, pinnedRevision, locator: { ...pin.locator, section },
    readDepth: "sections", evidenceLevel: "direct", conditions };
}
const papers = [
  paper("free-v1", "FreeToken", "arxiv:free", "v1"),
  paper("free-v2", "FreeToken", "arxiv:free", "v2"),
  paper("seq-v1", "SeqMoE", "arxiv:seq", "v1", "§8.3"),
  paper("exact-v1", "ExactMoE", "arxiv:exact", "v1"),
  paper("seq-v2", "SeqMoE", "arxiv:seq", "v2", "§8.3"),
  paper("exact-v2", "ExactMoE", "arxiv:exact", "v2"),
];
function relation(pin: ProjectEvidenceItem, mechanismKey: string, patch: Partial<MechanismMatrixEntry> = {}): MechanismMatrixEntry {
  return { ...entry, judgmentId: "judgment-" + mechanismKey, judgmentRevision: 1, evidenceId: pin.id, mechanismKey, relation: "supports", unknownReason: null,
    judgmentLifecycle: "active", conditions, evidenceConditions: conditions, comparable: true, conditionMismatch: [], ...patch };
}
describe("mechanism matrix", () => {
  it("keeps three papers and multiple fixed versions in columns and four mechanisms in rows across sessions", () => {
    const entries = [
      relation(papers[0], mechanisms[0]),
      relation(papers[1], mechanisms[0], { relation: "unknown", unknownReason: "v2 mapping not checked" }),
      relation(papers[2], mechanisms[1], { relation: "refutes", epistemicStatus: "refuted" }),
      relation(papers[3], mechanisms[2]),
    ];
    const view = render(<WorkbenchMechanismMatrix entries={entries} evidence={papers} projectId="project" mechanisms={mechanisms} />);
    expect(screen.getAllByRole("columnheader")).toHaveLength(7);
    expect(screen.getAllByRole("rowheader").map(node => node.textContent)).toEqual(mechanisms);
    const headers = screen.getAllByRole("columnheader");
    expect(headers[1].textContent).toContain("FreeToken"); expect(headers[1].textContent).toContain("版本 v1");
    expect(headers[2].textContent).toContain("FreeToken"); expect(headers[2].textContent).toContain("版本 v2");
    expect(headers[5].textContent).toContain("SeqMoE"); expect(headers[5].textContent).toContain("版本 v2");
    expect(headers[6].textContent).toContain("ExactMoE"); expect(headers[6].textContent).toContain("版本 v2");
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]).getAllByRole("cell")[0].querySelector("[data-relation]")?.getAttribute("data-relation")).toBe("supports");
    expect(within(rows[0]).getAllByRole("cell")[1].textContent).toContain("v2 mapping not checked");
    expect(within(rows[1]).getAllByRole("cell")[2].textContent).toContain("§8.3");
    expect(within(rows[1]).getAllByRole("cell")[2].textContent).toContain("反证");
    expect(within(rows[3]).getAllByRole("cell").every(cell => cell.textContent?.includes("未知"))).toBe(true);
    expect(view.container.textContent).not.toContain("不支持该机制");
    view.unmount();
    render(<WorkbenchMechanismMatrix entries={structuredClone(entries)} evidence={structuredClone(papers)} projectId="project" mechanisms={mechanisms} />);
    expect(screen.getAllByRole("columnheader")[2].textContent).toContain("版本 v2");
    expect(screen.getByText("§8.3")).toBeTruthy();
  });
  it("keeps separately conditioned observations in one paper cell without a combined verdict", async () => {
    const a100 = { ...conditions, hardware: "A100", precision: "FP16", parallelism: "TP4" };
    render(<WorkbenchMechanismMatrix evidence={[papers[0]]} entries={[
      relation(papers[0], mechanisms[0], { judgmentId: "H100" }),
      relation(papers[0], mechanisms[0], { judgmentId: "A100", relation: "refutes", conditions: a100, evidenceConditions: a100 }),
    ]} />);
    const cell = screen.getByRole("cell");
    expect(within(cell).getAllByRole("article")).toHaveLength(2);
    expect(within(cell).getByText("支持")).toBeTruthy(); expect(within(cell).getByText("反证")).toBeTruthy();
    for (const summary of cell.querySelectorAll("summary")) fireEvent.click(summary);
    expect(await screen.findByText(/判断：A100/)).toBeTruthy();
    expect(screen.getByText(/判断：H100/)).toBeTruthy();
    expect(screen.getAllByText("与该判断的条件一致")).toHaveLength(2);
    expect(screen.queryByText("条件一致，可比较")).toBeNull();
  });
  it("rejects different hardware, precision and parallelism even if a stale projection says comparable", async () => {
    render(<WorkbenchMechanismMatrix evidence={[papers[0]]} entries={[relation(papers[0], mechanisms[0], {
      evidenceConditions: { ...conditions, hardware: "A100", precision: "FP16", parallelism: "TP4" },
    })]} />);
    fireEvent.click(screen.getByText("不可直接比较"));
    const note = await screen.findByRole("note");
    for (const key of ["硬件", "精度", "并行方式"]) expect(note.textContent).toContain(key);
    expect(screen.getByText(/证据：A100/)).toBeTruthy();
  });
  it("treats missing conditions and explicit unknown fields as incomparable", async () => {
    render(<WorkbenchMechanismMatrix evidence={[papers[0]]} entries={[relation(papers[0], mechanisms[0], { evidenceConditions: { hardware: "H100", unknownFields: ["workload"] } })]} />);
    fireEvent.click(screen.getByText("不可直接比较"));
    expect((await screen.findByRole("note")).textContent).toContain("负载");
  });
  it("uses only the latest active revision and does not revive superseded conclusions after retraction", () => {
    const old = relation(papers[2], mechanisms[1], { judgmentRevision: 1, judgmentLifecycle: "superseded" });
    const revised = { ...old, judgmentRevision: 2, judgmentLifecycle: "active" as const, relation: "refutes" as const, epistemicStatus: "refuted" as const };
    const view = render(<WorkbenchMechanismMatrix evidence={[papers[2]]} entries={[old, revised]} />);
    expect(screen.queryByText("支持")).toBeNull();
    expect(screen.getByText("反证")).toBeTruthy(); expect(screen.getByText("判断修订 2")).toBeTruthy();
    view.rerender(<WorkbenchMechanismMatrix evidence={[papers[2]]} mechanisms={[mechanisms[1]]} entries={[old, { ...revised, judgmentLifecycle: "retracted" }]} />);
    expect(screen.queryByText("反证")).toBeNull();
    expect(screen.getByRole("cell").textContent).toContain("未知");
  });
  it("clears opened conditions and reason text on revocation and never treats it as scientific refutation", async () => {
    const secret = relation(papers[2], mechanisms[1], { relation: "unknown", unknownReason: "private reason" });
    const view = render(<WorkbenchMechanismMatrix evidence={[papers[2]]} entries={[secret]} />);
    fireEvent.click(screen.getByText("与该判断的条件一致")); await screen.findByText(/判断：H100/);
    view.rerender(<WorkbenchMechanismMatrix evidence={[papers[2]]} entries={[{ ...secret, needsReview: true }]} />);
    expect(screen.queryByText("private reason")).toBeNull();
    expect(screen.queryByText(/判断：H100/)).toBeNull(); expect(screen.queryByText("§8.3")).toBeNull();
    expect(screen.getByText(/待复核/)).toBeTruthy(); expect(screen.queryByText("反证")).toBeNull();
    view.rerender(<WorkbenchMechanismMatrix evidence={[]} entries={[]} mechanisms={mechanisms} />);
    expect(screen.getAllByRole("cell")).toHaveLength(4);
    expect(screen.getAllByRole("cell").every(cell => cell.textContent?.includes("未知"))).toBe(true);
    expect(view.container.textContent).not.toContain("SeqMoE");
  });
  it("leaves unresolved sources unknown and filters foreign-project pins", () => {
    const foreign = { ...papers[0], projectId: "other", displayName: "foreign secret" };
    render(<WorkbenchMechanismMatrix projectId="project" evidence={[foreign]} entries={[relation(papers[0], mechanisms[0])]} />);
    expect(screen.queryByText("foreign secret")).toBeNull();
    expect(screen.getByRole("cell").textContent).toContain("未知");
    expect(screen.getByRole("status").textContent).toContain("待复核");
    expect(screen.queryByText("支持")).toBeNull();
  });
  it("keeps keyboard access and the existing relation-only callers until integration supplies source identities", async () => {
    const unknown = { ...entry, relation: "unknown" as const, unknownReason: "No measurement yet" };
    const view = render(<WorkbenchMechanismMatrix entries={[unknown]} />);
    const region = screen.getByRole("region", { name: "矩阵横向滚动区域" });
    expect(region.tabIndex).toBe(0); expect(within(region).getByRole("table")).toBeTruthy();
    fireEvent.click(view.container.querySelector("summary")!);
    expect(await screen.findByText(unknown.unknownReason)).toBeTruthy();
    view.rerender(<WorkbenchMechanismMatrix entries={[]} />);
    expect(screen.queryAllByRole("cell")).toHaveLength(0); expect(screen.queryByText(unknown.unknownReason)).toBeNull();
  });
});
