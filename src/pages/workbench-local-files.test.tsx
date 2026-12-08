import WorkbenchLocalNotesLibrary from "./WorkbenchLocalNotesLibrary";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkbenchLocalFilesPanel from "./WorkbenchLocalFilesPanel";
import WorkbenchLocalFileReader from "./WorkbenchLocalFileReader";
import WorkbenchLocalFileStatus from "./WorkbenchLocalFileStatus";
import { AgentCitations } from "./WorkbenchAgentMessage";
import { AgentApiError, type NotesClientLike } from "./workbench-agent-contracts";
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import type { LocalFileRecord, LocalFileSegment } from "./workbench-local-files-types";
const file: LocalFileRecord = { fileId: "f1", filename: "无敏感样例.txt", format: "txt", byteLength: 42, state: "ready", phase: "complete", parseVersion: "v1", error: null, bindings: [], coverage: { totalPages: 0, usablePages: [], missing: [], issues: [] }, createdAt: 0, updatedAt: 0 };
const segment: LocalFileSegment = { fileId: "f1", parseVersion: "v1", locationId: "l1", text: "实验😀：甲 12 ms，乙 9 ms。", representation: "native", location: { kind: "text", lineStart: 2, lineEnd: 3 } };
function filesApi() { return { list: vi.fn().mockResolvedValue({ files: [file], total: 1 }), detail: vi.fn().mockResolvedValue(file), content: vi.fn().mockResolvedValue({ segments: [segment], total: 1 }), location: vi.fn().mockResolvedValue(segment), bind: vi.fn().mockResolvedValue(file), unbind: vi.fn().mockResolvedValue(file), remove: vi.fn().mockResolvedValue({ fileId: "f1", state: "deleted" }), retry: vi.fn().mockResolvedValue(file), original: vi.fn(), originalRange: vi.fn() }; }
function notesApi() { return { listItems: vi.fn().mockResolvedValue({ items: [], hasMore: false, nextCursor: null }), upsertItem: vi.fn().mockResolvedValue({ status: "applied" }), deleteItem: vi.fn(), getItem: vi.fn() }; }
afterEach(() => cleanup());
describe("file lifecycle controls", () => {
  it("separates zero bindings from deleting, and uses the service for scope changes", async () => {
    const api = filesApi(), changed = vi.fn();
    render(<WorkbenchLocalFilesPanel api={api as unknown as WorkbenchLocalFilesApi} context={{ manage: true }} projects={[{ id: "p1", name: "项目 P" }]} sessions={[{ sessionId: "s1", title: "对话 A" }]} canWrite onChanged={changed} onOpen={vi.fn()} />);
    await screen.findByText(/零关联：原件仍占额度/);
    fireEvent.click(screen.getByRole("button", { name: "加入全局" })); await waitFor(() => expect(api.bind).toHaveBeenCalledWith("f1", { scope: "global" }, expect.any(AbortSignal)));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "删除文件" })); expect(screen.getByText(/历史引用和笔记的来源处将显示/)).toBeTruthy(); expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认删除文件" })); await waitFor(() => expect(api.remove).toHaveBeenCalledWith("f1", expect.any(AbortSignal)));
  });
  it("shows partial coverage separately from service configuration failures", () => {
    render(<WorkbenchLocalFileStatus file={{ ...file, format: "pdf", coverage: { totalPages: 10, usablePages: [1, 2, 3, 4, 5, 6, 8, 9, 10], missing: [7], issues: [{ page: 9, code: "vision_unconfigured", category: "configuration", message: "视觉服务尚未配置" }] } }} />);
    expect(screen.getByText("已入库")).toBeTruthy(); expect(screen.getByText("第 7 页未能识别")).toBeTruthy(); expect(screen.getByText(/配置或页图传输许可未就绪/)).toBeTruthy();
  });
  it("opens only the service-issued location from a citation and displays deletion", () => {
    const open = vi.fn(); render(<AgentCitations citations={[{ ...segment, title: "实验数据" }, { ...segment, citationId: "deleted", sourceDeleted: true }]} onOpenLocalFile={open} />);
    fireEvent.click(screen.getByRole("button", { name: "实验数据" })); expect(open).toHaveBeenCalledWith(expect.objectContaining({ fileId: "f1", parseVersion: "v1", locationId: "l1" })); expect(screen.getByText("来源已删除")).toBeTruthy();
  });
});
describe("file reading and notes", () => {
  it("resolves a known location directly and only reads notes when requested", async () => {
    const api = filesApi(), notes = notesApi();
    render(<WorkbenchLocalFileReader api={api as unknown as WorkbenchLocalFilesApi} notesApi={notes} fileId="f1" context={{ sessionId: "s1" }} anchor={segment} canWrite onChanged={vi.fn()} />);
    await screen.findByText(segment.text); expect(api.location).toHaveBeenCalledWith(segment, { sessionId: "s1" }, expect.any(AbortSignal)); expect(api.content).not.toHaveBeenCalled(); expect(api.original).not.toHaveBeenCalled(); expect(notes.listItems).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "为这一段做笔记" })); await screen.findByRole("form", { name: "新建私有笔记" });
    fireEvent.change(screen.getByLabelText("自写笔记正文"), { target: { value: "乙低 3 ms" } }); fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));
    await waitFor(() => expect(notes.upsertItem).toHaveBeenCalled());
    expect(notes.upsertItem.mock.calls[0][0]).toMatchObject({ highlightText: segment.text, noteMarkdown: "乙低 3 ms", target: { fileId: "f1", parseVersion: "v1", locationId: "l1", sessionId: "s1", selection: { start: 0, end: [...segment.text].length } } });
    expect(api.original).not.toHaveBeenCalled();
  });
  it("uses Unicode code point selection instead of UTF-16 offsets", async () => {
    const api = filesApi(), notes = notesApi(); render(<WorkbenchLocalFileReader api={api as unknown as WorkbenchLocalFilesApi} notesApi={notes} fileId="f1" context={{ sessionId: "s1" }} anchor={segment} canWrite onChanged={vi.fn()} />);
    const text = await screen.findByText(segment.text), node = text.firstChild!;
    const range = document.createRange(); range.setStart(node, 5); range.setEnd(node, 12); window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range); fireEvent.mouseUp(text);
    fireEvent.click(await screen.findByRole("button", { name: /为所选文字做笔记/ })); fireEvent.click(await screen.findByRole("button", { name: "保存笔记" }));
    await waitFor(() => expect(notes.upsertItem).toHaveBeenCalled()); expect(notes.upsertItem.mock.calls[0][0].target.selection).toEqual({ start: 4, end: 11 });
  });
  it("clears readable excerpts before resolving the same location after scope changes", async () => {
    const api = filesApi(), notes = notesApi(); const rendered = render(<WorkbenchLocalFileReader api={api as unknown as WorkbenchLocalFilesApi} notesApi={notes} fileId="f1" context={{ sessionId: "s1" }} anchor={segment} canWrite onChanged={vi.fn()} />);
    await screen.findByText(segment.text); api.location.mockRejectedValue(new AgentApiError("scope lost", "file_scope_unavailable", 403));
    fireEvent.click(screen.getByRole("button", { name: "重新核对原文" })); await screen.findByText(/当前范围已不可用/); expect(screen.queryByText(segment.text)).toBeNull(); expect(api.original).not.toHaveBeenCalled(); rendered.unmount();
  });
  it("does not hydrate every note or fetch originals when listing notes", async () => {
    const api = filesApi(), notes = notesApi();
    notes.listItems.mockResolvedValue({ items: [{ operation: "upsert", noteId: "n1", externalNoteId: "n1", target: { fileId: "f1", parseVersion: "v1", locationId: "l1", sessionId: "s1" }, highlightText: "12 ms，9 ms", noteMarkdown: "差 3 ms", tags: [], updatedAt: "2026-12-08" }], nextCursor: "cursor-2", hasMore: true });
    render(<WorkbenchLocalFileReader api={api as unknown as WorkbenchLocalFilesApi} notesApi={notes as NotesClientLike} fileId="f1" context={{ sessionId: "s1" }} canWrite onChanged={vi.fn()} />);
    await screen.findByText(segment.text); fireEvent.click(screen.getByRole("button", { name: "文件笔记" })); await screen.findByText("差 3 ms");
    expect(notes.listItems).toHaveBeenCalledWith(expect.objectContaining({ fileId: "f1", sessionId: "s1", limit: 20 }), expect.any(AbortSignal)); expect(notes.getItem).not.toHaveBeenCalled(); expect(api.original).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "查看原文" })); await waitFor(() => expect(api.location).toHaveBeenCalled()); expect(api.original).not.toHaveBeenCalled(); expect(api.content).toHaveBeenCalledOnce();
  });
});

it("keeps a deleted source note available without showing its old excerpt", async () => {
  const api = notesApi(); api.listItems.mockResolvedValue({ items: [{ operation: "upsert", noteId: "n-deleted", target: { fileId: "f1", sessionId: "s1", parseVersion: "v1", locationId: "l1" }, sourceState: "deleted", highlightText: "DO NOT DISPLAY DELETED EXCERPT", noteMarkdown: "保留的自写批注" }], hasMore: false, nextCursor: null });
  render(<WorkbenchLocalNotesLibrary api={api} onOpen={vi.fn()} />);
  expect(api.listItems).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("文献笔记（含已删除来源）"));
  await screen.findByText("来源已删除"); expect(screen.getByText("保留的自写批注")).toBeTruthy(); expect(screen.queryByText("DO NOT DISPLAY DELETED EXCERPT")).toBeNull(); expect(screen.queryByRole("button", { name: "查看笔记原文" })).toBeNull();
});

it("anchors an authored figure annotation without quoting an AI image description", async () => {
 const api = filesApi(), notes = notesApi(); api.location.mockResolvedValue({ ...segment, representation: "visual_description", text: "AI-visible trend description" });
 render(<WorkbenchLocalFileReader api={api as unknown as WorkbenchLocalFilesApi} notesApi={notes} fileId="f1" context={{ sessionId: "s1" }} anchor={segment} canWrite onChanged={vi.fn()} />);
 fireEvent.click(await screen.findByRole("button", { name: "为此图写批注" }));
 fireEvent.change(screen.getByLabelText("自写笔记正文"), { target: { value: "我对该图的批注" } }); fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));
 await waitFor(() => expect(notes.upsertItem).toHaveBeenCalled()); expect(notes.upsertItem.mock.calls[0][0]).toMatchObject({ highlightText: "", noteMarkdown: "我对该图的批注", target: { locationId: "l1", parseVersion: "v1" } }); expect(notes.upsertItem.mock.calls[0][0].target.selection).toBeUndefined();
});
