import LoadingSkeleton from "../shell/LoadingSkeleton";
import { identityText } from "./workbench-admin-model";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage, isAbort, type AdminRecord, type AdminReport, type Job, type Member, type ResearchFilters, type WorkbenchApi } from "./workbench-api";
import { AllGenerationTable, ReportArchiveTable } from "./WorkbenchResearchTables";
import { catalogFilters, emptyResearchFilters, generationFailureLabel } from "./workbench-catalog-model";
import { Notice, dateText, workbenchStageLabels } from "./workbench-ui";
import WorkbenchReport from "./WorkbenchReport";
import type { ReportFormat } from "./WorkbenchReportFiles";

export default function WorkbenchAdminResearch({ api, available }: { api: WorkbenchApi; available: boolean }) {
  const [kind, setKind] = useState<"records" | "reports">("records"), [draft, setDraft] = useState(emptyResearchFilters), [filters, setFilters] = useState<ResearchFilters>({}), [revision, setRevision] = useState(0);
  const [records, setRecords] = useState<AdminRecord[]>([]), [reports, setReports] = useState<AdminReport[]>([]), [cursor, setCursor] = useState<string>(), [loading, setLoading] = useState(true), [error, setError] = useState("");
  const [members, setMembers] = useState<Member[]>([]), [memberCursor, setMemberCursor] = useState<number>(), [memberBusy, setMemberBusy] = useState(false), [memberError, setMemberError] = useState("");
  const [selected, setSelected] = useState<{ type: "record" | "report"; id: string }>(), [record, setRecord] = useState<AdminRecord>(), [report, setReport] = useState<AdminReport>(), [detailError, setDetailError] = useState("");
  const [expandedRecord, setExpandedRecord] = useState<string>();
  useEffect(() => { setExpandedRecord(available && selected?.type === "record" ? selected.id : undefined); }, [selected, available]);
  const alive = useRef(true), epoch = useRef(0), listController = useRef<AbortController | undefined>(undefined), memberController = useRef<AbortController | undefined>(undefined);
  useEffect(() => { alive.current = true; return () => { alive.current = false; epoch.current++; listController.current?.abort(); memberController.current?.abort(); }; }, []);
  useEffect(() => {
    const controller = new AbortController(); memberController.current = controller;
    if (!available) return () => controller.abort();
    setMemberBusy(true); setMemberError("");
    api.members(0, controller.signal).then(page => { if (!controller.signal.aborted) { setMembers(page.items); setMemberCursor(page.nextOffset); } })
      .catch(failure => { if (!controller.signal.aborted && !isAbort(failure)) setMemberError(errorMessage(failure)); })
      .finally(() => { if (!controller.signal.aborted) setMemberBusy(false); });
    return () => controller.abort();
  }, [api, available]);
  useEffect(() => {
    const controller = new AbortController(), generation = ++epoch.current; listController.current?.abort(); listController.current = controller;
    setCursor(undefined); setRecords([]); setReports([]); setError("");
    if (!available) { setLoading(false); return () => controller.abort(); }
    setLoading(true);
    const current = () => !controller.signal.aborted && generation === epoch.current;
    const request = kind === "records" ? api.adminRecords(filters, undefined, controller.signal).then(page => { if (current()) { setRecords(page.items); setCursor(page.nextCursor); } })
      : api.adminReports(filters, undefined, controller.signal).then(page => { if (current()) { setReports(page.items); setCursor(page.nextCursor); } });
    request.catch(failure => { if (current() && !isAbort(failure)) setError(errorMessage(failure)); }).finally(() => { if (current()) setLoading(false); });
    return () => controller.abort();
  }, [api, available, kind, filters, revision]);
  useEffect(() => {
    const controller = new AbortController(); setRecord(undefined); setReport(undefined); setDetailError("");
    if (!selected || !available) return () => controller.abort();
    const request = selected.type === "record" ? api.adminRecord(selected.id, controller.signal).then(next => { if (!controller.signal.aborted) setRecord(next); })
      : api.adminReport(selected.id, controller.signal).then(next => { if (!controller.signal.aborted) setReport(next); });
    request.catch(failure => { if (!controller.signal.aborted && !isAbort(failure)) setDetailError(errorMessage(failure)); });
    return () => controller.abort();
  }, [api, selected, available, revision]);
  async function more() {
    if (!cursor || loading || !available) return; const generation = epoch.current, controller = new AbortController(); listController.current = controller; setLoading(true); setError("");
    const current = () => alive.current && !controller.signal.aborted && generation === epoch.current;
    try {
      if (kind === "records") { const page = await api.adminRecords(filters, cursor, controller.signal); if (current()) { setRecords(old => [...old.filter(row => !page.items.some(next => next.id === row.id)), ...page.items]); setCursor(page.nextCursor); } }
      else { const page = await api.adminReports(filters, cursor, controller.signal); if (current()) { setReports(old => [...old.filter(row => !page.items.some(next => next.id === row.id)), ...page.items]); setCursor(page.nextCursor); } }
    } catch (failure) { if (current() && !isAbort(failure)) setError(errorMessage(failure)); } finally { if (current()) setLoading(false); }
  }
  async function moreMembers(offset = memberCursor ?? 0) {
    if (memberBusy || !available) return; const controller = new AbortController(); memberController.current = controller; setMemberBusy(true); setMemberError("");
    try { const page = await api.members(offset, controller.signal); if (alive.current && !controller.signal.aborted) { setMembers(old => offset === 0 ? page.items : [...old.filter(row => !page.items.some(next => next.user_id === row.user_id)), ...page.items]); setMemberCursor(page.nextOffset); } }
    catch (failure) { if (alive.current && !controller.signal.aborted && !isAbort(failure)) setMemberError(errorMessage(failure)); } finally { if (alive.current && !controller.signal.aborted) setMemberBusy(false); }
  }
  function apply(event?: FormEvent, nextKind = kind) {
    event?.preventDefault();
    try { setFilters(catalogFilters(draft, nextKind)); setError(""); setSelected(undefined); setKind(nextKind); } catch (failure) { setError(failure instanceof Error ? failure.message : "筛选条件无效。"); }
  }
  return <section className="wb-admin-research" aria-label="研究记录与存档">
    <nav className="wb-tabs" aria-label="研究与存档视图"><button aria-pressed={kind === "records"} onClick={() => apply(undefined, "records")}>全部生成记录</button><button aria-pressed={kind === "reports"} onClick={() => apply(undefined, "reports")}>报告存档</button></nav>
    <form className="wb-research-filters" onSubmit={apply}>
      <label>成员<select className="site-field" value={draft.userId} onChange={event => setDraft(old => ({ ...old, userId: event.target.value }))}><option value="">全部成员</option>{draft.userId && !members.some(row => row.user_id === draft.userId) && <option value={draft.userId}>已选成员 {draft.userId}</option>}{members.map(member => <option key={member.user_id} value={member.user_id}>{identityText(member.user_id, member.auth_provider === "github" ? member.github_login || member.username : null, member.username)}{member.status === "disabled" ? "（已停用）" : ""}</option>)}</select></label>
      <label>研究编号<input className="site-field" value={draft.studyId} maxLength={80} onChange={event => setDraft(old => ({ ...old, studyId: event.target.value.trim() }))} placeholder="可按研究编号筛选" /></label>
      {kind === "records" ? <label>生成状态<select className="site-field" value={draft.status} onChange={event => setDraft(old => ({ ...old, status: event.target.value }))}><option value="">全部状态</option><option value="queued">排队中</option><option value="running">生成中</option><option value="failed">生成失败</option><option value="complete">已生成</option></select></label>
        : <label>报告范围<select className="site-field" value={draft.archive} onChange={event => setDraft(old => ({ ...old, archive: event.target.value }))}><option value="all">在线与冷存档</option><option value="online">在线</option><option value="archived">冷存档</option></select></label>}
      <label>{kind === "records" ? "提交起始日" : "生成起始日"}<input className="site-field" type="date" value={draft.fromDay} onChange={event => setDraft(old => ({ ...old, fromDay: event.target.value }))} /></label>
      <label>{kind === "records" ? "提交截止日" : "生成截止日"}<input className="site-field" type="date" value={draft.untilDay} onChange={event => setDraft(old => ({ ...old, untilDay: event.target.value }))} /></label>
      <div className="wb-actions"><button className="field-button" disabled={!available || loading}>应用筛选</button><button type="button" disabled={!available || loading} onClick={() => { setDraft(emptyResearchFilters); setFilters(kind === "reports" ? { archive: "all" } : {}); setSelected(undefined); }}>清除筛选</button><button type="button" disabled={!available || loading} onClick={() => setRevision(value => value + 1)}>刷新</button></div>
    </form>
    {memberCursor !== undefined && <button disabled={memberBusy || !available} onClick={() => void moreMembers()}>加载更多成员选项</button>}{memberError && <Notice error>成员选项未完整读取：{memberError}<button disabled={memberBusy || !available} onClick={() => void moreMembers(0)}>重试成员选项</button></Notice>}
    {error && <Notice error>{error}<button disabled={loading || !available} onClick={() => setRevision(value => value + 1)}>重试</button></Notice>}
    {selected ? <section className="wb-card"><div className="wb-actions"><button onClick={() => setSelected(undefined)}>返回列表</button><button disabled={!available} onClick={() => setRevision(value => value + 1)}>刷新记录</button></div>
      {detailError ? <Notice error>{detailError}</Notice> : record ? <><h4>生成记录 #{record.number}</h4><section className="wb-record-question" aria-label="提问内容"><h5>提问内容</h5><p className="preserve">{record.query}</p></section><dl className="wb-metadata"><div><dt>所属成员</dt><dd>{identityText(record.userId, record.githubLogin, record.username)}</dd></div><div><dt>研究</dt><dd>{record.studyName || record.studyId}</dd></div><div><dt>提交时刻</dt><dd>{dateText(record.createdAt)}</dd></div><div><dt>结束时刻</dt><dd>{dateText(record.finishedAt)}</dd></div><div><dt>资料检索范围</dt><dd>本次选择：最近 {record.days} 天</dd></div><div><dt>生成状态</dt><dd>{{queued:"排队中",running:"生成中",failed:"生成失败",complete:"已生成"}[record.status]}</dd></div></dl>
        {record.status === "failed" && <Notice>{generationFailureLabel(record.errorCode)}；本记录{record.reportId ? "有关联报告" : "没有报告"}。</Notice>}{!!record.stageHistory?.length && <details><summary>执行阶段记录</summary><ol>{record.stageHistory.map((stage,index) => <li key={index}>{workbenchStageLabels[stage] || "阶段未提供"}</li>)}</ol></details>}{record.reportId ? <><button disabled={!available} aria-expanded={expandedRecord === record.id} aria-controls={`wb-record-report-${record.id}`} onClick={() => setExpandedRecord(old => old === record.id ? undefined : record.id)}>{expandedRecord === record.id ? "收起报告" : "查看报告"}</button>
          {expandedRecord === record.id && <section className="wb-record-report" id={`wb-record-report-${record.id}`} aria-label="本条记录的报告"><InlineAdminReport key={record.reportId} api={api} id={record.reportId} available={available} /></section>}</> : <p className="wb-meta">尚无报告。</p>}</>
        : report ? <><p className="wb-meta">所属成员：{identityText(report.userId, report.githubLogin, report.username)} · 原研究：{report.studyName || report.studyId}</p><AdminReportContent api={api} report={report} available={available} /></>
          : <LoadingSkeleton layout="inline" label="正在读取记录…" />}
    </section> : kind === "records" ? records.length ? <AllGenerationTable entries={records.map(row => ({ ...row, ownerId: row.userId, error: row.status === "failed" ? generationFailureLabel(row.errorCode) : undefined }))} available={available} onRecord={id => setSelected({type:"record",id})} /> : !loading && !error && <p className="wb-empty">当前筛选没有生成记录</p>
      : reports.length ? <ReportArchiveTable entries={reports.map(row => ({ ...row, ownerId:row.userId, readableUntil:row.userReadableUntil, archived:row.reportArchived, contentReady:row.contentState === "ready" }))} available={available} onReport={id => setSelected({type:"report",id})} /> : !loading && !error && <p className="wb-empty">当前筛选没有报告</p>}
    {loading && <LoadingSkeleton layout="inline" label={kind === "records" ? "正在读取生成记录…" : "正在读取报告存档…"} />}{!selected && cursor && <button disabled={!available || loading} onClick={() => void more()}>加载更多</button>}
  </section>;
}

function AdminReportContent({ api, report, available }: { api: WorkbenchApi; report: AdminReport; available: boolean }) {
  const readReport = useCallback((format: ReportFormat, signal?: AbortSignal) => api.adminReportFile(report.id, format, signal), [api, report.id]);
  const reportJob: Job = { id: report.id, studyId: report.studyId, number: report.number, query: report.query, days: report.days, status: "complete", createdAt: "", completedAt: report.finishedAt,
    reportId: report.reportId, userReadableUntil: report.userReadableUntil, quality: report.quality, coverage: report.coverage };
  return <WorkbenchReport api={api} job={reportJob} readReport={readReport} formats={(["html","pdf","json"] as const).filter(format => !!report.formats[format])} enforceDeadline={false} readAllowed={report.contentState === "ready"} available={available} />;
}
function InlineAdminReport({ api, id, available }: { api: WorkbenchApi; id: string; available: boolean }) {
  const [report, setReport] = useState<AdminReport>(), [error, setError] = useState(""), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setReport(undefined); setError("");
    if (!available) return () => controller.abort();
    api.adminReport(id, controller.signal).then(next => { if (!controller.signal.aborted) setReport(next); })
      .catch(failure => { if (!controller.signal.aborted && !isAbort(failure)) setError(errorMessage(failure)); });
    return () => controller.abort();
  }, [api, id, available, attempt]);
  if (error) return <Notice error>{error}<button disabled={!available} onClick={() => setAttempt(value => value + 1)}>重新读取报告信息</button></Notice>;
  return report ? <AdminReportContent api={api} report={report} available={available} /> : <LoadingSkeleton layout="inline" label="正在读取报告信息…" />;
}
