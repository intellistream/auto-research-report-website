import LoadingSkeleton from "../shell/LoadingSkeleton";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { clearHomeQuestion, homeQuestion, retainForSignIn } from "./research-prefill";
import { Github } from "lucide-react";
import { Notice } from "./workbench-ui";
import { useWorkbenchSession, type WorkbenchSessionState } from "./WorkbenchSession";
import { adminLocation, archivesLocation, safeResearchContext, loginRouteFor, safeNextPath, githubLoginHref, registerRouteFor } from "./workbench-navigation";
import { WorkbenchError, type Session, type WorkbenchApi } from "./workbench-api";
import "./workbench.css";
import "./workbench-agent.css";
import "./workbench-agent-layout.css";

const WorkbenchWorkspace = lazy(() => import("./WorkbenchWorkspace"));
const WorkbenchAgentWorkspace = lazy(() => import("./WorkbenchAgentWorkspace"));
const WorkbenchAdmin = lazy(() => import("./WorkbenchAdmin"));
const WorkbenchArchives = lazy(() => import("./WorkbenchArchives"));

// Each view loads independently so a slow or failed import cannot discard a draft in another view.
function WorkbenchView({ name, hidden, children }: {
  name: "research" | "archives" | "admin"; hidden: boolean; children: ReactNode;
}) {
  return <div hidden={hidden} data-workbench-view={name}>
    <AsyncLoadBoundary fallback={<PageLoadError siteUnavailable={name === "research"} />}>
      <Suspense fallback={<LoadingSkeleton layout="section" label="正在加载工作台…" />}>
        {children}
      </Suspense>
    </AsyncLoadBoundary>
  </div>;
}

export default function ResearchWorkbench() {
  const state = useWorkbenchSession(), location = useLocation(), navigate = useNavigate();
  const admin = location.pathname === adminLocation, archives = location.pathname === archivesLocation;
  if (!state) return <div className="workbench"><LoadingSkeleton layout="page" label="正在确认登录状态…" /></div>;
  const { api, session, checking, validating, message, checkError, connection, logoutRetry, checkSession, logout, research, openResearch, rememberResearch } = state;
  const question = !admin && !archives && !location.search ? homeQuestion() : "";
  const safeNext = safeNextPath(location.pathname + location.search);
  if (!session) return <section className="workbench wb-login" aria-labelledby="wb-title">
    <header><h1 id="wb-title">{admin ? "管理后台" : archives ? "已归档报告" : "研究助手"}</h1>
      {admin && <p>仅管理员可访问</p>}</header>
    {question && <div className="wb-incoming-question"><p>{question}</p></div>}
    {checking ? <LoadingSkeleton layout="page" label="正在确认登录状态…" /> : <>
      {message && <Notice><p>{message}</p>
        {state.loginDiagnosticId && <p>诊断号：{state.loginDiagnosticId}</p>}
        {logoutRetry === null && <button type="button" aria-label="关闭登录提示" onClick={state.clearLoginResult}>关闭</button>}
      </Notice>}
      {logoutRetry !== null ? <button className="wb-primary" onClick={() => void logout(logoutRetry)}>重试退出</button>
        : <div className="wb-actions"><Link className="wb-button wb-primary" to={loginRouteFor(location.pathname, location.search)} onClick={() => {
          if (question) retainForSignIn();
          state.clearLoginResult();
        }}>{question ? "登录后继续" : "前往登录"}</Link>
          {!question && <>
            <Link className="wb-button" to={registerRouteFor(safeNext)}>注册新账号</Link>
            <a className="wb-button" href={githubLoginHref(safeNext)} onClick={state.clearLoginResult}><Github size={17} aria-hidden />使用 GitHub 账号登录</a>
          </>}
        </div>}
      {checkError && <Notice error><p>{checkError}</p><button disabled={validating} onClick={() => void checkSession()}>{validating ? "正在检查…" : "重试"}</button></Notice>}
      {admin && <Link className="wb-button" to="/research">返回我的研究</Link>}
    </>}
  </section>;
  const isPersonalAgent = session.member.authz_version !== undefined;
  return <div className="workbench">
    {connection && <Notice error>{connection} <button disabled={validating} onClick={() => void checkSession()}>{validating ? "正在检查…" : "重试"}</button></Notice>}
    <SignedWorkbench key={isPersonalAgent ? `${session.member.user_id}:v4:${session.member.authz_version}` : session.member.user_id} api={api} session={session} available={!checking && !validating && !checkError && Date.parse(session.expires_at) > Date.now()} routineRevalidating={state.routineRevalidating} sessionValidation={state.sessionValidation} research={research} openResearch={openResearch} onArchives={() => navigate(archivesLocation, { state: { researchReturn: rememberResearch() } })} onClearMemory={state.onClearMemory} composerDraftStore={state.composerDraftStore} notifyAuthRejected={state.notifyAuthRejected} />
  </div>;
}
function SignedWorkbench({ api: sourceApi, session, available, routineRevalidating, sessionValidation, research, openResearch, onArchives, onClearMemory, composerDraftStore, notifyAuthRejected }: {
  api: WorkbenchApi; session: Session; available: boolean; research: { path: string; scrollY: number }; openResearch: (path: string) => void; onArchives: () => void;
  composerDraftStore?: WorkbenchSessionState["composerDraftStore"];
  routineRevalidating: boolean; sessionValidation: WorkbenchSessionState["sessionValidation"];
  onClearMemory?: WorkbenchSessionState["onClearMemory"]; notifyAuthRejected?: WorkbenchSessionState["notifyAuthRejected"];
}) {
  const isPersonalAgent = session.member.authz_version !== undefined;
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Archives/admin stay mounted alongside chat. Their denials must revoke chat
  // too, including generic 403 responses the legacy SDK does not broadcast.
  const api = useMemo(() => !isPersonalAgent ? sourceApi : new Proxy(sourceApi, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    return (...args: unknown[]) => {
      const epoch = target.currentAuthEpoch(), owner = target.getSessionOwner();
      const result = value.apply(target, args);
      return result instanceof Promise ? result.catch(error => {
        if (alive.current && epoch === target.currentAuthEpoch() && owner === target.getSessionOwner()
          && error instanceof WorkbenchError && ([401, 403].includes(error.status) || error.code === "authz_stale")) notifyAuthRejected?.(error);
        throw error;
      }) : result;
    };
  } }), [sourceApi, isPersonalAgent, notifyAuthRejected]);
  const location = useLocation(), admin = location.pathname === adminLocation, archives = location.pathname === archivesLocation;
  const [initialQuestion] = useState(() => !admin && !archives && !location.search ? homeQuestion() : "");
  useEffect(() => { clearHomeQuestion(); }, []);
  const [visitedResearch, setVisitedResearch] = useState(!admin && !archives);
  const [deletedReports, setDeletedReports] = useState<ReadonlySet<string>>(new Set());
  const [visitedArchives, setVisitedArchives] = useState(archives);
  const [visitedAdmin, setVisitedAdmin] = useState(admin && session.member.is_admin);
  const context = safeResearchContext(location.state?.researchReturn) ?? research;
  useEffect(() => {
    if (!admin && !archives) setVisitedResearch(true);
    if (archives) setVisitedArchives(true);
    if (admin && session.member.is_admin) setVisitedAdmin(true);
  }, [admin, archives, session.member.is_admin]);
  useEffect(() => {
    if (admin || archives) return;
    const restore = safeResearchContext(location.state?.researchRestore);
    if (!restore) return;
    const timer = setTimeout(() => window.scrollTo(0, restore.scrollY), 0);
    return () => clearTimeout(timer);
  }, [admin, archives, location.key]);
  const search = admin || archives ? context.path.slice(context.path.indexOf("?") < 0 ? context.path.length : context.path.indexOf("?")) : location.search;
  return <>
    {(visitedResearch || (!admin && !archives)) && <WorkbenchView name="research" hidden={admin || archives}>
      {isPersonalAgent ? <WorkbenchAgentWorkspace initialQuestion={initialQuestion} api={api} session={session} available={available} routineRevalidating={routineRevalidating} sessionValidation={sessionValidation} researchSearch={search} onNavigate={openResearch} onArchives={onArchives} deletedReports={deletedReports} onReportDeleted={id => setDeletedReports(old => new Set([...old, id]))} onClearMemory={onClearMemory} composerDraftStore={composerDraftStore} notifyAuthRejected={notifyAuthRejected} />
        : <WorkbenchWorkspace initialQuestion={initialQuestion} ownerId={session.member.user_id} api={api} available={available} researchSearch={search} onNavigate={openResearch} onArchives={onArchives} deletedReports={deletedReports} onReportDeleted={id => setDeletedReports(old => new Set([...old, id]))} />}
    </WorkbenchView>}
    {archives && <header className="wb-top wb-admin-heading"><div><span className="wb-eyebrow">个人研究工作台</span><h1>已归档报告</h1></div><Link className="wb-button" to={context.path} state={{ researchRestore: context }}>返回我的研究</Link></header>}
    {(visitedArchives || archives) && <WorkbenchView name="archives" hidden={!archives}>
      <WorkbenchArchives api={api} available={available && archives} onDeleteConfirmed={id => setDeletedReports(old => new Set([...old, id]))} />
    </WorkbenchView>}
    {admin && <header className="wb-top wb-admin-heading"><div><span className="wb-eyebrow">个人研究工作台 / 管理</span><h1>管理后台</h1></div>
      <Link className="wb-button" to={context.path} state={{ researchRestore: context }}>返回我的研究</Link></header>}
    {session.member.is_admin ? (visitedAdmin || admin) && <WorkbenchView name="admin" hidden={!admin}>
      <WorkbenchAdmin api={api} available={available} readOnly={session.member.read_only} />
    </WorkbenchView>
      : admin && <Notice error>当前账号没有管理权限。请返回本人的研究，或使用具有管理权限的账号登录。</Notice>}
  </>;
}
