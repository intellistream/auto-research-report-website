import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation } from "react-router-dom";
import { useWorkbenchSession, type WorkbenchSessionState } from "./WorkbenchSession";
import { sessionActionsBlocked } from "./workbench-session-access";
import { loginRouteFor } from "./workbench-navigation";
import { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import { preparePublicEvidence, type PublicEvidenceTarget } from "./public-project-evidence";
import type { Study } from "./workbench-api";
import "./public-project-evidence.css";

type ProjectSelection = { scope: string; projectId: string };
const subscribeToHydration = () => () => {};
const selectedProjects = new WeakMap<object, ProjectSelection>();
function projectScope(state: WorkbenchSessionState) {
  const member = state.session!.member;
  return JSON.stringify([member.user_id, member.authz_version, state.sessionValidation.loginGeneration]);
}
function preferProject(state: WorkbenchSessionState, projectId: string) {
  const selection = { scope: projectScope(state), projectId };
  selectedProjects.set(state.api, selection);
  return selection;
}
function preferredProject(state: WorkbenchSessionState) {
  const previous = selectedProjects.get(state.api);
  if (previous?.scope === projectScope(state)) return previous;
  // The research path may still belong to the previous account. Only seed it
  // for this API's first session; an invalidated preference stays empty.
  const projectId = previous ? "" : new URL(state.research.path, "https://local.invalid").searchParams.get("project") ?? "";
  return preferProject(state, projectId);
}
export default function PublicProjectEvidenceEntry({ target }: { target: PublicEvidenceTarget }) {
  const state = useWorkbenchSession();
  const location = useLocation();
  // Public shells are rendered by path without the browser's query. Start
  // hydration with that same link, then restore the live router query.
  const hydrated = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  if (import.meta.env.VITE_WORKBENCH_MODE !== "enabled") return null;
  if (!state?.session) return <Link className="public-evidence-entry" to={loginRouteFor(location.pathname, hydrated ? location.search : "")}>登录后加入项目</Link>;
  const member = state.session.member;
  if (member.read_only || member.role === "viewer") return <small>当前账号只读</small>;
  return <MemberEntry key={`${member.user_id}:${member.authz_version}:${state.sessionValidation.loginGeneration}:${JSON.stringify(target)}`} state={state} target={target} />;
}
function MemberEntry({ state, target }: { state: WorkbenchSessionState; target: PublicEvidenceTarget }) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [projectId, setProjectId] = useState(""), [projects, setProjects] = useState<Study[]>([]);
  const chosenProject = useRef<ProjectSelection | undefined>(undefined);
  const [confirmed, setConfirmed] = useState(false), [added, setAdded] = useState<string>();
  const [prepared, setPrepared] = useState<Awaited<ReturnType<typeof preparePublicEvidence>>>();
  const [referenceId, setReferenceId] = useState("");
  const [offset, setOffset] = useState(0), [more, setMore] = useState(false);
  const generation = useRef(0), request = useRef<AbortController | null>(null);
  const currentState = useRef(state); currentState.current = state;
  const blocked = sessionActionsBlocked(state);
  useLayoutEffect(() => {
    const clear = () => { generation.current++; request.current?.abort(); preferProject(state, ""); chosenProject.current = undefined; setOpen(false); setProjects([]); setPrepared(undefined); setAdded(undefined); setConfirmed(false); setProjectId(""); setBusy(false); setError(""); setReferenceId(""); setMore(false); setOffset(0); };
    const unsubscribe = state.onClearMemory?.(clear);
    return () => { generation.current++; request.current?.abort(); unsubscribe?.(); };
  }, [state.api, state.onClearMemory]);
  useLayoutEffect(() => { if (blocked) { generation.current++; request.current?.abort(); setBusy(false); setAdded(undefined); setConfirmed(false); } }, [blocked]);
  async function load(nextOffset = 0) {
    if (blocked) return;
    const selection = chosenProject.current ?? preferredProject(state);
    const destination = nextOffset ? projectId : selection.projectId;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    const token = ++generation.current; setOpen(true); setBusy(true); setError(""); setProjectId(destination); setConfirmed(false); setAdded(undefined);
    try {
      const [page, source] = await Promise.all([state.api.studies(nextOffset, "", controller.signal), prepared ? Promise.resolve(prepared) : preparePublicEvidence(target, controller.signal)]);
      let incoming = page.items;
      let projectMissing = false;
      if (!nextOffset && destination && !incoming.some(item => item.id === destination)) {
        try { incoming = [await state.api.study(destination, controller.signal), ...incoming]; }
        catch (failure) {
          if (!(failure && typeof failure === "object" && "status" in failure && (failure.status === 403 || failure.status === 404))) throw failure;
          projectMissing = true;
        }
      }
      if (token !== generation.current || controller.signal.aborted) return;
      if (projectMissing) {
        // A newer choice may have the same project ID. Invalidate only the
        // selection this read checked, never a later explicit selection.
        if (selectedProjects.get(state.api) === selection) preferProject(state, "");
        chosenProject.current = undefined; setProjectId(""); setError("原项目已不可用，请重新选择。");
      }
      setProjects(previous => nextOffset ? [...previous, ...incoming.filter(item => !previous.some(old => old.id === item.id))] : incoming);
      setOffset(page.offset + page.items.length); setMore(page.offset + page.items.length < page.total); setPrepared(source);
    } catch (failure) { if (token === generation.current && !controller.signal.aborted) { setProjects([]); setError(failure instanceof Error ? failure.message : "读取未完成，请重试"); } }
    finally { if (token === generation.current) setBusy(false); }
  }
  async function add() {
    if (blocked || busy || !confirmed || !prepared || !projects.some(item => item.id === projectId)) return;
    const controller = new AbortController(); request.current = controller; const token = ++generation.current;
    const destination = projectId; setBusy(true); setError(""); setAdded(undefined); setConfirmed(false);
    try {
      const ref = prepared.references.find(item => item.refId === referenceId);
      const input = { ...prepared.input, ...(ref ? { locator: { page: null, section: ref.section, locationId: ref.refId, parseVersion: prepared.input.pinnedRevision } } : {}) };
      const result = await new WorkbenchProjectEvidenceApi(state.api).add(destination, input, controller.signal);
      if (token !== generation.current || controller.signal.aborted || sessionActionsBlocked(currentState.current)) return;
      if (result.projectId !== destination) throw Error("项目响应不一致");
      setAdded(destination); setConfirmed(false);
    } catch (failure) { if (token === generation.current && !controller.signal.aborted) setError(failure instanceof Error ? `加入未确认：${failure.message}` : "加入未确认，请在项目中核对后重试"); }
    finally { if (token === generation.current) setBusy(false); }
  }
  return <div className="public-evidence-entry" data-selection-ignore="true">
    <button type="button" disabled={blocked || busy} onClick={() => { if (open) { setOpen(false); setConfirmed(false); } else void load(); }} aria-expanded={open}>加入研究项目</button>
    {open && <div className="public-evidence-form" role="group" aria-label="加入研究项目">
      <label>研究项目 <select aria-label="研究项目" value={projectId} disabled={busy || blocked} onChange={event => { chosenProject.current = preferProject(state, event.target.value); setProjectId(event.target.value); setConfirmed(false); setAdded(undefined); setError(""); }}>
        <option value="">请选择项目</option>{projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      {more && <button type="button" disabled={busy || blocked} onClick={() => void load(offset)}>更多项目</button>}
      {prepared && prepared.references.length > 0 && <label>页段定位 <select aria-label="页段定位" disabled={busy || blocked} value={referenceId} onChange={event => { setReferenceId(event.target.value); setConfirmed(false); setAdded(undefined); }}>
        <option value="">整张卡片及全部来源定位</option>{prepared.references.map(ref => <option key={ref.refId} value={ref.refId}>{ref.section}</option>)}
      </select></label>}
      <label><input type="checkbox" checked={confirmed} disabled={busy || blocked} onChange={event => setConfirmed(event.target.checked)} />确认将此来源及其阅读范围用于所选项目</label>
      <button type="button" disabled={busy || blocked || !confirmed || !projectId || !prepared || !projects.some(item => item.id === projectId)} onClick={() => void add()}>{busy ? "正在处理…" : "确认加入"}</button>
      {added && <p role="status">已加入 <Link to={`/research?project=${encodeURIComponent(added)}`}>{projects.find(item => item.id === added)?.name}</Link></p>}
      {error && <p role="alert">{error} <button type="button" disabled={busy || blocked} onClick={() => void load()}>重新读取</button></p>}
      {!busy && !error && !projects.length && <Link to="/research">先创建研究项目</Link>}
    </div>}
  </div>;
}
