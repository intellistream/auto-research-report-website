import { useEffect, useRef, useState } from "react";
import { ChevronDown, Check, Folder, Plus, Send } from "lucide-react";
import { errorMessage, type Usage } from "./workbench-api";
import type { Draft, Operation } from "./WorkbenchWorkspace";
import type { WorkspaceProject } from "./workbench-projects";
import { Notice, dateText, generationWait } from "./workbench-ui";
import { reportRetentionNotice } from "./workbench-retention";
export default function WorkbenchComposer({ draft, onDraft, available, operation, operationError, usage, usageError = "", onGenerate, onRefresh, projects, project = "", onProject, onAddProject, projectCreationUnknown = false, creating = false, creationUnknown = false, creationBusy = false, onCheckCreation }: {
  draft: Draft; onDraft: (draft: Draft) => void; available: boolean; operation?: Operation; operationError?: string; usage?: Usage; usageError?: string;
  onGenerate: () => void; onRefresh?: () => void; projects: WorkspaceProject[]; project?: string; onProject?: (id: string) => void; onAddProject?: (name: string) => Promise<string>; projectCreationUnknown?: boolean;
  creating?: boolean; creationUnknown?: boolean; creationBusy?: boolean; onCheckCreation?: () => void;
}) {
  const [quotaOpen, setQuotaOpen] = useState(false), [menuOpen, setMenuOpen] = useState(false), [projectName, setProjectName] = useState("");
  const [addingProject, setAddingProject] = useState(false), [projectError, setProjectError] = useState("");
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const picker = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!menuOpen) return;
    const close = (event: PointerEvent) => { if (!picker.current?.contains(event.target as Node)) setMenuOpen(false); };
    document.addEventListener("pointerdown", close); return () => document.removeEventListener("pointerdown", close);
  }, [menuOpen]);
  const keyword = draft.query.trim(), valid = [...keyword].length >= 2 && [...keyword].length <= 120 && /[\p{L}\p{N}]/u.test(keyword);
  const unavailableQuota = !!usage && (usage.charged >= usage.dailyGenerationLimit || usage.active >= usage.activeJobLimit);
  const locked = !!operation || creationUnknown || creationBusy || addingProject;
  const submit = () => { if (valid && available && !locked && !unavailableQuota) onGenerate(); };
  return <div className="wb-compose-area">
    <form className="wb-composer" aria-label="报告请求" onSubmit={event => { event.preventDefault(); submit(); }}>
      <label className="wb-sr-only" htmlFor="wb-query">报告内容</label>
      <textarea id="wb-query" name="query" value={draft.query} placeholder="请输入你想生成的报告内容" rows={3} maxLength={120} required disabled={locked} aria-describedby="wb-query-guidance" aria-invalid={draft.query.length > 0 && !valid ? true : undefined}
        onChange={event => onDraft({ ...draft, query: event.target.value })} onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }} />
      <div className="wb-compose-controls">
        <div className="wb-project-picker" ref={picker} onKeyDown={event => { if (event.key === "Escape") { setMenuOpen(false); trigger.current?.focus(); } }}>
          {creating ? <><button ref={trigger} type="button" className="wb-project-choice" disabled={locked || addingProject} aria-expanded={menuOpen} aria-controls="wb-project-options" onClick={() => setMenuOpen(value => !value)}><Folder size={15} aria-hidden="true" /><span>{projects.find(p => p.id === project)?.name || "选择项目"}</span><ChevronDown size={14} aria-hidden="true" /></button>
            {menuOpen && <div className="wb-project-options" id="wb-project-options" role="group" aria-label="选择对话项目">
              {[{ id: "", name: "不加入项目" }, ...projects].map(p => <button key={p.id} type="button" aria-pressed={project === p.id} onClick={() => { onProject?.(p.id); setMenuOpen(false); trigger.current?.focus(); }}><span>{p.name}</span>{project === p.id && <Check size={15} aria-hidden="true" />}</button>)}
              <div className="wb-project-create"><label htmlFor="wb-project-name">新项目名称</label><input id="wb-project-name" value={projectName} maxLength={120} disabled={addingProject || projectCreationUnknown} onChange={event => setProjectName(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
                <button type="button" disabled={addingProject || !available || (!projectCreationUnknown && !projectName.trim())} onClick={async () => {
                  if (addingProject) return; setAddingProject(true); setProjectError("");
                  try { const id = await onAddProject?.(projectName); if (id && alive.current) { onProject?.(id); setProjectName(""); setMenuOpen(false); trigger.current?.focus(); } }
                  catch (failure) { setProjectError(errorMessage(failure)); } finally { setAddingProject(false); }
                }}><Plus size={14} aria-hidden="true" />{addingProject ? "正在保存…" : projectCreationUnknown ? "检查项目创建结果" : "创建项目"}</button></div>
              {projectError && <p role="alert">{projectError}</p>}
            </div>}</> : <span className="wb-compose-project"><Folder size={15} aria-hidden="true" /><span>{projects.find(p => p.id === project)?.name || "不加入项目"}</span></span>}
        </div>
        <label className="wb-compose-days"><span className="wb-sr-only">检索时间</span><select value={draft.days} disabled={locked || addingProject} onChange={event => onDraft({ ...draft, days: Number(event.target.value) })}>{[7, 30, 90, 180, 365].map(days => <option key={days} value={days}>最近 {days} 天</option>)}</select></label>
        <button className="wb-primary wb-send" aria-label="生成报告" title="发送报告请求（Ctrl+Enter）" disabled={!valid || !available || locked || addingProject || unavailableQuota}><Send size={17} aria-hidden="true" /><span>{operation?.state === "pending" || creationBusy ? "正在提交…" : "发送"}</span></button>
      </div>
    </form>
    <div className="wb-compose-meta"><span id="wb-query-guidance">{draft.query.length > 0 && !valid ? "请输入 2–120 字，且包含文字或数字。" : "发送后生成报告 · 2–120 字"}</span><span className="wb-quota-summary" aria-busy={!usage && !usageError}>{usage ? "今日已用 " + usage.charged + "/" + usage.dailyGenerationLimit + " · 进行中 " + usage.active + "/" + usage.activeJobLimit : usageError ? "用量暂不可用，提交时核验" : null}</span><button type="button" className="wb-quota-toggle" aria-expanded={quotaOpen} aria-controls="wb-quota-details" onClick={() => setQuotaOpen(value => !value)}>额度详情</button></div>
    <div id="wb-quota-details" className="wb-quota-details" role="region" aria-label="生成额度详情" hidden={!quotaOpen}><p>额度跨本人所有项目和独立对话合计，创建项目或对话不计入。</p>{usage?.resetsAt && <p>北京时间 <time dateTime={usage.resetsAt}>{dateText(usage.resetsAt)}</time> 恢复日额度。</p>}{usageError && <p>{usageError}</p>}<p>{reportRetentionNotice}</p></div>
    <p className="wb-wait">{generationWait}</p>
    {unavailableQuota && usage && <Notice>{usage.active >= usage.activeJobLimit ? "你有生成尚未结束，请在工作区查看对应对话和进度，结束后再提交。" : "今日生成额度不足，可继续阅读已有报告，等待恢复或联系管理员。"}</Notice>}
    {operationError && <Notice error>{operationError}</Notice>}
    {creationUnknown && <Notice error>保存结果尚未确认。检查将沿用本次创建标记，找回同一个对话，再发送原报告请求。<button type="button" disabled={!available || creationBusy} onClick={onCheckCreation}>检查创建结果</button></Notice>}
    {operation?.state === "unknown" && <Notice error>{operation.error}<button type="button" disabled={!available} onClick={onGenerate}>检查本次提交结果</button><button type="button" onClick={onRefresh}>刷新任务列表</button><p>检查沿用原对话、原参数和同一次操作标记，不另建生成。</p></Notice>}
  </div>;
}
