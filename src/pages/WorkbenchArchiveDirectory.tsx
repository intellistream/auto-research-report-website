import LoadingSkeleton from "../shell/LoadingSkeleton";
import { Notice, dateText } from "./workbench-ui";

/** Local display model only: adapt the published owner deletion DTO at its boundary. */
export type ArchiveDeletionEntry = {
  id: string; studyId: string; studyName?: string; number: number;
  finishedAt?: string; archivedAt?: string; readableUntil?: string; deleting: boolean; deletionUncertain?: boolean;
};
export default function WorkbenchArchiveDirectory({ entries, hasMore, loading, available, error, onRefresh, onMore, onDelete }: {
  entries: ArchiveDeletionEntry[]; hasMore: boolean; loading: boolean; available: boolean; error?: string;
  onRefresh: () => void; onMore: () => void; onDelete: (entry: ArchiveDeletionEntry) => void;
}) {
  return <section className="wb-card wb-archives" aria-labelledby="wb-archives-title">
    <div className="wb-section-heading"><h2 id="wb-archives-title" className="wb-sr-only">已归档报告</h2><button disabled={!available || loading} onClick={onRefresh}>刷新</button></div>
    <p className="wb-meta">本人不能预览或下载归档报告，仍可删除。</p>
    {error && <Notice error>{error}<button disabled={!available || loading} onClick={onRefresh}>重试</button></Notice>}
    {loading && <LoadingSkeleton layout="inline" label="正在读取归档报告…" />}
    {!loading && !error && !entries.length && <p className="wb-empty">{hasMore ? "当前已读取的记录中没有归档报告，可继续加载。" : "没有已归档报告"}</p>}
    {entries.length > 0 && <div className="wb-admin-scroll" role="region" aria-label="已归档报告" tabIndex={0}>
      <table className="wb-admin-table wb-archive-table" aria-label="本人归档报告删除目录"><thead><tr><th scope="col">原研究与报告</th><th scope="col">生成时间</th><th scope="col">在线截止</th><th scope="col">归档时间</th><th scope="col">操作</th></tr></thead>
        <tbody>{entries.map((entry) => <tr key={entry.id} data-testid={`archive-${entry.id}`}><th scope="row"><span>{entry.studyName || "原研究名称未提供"}</span><small className="wb-member-id">#{entry.number} · {entry.id}</small></th>
          <td data-label="生成时间">{dateText(entry.finishedAt)}</td><td data-label="在线截止">{dateText(entry.readableUntil)}</td><td data-label="归档时间">{entry.archivedAt ? dateText(entry.archivedAt) : "待登记"}</td>
          <td>{entry.deleting ? <span role="status">删除已确认，文件清理中</span> : <button className="wb-danger-text" disabled={!available || loading || entry.deletionUncertain} onClick={() => onDelete(entry)} aria-label={`删除归档报告 #${entry.number}（${entry.studyName || entry.id}）`}>删除这份报告</button>}{entry.deletionUncertain && <small className="wb-member-id">删除结果待确认</small>}</td></tr>)}</tbody>
      </table>
    </div>}
    {hasMore && <button disabled={!available || loading} onClick={onMore}>加载更多归档报告</button>}
  </section>;
}
