import LoadingSkeleton from "../shell/LoadingSkeleton";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage, isAbort, type AuditFilters, type AuditPage, type WorkbenchApi } from "./workbench-api";
import { AuditTable } from "./WorkbenchAdminTables";
import { auditActions, auditFilterValues, emptyAuditFilters } from "./workbench-admin-model";
import { Notice } from "./workbench-ui";

export default function WorkbenchAudit({ api, available }: { api: WorkbenchApi; available: boolean }) {
  const [draft, setDraft] = useState({ ...emptyAuditFilters }), [filters, setFilters] = useState<AuditFilters>({});
  const [page, setPage] = useState<AuditPage>({ items: [] }), [loading, setLoading] = useState(true), [moreBusy, setMoreBusy] = useState(false);
  const [error, setError] = useState(""), [validation, setValidation] = useState(""), [revision, setRevision] = useState(0);
  const alive = useRef(true), epoch = useRef(0);
  const reading = useRef<AbortController | undefined>(undefined), paging = useRef<AbortController | undefined>(undefined);
  useEffect(() => { alive.current = true; return () => { alive.current = false; reading.current?.abort(); paging.current?.abort(); }; }, []);
  useEffect(() => {
    const generation = ++epoch.current, controller = new AbortController();
    reading.current = controller; paging.current?.abort(); setMoreBusy(false); setPage({ items: [] }); setError("");
    if (!available) { setLoading(false); return () => controller.abort(); }
    setLoading(true);
    const current = () => alive.current && !controller.signal.aborted && epoch.current === generation;
    api.audit(0, controller.signal, filters).then(next => { if (current()) setPage(next); })
      .catch(failure => { if (current() && !isAbort(failure)) setError(errorMessage(failure)); })
      .finally(() => { if (current()) setLoading(false); });
    return () => controller.abort();
  }, [api, available, filters, revision]);
  function cancelReads() { epoch.current++; reading.current?.abort(); paging.current?.abort(); }
  function apply(event: FormEvent) {
    event.preventDefault();
    try { const next = auditFilterValues(draft); cancelReads(); setValidation(""); setFilters(next); }
    catch (failure) { setValidation(failure instanceof Error ? failure.message : "筛选条件无效。"); }
  }
  function clear() { cancelReads(); setValidation(""); setDraft({ ...emptyAuditFilters }); setFilters({}); }
  async function more() {
    if (!available || loading || moreBusy || page.nextOffset === undefined) return;
    const controller = new AbortController(), generation = epoch.current; paging.current = controller; setMoreBusy(true); setError("");
    const current = () => alive.current && !controller.signal.aborted && epoch.current === generation;
    try {
      const next = await api.audit(page.nextOffset, controller.signal, filters);
      if (current()) setPage(old => ({ ...next, items: [...old.items.filter(item => !item.id || !next.items.some(row => row.id === item.id)), ...next.items] }));
    } catch (failure) { if (current() && !isAbort(failure)) setError(errorMessage(failure)); }
    finally { if (current()) setMoreBusy(false); }
  }
  return <section className="wb-audit" aria-label="操作记录">
    <div className="wb-section-heading"><h3>操作记录</h3>{!loading && page.total !== undefined && <span className="wb-meta">共 {page.total} 条</span>}</div>
    <form className="wb-research-filters" aria-label="操作记录筛选" onSubmit={apply}>
      <label>操作类型<select value={draft.action} disabled={!available} onChange={event => setDraft(old => ({ ...old, action: event.target.value }))}>
        <option value="">全部操作</option><option value="member">成员管理（全部）</option>{Object.entries(auditActions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>执行人<input value={draft.actor} maxLength={81} disabled={!available} placeholder="用户名、成员编号或系统" onChange={event => setDraft(old => ({ ...old, actor: event.target.value }))} /></label>
      <label>对象成员<input value={draft.target} maxLength={81} disabled={!available} placeholder="用户名或成员编号" onChange={event => setDraft(old => ({ ...old, target: event.target.value }))} /></label>
      <label>操作结果<select value={draft.result} disabled={!available} onChange={event => setDraft(old => ({ ...old, result: event.target.value }))}><option value="">全部结果</option><option value="success">成功</option><option value="failed">失败</option><option value="denied">已拒绝</option><option value="unchanged">无变化</option><option value="unknown">未识别</option></select></label>
      <label>操作起始日<input type="date" value={draft.fromDay} disabled={!available} onChange={event => setDraft(old => ({ ...old, fromDay: event.target.value }))} /></label>
      <label>操作截止日<input type="date" value={draft.untilDay} disabled={!available} onChange={event => setDraft(old => ({ ...old, untilDay: event.target.value }))} /></label>
      <div className="wb-actions"><button disabled={!available}>筛选</button><button type="button" disabled={!available} onClick={clear}>清除筛选</button><button type="button" disabled={!available || loading} onClick={() => setRevision(value => value + 1)}>刷新</button></div>
    </form>
    {validation && <Notice error>{validation}</Notice>}
    {error && <Notice error>{error}<button disabled={!available || loading} onClick={() => setRevision(value => value + 1)}>重试</button></Notice>}
    {loading && <LoadingSkeleton layout="inline" label="正在读取操作记录…" />}
    {!loading && !error && !page.items.length && <p className="wb-empty">没有符合筛选条件的操作记录</p>}
    {!!page.items.length && <AuditTable items={page.items} />}
    {page.nextOffset !== undefined && <button disabled={!available || loading || moreBusy} onClick={() => void more()}>{moreBusy ? "正在加载…" : "加载更多操作记录"}</button>}
  </section>;
}
