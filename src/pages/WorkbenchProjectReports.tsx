import LoadingSkeleton from "../shell/LoadingSkeleton";
import { lazy, Suspense, useState } from "react";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import { Archive, ChevronDown, FileText, History, Search } from "lucide-react";
import type { Job, WorkbenchApi } from "./workbench-api";
import { reportJobTitle } from "./workbench-report-presentation";

const WorkbenchArchives = lazy(() => import("./WorkbenchArchives"));

export default function WorkbenchProjectReports({ api, projectId, jobs, status, onRetry, available, readOnly = false, onOpen, onDeleted, reportFocused = true }: {
  reportFocused?: boolean;
  status?: "loading" | "error" | "ready"; onRetry?: () => void;
  api: WorkbenchApi; projectId: string | null; jobs: Job[]; available: boolean; readOnly?: boolean; onOpen: (id: string) => void; onDeleted: (id: string) => void;
}) {
  const [tab, setTab] = useState<"online" | "archived">("online");
  const [filters, setFilters] = useState({ online: "", archived: "" });
  const search = filters[tab], label = tab === "online" ? "搜索报告名称" : "搜索项目或报告编号";
  const query = search.trim().toLocaleLowerCase(), now = Date.now();
  const online = jobs.filter(job => job.status === "complete" && !job.reportExpired && job.deleteState !== "complete" && job.deleteState !== "pending"
    && (!job.userReadableUntil || Date.parse(job.userReadableUntil) > now));
  const reports = online.filter(job => !query || [job.query, reportJobTitle(job)].some(text => text?.toLocaleLowerCase().includes(query)))
    .sort((a, b) => Date.parse(b.completedAt || b.createdAt) - Date.parse(a.completedAt || a.createdAt));
  if (tab === "online" && !online.length && status !== "loading" && status !== "error") {
    return <section className="wb-history wb-history-empty">
      <h3><History size={17} aria-hidden="true" />历史报告</h3>
      <button type="button" onClick={() => setTab("archived")}><Archive size={15} aria-hidden="true" />查看归档</button>
    </section>;
  }
  return <details className="wb-history wb-project-reports" open={reportFocused || !online.length}>
    <summary><History size={17} aria-hidden="true" />历史报告与归档<ChevronDown size={15} aria-hidden="true" /></summary>
    <div className="wb-project-report-controls">
      <div role="group" aria-label="报告范围">
        <button type="button" aria-pressed={tab === "online"} onClick={() => setTab("online")}>在线</button>
        <button type="button" aria-pressed={tab === "archived"} onClick={() => setTab("archived")}>已归档</button>
      </div>
      {(tab === "archived" || online.length > 0) && <label className="wb-history-search">
        <Search size={15} aria-hidden="true" />
        <input type="search" aria-label={label} placeholder={label} value={search}
          onChange={event => setFilters({ ...filters, [tab]: event.target.value })} />
      </label>}
    </div>
    {tab === "online" && status === "error" && <div role="alert">项目报告列表同步失败。 {onRetry && <button disabled={!available} onClick={onRetry}>重试同步</button>}</div>}
    {tab === "online" && status === "loading" && <LoadingSkeleton layout="inline" label="正在同步项目报告…" />}
    <div className="wb-project-report-list">
      {tab === "archived" ? <>
        <AsyncLoadBoundary fallback={<PageLoadError siteUnavailable />}>
          <Suspense fallback={<LoadingSkeleton layout="inline" label="正在加载归档报告…" />}>
            <WorkbenchArchives embedded key={projectId || "all"} api={api} available={available} readOnly={readOnly} studyId={projectId || undefined} filterText={search} onDeleteConfirmed={onDeleted} />
          </Suspense>
        </AsyncLoadBoundary>
      </>
        : reports.length ? <ul>{reports.map(job => {
          const title = reportJobTitle(job);
          return <li key={job.id}><button aria-label={`报告 #${job.number} · ${title}`} title={job.query} onClick={() => onOpen(job.id)}>
            <FileText size={18} aria-hidden="true" /><span><strong>{title}</strong>
              <small>报告 #{job.number} · {new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "long", day: "numeric" }).format(new Date(job.completedAt || job.createdAt))}
                {job.userReadableUntil && ` · 剩余 ${Math.max(0, Math.ceil((Date.parse(job.userReadableUntil) - now) / 86400000))} 天`}</small>
            </span></button></li>;
        })}</ul>
          : status !== "loading" && status !== "error" && <div className="wb-materials-empty" role="status">没有匹配的报告
            <button type="button" onClick={() => setFilters({ ...filters, online: "" })}>清除搜索</button>
          </div>}
    </div>
  </details>;
}
