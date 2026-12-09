import { useEffect, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { localFileError, type WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import type { LocalFileQuota } from "./workbench-local-files-types";
import { fileBytes } from "./workbench-local-files-types";
import type { FileTransfer } from "./useWorkbenchLocalFiles";
export function FileQuota({ quota }: { quota?: LocalFileQuota }) {
  return quota ? <p className="wb-file-quota">支持 PDF、TXT、MD、HTML。单文件：PDF {fileBytes(quota.limits.singleFileBytes.pdf)}，TXT {fileBytes(quota.limits.singleFileBytes.txt)}，MD {fileBytes(quota.limits.singleFileBytes.md)}，HTML {fileBytes(quota.limits.singleFileBytes.html)}。<br />剩余 {fileBytes(quota.remaining.bytes)} / {quota.remaining.files} 件；已存原件 {quota.usage.files} 件。无关联或处理失败的原件仍占额。</p> : null;
}
export default function WorkbenchLocalFileUpload({ api, disabled, label = "上传本地文献", onUpload }: {
  api: WorkbenchLocalFilesApi; disabled?: boolean; label?: string; onUpload: (files: File[]) => Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null), [quota, setQuota] = useState<LocalFileQuota>(), [error, setError] = useState(""), [quotaError, setQuotaError] = useState(""), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setQuotaError("");
    void api.quota(controller.signal).then(value => { if (!controller.signal.aborted) setQuota(value); }).catch(cause => { if (!controller.signal.aborted) setQuotaError(localFileError(cause)); });
    return () => controller.abort();
  }, [api, revision]);
  return <section className="wb-file-upload" aria-label="本地文献上传">
    <FileQuota quota={quota} />
    {(error || quotaError) && <p role="alert">{error || quotaError}</p>}
    <input ref={input} type="file" multiple accept=".pdf,.txt,.md,.html,.htm" aria-label="选择本地文献文件" disabled={disabled || busy || !quota} onChange={event => {
      const files = Array.from(event.target.files || []); event.target.value = ""; if (!files.length || disabled || busy) return;
      setBusy(true); setError(""); void (async () => {
        const current = await api.quota(); setQuota(current);
        for (const file of files) {
          const extension = file.name.split(".").pop()?.toLowerCase(), format = extension === "htm" ? "html" : extension;
          const limit = current.limits.singleFileBytes[format as keyof typeof current.limits.singleFileBytes];
          if (limit && file.size > limit) { setError(`${format!.toUpperCase()} 文件超过当前单文件上限 ${fileBytes(limit)}，请选择不超过该上限的文件。`); return; }
        }
        await onUpload(files);
      })().catch(cause => setError(localFileError(cause))).finally(() => { setBusy(false); setRevision(value => value + 1); });
    }} />
    <button type="button" disabled={disabled || busy || !quota} onClick={() => input.current?.click()}><Upload size={15} aria-hidden="true" />{busy ? "正在上传…" : label}</button>
    <button type="button" disabled={busy} onClick={() => setRevision(value => value + 1)}>刷新额度</button>
  </section>;
}
export function FileTransfers({ transfers, onRetry, onDismiss }: { transfers: FileTransfer[]; onRetry: (transfer: FileTransfer) => void; onDismiss: (id: string) => void }) {
  return <div className="wb-file-transfers" aria-live="polite">{transfers.map(item => <article key={item.id}>
    <strong>{item.file.name}</strong>{item.state === "uploading" ? <><span>上传中 · {fileBytes(item.loaded)} / {fileBytes(item.total)}</span><progress aria-label={`${item.file.name} 上传进度`} max={item.total || 1} value={item.loaded} /></>
      : <><p role="alert">上传失败：{item.error}</p><button type="button" onClick={() => onRetry(item)}>重试上传</button><button type="button" onClick={() => onDismiss(item.id)}>移除上传记录</button></>}
  </article>)}</div>;
}
