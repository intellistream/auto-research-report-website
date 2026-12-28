// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, PrivateNoteItem, ResearchCard, StructuredReferenceChip } from "./workbench-agent-contracts";
import { AgentApiError } from "./workbench-agent-contracts";
import type { Study } from "./workbench-api";
import { ResearchConfirmCard } from "./WorkbenchAgentToolCard";
import WorkbenchDeepResearchMaterials, { deepReceiptLabel, DeepResearchMaterialReceipts } from "./WorkbenchDeepResearchMaterials";
import { createDeepMaterialManifest, deepMaterialError, loadDeepMaterialChoices, manifestChoices, type DeepMaterialsClient } from "./workbench-deep-materials";
import { materialManifestFixture } from "./workbench-material-manifest-fixtures";
import type { MaterialManifestView, ProjectEvidenceItem } from "./workbench-research-contracts";

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const stamp = "2026-12-29T00:00:00Z";
const projects = [{ id: "p1", name: "项目一" }, { id: "p2", name: "项目二" }] as Study[];
const view = (): MaterialManifestView => structuredClone(materialManifestFixture);
function card(patch: Partial<ResearchCard> = {}): ResearchCard {
  const draft = { projectId: "p1", query: "研究公开资料", days: 7 as const };
  return { ...draft, draft, callId: "c1", sessionId: "s1", turnId: "t1", toolName: "research_query", createdAt: 1,
    status: "pending_confirmation", draftVersion: 1, authzVersion: 1, argumentsDigest: "args", confirmationHash: "hash",
    confirmationExpiresAt: 4102444800, researchIdempotencyKey: "key", manifestId: "m1", manifestRevision: 1, manifestDigest: "a".repeat(64),
    quota: { charged: 0, active: 0, dailyGenerationLimit: 5, activeJobLimit: 2, remainingDaily: 5, remainingActive: 2,
      day: "2026-12-29", resetsAt: stamp, timezone: "Asia/Shanghai" }, ...patch };
}
function evidence(id: string, revision = "parse-v1"): ProjectEvidenceItem {
  return { id, projectId: "p1", displayName: "同名.pdf", sourceKey: `local_file:${id}`, pinnedRevision: revision, kind: "local_file",
    locator: { page: 3, locationId: null, section: null, parseVersion: revision },
    paperIdentity: { arxivId: null, version: null, prKey: null, baseSha: null, headSha: null, checkedAt: null },
    readDepth: "sections", evidenceLevel: null, conditions: {}, limitations: [], revision: 1 };
}
function message(id: string, patch: Partial<AgentMessage> = {}): AgentMessage {
  return { messageId: `${id}:user`, turnId: id, sessionId: "s1", role: "user", body: `作者原文 ${id}`, sourceRefs: [], createdAt: stamp, ...patch };
}
function note(id: string, projectId = "p1"): PrivateNoteItem {
  return { noteId: id, externalNoteId: id, sourceApp: "notes", version: 3, operation: "upsert", visibility: "private", projectId,
    target: { reportId: "report", sectionId: "intro", anchor: "a", title: "固定笔记" }, highlightText: "私人划线", noteMarkdown: "私人笔记正文",
    tags: [], color: "none", createdAt: stamp, updatedAt: stamp, indexState: "indexed" };
}
function loader(patch: Partial<Parameters<typeof loadDeepMaterialChoices>[0]> = {}) {
  return { projectId: "p1", sessionId: "s1", references: [], messages: [], signal: new AbortController().signal,
    evidence: { list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }) },
    notes: { listItems: vi.fn().mockResolvedValue({ items: [], hasMore: false, nextCursor: null }) }, ...patch };
}
function client(bound = view()): DeepMaterialsClient {
  return { get: vi.fn().mockResolvedValue(bound), load: vi.fn().mockResolvedValue(manifestChoices(bound)) };
}

describe("deep material selection transport", () => {
  it("keeps same-name files on separate pins, paginates notes and excludes other projects and assistant drafts", async () => {
    const input = loader({
      references: [{ id: "ref", kind: "local_file", fileId: "f1", parseVersion: "v1", page: 3, label: "同名.pdf" }],
      evidence: { list: vi.fn().mockResolvedValue({ items: [evidence("f1", "v1"), evidence("f2", "v2")], nextCursor: null }) },
      notes: { listItems: vi.fn().mockResolvedValueOnce({ items: [note("n1"), note("foreign", "p2")], hasMore: true, nextCursor: "next" })
        .mockResolvedValueOnce({ items: [note("n2")], hasMore: false, nextCursor: null }) },
      messages: [message("failed-turn"), message("assistant", { role: "assistant", body: "未完成的助手稿" }),
        message("foreign", { sessionId: "s2" }), message("redacted", { sourceRedacted: true }), message("not-original", { messageId: "legacy-id" })],
    });
    const items = await loadDeepMaterialChoices(input);
    expect(items.map(item => item.selection.evidenceId)).toEqual(["f1", "f2", "n1", "n2", "failed-turn:user"]);
    expect(items.map(item => item.selection.selected)).toEqual([true, false, false, false, false]);
    expect(items[4].selection.pinnedRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(input.notes.listItems).toHaveBeenLastCalledWith({ projectId: "p1", cursor: "next", limit: 100 }, input.signal);
  });
  it("does not silently ignore a selected version that is no longer available", async () => {
    const items = await loadDeepMaterialChoices(loader({ references: [
      { id: "stale", kind: "note", noteId: "n1", noteVersion: "2", label: "旧笔记" },
    ], notes: { listItems: vi.fn().mockResolvedValue({ items: [note("n1")], hasMore: false, nextCursor: null }) } }));
    expect(items.find(item => item.selection.selected)).toMatchObject({ unavailable: true, label: "旧笔记" });
    const create = vi.fn(), add = vi.fn();
    await expect(createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), items, new AbortController().signal)).rejects.toMatchObject({ code: "source_unavailable" });
    expect(create).not.toHaveBeenCalled();
  });
  it("holds a re-parsed file on the old selection until the user explicitly chooses the new version", async () => {
    const items = await loadDeepMaterialChoices(loader({ references: [
      { id: "local:f1", kind: "local_file", fileId: "f1", parseVersion: "parse-v1", page: 3, label: "旧文件" },
    ], evidence: { list: vi.fn().mockResolvedValue({ items: [evidence("f1", "parse-v2")], nextCursor: null }) } }));
    expect(items[0].selection).toMatchObject({ pinnedRevision: "parse-v2", selected: false });
    expect(items[1]).toMatchObject({ unavailable: true, selection: { pinnedRevision: "parse-v1", selected: true } });
  });
  it("sends explicit exclusions and author confirmation with no prose or source fingerprints", async () => {
    const items = await loadDeepMaterialChoices(loader({ messages: [message("t1"), message("t2")],
      notes: { listItems: vi.fn().mockResolvedValue({ items: [note("n1")], hasMore: false, nextCursor: null }) } }));
    items[1].selection.selected = true;
    const create = vi.fn().mockResolvedValue(view()), add = vi.fn();
    await createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), items, new AbortController().signal);
    const body = create.mock.calls[0][1];
    expect(body.selections).toMatchObject([
      { kind: "project_note", evidenceId: "n1", pinnedRevision: "3", selected: false },
      { kind: "author_fact", evidenceId: "t1:user", selected: true, confirmAuthor: true },
      { kind: "author_fact", evidenceId: "t2:user", selected: false },
    ]);
    expect(body.selections[2]).not.toHaveProperty("confirmAuthor");
    expect(JSON.stringify(body)).not.toMatch(/作者原文|私人笔记正文|私人划线|contentDigest|textDigest|label/);
    expect(add).not.toHaveBeenCalled();
  });
  it("pins a selected file range only when preparing the manifest", async () => {
    const ref: StructuredReferenceChip = { id: "local:file", kind: "local_file", fileId: "file", parseVersion: "parse-2", page: 5, label: "未关联.pdf" };
    const choices = await loadDeepMaterialChoices(loader({ references: [ref] }));
    const add = vi.fn().mockResolvedValue(evidence("pinned", "parse-2")), create = vi.fn().mockResolvedValue(view());
    await createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), choices, new AbortController().signal);
    expect(add.mock.calls[0][1]).toEqual({ kind: "local_file", sourceKey: "local_file:file", pinnedRevision: "parse-2",
      locator: { page: 5, locationId: null, section: null, parseVersion: "parse-2" } });
    expect(create.mock.calls[0][1].selections[0]).toEqual({ evidenceId: "pinned", pinnedRevision: "parse-2", expectedUse: "private_context", selected: true });
  });
  it.each(["material_too_large", "material_budget_exceeded", "missing_page", "missing_segment"])("shows a bounded recovery for %s without echoing private diagnostics", code => {
    const text = deepMaterialError(new AgentApiError("secret private body", code, 422));
    expect(text).not.toContain("secret"); expect(text).toMatch(/范围|超限/);
  });
});

describe("deep research confirmation", () => {
  it("keeps an unassigned empty draft clean and preserves the legacy no-material start", () => {
    const api = client(), start = vi.fn();
    render(<ResearchConfirmCard card={{ projectId: "", query: "研究公开资料", days: 7 }} projects={projects} standalone materialsClient={api}
      onStart={start} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(api.load).not.toHaveBeenCalled(); expect(api.get).not.toHaveBeenCalled(); expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "目标项目" }), { target: { value: "p1" } });
    expect((screen.getByRole("button", { name: "选择研究材料" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/先将对话归属到目标项目/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    expect(start).toHaveBeenCalledExactlyOnceWith({ projectId: "p1", query: "研究公开资料", days: 7 });
  });
  it("preserves the legacy public report citation path without implying private material inheritance", () => {
    const start = vi.fn(), api = client();
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "研究公开资料", days: 7 }} projects={projects} standalone={false} materialsClient={api}
      materialReferences={[{ id: "r", kind: "report", reportId: "r1", label: "已有报告" }]} onStart={start} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "开始研究" })); expect(start).toHaveBeenCalledTimes(1); expect(api.load).not.toHaveBeenCalled();
  });
  it("requires a separate prepare action and explicit author selection before any paid confirmation", async () => {
    const api = client(), prepare = vi.fn(), start = vi.fn(), confirm = vi.fn();
    api.load = vi.fn().mockResolvedValue([{ label: "作者原事实", range: "作者原消息", selection: {
      kind: "author_fact", evidenceId: "t:user", pinnedRevision: "b".repeat(64), expectedUse: "private_context", selected: false,
    } }]);
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "研究公开资料", days: 7 }} projects={projects} standalone={false}
      materialsClient={api} onPrepare={prepare} onStart={start} onConfirm={confirm} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "选择研究材料" }));
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    expect(confirm).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    expect(prepare.mock.calls[0][0].materialChoices[0].selection).toMatchObject({ selected: true, confirmAuthor: true });
    expect(api.get).not.toHaveBeenCalled();
  });
  it("restores the bound manifest and real not-sent receipt on reconnect without confirming", async () => {
    const api = client(), confirm = vi.fn();
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onConfirm={confirm} onCancel={vi.fn()} />);
    await screen.findByText(/当前研究引擎不支持私有材料/);
    expect(screen.getAllByText(/未发送/).length).toBeGreaterThan(0); expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "开始研究" }));
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ projectId: "p1", query: "研究公开资料", days: 7 });
  });
  it("locks confirmation after a choice edit and retains both versions for rebuilding", async () => {
    const api = client(), prepare = vi.fn(), confirm = vi.fn();
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onPrepare={prepare} onConfirm={confirm} onCancel={vi.fn()} />);
    const boxes = await screen.findAllByRole("checkbox"); fireEvent.click(boxes[1]);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    expect(prepare.mock.calls[0][0].materialChoices.map((item: { selection: { selected: boolean } }) => item.selection.selected)).toEqual([true, false]);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("permits rebuilding a revoked manifest but never retries confirmation", async () => {
    const revoked = { ...view(), manifest: null, state: "revoked" as const, canConfirm: false, revision: 2, invalidationReason: "source_revision_changed" };
    const api = client(revoked), confirm = vi.fn(), prepare = vi.fn();
    api.load = vi.fn().mockResolvedValue(manifestChoices(view()));
    render(<ResearchConfirmCard card={card({ rebuildRequired: true, confirmationHash: "" })} projects={projects} standalone={false}
      materialsClient={api} onPrepare={prepare} onConfirm={confirm} onCancel={vi.fn()} />);
    await waitFor(() => expect((screen.getByRole("button", { name: "核对材料并生成确认卡" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "开始研究" })); expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" })); expect(prepare).toHaveBeenCalledTimes(1);
  });
  it("rejects a mismatched manifest scope with a safe message and no automatic retry", async () => {
    const api = client({ ...view(), projectId: "p2" });
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByRole("alert"); expect(api.load).not.toHaveBeenCalled(); expect(api.get).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("does not load or bind another project's material when only the report destination changes", async () => {
    const api = client(), prepare = vi.fn();
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} materialsProjectId="p2"
      onPrepare={prepare} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(api.load).not.toHaveBeenCalled(); expect(api.get).not.toHaveBeenCalled();
    expect(screen.getByText(/先将对话归属到目标项目/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
  });
  it("rejects a four-skill manifest on the separate deep-research path", async () => {
    const bound = view(); bound.manifest!.mode = "local_skill";
    const api = client(bound);
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByRole("alert"); expect(api.load).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("ignores a late material read from the previous project even if transport ignores abort", async () => {
    let resolve!: (value: ReturnType<typeof manifestChoices>) => void;
    const api = client();
    api.load = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockResolvedValue([]);
    const onChange = vi.fn();
    const rendered = render(<WorkbenchDeepResearchMaterials projectId="p1" sessionId="s1" references={[]} client={api} onChange={onChange} />);
    rendered.rerender(<WorkbenchDeepResearchMaterials projectId="p2" sessionId="s2" references={[]} client={api} onChange={onChange} />);
    await act(async () => { resolve([{ ...manifestChoices(view())[0], label: "前项目私密数据" }]); });
    expect(screen.queryByText("前项目私密数据")).toBeNull();
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "p2", choices: [], ready: true })));
  });
});

it("reports consumption only for a matching text digest, including after confirmation", async () => {
  const bound = view(), item = bound.manifest!.materials[1]; item.textDigest = "f".repeat(64);
  expect(deepReceiptLabel(item)).toMatch(/尚无/);
  expect(deepReceiptLabel(item, { ...bound.receipts[1], status: "consumed", consumedDigest: "e".repeat(64) })).toMatch(/尚未核实/);
  expect(deepReceiptLabel(item, { ...bound.receipts[1], status: "consumed", consumedDigest: item.textDigest })).toMatch(/已消费/);
  expect(deepReceiptLabel({ ...item, selected: false }, { ...bound.receipts[1], status: "consumed", consumedDigest: item.textDigest })).toMatch(/尚未核实/);
  const api = client(bound);
  render(<DeepResearchMaterialReceipts client={api} card={card({ status: "confirmed" })} />);
  await screen.findByText(/当前研究引擎不支持私有材料/);
  expect(api.get).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "刷新材料回执" }));
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
});
