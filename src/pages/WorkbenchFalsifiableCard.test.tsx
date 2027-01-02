// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import { AgentApiError } from "./workbench-agent-contracts";
import { judgmentFixture as fixture, judgmentEvidenceFixture as evidence, matrixFixture } from "./workbench-project-judgments-fixtures";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";
import type { MatrixPage } from "./workbench-project-judgments-api";
import { researchValidator } from "./workbench-research-validator";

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
  it("shows the mechanism name as the card title", () => {
    render(<WorkbenchFalsifiableCard {...{ card: { ...card, mechanismKey: "路由均衡" }, evidence: [evidence], onSave: vi.fn(), onDelete: vi.fn() }} />);
    expect(screen.getByRole("heading", { name: "路由均衡" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "探新卡" })).toBeNull();
  });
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
  it("resets unsaved fields on project changes", () => {
    const { rerender, props } = setup();
    fireEvent.change(screen.getByLabelText("核心壁垒"), { target: { value: "old private draft" } });
    rerender(<WorkbenchFalsifiableCard {...props} card={{ ...card, id: "other", projectId: "another", revision: 2, route: { coreBarrier: "new project" } }} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect((screen.getByLabelText("核心壁垒") as HTMLTextAreaElement).value).toBe("new project");
    expect(screen.queryByText("old private draft")).toBeNull();
  });
});

describe("manual scientific evidence relations", () => {
  const seq: ProjectEvidenceItem = { ...evidence, id: "seq-v1", displayName: "SeqMoE", sourceKey: "arxiv:2609.12978", pinnedRevision: "v1", locator: { ...evidence.locator, section: "§8.3" } };
  const exact: ProjectEvidenceItem = { ...evidence, id: "exact-v1", displayName: "ExactMoE", sourceKey: "arxiv:exact", pinnedRevision: "v1" };
  function matrix(items: MatrixPage["items"] = []): MatrixPage { return { projectId: card.projectId, items, evidenceSections: {}, nextCursor: null }; }
  function unknown(id = exact.id) { return { ...matrixFixture, judgmentId: card.id, judgmentRevision: card.revision, evidenceId: id, relation: "unknown" as const, unknownReason: "EP 未测量" }; }

  it("manually moves a fixed-version source from support to counterevidence and saves unknown reasons using the existing schema", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<WorkbenchFalsifiableCard card={{ ...card, supportingEvidenceIds: [seq.id] }} evidence={[seq, exact]} matrix={matrix()}
      onSave={save} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    const seqRelation = screen.getByRole("combobox", { name: /证据关系 · SeqMoE/ });
    fireEvent.change(seqRelation, { target: { value: "refutes" } });
    fireEvent.change(screen.getByLabelText("机制名称"), { target: { value: "tag_lifecycle" } });
    fireEvent.change(screen.getByLabelText("科学状态"), { target: { value: "refuted" } });
    fireEvent.change(screen.getByRole("combobox", { name: /证据关系 · ExactMoE/ }), { target: { value: "unknown" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(save).not.toHaveBeenCalled(); expect(screen.getByRole("alert").textContent).toContain("未知原因");
    fireEvent.change(screen.getByRole("textbox", { name: /未知原因 · ExactMoE/ }), { target: { value: "EP 未测量" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const input = save.mock.calls[0][0] as WriteJudgment;
    expect(input).toMatchObject({ mechanismKey: "tag_lifecycle", supportingEvidenceIds: [], counterEvidenceIds: [seq.id], epistemicStatus: "refuted",
      mechanismEntries: [{ evidenceId: seq.id, relation: "refutes" }, { evidenceId: exact.id, relation: "unknown", unknownReason: "EP 未测量" }] });
    expect(researchValidator<WriteJudgment>("WriteJudgment")(input)).toBe(true);
    expect(save.mock.calls[0][1]).toBe(card.revision);
  });
  it("restores SeqMoE section 8.3 counterevidence and unknown relationships from persisted revision in a new session", () => {
    const props = { card: { ...card, revision: 2, supportingEvidenceIds: [], counterEvidenceIds: [seq.id], epistemicStatus: "refuted" as const }, evidence: [seq, exact],
      matrix: matrix([{ ...unknown(), judgmentRevision: 2 }]), onSave: vi.fn(), onDelete: vi.fn() };
    const first = render(<WorkbenchFalsifiableCard {...props} />); first.unmount();
    render(<WorkbenchFalsifiableCard {...structuredClone({ card: props.card, evidence: props.evidence, matrix: props.matrix })} onSave={props.onSave} onDelete={props.onDelete} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect((screen.getByRole("combobox", { name: /证据关系 · SeqMoE · v1 · §8.3/ }) as HTMLSelectElement).value).toBe("refutes");
    expect((screen.getByRole("textbox", { name: /未知原因 · ExactMoE/ }) as HTMLTextAreaElement).value).toBe("EP 未测量");
    expect(screen.getByText(/实验条件/)).toBeTruthy();
  });
  it("resolves support, counterevidence and unknown pins outside the evidence page before editing", async () => {
    const lookup = vi.fn().mockResolvedValue([evidence, seq, exact]);
    render(<WorkbenchFalsifiableCard card={{ ...card, counterEvidenceIds: [seq.id] }} evidence={[]} matrix={matrix([unknown()])}
      resolveEvidence={lookup} onSave={vi.fn()} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    await screen.findByRole("combobox", { name: /证据关系 · SeqMoE/ });
    expect(lookup).toHaveBeenCalledWith([evidence.id, seq.id, exact.id]);
    expect((screen.getByRole("combobox", { name: /证据关系 · SeqMoE/ }) as HTMLSelectElement).value).toBe("refutes");
  });
  it.each([undefined, { nextCursor: "more" }])("preserves server unknown relations when the matrix is absent or partial: %j", async partial => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<WorkbenchFalsifiableCard card={card} evidence={[evidence, exact]} matrix={partial ? { ...matrix([unknown()]), ...partial } : undefined}
      onSave={save} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    const select = screen.getByRole("combobox", { name: /证据关系 · ExactMoE/ });
    expect((within(select).getByRole("option", { name: "未知" }) as HTMLOptionElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(Object.hasOwn(save.mock.calls[0][0], "mechanismEntries")).toBe(false);
  });
  it("does not overwrite hidden unknown relations when a matrix arrives during an open draft", async () => {
    const save = vi.fn().mockResolvedValue(undefined), props = { card, evidence: [evidence, exact], onSave: save, onDelete: vi.fn() };
    const view = render(<WorkbenchFalsifiableCard {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    view.rerender(<WorkbenchFalsifiableCard {...props} matrix={matrix([unknown()])} />);
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(Object.hasOwn(save.mock.calls[0][0], "mechanismEntries")).toBe(false);
  });
  it("preserves conflict drafts across incoming revisions until the author explicitly replaces them", async () => {
    const save = vi.fn().mockRejectedValue(new AgentApiError("Conflict", "version_conflict", 409));
    const { props, rerender } = setup({}, save);
    fireEvent.change(screen.getByLabelText("核心壁垒"), { target: { value: "conflicting local draft" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await screen.findByRole("status");
    rerender(<WorkbenchFalsifiableCard {...props} card={{ ...props.card, revision: card.revision + 1, route: { ...card.route, coreBarrier: "new server revision" } }} />);
    expect((screen.getByLabelText("核心壁垒") as HTMLTextAreaElement).value).toBe("conflicting local draft");
    fireEvent.click(screen.getByRole("button", { name: "查看原稿" }));
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect((screen.getByLabelText("核心壁垒") as HTMLTextAreaElement).value).toBe("conflicting local draft");
    expect(save.mock.calls[0][1]).toBe(card.revision);
    fireEvent.click(screen.getByRole("button", { name: "放弃草稿并载入新修订" }));
    expect((screen.getByLabelText("核心壁垒") as HTMLTextAreaElement).value).toBe("new server revision");
    save.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][1]).toBe(card.revision + 1);
  });
  it("clears the editor and cached relations after an explicit permission denial", async () => {
    render(<WorkbenchFalsifiableCard card={{ ...card, counterEvidenceIds: [seq.id] }} evidence={[evidence, seq, exact]} matrix={matrix([unknown()])}
      onSave={vi.fn().mockRejectedValue(new AgentApiError("Revoked", "not_found", 404))} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    fireEvent.change(screen.getByLabelText("核心壁垒"), { target: { value: "private draft" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await screen.findByLabelText("判断来源不可用");
    expect(screen.queryByRole("textbox")).toBeNull(); expect(screen.queryByText(/SeqMoE/)).toBeNull();
    expect(screen.queryByText("科学修订历史")).toBeNull(); expect(screen.queryByText("EP 未测量")).toBeNull();
  });
  it("drops unsaved content on a source invalidation even if the scientific revision number is unchanged", () => {
    const { rerender, props } = setup();
    fireEvent.change(screen.getByLabelText("核心壁垒"), { target: { value: "private draft" } });
    rerender(<WorkbenchFalsifiableCard {...props} card={{ ...card, needsReview: true, claim: "", route: {}, supportingEvidenceIds: [], dependencyIssues: ["evidence_unlinked"] }} evidence={[]} />);
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect((screen.getByLabelText("核心壁垒") as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByText(/机制关系未知/)).toBeTruthy();
  });
  it("opens an existing note without inventing a noteId write field and excludes foreign project pins", async () => {
    const open = vi.fn(), save = vi.fn().mockResolvedValue(undefined);
    render(<WorkbenchFalsifiableCard card={{ ...card, noteId: "existing-note" }} evidence={[evidence, { ...seq, projectId: "foreign", displayName: "private foreign title" }]}
      onOpenNote={open} onSave={save} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "打开笔记" })); expect(open).toHaveBeenCalledWith("existing-note");
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect(screen.queryByText(/private foreign title/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" })); await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(Object.hasOwn(save.mock.calls[0][0], "noteId")).toBe(false);
  });
  it("rejects a mechanism name that violates the existing identifier contract even for a draft", () => {
    const { save } = setup();
    fireEvent.change(screen.getByLabelText("机制名称"), { target: { value: "device mapping" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    expect(save).not.toHaveBeenCalled(); expect(screen.getByLabelText("机制名称").getAttribute("aria-invalid")).toBe("true");
  });
  it("clears already loaded history when a later history page reports source revocation", async () => {
    const history = vi.fn().mockResolvedValueOnce({ items: [{ ...card, lifecycle: "superseded", claim: "private old revision" }], nextCursor: "next" })
      .mockRejectedValueOnce(new AgentApiError("Revoked", "forbidden", 403));
    const view = render(<WorkbenchFalsifiableCard card={{ ...card, revision: 2 }} evidence={[evidence]} loadHistory={history} onSave={vi.fn()} onDelete={vi.fn()} />);
    fireEvent.click([...view.container.querySelectorAll("summary")].at(-1)!);
    await screen.findByText("private old revision");
    fireEvent.click(screen.getByRole("button", { name: "加载更多修订记录" }));
    await screen.findByLabelText("判断来源不可用");
    expect(screen.queryByText("private old revision")).toBeNull(); expect(screen.queryByRole("article")).toBeNull();
  });
});
