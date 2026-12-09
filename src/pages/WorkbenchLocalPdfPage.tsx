import { useEffect, useRef, useState } from "react";
import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { LocalFileContext, LocalFileLocation, LocalFileRecord } from "./workbench-local-files-types";
import { localFileError, type WorkbenchLocalFilesApi } from "./workbench-local-files-api";
GlobalWorkerOptions.workerSrc = workerUrl;
export function rotatedFileBox(location: Extract<LocalFileLocation, { kind: "pdf" }>): { left: number; top: number; width: number; height: number } | null {
  if (!location.bbox || !location.pageWidth || !location.pageHeight) return null;
  const [x0, y0, x1, y1] = location.bbox, w = location.pageWidth, h = location.pageHeight;
  let left = x0, top = y0, right = x1, bottom = y1, vw = w, vh = h;
  if (location.rotation === 90) { left = h - y1; right = h - y0; top = x0; bottom = x1; vw = h; vh = w; }
  else if (location.rotation === 180) { left = w - x1; right = w - x0; top = h - y1; bottom = h - y0; }
  else if (location.rotation === 270) { left = y0; right = y1; top = w - x1; bottom = w - x0; vw = h; vh = w; }
  return { left: left / vw * 100, top: top / vh * 100, width: (right - left) / vw * 100, height: (bottom - top) / vh * 100 };
}
export default function WorkbenchLocalPdfPage({ api, file, context, location, onUnavailable }: { api: WorkbenchLocalFilesApi; file: LocalFileRecord; context: LocalFileContext; location: Extract<LocalFileLocation, { kind: "pdf" }>; onUnavailable: (cause: unknown) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null), [error, setError] = useState(""), [loading, setLoading] = useState(true), [ratio, setRatio] = useState(1);
  const contextKey = JSON.stringify(context), locationKey = JSON.stringify(location);
  const denied = useRef(onUnavailable); denied.current = onUnavailable;
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError("");
    class PrivateRange extends PDFDataRangeTransport {
      requestDataRange(begin: number, end: number) {
        void api.originalRange(file.fileId, JSON.parse(contextKey), begin, Math.min(end, file.byteLength), controller.signal).then(async blob => {
          const data = new Uint8Array(await blob.arrayBuffer()); if (!controller.signal.aborted) this.onDataRange(begin, data);
        }).catch(cause => { if (!controller.signal.aborted) { setError(localFileError(cause)); denied.current(cause); controller.abort(); void task.destroy(); } });
      }
    }
    const range = new PrivateRange(file.byteLength, new Uint8Array(), true), loc = JSON.parse(locationKey) as typeof location;
    // Read xref and target page on demand; no adjacent-page prefetch or OCR.
    const task = getDocument({ range, length: file.byteLength, disableAutoFetch: true, disableStream: true, rangeChunkSize: 65536, isEvalSupported: false, useSystemFonts: true });
    let rendering: { cancel: () => void } | undefined;
    void task.promise.then(async document => {
      const page = await document.getPage(loc.page); if (controller.signal.aborted || !canvas.current) return;
      const viewport = page.getViewport({ scale: 1.3, rotation: loc.rotation ?? page.rotate });
      const target = canvas.current; target.width = viewport.width; target.height = viewport.height; setRatio(viewport.width / viewport.height);
      const render = page.render({ canvas: target, viewport }); rendering = render; await render.promise;
      if (!controller.signal.aborted) setLoading(false);
    }).catch(cause => { if (!controller.signal.aborted) { setError(cause instanceof Error ? "PDF 目标页读取失败，请重试或下载原件核对。" : "PDF 无法读取。"); setLoading(false); } });
    return () => { controller.abort(); rendering?.cancel(); void task.destroy(); const target = canvas.current; if (target) { target.width = 0; target.height = 0; } };
  }, [api, file.fileId, file.byteLength, contextKey, locationKey]);
  const box = rotatedFileBox(location);
  return <section className="wb-file-pdf" aria-label={`PDF 第 ${location.page} 页`}>
    {loading && !error && <p role="status">正在优先渲染第 {location.page} 页…</p>}{error && <p role="alert">{error}</p>}
    {!error && <div className="wb-file-pdf-page" style={{ aspectRatio: ratio }}><canvas ref={canvas} aria-label={`原件第 ${location.page} 页`} />
      {!loading && box && <div className="wb-file-pdf-highlight" aria-label="引用图表区域" style={{ left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%` }} />}
    </div>}
  </section>;
}
