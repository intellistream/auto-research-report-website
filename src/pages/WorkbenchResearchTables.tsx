import { identityText } from "./workbench-admin-model";
import { dateText, listDateText, stageLabel } from "./workbench-ui";
import { deadlineReached } from "./workbench-retention";

/** Display models, not wire DTOs; all names and inputs come from authorized catalog responses. */
export type AdminGenerationRow = {
  id: string; studyId: string; ownerId: string; githubLogin?: string | null; username?: string; studyName?: string; number: number;
  query: string; status: "queued" | "running" | "failed" | "complete"; stage?: string; error?: string;
  createdAt: string; reportId?: string;
};
export type AdminReportRow = {
  id: string; studyId: string; ownerId: string; githubLogin?: string | null; username?: string; studyName?: string; number: number;
  query: string; finishedAt?: string; readableUntil?: string; archived: boolean; contentReady: boolean;
};
const statusLabels = { queued: "排队中", running: "生成中", failed: "生成失败", complete: "已生成" };
const memberName = (row: { githubLogin?: string | null; username?: string; ownerId: string }) => identityText(row.ownerId, row.githubLogin, row.username);
export function AllGenerationTable({ entries, available, onRecord }: { entries: AdminGenerationRow[]; available: boolean; onRecord: (id: string) => void }) {
  return <div className="wb-admin-scroll" role="region" aria-label="全部生成记录，可横向滚动" tabIndex={0}><table className="wb-admin-table wb-research-record-table" aria-label="全部生成记录"><thead><tr><th scope="col">成员</th><th scope="col">研究</th><th scope="col">生成编号</th><th scope="col">提问</th><th scope="col">状态</th><th scope="col">提交时间</th><th scope="col">操作</th></tr></thead>
    <tbody>{entries.map(row=><tr key={row.id} data-testid={`admin-generation-${row.id}`}><td>{memberName(row)}</td><td>{row.studyName || "研究"}<small className="wb-member-id">{row.studyId}</small></td><th scope="row"><span>#{row.number}</span><small className="wb-member-id">{row.id}</small></th><td className="wb-record-query">{row.query}</td>
      <td><span className={`wb-status wb-status-${row.status}`}>{statusLabels[row.status]}</span>{row.status === "running" && row.stage && <small className="wb-member-id">{stageLabel(row.stage) || "执行阶段未提供"}</small>}{row.status === "failed" && row.error && <small className="wb-member-id">{row.error}</small>}</td>
      <td><time dateTime={row.createdAt} title={dateText(row.createdAt)}>{listDateText(row.createdAt)}</time></td><td><button disabled={!available} onClick={()=>onRecord(row.id)}>查看详情</button></td></tr>)}</tbody>
  </table></div>;
}
export function ReportArchiveTable({ entries, available, onReport }: { entries: AdminReportRow[]; available: boolean; onReport: (reportId: string) => void }) {
  return <div className="wb-admin-scroll" role="region" aria-label="报告存档，可横向滚动" tabIndex={0}><table className="wb-admin-table wb-research-record-table" aria-label="报告存档"><thead><tr><th scope="col">成员</th><th scope="col">原研究与报告</th><th scope="col">报告问题</th><th scope="col">生成时间</th><th scope="col">本人在线截止</th><th scope="col">范围</th><th scope="col">操作</th></tr></thead>
    <tbody>{entries.map(row=>{const knownDeadline=!!row.readableUntil && Number.isFinite(Date.parse(row.readableUntil));const cold=row.archived || (knownDeadline && deadlineReached(row.readableUntil));return <tr key={row.id} data-testid={`admin-report-${row.id}`}><td>{memberName(row)}</td><th scope="row"><span>{row.studyName || row.studyId}</span><small className="wb-member-id">#{row.number} · {row.id}</small></th><td className="wb-record-query">{row.query}</td>
      <td>{dateText(row.finishedAt)}</td><td>{dateText(row.readableUntil)}</td><td>{cold ? "冷存档" : knownDeadline ? "在线" : "期限未提供"}</td><td>{row.contentReady ? <button disabled={!available} onClick={()=>onReport(row.id)}>查看报告</button> : <span className="wb-meta">报告文件不可用</span>}</td></tr>;})}</tbody>
  </table></div>;
}
