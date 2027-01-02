import LoadingSkeleton from "../shell/LoadingSkeleton";
import { Archive, ChevronDown, RefreshCw } from "lucide-react";
import { Notice, dateText } from "./workbench-ui";

/** Local display model only: adapt the published owner deletion DTO at its boundary. */
export type ArchiveDeletionEntry = {
  id: string; studyId: string; studyName?: string; number: number;
  finishedAt?: string; archivedAt?: string; readableUntil?: string; deleting: boolean; deletionUncertain?: boolean;
};
export default function WorkbenchArchiveDirectory({ entries, hasMore, loading, available, deletable = true, error, onRefresh, onMore, onDelete, embedded, filtering }: {
  embedded?: boolean; filtering?: boolean;
  entries: ArchiveDeletionEntry[]; hasMore: boolean; loading: boolean; available: boolean; deletable?: boolean; error?: string;
  onRefresh: () => void; onMore: () => void; onDelete: (entry: ArchiveDeletionEntry) => void;
}) {
  function deleteControl(entry: ArchiveDeletionEntry) {
    if (entry.deleting) return <span role="status">删除已确认，文件清理中</span>;
    if (!deletable) return null;
    return <>
      <button className="wb-danger-text" disabled={!available || loading || entry.deletionUncertain}
        onClick={() => onDelete(entry)} aria-label={`删除归档报告 #${entry.number}（${entry.studyName || entry.id}）`}>删除这份报告</button>
      {entry.deletionUncertain && <small className="wb-member-id">删除结果待确认</small>}
    </>;
  }
  return <section className={embedded ? "wb-archives wb-inline-archives" : "wb-card wb-archives"}
    aria-labelledby={embedded ? undefined : "wb-archives-title"} aria-label={embedded ? "已归档报告" : undefined}>
    {embedded ? <div className="wb-archive-tools">
      <span>{!loading && !error && !entries.length
        ? hasMore ? "已加载的归档中没有匹配项" : filtering ? "没有匹配的归档报告" : "暂无归档报告"
        : "归档后保留摘要和笔记，原文不再提供"}</span>
      <button type="button" title="刷新归档报告" aria-label="刷新归档报告" disabled={!available || loading} onClick={onRefresh}>
        <RefreshCw size={15} aria-hidden="true" />
      </button>
    </div> : <>
      <div className="wb-section-heading"><h2 id="wb-archives-title" className="wb-sr-only">已归档报告</h2><button disabled={!available || loading} onClick={onRefresh}>刷新</button></div>
      <p className="wb-meta">本人不能预览或下载归档报告，仍可删除。</p>
    </>}
    {error && <Notice error>{error}<button disabled={!available || loading} onClick={onRefresh}>重试</button></Notice>}
    {loading && <LoadingSkeleton layout="inline" label="正在读取归档报告…" />}
    {!embedded && !loading && !error && !entries.length && <p className="wb-empty">{hasMore ? "当前已读取的记录中没有归档报告，可继续加载。" : "没有已归档报告"}</p>}
    {embedded && entries.map(entry => <details key={entry.id} data-testid={`archive-${entry.id}`}>
      <summary><Archive size={17} aria-hidden="true" />
        <span>{entry.studyName || "报告"} · #{entry.number}
          <small>{entry.archivedAt ? dateText(entry.archivedAt) + " 归档" : "归档时间待登记"}</small>
        </span><ChevronDown size={15} aria-hidden="true" />
      </summary>
      <div>
        <p>报告编号 {entry.id}</p><p>生成时间 {dateText(entry.finishedAt)}</p><p>在线截止 {dateText(entry.readableUntil)}</p>
        {deleteControl(entry)}
      </div>
    </details>)}
    {!embedded && entries.length > 0 && <div className="wb-admin-scroll" role="region" aria-label="已归档报告" tabIndex={0}>
      <table className="wb-admin-table wb-archive-table" aria-label="本人归档报告删除目录"><thead><tr><th scope="col">原研究与报告</th><th scope="col">生成时间</th><th scope="col">在线截止</th><th scope="col">归档时间</th><th scope="col">操作</th></tr></thead>
        <tbody>{entries.map((entry) => <tr key={entry.id} data-testid={`archive-${entry.id}`}><th scope="row"><span>{entry.studyName || "原研究名称未提供"}</span><small className="wb-member-id">#{entry.number} · {entry.id}</small></th>
          <td data-label="生成时间">{dateText(entry.finishedAt)}</td><td data-label="在线截止">{dateText(entry.readableUntil)}</td><td data-label="归档时间">{entry.archivedAt ? dateText(entry.archivedAt) : "待登记"}</td>
          <td>{deleteControl(entry)}</td></tr>)}</tbody>
      </table>
    </div>}
    {hasMore && <button disabled={!available || loading} onClick={onMore}>加载更多归档报告</button>}
  </section>;
}
