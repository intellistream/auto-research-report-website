import "./workbench-local-files.css";
import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkbenchApi } from "./workbench-api";
import { WorkbenchLocalFilesApi, localFileError } from "./workbench-local-files-api";
import type { LocalFileFormat, LocalFileLimits } from "./workbench-local-files-types";
const formats: LocalFileFormat[] = ["pdf", "txt", "md", "html"];
const mib = 1048576;
export default function WorkbenchLocalFileLimits({ api, available }: { api: WorkbenchApi; available: boolean }) {
  const files = useMemo(() => new WorkbenchLocalFilesApi(api), [api]), [limits, setLimits] = useState<LocalFileLimits>(), [draft, setDraft] = useState<Record<string, string>>({}), [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => { const next = new AbortController(); controller.current = next; setLimits(undefined); setError("");
    if (available) void files.limits(next.signal).then(value => { if (!next.signal.aborted) { setLimits(value); setDraft(Object.fromEntries([...formats.map(format => [format, String(value.singleFileBytes[format] / mib)]), ["accountBytes", String(value.accountBytes / mib)], ["accountFiles", String(value.accountFiles)]])); } }).catch(cause => { if (!next.signal.aborted) setError(localFileError(cause)); });
    return () => next.abort(); }, [files, available, revision]);
  const valid = limits && [...formats, "accountBytes", "accountFiles"].every(key => /^\d+(?:\.\d+)?$/.test(draft[key] || "") && +draft[key] > 0 && Number.isSafeInteger(+draft[key] * (key === "accountFiles" ? 1 : mib)));
  return <section className="wb-file-limits" aria-label="管理员上传限额"><h3>本地文献上传限额</h3><p>全站使用同一套限额，每个账户单独计量。降低限额后，已有文件仍可阅读或添加关联。删除原件才释放容量与件数。</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {!limits && !error && <p role="status">正在读取限额…</p>}
    <form onSubmit={event => { event.preventDefault(); if (!valid || busy || !available) return; setBusy(true); setError(""); setNotice(""); const next = new AbortController(); controller.current = next;
      void files.saveLimits({ singleFileBytes: Object.fromEntries(formats.map(format => [format, +draft[format] * mib])) as LocalFileLimits["singleFileBytes"], accountBytes: +draft.accountBytes * mib, accountFiles: +draft.accountFiles }, next.signal).then(value => { if (!next.signal.aborted) { setLimits(value); setNotice("上传限额已保存，新受理的上传使用新限额。"); } }).catch(cause => { if (!next.signal.aborted) setError(localFileError(cause)); }).finally(() => { if (!next.signal.aborted) setBusy(false); });
    }}><fieldset disabled={!available || !limits || busy}><legend>单文件大小上限</legend>{formats.map(format => <label key={format}>{format.toUpperCase()}（MiB）<input type="number" min="0.000001" step="any" required value={draft[format] || ""} onChange={event => setDraft(old => ({ ...old, [format]: event.target.value }))} /></label>)}</fieldset>
      <label>每账户原件总容量（MiB）<input type="number" min="0.000001" step="any" required disabled={!available || !limits || busy} value={draft.accountBytes || ""} onChange={event => setDraft(old => ({ ...old, accountBytes: event.target.value }))} /></label>
      <label>每账户文件数<input type="number" min="1" step="1" required disabled={!available || !limits || busy} value={draft.accountFiles || ""} onChange={event => setDraft(old => ({ ...old, accountFiles: event.target.value }))} /></label>
      <button type="submit" disabled={!available || !valid || busy}>{busy ? "正在保存…" : "保存上传限额"}</button>
    </form><button type="button" disabled={busy} onClick={() => setRevision(value => value + 1)}>刷新上传限额</button>
  </section>;
}
