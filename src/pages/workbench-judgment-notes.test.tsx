// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SourceVerification } from "./WorkbenchJudgmentSourceLink";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import { judgmentFixture, judgmentEvidenceFixture } from "./workbench-project-judgments-fixtures";
import { AgentApiError } from "./workbench-agent-contracts";
import { readJudgmentNotes, type JudgmentNote } from "./workbench-judgment-notes";
import { researchValidator } from "./workbench-research-validator";
import type { FalsifiableJudgmentCard, WriteJudgment } from "./workbench-research-contracts";

afterEach(cleanup);
const pin = judgmentEvidenceFixture;
const base = { ...judgmentFixture, supportingEvidenceIds: [pin.id], readiness: "ready" as const };
const note = (id = "note-1", version = 1): JudgmentNote => ({ noteId: id, externalNoteId: id, sourceApp: "workbench", version,
  visibility: "private", operation: "upsert", indexState: "indexed", projectId: base.projectId, createdAt: "2026-12-29T00:00:00Z",
  updatedAt: "2026-12-29T00:00:00Z", target: { fileId: "file", parseVersion: "parse-v1", locationId: "loc-3" },
  highlightText: "", noteMarkdown: "项目笔记 " + id, color: "none", tags: [] });
function setup(card: FalsifiableJudgmentCard = base, loadNotes = vi.fn().mockResolvedValue([note()]), save = vi.fn().mockResolvedValue(undefined)) {
  const props = { card, evidence: [pin], loadNotes, onSave: save, onDelete: vi.fn() };
  const view = render(<WorkbenchFalsifiableCard {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  return { ...view, props, loadNotes, save };
}
async function load() {
  fireEvent.click(screen.getByRole("button", { name: "读取项目笔记" }));
  await screen.findByRole("button", { name: "刷新项目笔记" });
}
function choose(id: string, version: number) { fireEvent.change(screen.getByLabelText("笔记关系"), { target: { value: JSON.stringify([id, version]) } }); }

describe("Notes link contracts", () => {
  it("loads every project-only Notes page, including an empty page, and excludes inaccessible notes", async () => {
    const api = { listItems: vi.fn().mockResolvedValueOnce({ items: [], hasMore: true, nextCursor: "next" })
      .mockResolvedValueOnce({ items: [note(), { ...note("gone"), sourceDeleted: true }], hasMore: false, nextCursor: null }) };
    expect(await readJudgmentNotes(api, base.projectId, new AbortController().signal)).toEqual([note()]);
    expect(api.listItems.mock.calls[0][0]).toMatchObject({ projectId: base.projectId, limit: 100 });
    expect(api.listItems.mock.calls[0][0]).not.toHaveProperty("sessionId");
    expect(api.listItems.mock.calls[1][0].cursor).toBe("next");
  });
  it.each(["foreign", "duplicate", "cursor", "missing linked note"])("rejects %s without returning cached bodies", async mode => {
    const items = mode === "foreign" ? [{ ...note(), projectId: "other" }] : mode === "duplicate" ? [note(), note()] : [note()];
    const api = { listItems: vi.fn().mockResolvedValue({ items, hasMore: mode === "cursor", nextCursor: mode === "cursor" ? "same" : null }) };
    await expect(readJudgmentNotes(api, base.projectId, new AbortController().signal, mode === "missing linked note" ? "missing" : undefined)).rejects.toThrow();
  });
  it("sends the selected noteId and its observed version through the exact imported write schema", async () => {
    const { save } = setup(); await load(); choose("note-1", 1);
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const input = save.mock.calls[0][0] as WriteJudgment;
    expect(input).toMatchObject({ noteId: "note-1", expectedNoteVersion: 1 });
    expect(researchValidator<WriteJudgment>("WriteJudgment")(input)).toBe(true);
    expect(save.mock.calls[0][1]).toBe(base.revision);
  });
  it("retains an existing link by omission and checks its version only after reading it", async () => {
    const { save } = setup({ ...base, noteId: "note-1" }); await load();
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toMatchObject({ expectedNoteVersion: 1 });
    expect(save.mock.calls[0][0]).not.toHaveProperty("noteId");
  });
  it("does not invent a version when preserving a note without reading it", async () => {
    const { save } = setup({ ...base, noteId: "note-1" });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).not.toHaveProperty("noteId");
    expect(save.mock.calls[0][0]).not.toHaveProperty("expectedNoteVersion");
  });
  it("detaches with explicit null and no stale expectedNoteVersion", async () => {
    const { save } = setup({ ...base, noteId: "note-1" }); await load();
    fireEvent.change(screen.getByLabelText("笔记关系"), { target: { value: "clear" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].noteId).toBeNull(); expect(save.mock.calls[0][0]).not.toHaveProperty("expectedNoteVersion");
  });
  it("keeps a note-version conflict draft until the author explicitly selects the refreshed version", async () => {
    const api = vi.fn().mockResolvedValue([note()]), save = vi.fn().mockRejectedValue(new AgentApiError("Conflict", "version_conflict", 409));
    setup(base, api, save); await load(); choose("note-1", 1);
    const claim = screen.getByLabelText("判断内容") as HTMLTextAreaElement;
    fireEvent.change(claim, { target: { value: "保留作者草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" })); await screen.findByRole("status");
    api.mockResolvedValue([note("note-1", 2)]);
    fireEvent.click(screen.getByRole("button", { name: "刷新项目笔记" }));
    await screen.findByRole("option", { name: "项目笔记 note-1 · v2" });
    expect(screen.getByLabelText("判断内容")).toBe(claim); expect(claim.value).toBe("保留作者草稿");
    expect((screen.getByLabelText("笔记关系") as HTMLSelectElement).value).toBe(JSON.stringify(["note-1", 1]));
    choose("note-1", 2); save.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0]).toMatchObject({ expectedNoteVersion: 2, claim: "保留作者草稿" });
    expect(save.mock.calls[1][1]).toBe(base.revision);
  });
  it.each([403, 404, 410])("clears note bodies, selections and the entire draft on %i", async status => {
    const { loadNotes } = setup({ ...base, noteId: "note-1" }); await load();
    loadNotes.mockRejectedValue(new AgentApiError("Revoked", "not_found", status));
    fireEvent.click(screen.getByRole("button", { name: "刷新项目笔记" }));
    await screen.findByLabelText("判断来源不可用");
    expect(screen.queryByText(/项目笔记 note-1/)).toBeNull(); expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("科学修订历史")).toBeNull();
  });
  it("ignores a late notes result after switching project and keeps note content inert", async () => {
    let resolve!: (items: JudgmentNote[]) => void;
    const { props, rerender } = setup(base, vi.fn().mockImplementation(() => new Promise(done => { resolve = done; })));
    fireEvent.click(screen.getByRole("button", { name: "读取项目笔记" }));
    rerender(<WorkbenchFalsifiableCard {...props} card={{ ...base, projectId: "another", id: "another" }} />);
    await act(async () => resolve([{ ...note(), noteMarkdown: "<script>private()</script>" }]));
    expect(screen.queryByText(/private\(\)/)).toBeNull(); expect(document.querySelector("script")).toBeNull();
  });
  it("opens the note's exact source version and location without changing its relationship", async () => {
    const onOriginal = vi.fn(), save = vi.fn();
    const verify = vi.fn().mockResolvedValue(undefined);
    render(<SourceVerification.Provider value={verify}><WorkbenchFalsifiableCard card={base} evidence={[pin]} loadNotes={vi.fn().mockResolvedValue([note()])}
      onOriginal={onOriginal} onSave={save} onDelete={vi.fn()} /></SourceVerification.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "修订" })); await load(); choose("note-1", 1);
    fireEvent.click(screen.getByRole("button", { name: "打开笔记原文" }));
    expect(verify).toHaveBeenCalledWith(note(), base.id, base.revision);
    await waitFor(() => expect(onOriginal).toHaveBeenCalledWith({ fileId: "file", parseVersion: "parse-v1", locationId: "loc-3" }));
    expect(save).not.toHaveBeenCalled();
  });
});

describe("every selected support and counter must have a locator", () => {
  const bad = { ...pin, id: "no-location", displayName: "缺定位材料", pinnedRevision: "v3", locator: { page: null, section: null, locationId: null, parseVersion: null } };
  it.each((["hypothesis", "supported_in_scope", "refuted", "inconclusive"] as const).flatMap(status => [false, true].map(opposite => ({ status, opposite }))))
   ("blocks mixed $status evidence (opposite=$opposite) and still permits an unready candidate draft", async ({ status, opposite }) => {
      const direction = status === "refuted" ? "counter" : "support";
      const badDirection = opposite ? direction === "counter" ? "support" : "counter" : direction;
      const supporting = direction === "support" ? [pin.id] : [], counters = direction === "counter" ? [pin.id] : [];
      (badDirection === "support" ? supporting : counters).push(bad.id);
      const save = vi.fn().mockResolvedValue(undefined);
      render(<WorkbenchFalsifiableCard card={{ ...base, epistemicStatus: status, supportingEvidenceIds: supporting, counterEvidenceIds: counters }} evidence={[pin, bad]} onSave={save} onDelete={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "修订" })); fireEvent.click(screen.getByRole("button", { name: "提交判断" }));
      expect(save).not.toHaveBeenCalled();
      const row = screen.getByText(/缺定位材料 · v3/).closest(".wb-judgment-evidence") as HTMLElement;
      expect(within(row).getByRole("alert").textContent).toContain(badDirection === "counter" ? "反证" : "支持证据");
      expect(within(row).getByRole("alert").textContent).toContain("定位");
      if (status === "supported_in_scope") fireEvent.change(screen.getByLabelText("科学状态"), { target: { value: "hypothesis" } });
      fireEvent.click(screen.getByRole("button", { name: "保存草稿" })); await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0][0].readiness).toBe("draft");
    });
  it.each(["refuted", "inconclusive"] as const)("accepts only located counterevidence for ready %s", async status => {
    const { save } = setup({ ...base, epistemicStatus: status, supportingEvidenceIds: [], counterEvidenceIds: [pin.id] });
    fireEvent.click(screen.getByRole("button", { name: "提交判断" })); await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toMatchObject({ readiness: "ready", supportingEvidenceIds: [], counterEvidenceIds: [pin.id] });
  });
  it("keeps a bracket-indexed backend field error beside its exact selected source", async () => {
    const save = vi.fn().mockRejectedValue(new AgentApiError("Invalid", "judgment_validation", 422, { details: { errors: [{ field: "supportingEvidenceIds[0]", code: "support_locator_required", message: "此支持来源定位已失效" }] } }));
    setup(base, vi.fn(), save); fireEvent.click(screen.getByRole("button", { name: "提交判断" }));
    expect((await screen.findByText("此支持来源定位已失效")).closest(".wb-judgment-evidence")).toBeTruthy();
  });
});
