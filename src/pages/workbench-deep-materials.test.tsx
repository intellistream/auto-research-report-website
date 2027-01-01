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
import { WorkbenchNotesApi } from "./workbench-notes-api";
import realNotes from "./workbench-deep-material-notes-fixture.json";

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
    tags: [], color: "none", createdAt: stamp, updatedAt: stamp, indexState: "pending" };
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
    items[0].recordExclusion = true; items[2].recordExclusion = true;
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
  it("accepts the actual Notes PUT/list pending response and excludes a highlight without independent note prose", async () => {
    const original = realNotes.items[0];
    const notes = new WorkbenchNotesApi({ getCsrfToken: () => "csrf", onAuthLost: vi.fn() }, {
      fetchImpl: vi.fn().mockResolvedValue(new Response(JSON.stringify(realNotes), { headers: { "Content-Type": "application/json" } })),
    });
    const choices = await loadDeepMaterialChoices(loader({ projectId: original.projectId, notes, references: [
      { id: "note", kind: "note", noteId: original.noteId, noteVersion: "1", label: "合法项目笔记" },
    ] }));
    expect(choices).toHaveLength(1);
    expect(choices[0]).toMatchObject({ selection: { kind: "project_note", evidenceId: original.noteId, pinnedRevision: "1", selected: true } });
    expect(choices[0].unavailable).not.toBe(true);
    const create = vi.fn().mockResolvedValue(view()), add = vi.fn();
    await createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), choices, new AbortController().signal);
    expect(create.mock.calls[0][1].selections).toHaveLength(1);
    expect(JSON.stringify(create.mock.calls[0][1])).not.toMatch(/my note|Private highlighted/);
  });
  it.each([
    { projectId: "p2" }, { sourceUnavailable: true }, { sourceDeleted: true }, { sourceState: "scope_unavailable" },
    { indexState: "deleted" }, { noteMarkdown: " \n " }, { version: 0 }, { deletedAt: stamp },
  ])("keeps unavailable or non-readable pending notes out of the candidates: %j", async patch => {
    const choices = await loadDeepMaterialChoices(loader({ notes: { listItems: vi.fn().mockResolvedValue({
      items: [{ ...note("n1"), ...patch }], hasMore: false, nextCursor: null,
    }) } }));
    expect(choices).toEqual([]);
  });
  it("does not submit untouched author candidates that the server may be unable to validate", async () => {
    const choices = await loadDeepMaterialChoices(loader({ messages: [message("legacy")] }));
    const create = vi.fn().mockResolvedValue(view()), add = vi.fn();
    await createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), choices, new AbortController().signal);
    expect(create.mock.calls[0][1].selections).toEqual([]);
    expect(add).not.toHaveBeenCalled();
    choices[0].selection.selected = true;
    create.mockRejectedValueOnce(new AgentApiError("", "original_message_unavailable", 409));
    await expect(createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), choices, new AbortController().signal))
      .rejects.toMatchObject({ code: "original_message_unavailable" });
    expect(create.mock.calls[1][1].selections[0]).toMatchObject({ evidenceId: "legacy:user", selected: true, confirmAuthor: true });
  });
  it.each(["material_too_large", "material_budget_exceeded", "missing_page", "missing_segment"])("shows a bounded recovery for %s without echoing private diagnostics", code => {
    const text = deepMaterialError(new AgentApiError("secret private body", code, 422));
    expect(text).not.toContain("secret"); expect(text).toMatch(/范围|超限/);
  });
});

describe("deep research confirmation", () => {
  it("keeps selections visible when explicitly switching a disabled private draft back to public, requiring a new manifest", async () => {
    const api = client(), prepare = vi.fn();
    api.load = vi.fn().mockResolvedValue([{ label: "已固定私有文件", range: "第 3 页", selection: {
      evidenceId: "private", pinnedRevision: "parse-v1", expectedUse: "private_context", selected: true,
    } }]);
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "公开题目", days: 7, materialMode: "private",
      privateError: "私有研究尚未启用，材料未送。" }} projects={projects} standalone={false} materialsProjectId="p1" sessionId="s1"
      materialsClient={api} onPrepare={prepare} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByRole("checkbox", { name: /已固定私有文件/ });
    fireEvent.click(screen.getByRole("radio", { name: /仅公开检索/ }));
    expect((screen.getByRole("checkbox", { name: /已固定私有文件/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    expect(prepare).toHaveBeenCalledTimes(1); expect(prepare.mock.calls[0][0].materialChoices).toHaveLength(1);
    expect(prepare.mock.calls[0][0].materialMode).toBeUndefined();
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
  });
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
    api.load = vi.fn().mockResolvedValue([{ label: "作者原事实", fullText: "作者原事实", range: "作者原消息", selection: {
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
  it("keeps an unchecked unpinned file local and does not create or remove evidence on cancel", async () => {
    const choices = await loadDeepMaterialChoices(loader({ references: [
      { id: "f", kind: "local_file", fileId: "unbound", parseVersion: "v1", label: "未固定文件" },
    ] }));
    const api = client(), prepare = vi.fn(), cancel = vi.fn(), add = vi.fn(), remove = vi.fn(), create = vi.fn().mockResolvedValue(view());
    api.load = vi.fn().mockResolvedValue(choices);
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "研究公开资料", days: 7 }} projects={projects} standalone={false}
      materialsClient={api} onPrepare={prepare} onConfirm={vi.fn()} onCancel={cancel} />);
    fireEvent.click(screen.getByRole("button", { name: "选择研究材料" }));
    const checkbox = await screen.findByRole("checkbox", { name: /未固定文件/ }); fireEvent.click(checkbox);
    expect(screen.getByText(/本次不使用，不写入项目证据/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    const evidenceClient = { add, remove };
    await createDeepMaterialManifest({ evidence: evidenceClient, manifests: { create } }, "s1", card(), prepare.mock.calls[0][0].materialChoices, new AbortController().signal);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(add).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][1].selections).toEqual([]);
  });
  it("shows the entire long author statement before authorizing its complete pinned bytes", async () => {
    const body = "A".repeat(120) + " 禁止使用后文";
    const choices = await loadDeepMaterialChoices(loader({ messages: [message("long", { body })] }));
    const api = client(), prepare = vi.fn(), create = vi.fn().mockResolvedValue(view()), add = vi.fn();
    api.load = vi.fn().mockResolvedValue(choices);
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "研究公开资料", days: 7 }} projects={projects} standalone={false}
      materialsClient={api} onPrepare={prepare} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "选择研究材料" }));
    const expand = await screen.findByText(/核对完整原消息/); fireEvent.click(expand);
    expect(screen.getByText(body).closest("details")?.open).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /确认整条原消息/ }));
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    await createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), prepare.mock.calls[0][0].materialChoices, new AbortController().signal);
    expect(create.mock.calls[0][1].selections[0]).toMatchObject({ pinnedRevision: choices[0].selection.pinnedRevision, confirmAuthor: true });
    expect(JSON.stringify(create.mock.calls[0][1])).not.toContain(body);
    expect(screen.getByRole("note").textContent).toMatch(/只检索公开资料.*未传输、未消费/);
  });
  it("requires the original full text for a restored author item and retains explicit fixed exclusions", async () => {
    const bound = view(); bound.manifest!.materials[0].selected = false;
    const author = (await loadDeepMaterialChoices(loader({ messages: [message("old")] })))[0];
    bound.manifest!.materials[1] = { ...bound.manifest!.materials[1], kind: "author_fact", evidenceId: "old:user", pinnedRevision: author.selection.pinnedRevision };
    const api = client(bound), confirm = vi.fn(), prepare = vi.fn(), cancel = vi.fn(); api.load = vi.fn().mockResolvedValue([]);
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api}
      onConfirm={confirm} onPrepare={prepare} onCancel={cancel} />);
    await screen.findByText(/原消息全文暂不可核对/);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/取消只取消研究卡，固定证据仍保留/)).toBeTruthy();
    expect(manifestChoices(bound)[0].recordExclusion).toBe(true);
    api.load = vi.fn().mockResolvedValue([author]); fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await screen.findByText(/核对完整原消息/);
    await waitFor(() => expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "取消" })); expect(cancel).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled();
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

describe("unsaved deep material choices", () => {
  it("keeps a local exclusion on reread and requires a new confirmation card", async () => {
    const api = client(), prepare = vi.fn(), confirm = vi.fn();
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api}
      onPrepare={prepare} onConfirm={confirm} onCancel={vi.fn()} />);
    const selected = () => screen.getAllByRole("checkbox")[1] as HTMLInputElement;
    const start = () => screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement;
    await waitFor(() => expect(start().disabled).toBe(false));
    fireEvent.click(selected()); expect(start().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(2));
    await screen.findByRole("checkbox", { name: /private-pdf/ });
    expect(selected().checked).toBe(false); expect(start().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    expect(prepare.mock.calls[0][0].materialChoices[1]).toMatchObject({ recordExclusion: true, selection: { selected: false } });
    expect(confirm).not.toHaveBeenCalled();
  });
  it("keeps an unpinned file unchecked on reread without creating project evidence", async () => {
    const choices = await loadDeepMaterialChoices(loader({ references: [
      { id: "file", kind: "local_file", fileId: "file", parseVersion: "v1", label: "未固定文件" },
    ] }));
    const api = client(), prepare = vi.fn(), add = vi.fn(), create = vi.fn().mockResolvedValue(view());
    api.load = vi.fn().mockImplementation(async () => structuredClone(choices));
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "研究公开资料", days: 7 }} projects={projects} standalone={false}
      materialsClient={api} onPrepare={prepare} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "选择研究材料" }));
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(2));
    const file = await screen.findByRole("checkbox") as HTMLInputElement;
    expect(file.checked).toBe(false);
    const prepareButton = () => screen.getByRole("button", { name: "核对材料并生成确认卡" }) as HTMLButtonElement;
    await waitFor(() => expect(prepareButton().disabled).toBe(false));
    fireEvent.click(prepareButton());
    expect(prepare).toHaveBeenCalledTimes(1);
    await createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), prepare.mock.calls[0][0].materialChoices, new AbortController().signal);
    expect(add).not.toHaveBeenCalled(); expect(create.mock.calls[0][1].selections).toEqual([]);
  });
  it("restores bound choices only after an explicit discard and its completed read", async () => {
    const api = client(), confirm = vi.fn();
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onConfirm={confirm} onCancel={vi.fn()} />);
    await screen.findAllByRole("checkbox"); fireEvent.click(screen.getAllByRole("checkbox")[1]);
    let resolve!: (items: ReturnType<typeof manifestChoices>) => void;
    api.load = vi.fn().mockImplementation(() => new Promise(done => { resolve = done; }));
    fireEvent.click(screen.getByRole("button", { name: "放弃本地修改并恢复已绑定选择" }));
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(1));
    await act(async () => resolve(manifestChoices(view())));
    await waitFor(() => expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getAllByRole("checkbox")[1] as HTMLInputElement).checked).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("retains edits across a failed read and explicit recovery without keeping old text visible", async () => {
    const api = client(), confirm = vi.fn();
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onConfirm={confirm} onCancel={vi.fn()} />);
    await screen.findAllByRole("checkbox"); fireEvent.click(screen.getAllByRole("checkbox")[1]);
    vi.mocked(api.get).mockRejectedValueOnce(new AgentApiError("private diagnostics", "forbidden", 403));
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await screen.findByRole("alert"); expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText("private diagnostics")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await screen.findAllByRole("checkbox");
    expect((screen.getAllByRole("checkbox")[1] as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("keeps exclusions during reconnect and rejects a late pre-reconnect response", async () => {
    const api = client(), confirm = vi.fn();
    const ui = (transport: DeepMaterialsClient) => <ResearchConfirmCard card={card()} projects={projects} standalone={false}
      materialsClient={transport} onConfirm={confirm} onCancel={vi.fn()} />;
    const rendered = render(ui(api));
    await screen.findAllByRole("checkbox"); fireEvent.click(screen.getAllByRole("checkbox")[1]);
    let oldRead!: (items: ReturnType<typeof manifestChoices>) => void;
    api.load = vi.fn().mockImplementation(() => new Promise(done => { oldRead = done; }));
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(1));
    const reconnect = client();
    rendered.rerender(ui(reconnect)); await screen.findAllByRole("checkbox");
    await act(async () => oldRead(manifestChoices(view()).map(item => ({ ...item, label: "晚到的旧内容" }))));
    expect(screen.queryByText("晚到的旧内容")).toBeNull();
    expect((screen.getAllByRole("checkbox")[1] as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("does not revive positive consent after revocation or transfer it to a new version", async () => {
    const initial = view(); initial.manifest!.materials[1].selected = false;
    const api = client(initial), confirm = vi.fn();
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onConfirm={confirm} onCancel={vi.fn()} />);
    await screen.findAllByRole("checkbox"); fireEvent.click(screen.getAllByRole("checkbox")[1]);
    vi.mocked(api.get).mockResolvedValue({ ...initial, manifest: null, state: "revoked", revision: 2, canConfirm: false });
    const changed = view(); changed.manifest!.materials[1].pinnedRevision = "parse-v2";
    api.load = vi.fn().mockResolvedValue(manifestChoices(changed));
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await screen.findByText(/材料已失效/);
    expect(screen.queryByText(/parse-v1/)).toBeNull();
    expect(screen.getAllByRole("checkbox").every(box => !(box as HTMLInputElement).checked)).toBe(true);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("keeps an author excluded when the full text disappears and returns on a later read", async () => {
    const author = (await loadDeepMaterialChoices(loader({ messages: [message("author")] })))[0];
    const bound = view(); bound.manifest!.materials[1] = { ...bound.manifest!.materials[1], kind: "author_fact", evidenceId: "author:user", pinnedRevision: author.selection.pinnedRevision };
    const api = client(bound); api.load = vi.fn().mockResolvedValue([author]);
    render(<ResearchConfirmCard card={card()} projects={projects} standalone={false} materialsClient={api} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /确认整条原消息/ }));
    vi.mocked(api.load).mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await screen.findByText(/原消息全文暂不可核对/);
    expect(screen.queryByText(message("author").body)).toBeNull();
    expect((screen.getByRole("checkbox", { name: /确认整条原消息/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    await screen.findByText(/核对完整原消息/);
    expect((screen.getByRole("checkbox", { name: /确认整条原消息/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("recognizes the same excluded file if another client has pinned it during the read", async () => {
    const ref: StructuredReferenceChip = { id: "file", kind: "local_file", fileId: "file", parseVersion: "v1", page: 3, label: "未固定文件" };
    const unpinned = await loadDeepMaterialChoices(loader({ references: [ref] }));
    const api = client(), prepare = vi.fn(), add = vi.fn(), create = vi.fn().mockResolvedValue(view());
    api.load = vi.fn().mockResolvedValueOnce(unpinned).mockImplementation(() => loadDeepMaterialChoices(loader({ references: [ref],
      evidence: { list: vi.fn().mockResolvedValue({ items: [{ ...evidence("new-pin", "v1"), sourceKey: "local_file:file" }], nextCursor: null }) },
    })));
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "研究公开资料", days: 7 }} projects={projects} standalone={false}
      materialsClient={api} onPrepare={prepare} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "选择研究材料" })); fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
    const fixed = await screen.findByRole("checkbox", { name: /同名.pdf/ }) as HTMLInputElement;
    expect(fixed.checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "核对材料并生成确认卡" }));
    await createDeepMaterialManifest({ evidence: { add }, manifests: { create } }, "s1", card(), prepare.mock.calls[0][0].materialChoices, new AbortController().signal);
    expect(add).not.toHaveBeenCalled(); expect(create.mock.calls[0][1].selections[0]).toMatchObject({ evidenceId: "new-pin", selected: false });
  });
  it("clears the edit overlay at a project/session/card boundary", async () => {
    const api = client(), onChange = vi.fn();
    const rendered = render(<WorkbenchDeepResearchMaterials projectId="p1" sessionId="s1" card={card()} references={[]} client={api} onChange={onChange} />);
    await screen.findAllByRole("checkbox"); fireEvent.click(screen.getAllByRole("checkbox")[1]);
    const next = view(); next.id = next.manifest!.id = "m2"; next.projectId = next.manifest!.projectId = "p2"; next.sessionId = next.manifest!.sessionId = "s2";
    const transport = client(next);
    rendered.rerender(<WorkbenchDeepResearchMaterials projectId="p2" sessionId="s2" card={card({ projectId: "p2", sessionId: "s2", callId: "c2", manifestId: "m2" })} references={[]} client={transport} onChange={onChange} />);
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "p2", sessionId: "s2", dirty: false, ready: true })));
    expect((screen.getAllByRole("checkbox")[1] as HTMLInputElement).checked).toBe(true);
  });
  it.each([false, true])("requires an explicit choice for a new parse version after local selected=%s", async selected => {
    const ref: StructuredReferenceChip = { id: "file", kind: "local_file", fileId: "file", parseVersion: "v1", label: "文件" };
    const initial = await loadDeepMaterialChoices(loader({ references: [ref] })); initial[0].selection.selected = !selected;
    const next = await loadDeepMaterialChoices(loader({ references: [{ ...ref, parseVersion: "v2" }] }));
    const api = client(); api.load = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(next);
    render(<ResearchConfirmCard card={{ projectId: "p1", query: "研究公开资料", days: 7 }} projects={projects} standalone={false}
      materialsClient={api} onPrepare={vi.fn()} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "选择研究材料" })); fireEvent.click(await screen.findByRole("checkbox"));
    for (let read = 2; read <= 3; read++) {
      fireEvent.click(screen.getByRole("button", { name: "重新读取材料" }));
      await waitFor(() => expect(api.load).toHaveBeenCalledTimes(read));
      const checkbox = await screen.findByRole("checkbox", { name: /v2/ }) as HTMLInputElement;
      expect(checkbox.checked).toBe(false);
      expect((screen.getByRole("button", { name: "开始研究" }) as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

it("reports consumption only for a matching text digest, including after confirmation", async () => {
  const bound = view(), item = bound.manifest!.materials[1]; item.textDigest = "f".repeat(64);
  expect(deepReceiptLabel(item)).toMatch(/尚无/);
  expect(deepReceiptLabel(item, { ...bound.receipts[1], status: "consumed", consumedDigest: "e".repeat(64) })).toMatch(/尚未核实/);
  expect(deepReceiptLabel(item, { ...bound.receipts[1], status: "consumed", consumedDigest: item.textDigest, consumerStage: "private_synthesis" })).toMatch(/已消费/);
  expect(deepReceiptLabel(item, { ...bound.receipts[1], status: "consumed", consumedDigest: item.textDigest, consumerStage: "local_skill" })).toMatch(/尚未核实/);
  expect(deepReceiptLabel({ ...item, selected: false }, { ...bound.receipts[1], status: "consumed", consumedDigest: item.textDigest })).toMatch(/尚未核实/);
  const api = client(bound);
  render(<DeepResearchMaterialReceipts client={api} card={card({ status: "confirmed" })} />);
  await screen.findByText(/当前研究引擎不支持私有材料/);
  expect(api.get).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "刷新材料回执" }));
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
});
