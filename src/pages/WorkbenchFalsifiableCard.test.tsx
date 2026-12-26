// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import { AgentApiError } from "./workbench-agent-contracts";
import { judgmentFixture as fixture, judgmentEvidenceFixture as evidence } from "./workbench-project-judgments-fixtures";
import type { FalsifiableJudgmentCard } from "./workbench-research-contracts";

afterEach(cleanup);
const card = { ...fixture, readiness: "ready" as const, supportingEvidenceIds: [evidence.id] };
function setup(patch: Partial<FalsifiableJudgmentCard> = {}, save = vi.fn().mockResolvedValue(undefined)) {
  const remove = vi.fn().mockResolvedValue(undefined);
  const props = { card: { ...card, ...patch }, evidence: [evidence], onSave: save, onDelete: remove };
  const view = render(<WorkbenchFalsifiableCard {...props} />);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  return { ...view, save, remove, props };
}
describe("falsifiable judgment card", () => {
  it("blocks all missing route fields and experiment requirements with field errors", async () => {
    const { save } = setup({ route: {}, experiment: null, supportingEvidenceIds: [] });
    fireEvent.click(screen.getByRole("button", { name: "提交判断" }));
    expect(save).not.toHaveBeenCalled();
    for (const label of ["近邻后续工作缝隙", "原文页码证据", "打破的隐含前提", "核心壁垒", "仍待验证临界条件", "撤回假设条件", "基线", "干预", "指标", "判定规则"]) {
      expect(screen.getByLabelText(label).getAttribute("aria-invalid")).toBe("true");
      const description = screen.getByLabelText(label).getAttribute("aria-describedby");
      expect(document.getElementById(description!)?.getAttribute("role")).toBe("alert");
    }
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
  });
  it("saves an incomplete draft without filling in missing text", async () => {
    const { save } = setup({ route: {}, experiment: null, readiness: "draft" });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toMatchObject({ route: {}, readiness: "draft", experiment: { baseline: "", intervention: "" } });
  });
  it("submits all six fields and explicit experiment with the original revision", async () => {
    const { save } = setup();
    fireEvent.click(screen.getByRole("button", { name: "提交判断" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]).toMatchObject([{ route: card.route, experiment: card.experiment, readiness: "ready" }, card.revision]);
  });
  it("shows 409 conflict and preserves the author's edited text", async () => {
    const { save } = setup({}, vi.fn().mockRejectedValue(new AgentApiError("Conflict", "version_conflict", 409)));
    fireEvent.change(screen.getByLabelText("核心壁垒"), { target: { value: "my unsaved reasoning" } });
    fireEvent.click(screen.getByRole("button", { name: "提交判断" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("版本冲突"));
    expect((screen.getByLabelText("核心壁垒") as HTMLTextAreaElement).value).toBe("my unsaved reasoning");
    expect(save).toHaveBeenCalledOnce();
  });
  it("shows structured backend field errors", async () => {
    setup({}, vi.fn().mockRejectedValue(new AgentApiError("Invalid", "judgment_validation", 422, { details: { errors: [{ field: "route.coreBarrier", code: "required", message: "Evidence does not establish this barrier" }] } })));
    fireEvent.click(screen.getByRole("button", { name: "提交判断" }));
    await waitFor(() => expect(screen.getByText("Evidence does not establish this barrier")).toBeTruthy());
  });
  it("keeps scientific withdrawal separate from irreversible privacy erasure", async () => {
    const { save, remove } = setup();
    fireEvent.click(screen.getByRole("button", { name: "科学撤回（保留历史）" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].lifecycle).toBe("retracted");
    expect(remove).not.toHaveBeenCalled();
    await waitFor(() => expect((screen.getByRole("button", { name: "隐私彻底删除" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "隐私彻底删除" }));
    expect(remove).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "确认隐私删除" });
    expect(within(dialog).getByText(/无法恢复/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "隐私彻底删除" }));
    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(card.revision));
    await screen.findByText("此判断卡及其修订记录已永久删除。");
    expect(screen.queryByLabelText("核心壁垒")).toBeNull();
    expect(screen.queryByText("科学修订历史")).toBeNull();
  });
  it("reads only the requested card history when the user expands it and preserves read-only access", async () => {
    const revision = { ...card, revision: 2, needsReview: true, dependencyIssues: ["evidence_unlinked"] };
    const history = vi.fn().mockResolvedValueOnce({ items: [{ ...card, revision: 1, lifecycle: "superseded" }], nextCursor: "next" })
      .mockResolvedValueOnce({ items: [revision], nextCursor: null });
    const { container } = render(<WorkbenchFalsifiableCard card={revision} evidence={[evidence]} loadHistory={history} readOnly
      onSave={vi.fn()} onDelete={vi.fn()} />);
    expect(history).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click([...container.querySelectorAll("summary")].at(-1)!);
    await screen.findByRole("article");
    expect(history).toHaveBeenCalledWith(card.id, undefined);
    fireEvent.click(screen.getByRole("button", { name: "加载更多修订记录" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
    expect(history).toHaveBeenLastCalledWith(card.id, "next");
  });
  it("reconciles supporting pins outside the loaded page before saving", async () => {
    const lookup = vi.fn().mockResolvedValue([evidence]), save = vi.fn().mockResolvedValue(undefined);
    render(<WorkbenchFalsifiableCard card={card} evidence={[]} resolveEvidence={lookup} onSave={save} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存草稿" }));
    expect(lookup).toHaveBeenCalledWith([evidence.id]);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ supportingEvidenceIds: [evidence.id] }), card.revision));
  });
  it("resets unsaved fields on project/revision changes", () => {
    const { rerender, props } = setup();
    fireEvent.change(screen.getByLabelText("核心壁垒"), { target: { value: "old private draft" } });
    rerender(<WorkbenchFalsifiableCard {...props} card={{ ...card, id: "other", projectId: "another", revision: 2, route: { coreBarrier: "new project" } }} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect((screen.getByLabelText("核心壁垒") as HTMLTextAreaElement).value).toBe("new project");
    expect(screen.queryByText("old private draft")).toBeNull();
  });
});
