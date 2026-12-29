import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { WorkbenchError, errorMessage, isAbort, type Job, type WorkbenchApi } from "./workbench-api";
import { ResearchProgress } from "./WorkbenchJobProgress";
import WorkbenchResearchScope from "./WorkbenchResearchScope";
import type { ReportFormat } from "./WorkbenchReportFiles";
import { dateText, listDateText, pending, stageLabel } from "./workbench-ui";
import { qualityLabels } from "./workbench-quality";
import { archivedReportNotice, deadlineReached, useReportDeadline } from "./workbench-retention";
export default function WorkbenchJobCard({ api, job, available, busy, retryDisabled, interrupted, onOpen, onRemove, onRetry, conversation = false }: {
  api: WorkbenchApi; job: Job; conversation?: boolean; available: boolean; busy: boolean; retryDisabled: boolean; interrupted: boolean;
  onOpen: () => void; onRemove: () => void; onRetry: () => void;
}) {
  const more = useRef<HTMLDetailsElement>(null), alive = useRef(true), download = useRef<AbortController | undefined>(undefined), readable = useRef(false);
  const [downloading, setDownloading] = useState(false), [downloadError, setDownloadError] = useState(""), [downloadArchived, setDownloadArchived] = useState(false);
  const [failedFormat, setFailedFormat] = useState<ReportFormat | null>(null);
  // A native <details> can open as soon as the card is visible, before passive effects run.
  useLayoutEffect(() => {
    alive.current = true;
    const close = (event: PointerEvent) => { if (more.current && event.target instanceof Node && !more.current.contains(event.target)) more.current.open = false; };
    document.addEventListener("pointerdown", close); return () => { alive.current = false; download.current?.abort(); document.removeEventListener("pointerdown", close); };
  }, []);
  const until = job.userReadableUntil ?? job.reportExpiresAt;
  const timedOut = useReportDeadline(until, job.status === "complete");
  const expired = downloadArchived || !!job.reportExpired || (!!until && timedOut);
  const deleting = job.deleteState === "pending" || job.deleteState === "complete";
  const canDownload = job.status === "complete" && !expired && !deleting && !!until && !timedOut;
  const formats = canDownload ? (["html", "pdf", "json"] as const).filter(format => !!job.report?.[format]) : [];
  readable.current = canDownload && available;
  useEffect(() => { if (!available || expired || deleting) download.current?.abort(); }, [available, expired, deleting]);
  const terminal = !pending(job), status = { complete: "已生成", failed: "生成失败", queued: "排队中", running: "生成中" }[job.status];
  const labels = job.status === "complete" ? qualityLabels(job) : [];
  function closeMenu() { if (more.current) { more.current.open = false; more.current.querySelector("summary")?.focus(); } }
  async function save(format: ReportFormat) {
    if (busy || download.current || !readable.current || deadlineReached(until) || !formats.includes(format)) return;
    const controller = new AbortController(); download.current = controller; setDownloading(true); setDownloadError(""); setFailedFormat(null);
    try {
      const blob = await api.report(job.studyId, job.id, format, controller.signal);
      if (!alive.current || controller.signal.aborted || !readable.current) return;
      if (deadlineReached(until)) { setDownloadArchived(true); setDownloadError(archivedReportNotice); setFailedFormat(null); return; }
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = `report-${job.reportId ?? job.id}.${format}`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      if (alive.current && !controller.signal.aborted && !isAbort(failure)) {
        if (failure instanceof WorkbenchError && failure.code === "report_archived") { setDownloadArchived(true); setDownloadError(archivedReportNotice); setFailedFormat(null); }
        else { setDownloadError(errorMessage(failure)); setFailedFormat(format); }
      }
    } finally { if (alive.current) setDownloading(false); if (download.current === controller) download.current = undefined; }
  }
  return <li><article className={conversation ? "wb-conversation-turn" : "wb-job"} data-testid={`job-${job.id}`} aria-labelledby={`wb-job-${job.id}`}>
    {conversation && <div className="wb-conversation-question"><span className="wb-meta">你</span><p id={`wb-job-${job.id}`}>{job.query}</p></div>}
    <div className={conversation ? "wb-job wb-job-response" : undefined}>
    {available && formats.length > 0 && <WorkbenchResearchScope scope={downloadError || interrupted || job.reportId !== job.id ? undefined : job.researchScope} download />}
    <div className="wb-job-main">{conversation ? <span className="wb-response-label">报告任务 #{job.number}</span> : <h4 id={`wb-job-${job.id}`}><span className="wb-job-number">#{job.number}</span><span>{job.query}</span></h4>}
      <div className="wb-job-signals"><span className={`wb-status wb-status-${job.status}`}>{status}</span>{labels.map((label) => <span className="wb-quality" key={label}>{label}</span>)}</div>
      <button onClick={onOpen}>{job.status === "complete" && !expired && !deleting ? "查看报告" : "查看生成记录"}</button>
      {terminal && <details className="wb-job-more" ref={more} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); closeMenu(); } }}>
        <summary aria-label={`生成记录 #${job.number} 更多操作`} title="更多操作"><MoreHorizontal size={19} aria-hidden="true" /></summary>
        <div className="wb-job-menu" role="group" aria-label={`生成记录 #${job.number} 的操作`}>
          {formats.map(format => <button key={format} disabled={!available || busy || downloading} onClick={() => { closeMenu(); void save(format); }}>下载 {format.toUpperCase()}</button>)}
          <button className="wb-danger-text wb-job-delete" disabled={!available || busy || downloading || deleting} onClick={() => { closeMenu(); onRemove(); }}>{job.status === "complete" ? "删除这份报告" : "删除这条记录"}</button>
        </div></details>}
    </div>
    <div className="wb-job-meta"><span>提交于 <time dateTime={job.createdAt} title={dateText(job.createdAt)}>{listDateText(job.createdAt)}</time></span>
      <span>{job.status === "complete" ? expired ? "已到期并存档" : "本人在线截止" : "本次尚未生成报告文件"}{job.status === "complete" && <> <time dateTime={until} title={dateText(until)}>{listDateText(until, true)}</time></>}</span>
      {job.retryOf && <span>来自失败重试</span>}
    </div>
    {downloading && <p className="wb-meta" role="status">正在下载…</p>}{downloadError && <p className="wb-error-text" role="alert">{downloadError}{failedFormat && <button disabled={!available || busy || downloading} onClick={() => void save(failedFormat)}>重试下载 {failedFormat.toUpperCase()}</button>}</p>}
    {!conversation && pending(job) && <p className="wb-job-update">{interrupted ? "状态暂未更新 · " : ""}{job.status === "queued" ? "等待开始" : job.stage ? `正在${stageLabel(job.stage)}` : "具体执行阶段尚未提供"}</p>}
    {job.status === "failed" && <div className="wb-job-update"><p>{job.error || "本次生成未完成，可重试。"}</p>{job.retryable !== false && <button disabled={retryDisabled} onClick={onRetry}>重试（计一次生成）</button>}</div>}
    {conversation && pending(job) && <ResearchProgress job={job} interrupted={interrupted} />}
    </div>
  </article></li>;
}
