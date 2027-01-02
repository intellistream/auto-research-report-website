// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchMaterialManifestCard, type WorkbenchMaterialManifestCardProps } from "./WorkbenchMaterialManifestCard";
import { AgentApiError } from "./workbench-agent-contracts";
import { materialManifestFixture } from "./workbench-material-manifest-fixtures";

afterEach(cleanup);
function props(): WorkbenchMaterialManifestCardProps {
  return { view: structuredClone(materialManifestFixture), feeSummary: "预计费用 1 元，最终以实际用量为准", onConfirm: vi.fn().mockResolvedValue(undefined), onRebuild: vi.fn() };
}

describe("material confirmation card", () => {
  it("keeps the waiting-for-confirmation state sentence prominent above the long material lists", () => {
    const input = props();
    const view = render(<WorkbenchMaterialManifestCard {...input} />);
    const state = screen.getByRole("status");
    expect(state.textContent).toContain("需要你确认");
    expect(state.closest(".wb-manifest-heading")).toBeTruthy();
    expect(state.closest(".wb-manifest-heading")?.contains(screen.getByRole("heading", { name: /确认本次研究材料/ }))).toBe(true);
    view.rerender(<WorkbenchMaterialManifestCard {...input} view={{ ...input.view, state: "confirmed", canConfirm: false }} />);
    expect(screen.getByRole("status").textContent).toContain("已确认");
  });
  it("does not present legacy consumption as a failure or a fresh receipt", () => {
    const input = props();
    input.view.state = "confirmed";
    input.view.manifest!.mode = "local_skill";
    input.view.canConfirm = false;
    Object.assign(input.view.receipts[0], { status: "failed", reason: "legacy_receipt_unverified" });
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByText(/消费情况未核实/)).toBeTruthy();
    expect(screen.queryByText(/legacy_receipt_unverified|处理失败/)).toBeNull();
  });
  it("separates scoped pages, planned reads, actual coverage and visual gaps", () => {
    const input = props(), manifest = input.view.manifest!;
    const m = manifest.materials.find(item => item.sourceKey === "local_file:private-pdf")!;
    manifest.mode = "local_skill";
    input.preview = { workflowVersion: "research-v2", view: input.view, manifestId: input.view.id,
      revision: 1, scopeDigest: manifest.digest, estimatedMaxCalls: 5, expiresAt: 1, files: [{
        fileId: "private-pdf", filename: "paper.pdf", parseVersion: m.pinnedRevision, totalPages: 19, textPages: 18,
        selectedRanges: [[3, 8]], locationId: m.locator.locationId, estimatedPages: [3, 5], visualPendingPages: [6, 8], unreadablePages: [8]
      }] };
    const receipt = input.view.receipts.find(r => r.evidenceId === m.evidenceId)!;
    receipt.status = "consumed";
    receipt.reason = "程序扫描 5 页 · 实际已读 2 页（3/8 块） · 模型引用 1 页 · 人工复核 0 页 · 全文已读";
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByText(/已授权 6 页/)).toBeTruthy();
    expect(screen.getByText(/预计读取 第 3、5/)).toBeTruthy();
    expect(screen.getByText(/图表待复核.*6、8/)).toBeTruthy();
    expect(screen.getByText(/^程序扫描 5 页.*模型引用 1 页.*人工复核 0 页/)).toBeTruthy();
    expect(screen.queryAllByText(/全文已读/)).toHaveLength(0);
    expect(screen.getAllByText(/仅核对文字层/).length).toBeGreaterThan(1);
  });
  it("separates public and private fixed materials and states Phase 1 honestly", () => {
    const input = props(); render(<WorkbenchMaterialManifestCard {...input} />);
    const publicGroup = screen.getByRole("region", { name: "公开资料" });
    const privateGroup = screen.getByRole("region", { name: "私有材料" });
    expect(within(publicGroup).getByText("arxiv:2610.35868")).toBeTruthy();
    expect(within(publicGroup).queryByText("local_file:private-pdf")).toBeNull();
    expect(within(privateGroup).getByText("local_file:private-pdf")).toBeTruthy();
    expect(within(privateGroup).getByText("本次仅检索公开资料，以下私有材料未传输、未消费")).toBeTruthy();
    expect(within(privateGroup).getByText(/当前公开研究引擎不支持私有材料/)).toBeTruthy();
    expect(screen.getByText(/固定版本：parse-v1/)).toBeTruthy();
    expect(screen.getByText(/第 3 页/)).toBeTruthy();
    expect(screen.getByText(/费用确认：预计费用 1 元/)).toBeTruthy();
    expect(screen.getByText(input.view.manifest!.digest)).toBeTruthy();
  });
  it("binds confirmation to the displayed digest and revision and blocks duplicate clicks", async () => {
    const input = props(); let finish!: () => void;
    input.onConfirm = vi.fn().mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    render(<WorkbenchMaterialManifestCard {...input} />);
    fireEvent.click(screen.getByRole("button", { name: /确认并开始分析/ }));
    fireEvent.click(screen.getByRole("button", { name: /正在确认/ }));
    expect(input.onConfirm).toHaveBeenCalledTimes(1);
    expect(input.onConfirm).toHaveBeenCalledWith(input.view.manifest);
    finish(); await waitFor(() => expect(screen.getByRole("button", { name: /确认并开始分析/ })).toHaveProperty("disabled", false));
  });
  it("blocks continuation on 409 and offers an explicit rebuild", async () => {
    const input = props(); input.onConfirm = vi.fn().mockRejectedValue(new AgentApiError("changed", "manifest_rebuild_required", 409));
    const ui = render(<WorkbenchMaterialManifestCard {...input} />);
    fireEvent.click(screen.getByRole("button", { name: /确认并开始分析/ }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("此确认卡已失效"));
    expect(screen.queryByRole("button", { name: /确认并开始分析/ })).toBeNull();
    expect(screen.queryByText("local_file:private-pdf")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重建确认卡" }));
    await waitFor(() => expect(input.onRebuild).toHaveBeenCalledTimes(1));
    ui.rerender(<WorkbenchMaterialManifestCard {...input} view={{ ...input.view, id: "m2", manifest: { ...input.view.manifest!, id: "m2" } }} />);
    expect(screen.getByRole("button", { name: /确认并开始分析/ })).toBeTruthy();
  });
  it("shows a revoked card without rendering cached private content", () => {
    const input = props(); input.view = { ...input.view, state: "revoked", manifest: null, canConfirm: false, invalidationReason: "source_unavailable" };
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByRole("alert").textContent).toContain("请重建后重新确认");
    expect(screen.queryByText("研究公开资料")).toBeNull();
    expect(screen.queryByRole("button", { name: /确认并开始分析/ })).toBeNull();
  });
  it("counts readable segments, whole files, report excerpts, leads and excluded evidence separately", () => {
    const input = props(), manifest = input.view.manifest!;
    manifest.mode = "local_skill";
    const file = manifest.materials[1];
    manifest.materials.push(
      { ...file, evidenceId: "segment", exclusionReason: null },
      { ...file, evidenceId: "whole", exclusionReason: null, locator: { ...file.locator, locationId: null } },
      { ...file, evidenceId: "report", sourceKey: "report_excerpt:1", exclusionReason: null },
      { ...file, evidenceId: "page", exclusionReason: null, locator: { ...file.locator, locationId: null, parseVersion: null } },
    );
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByText("可读正文 3 条 · 仅作线索 2 条 · 略过 1 条")).toBeTruthy();
    expect(screen.getByText(/可读段落 · 第 3 页 · location-1/)).toBeTruthy();
    expect(screen.getByText(/可读正文（自动选段）/)).toBeTruthy();
    expect(screen.getByText(/可读报告摘录/)).toBeTruthy();
    expect(screen.getByText(/已略过/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "确认并开始分析" })).toHaveProperty("disabled", false);
  });
  it("discloses ZDR and prevents confirmation when only leads and excluded items remain", () => {
    const input = props(); input.view.manifest!.mode = "local_skill"; input.view.unsupported = [];
    input.view.receipts[1].reason = "local_consumption_pending";
    render(<WorkbenchMaterialManifestCard {...input} />);
    expect(screen.getByText(/零留存（ZDR）模型端点/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("仅限本地");
    expect(screen.getByRole("button", { name: "确认并开始分析" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("没有可读取的正文");
    expect(screen.getByText(/等待授权分析，尚未消费/)).toBeTruthy();
    expect(screen.queryByText("本次仅检索公开资料，以下私有材料未传输、未消费")).toBeNull();
  });
});

it.each([
  ["already_confirmed", true], ["confirmation_required", true],
  ["request_key_conflict", false], ["billing_reconciliation_required", false], ["unknown_pending", false],
] as const)("only offers an explicit rebuild for eligible 409 reason %s", async (reason, rebuild) => {
  const input = props();
  input.onConfirm = vi.fn().mockRejectedValue(new AgentApiError("changed", "manifest_rebuild_required", 409, { details: { reason, rebuildRequired: true } }));
  render(<WorkbenchMaterialManifestCard {...input} />);
  fireEvent.click(screen.getByRole("button", { name: /确认并开始分析/ }));
  await screen.findByRole("alert");
  expect(!!screen.queryByRole("button", { name: "重建确认卡" })).toBe(rebuild);
  expect(input.onConfirm).toHaveBeenCalledTimes(1);
  expect(input.onRebuild).not.toHaveBeenCalled();
});
