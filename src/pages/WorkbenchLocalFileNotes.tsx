import { useEffect, useRef, useState } from "react";
import type { NotesClientLike, PrivateNoteItem, PrivateNoteUpsertEvent } from "./workbench-agent-contracts";
import type { LocalFileAnchor, LocalFileContext, LocalFileNoteTarget, LocalFileSegment } from "./workbench-local-files-types";
import WorkbenchNoteEditor, { type NoteEditorDraft } from "./WorkbenchNoteEditor";
import { localFileError } from "./workbench-local-files-api";
import { AgentApiError } from "./workbench-agent-contracts";
type FileNote = PrivateNoteItem & PrivateNoteUpsertEvent & { target: LocalFileNoteTarget };
export default function WorkbenchLocalFileNotes({ notesApi, fileId, context, canWrite, selection, onJump, onSaved, onUnavailable, title }: {
  notesApi: NotesClientLike; fileId: string; context: LocalFileContext; canWrite: boolean; title: string;
  selection?: { segment: LocalFileSegment; text: string; start: number; end: number; nonce: number };
  onUnavailable: (cause: unknown) => void; onJump: (anchor: LocalFileAnchor, sessionId?: string) => void; onSaved: () => void;
}) {
  const [items, setItems] = useState<FileNote[]>([]), [cursor, setCursor] = useState<string | null>(null), [pageCursor, setPageCursor] = useState<string>(), [revision, setRevision] = useState(0), [error, setError] = useState(""), [busy, setBusy] = useState(false), [loading, setLoading] = useState(false);
  const [conflict, setConflict] = useState("");
  const [editor, setEditor] = useState<{ id: string; target: LocalFileNoteTarget; highlight: string; original?: FileNote }>(), [deleting, setDeleting] = useState<string>();
  const retry = useRef<{ fingerprint: string; key: string; event: PrivateNoteUpsertEvent } | undefined>(undefined), writes = useRef(new AbortController());
  const contextKey = JSON.stringify(context);
  const denied = useRef(onUnavailable); denied.current = onUnavailable;
  function failure(cause: unknown) {
    setError(localFileError(cause));
    if (cause instanceof AgentApiError && ([403, 404, 410].includes(cause.status) || cause.code === "source_deleted")) { setItems([]); setEditor(undefined); retry.current = undefined; denied.current(cause); }
  }
  useEffect(() => {
    writes.current = new AbortController(); setEditor(undefined); setItems([]); setPageCursor(undefined); setCursor(null); setError("");
    return () => { writes.current.abort(); retry.current = undefined; };
  }, [fileId, contextKey]);
  useEffect(() => {
    if (!selection || !canWrite || !("sessionId" in context) || !context.sessionId) return;
    setEditor({ id: crypto.randomUUID(), target: { fileId, parseVersion: selection.segment.parseVersion, locationId: selection.segment.locationId, sessionId: context.sessionId,
      ...(selection.text ? { selection: { start: selection.start, end: selection.end } } : {}), title }, highlight: selection.text }); retry.current = undefined; setError("");
  }, [selection, fileId, contextKey, canWrite, title]);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setItems([]); setError("");
    void notesApi.listItems({ sourceApp: "workbench", fileId, sessionId: context.sessionId, limit: 20, cursor: pageCursor }, controller.signal).then(page => {
      if (controller.signal.aborted) return;
      setItems(page.items.filter((note): note is FileNote => note.operation === "upsert" && "fileId" in note.target && note.target.fileId === fileId)); setCursor(page.hasMore ? page.nextCursor : null);
    }).catch(cause => { if (!controller.signal.aborted) failure(cause); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [notesApi, fileId, contextKey, pageCursor, revision]);
  async function save(draft: NoteEditorDraft) {
    if (!editor || busy) return;
    const fingerprint = JSON.stringify([editor.id, editor.original?.version, draft, editor.target]);
    if (retry.current?.fingerprint !== fingerprint) {
      const now = new Date().toISOString(); retry.current = { fingerprint, key: crypto.randomUUID(), event: { externalNoteId: editor.id, sourceApp: "workbench", operation: "upsert", visibility: "private", version: (editor.original?.version ?? 0) + 1,
        target: editor.target, highlightText: draft.highlightText, noteMarkdown: draft.noteMarkdown, color: draft.color, tags: draft.tags, createdAt: editor.original?.createdAt || now, updatedAt: now } };
    }
    setBusy(true); setError(""); setConflict(""); const controller = writes.current;
    try {
      const receipt = await notesApi.upsertItem(retry.current.event, { idempotencyKey: retry.current.key, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (receipt.status === "version_conflict") setConflict("笔记版本已变化，请加载最新服务器版本后重新编辑。");
      if (!["applied", "duplicate"].includes(receipt.status)) throw new AgentApiError(receipt.status === "version_conflict" ? "笔记版本已变化，请刷新最新笔记后重新编辑。" : "来源已不可用，请重新打开原文。", receipt.status, 409);
      setEditor(undefined); retry.current = undefined; setRevision(value => value + 1); onSaved();
    } catch (cause) { if (!controller.signal.aborted) failure(cause); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function remove(note: FileNote) {
    setBusy(true); setError(""); setConflict(""); const controller = writes.current;
    try { await notesApi.deleteItem({ externalNoteId: note.externalNoteId, sourceApp: note.sourceApp, version: note.version + 1 }, { idempotencyKey: `file-note-delete:${note.noteId}:${note.version + 1}`, signal: controller.signal }); if (!controller.signal.aborted) { setDeleting(undefined); setRevision(value => value + 1); onSaved(); } }
    catch (cause) { if (!controller.signal.aborted) failure(cause); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <section className="wb-file-notes" aria-label="本地文献笔记"><h3>笔记</h3>
    <p>选中下方解析文字后保存摘录与自写批注。每次只读取当前页笔记；查看原文时再读取位置。</p>
    {!context.sessionId && <p>请从有权使用此文件的对话打开原文后做笔记。</p>}
    <button type="button" disabled={busy || loading} onClick={() => setRevision(value => value + 1)}>刷新最新笔记</button>
    {loading && <p role="status">正在读取笔记…</p>}{error && <p role="alert">{error}</p>}
    {editor && <WorkbenchNoteEditor key={editor.id} mode={editor.original ? "edit" : "create"} initialHighlightText={editor.highlight}
      initialNoteMarkdown={editor.original?.noteMarkdown || ""} initialTags={editor.original?.tags || []} initialColor={editor.original?.color || "yellow"}
      conflictMessage={conflict} onReloadLatest={() => { setEditor(undefined); retry.current = undefined; setConflict(""); setRevision(value => value + 1); }} targetLabel={editor.target.title || "文件原文片段"} archived={false} canWrite={canWrite} busy={busy} onSubmit={save} onCancel={() => { setEditor(undefined); retry.current = undefined; }} />}
    {items.map(note => <article className="wb-note-card" key={note.noteId}>
      {(note.sourceDeleted || note.sourceState === "deleted") ? <p>来源已删除</p> : (note.sourceUnavailable || note.sourceState === "scope_unavailable") ? <p>当前范围已不可用</p> : note.highlightText && <blockquote>{note.highlightText}</blockquote>}
      <p>{note.noteMarkdown}</p><small>{note.updatedAt}</small>
      <div className="wb-file-actions">
        {!note.sourceDeleted && !note.sourceUnavailable && (!note.sourceState || note.sourceState === "available") && <button type="button" onClick={() => onJump(note.target, note.target.sessionId)}>查看原文</button>}
        {canWrite && !note.sourceDeleted && !note.sourceUnavailable && (!note.sourceState || note.sourceState === "available") && <button type="button" disabled={busy} onClick={() => { setEditor({ id: note.externalNoteId, target: note.target, highlight: note.highlightText, original: note }); retry.current = undefined; }}>编辑笔记</button>}
        <button type="button" disabled={busy} onClick={() => setDeleting(note.noteId)}>删除笔记</button>
      </div>
      {deleting === note.noteId && <div role="group" aria-label="确认删除笔记"><button type="button" disabled={busy} onClick={() => void remove(note)}>确认删除笔记</button><button type="button" onClick={() => setDeleting(undefined)}>取消</button></div>}
    </article>)}
    {!loading && !error && !items.length && <p>本页暂无笔记。</p>}
    <div className="wb-file-actions">{pageCursor && <button type="button" disabled={busy || loading} onClick={() => setPageCursor(undefined)}>返回第一页笔记</button>}{cursor && <button type="button" disabled={busy || loading} onClick={() => setPageCursor(cursor)}>下一页笔记</button>}</div>
  </section>;
}
