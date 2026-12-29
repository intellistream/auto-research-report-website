// @vitest-environment jsdom
// Live and restored private projections share these strict receipt semantics.
// Semantics follow vx.edk8: receipt/settlement/sealing do not prove consumption;
// accepted probe findings match each text digest, reverse findings are failed.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeepResearchMaterialReceipts, deepReceiptLabel } from "./WorkbenchDeepResearchMaterials";
import type { ResearchCard } from "./workbench-agent-contracts";
import type { MaterialManifestView, MaterialReceipt, MaterialSelection } from "./workbench-research-contracts";
import history from "./workbench-deep-material-history-fixture.json";

afterEach(cleanup);
const base = history.confirmed as MaterialManifestView;
const selected = base.manifest!.materials.find(item => item.selected)!;
const item = { ...selected };
const receipt: MaterialReceipt = { evidenceId: item.evidenceId, status: "not_sent", reason: null, consumedDigest: null, consumerStage: "private_research" };
const matching: MaterialReceipt = { ...receipt, status: "consumed", consumedDigest: item.textDigest!, consumerStage: "private_synthesis" };
const card = { callId: "synthetic-component-only", projectId: base.projectId, sessionId: base.sessionId,
  manifestId: base.id, manifestRevision: base.revision, manifestDigest: base.manifest!.digest } as ResearchCard;
const vectors: { name: string; item?: MaterialSelection; receipt?: MaterialReceipt; label: string }[] = [
  { name: "no receipt", label: "尚无发送回执" },
  { name: "received without accepted output", receipt: { ...receipt, status: "received" }, label: "已接收，尚无消费回执" },
  { name: "wrong text digest", receipt: { ...matching, consumedDigest: "f".repeat(64) }, label: "消费尚未核实" },
  { name: "wrong consumer stage", receipt: { ...matching, consumerStage: "private_research" }, label: "消费尚未核实" },
  { name: "missing consumer stage", receipt: { ...matching, consumerStage: null }, label: "消费尚未核实" },
  { name: "other evidence with the same digest", receipt: { ...matching, evidenceId: "other-evidence" }, label: "尚无发送回执" },
  { name: "missing text digest", item: { ...item, textDigest: undefined }, receipt: matching, label: "消费尚未核实" },
  { name: "user exclusion cannot become consumption", item: { ...item, selected: false }, receipt: matching, label: "消费尚未核实" },
  { name: "reverse output rejected", receipt: { ...receipt, status: "failed", reason: "response_invalid" }, label: "处理失败，发送情况未核实" },
  { name: "credential filtered", receipt: { ...receipt, status: "excluded", reason: "credential_detected" }, label: "已排除" },
  { name: "user not selected", item: { ...item, selected: false }, receipt: { ...receipt, reason: "user_excluded" }, label: "未发送" },
  { name: "accepted matching probe output", receipt: matching, label: "已消费（摘要一致）" },
];

describe("future private receipt component vectors, not current HTTP behavior", () => {
  it.each(vectors)("$name", async vector => {
    const material = vector.item ?? item;
    const view: MaterialManifestView = structuredClone(base);
    view.manifest!.materials = [material];
    // Initial declaration is deliberately unchanged; a future authorized
    // projection would have to supply the top-level receipt independently.
    view.receipts = vector.receipt ? [vector.receipt] : [];
    view.unsupported = [];
    const client = { get: vi.fn().mockResolvedValue(view), load: vi.fn() };
    render(<DeepResearchMaterialReceipts client={client} card={card} />);
    const panel = screen.getByRole("region", { name: "深研材料回执" });
    await within(panel).findByText(new RegExp(vector.label.replace(/[（）]/g, "\\$&")));
    expect(panel.textContent?.includes("已消费（摘要一致）")).toBe(vector.receipt === matching && material.selected && !!material.textDigest);
    expect(panel.textContent).not.toMatch(/response_invalid|credential_detected|consumedDigest|private_research/);
    expect(client.load).not.toHaveBeenCalled();
  });
  it("checks receipt identity even when bypassing the list lookup", () => {
    expect(deepReceiptLabel(item, { ...matching, evidenceId: "other-evidence" })).toBe("消费尚未核实");
    expect(deepReceiptLabel(item)).toBe("尚无发送回执");
  });
});
