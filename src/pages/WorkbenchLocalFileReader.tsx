import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { NotesClientLike } from "./workbench-agent-contracts";
import type { LocalFileAnchor, LocalFileContext, LocalFileRecord, LocalFileSegment } from "./workbench-local-files-types";
import { filePositionLabel } from "./workbench-local-files-types";
import { localFileError, type WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import WorkbenchLocalFileStatus from "./WorkbenchLocalFileStatus";
import WorkbenchLocalFileNotes from "./WorkbenchLocalFileNotes";
const PdfPage = lazy(() => import("./WorkbenchLocalPdfPage"));
export default function WorkbenchLocalFileReader({ api, notesApi, fileId, context, anchor, canWrite, onChanged }: {
  api: WorkbenchLocalFilesApi; notesApi: NotesClientLike; fileId: string; context: LocalFileContext; anchor?: LocalFileAnchor; canWrite: boolean; onChanged: () => void;
}) {
  const [file, setFile] = useState<LocalFileRecord>(), [segments, setSegments] = useState<LocalFileSegment[]>([]), [active, setActive] = useState<LocalFileSegment>();
  const [error, setError] = useState(""), [loading, setLoading] = useState(true), [offset, setOffset] = useState(0), [total, setTotal] = useState(0), [revision, setRevision] = useState(0), [tab, setTab] = useState<"text" | "notes">("text");
  const [jump, setJump] = useState<LocalFileAnchor | undefined>(anchor), [jumpSession, setJumpSession] = useState<string>(), [selection, setSelection] = useState<{ segment: LocalFileSegment; text: string; start: number; end: number; nonce: number }>();
  const [downloadBusy, setDownloadBusy] = useState(false); const readController = useRef<AbortController | undefined>(undefined), downloadController = useRef<AbortController | undefined>(undefined);
  const contextKey = JSON.stringify(jumpSession ? { sessionId: jumpSession } : context), anchorKey = JSON.stringify(jump);
  useEffect(() => { setJump(anchor); setJumpSession(undefined); setOffset(0); setSelection(undefined); }, [fileId, JSON.stringify(context), JSON.stringify(anchor)]);
  useEffect(() => {
    const controller = new AbortController(); readController.current = controller; setFile(undefined); setSegments([]); setActive(undefined); setSelection(undefined); setError(""); setLoading(true);
    const ctx = JSON.parse(contextKey) as LocalFileContext, requested = anchorKey ? JSON.parse(anchorKey) as LocalFileAnchor : undefined;
    void (async () => {
      const detail = await api.detail(fileId, ctx, controller.signal); if (controller.signal.aborted) return;
      if (requested) {
        // Resolve the stored location first, then fetch only its page/segment. Never search to guess a changed position.
        const segment = await api.location(requested, ctx, controller.signal); if (controller.signal.aborted) return;
        if (segment.parseVersion !== requested.parseVersion) throw new Error("location_unavailable");
        setFile(detail); setActive(segment); setSegments([segment]); setTotal(0);
      } else {
        const content = await api.content(fileId, ctx, { parseVersion: detail.parseVersion || undefined, limit: 20, offset }, controller.signal);
        if (controller.signal.aborted) return;
        setFile(detail); setSegments(content.segments); setActive(content.segments[0]); setTotal(content.total);
      }
    })().catch(cause => { if (!controller.signal.aborted) { setFile(undefined); setSegments([]); setActive(undefined); setError(cause instanceof Error && cause.message === "location_unavailable" ? "原位置不可用" : localFileError(cause)); } }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); downloadController.current?.abort(); };
  }, [api, fileId, contextKey, anchorKey, offset, revision]);
  useEffect(() => { const focus = () => setRevision(value => value + 1); window.addEventListener("focus", focus); return () => window.removeEventListener("focus", focus); }, []);
  async function download() {
    if (!file || downloadBusy) return; const controller = new AbortController(); downloadController.current = controller; setDownloadBusy(true);
    try {
      const blob = await api.original(fileId, JSON.parse(contextKey), controller.signal); if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob), link = document.createElement("a"); link.href = url; link.download = file.filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) { if (!controller.signal.aborted) { setFile(undefined); setSegments([]); setActive(undefined); setError(localFileError(cause)); } }
    finally { if (!controller.signal.aborted) setDownloadBusy(false); }
  }
  function unavailable(cause: unknown) { readController.current?.abort(); downloadController.current?.abort(); setFile(undefined); setSegments([]); setActive(undefined); setSelection(undefined); setError(localFileError(cause)); setLoading(false); }
  function select(segment: LocalFileSegment, element: HTMLElement) {
    if (!canWrite || !context.sessionId || segment.representation === "visual_description") return;
    const selected = window.getSelection(); if (!selected || selected.isCollapsed || !selected.rangeCount) return;
    const range = selected.getRangeAt(0); if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return;
    const before = document.createRange(); before.selectNodeContents(element); before.setEnd(range.startContainer, range.startOffset);
    const start = [...before.toString()].length, text = selected.toString(), end = start + [...text].length;
    if (!text.trim() || [...segment.text].slice(start, end).join("") !== text) return;
    setSelection({ segment, text, start, end, nonce: Date.now() });
  }
  return <section className="wb-local-reader" aria-label="本地文献原文" aria-busy={loading}>
    {loading && <p role="status">正在核对范围并读取原文位置…</p>}
    {error && <p role="alert">{error}<button type="button" onClick={() => setRevision(value => value + 1)}>重试读取原文</button></p>}
    {file && <><h3>{file.filename}</h3><WorkbenchLocalFileStatus file={file} /><p>解析版本：{active?.parseVersion || file.parseVersion}</p>
      <div className="wb-file-actions"><button type="button" disabled={downloadBusy} onClick={() => void download()}>下载原件</button><button type="button" onClick={() => setRevision(value => value + 1)}>重新核对原文</button></div>
      {active?.location?.kind === "pdf" && <Suspense fallback={<p role="status">正在加载 PDF 阅读器…</p>}><PdfPage key={`${revision}:${active.locationId}`} api={api} file={file} context={JSON.parse(contextKey)} location={active.location} onUnavailable={unavailable} /></Suspense>}
      <nav className="wb-file-actions" aria-label="文献阅读分类"><button type="button" aria-pressed={tab === "text"} onClick={() => setTab("text")}>解析文字</button><button type="button" aria-pressed={tab === "notes"} onClick={() => setTab("notes")}>文件笔记</button></nav>
      {tab === "text" && <><p>可选择解析文字保存笔记。OCR 转写与 AI 图像说明分别标明，请对照原页核对。</p>
        {segments.map(segment => <article key={segment.locationId} className="wb-file-segment" data-location-id={segment.locationId}>
          <button type="button" onClick={() => setActive(segment)}>{filePositionLabel(segment.location)}</button><small>{segment.representation === "visual_description" ? "AI 图像说明（非逐字原文）" : segment.representation === "ocr" ? `OCR 转写${segment.aiReviewed ? " · 经 AI 复核" : ""}` : "文字层原文"}</small>
          <p className="wb-file-source-text" onMouseUp={event => select(segment, event.currentTarget)} onKeyUp={event => select(segment, event.currentTarget)}>{segment.text}</p>
          {canWrite && context.sessionId && segment.representation === "visual_description" && <button type="button" onClick={() => { setSelection({ segment, text: "", start: 0, end: 0, nonce: Date.now() }); setTab("notes"); }}>为此图写批注</button>}
          {canWrite && context.sessionId && segment.representation !== "visual_description" && <button type="button" onClick={() => { setSelection({ segment, text: segment.text, start: 0, end: [...segment.text].length, nonce: Date.now() }); setTab("notes"); }}>为这一段做笔记</button>}
        </article>)}
        {selection && <button type="button" onClick={() => setTab("notes")}>为所选文字做笔记（{[...selection.text].length} 字）</button>}
        {!jump && <div className="wb-file-actions"><button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 20))}>上一页片段</button><button type="button" disabled={offset + 20 >= total} onClick={() => setOffset(offset + 20)}>下一页片段</button></div>}
      </>}
      {tab === "notes" && <WorkbenchLocalFileNotes notesApi={notesApi} fileId={fileId} context={JSON.parse(contextKey)} canWrite={canWrite} title={file.filename} selection={selection} onSaved={onChanged} onUnavailable={unavailable} onJump={(next, originalSession) => { setJump(next); setJumpSession(originalSession); setTab("text"); setRevision(value => value + 1); }} />}
    </>}
  </section>;
}
