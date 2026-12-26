import { useEffect, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ChevronDown, LogIn, LogOut } from "lucide-react";
import { useWorkbenchSession } from "../pages/WorkbenchSession";
import { adminLocation, archivesLocation, loginRouteFor, safeResearchContext } from "../pages/workbench-navigation";
import { workbenchLoginEntry } from "../pages/workbench-api";
import { dateText } from "../pages/workbench-ui";
import "./workbench-account.css";

export default function WorkbenchAccount() {
  const state = useWorkbenchSession();
  const location = useLocation(), navigate = useNavigate();
  const menu = useRef<HTMLDetailsElement>(null), trigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) menu.current?.removeAttribute("open"); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);
  useEffect(() => { menu.current?.removeAttribute("open"); }, [location.key]);
  if (!state?.session) {
    const publicLoginHref = workbenchLoginEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);
    const logoutRetry = state?.logoutRetry;
    if (state && logoutRetry != null) return <button type="button" className="wb-header-signin"
      title="重试退出" aria-label="退出尚未确认，重试退出" onClick={() => void state.logout(logoutRetry)}>
      <LogOut size={16} aria-hidden /><span>重试退出</span>
    </button>;
    if (location.pathname === "/login" || location.pathname === "/register") return null;
    const content = <><LogIn size={16} aria-hidden /><span>登录</span></>;
    if (state?.checking) return <span className="wb-header-signin wb-header-signin-pending" role="status" aria-label="正在确认登录状态">{content}</span>;
    if (import.meta.env.VITE_WORKBENCH_MODE === "enabled") return <Link className="wb-header-signin" to={loginRouteFor(location.pathname, location.search)} onClick={state?.clearLoginResult} aria-label="登录">{content}</Link>;
    if (publicLoginHref) return <a className="wb-header-signin" href={publicLoginHref} aria-label="登录">{content}</a>;
    return <details className="wb-header-account wb-header-signin-unavailable" ref={menu} onKeyDown={(event) => {
      if (event.key === "Escape") { menu.current?.removeAttribute("open"); trigger.current?.focus(); }
    }}>
      <summary className="wb-header-signin" aria-label="登录" ref={(element) => { trigger.current = element; }}>{content}</summary>
      <div className="wb-account-menu" role="status">登录暂不可用，请联系管理员。</div>
    </details>;
  }
  const { session, logout, rememberResearch } = state;
  const member = session.member, github = member.auth_provider === "github";
  const accountName = github
    ? (member.github_login || member.username ? `@${member.github_login || member.username}` : `账号 ${member.user_id}`)
    : member.display_name || member.username;
  const initial = Array.from(github ? member.github_login || member.username : accountName)[0]?.toLocaleUpperCase() || "?";
  const context = safeResearchContext(location.state?.researchReturn) ?? state.research;
  function close() { menu.current?.removeAttribute("open"); }
  return <details className="wb-header-account" ref={menu} onKeyDown={(event) => {
    if (event.key === "Escape") { close(); trigger.current?.focus(); event.stopPropagation(); }
  }}>
    <summary ref={(element) => { trigger.current = element; }} aria-label={`账号菜单 ${github ? accountName : member.username}`}>
      <span className="wb-avatar-initial" aria-hidden="true">{initial}</span><span className="wb-header-login">{accountName}</span><ChevronDown size={13} aria-hidden="true" />
    </summary>
    <nav className="wb-account-menu" aria-label="账号操作">
      <p className="wb-account-identity">{accountName}</p>
      {!github && member.display_name !== member.username && <p className="wb-account-username">@{member.username}</p>}
      <span className="wb-account-source">{github ? "GitHub" : "本地账号"}</span>
      <p className="wb-account-expiry">当前设备会话至 {dateText(session.expires_at)}</p>
      {state.checkError && <button type="button" disabled={state.validating} onClick={() => void state.checkSession()}>
        {state.validating ? "正在检查…" : "重试连接"}
      </button>}
      <Link to={context.path} state={{ researchRestore: context }} onClick={close}>我的研究</Link>
      <Link to="/feedback" onClick={close}>我的反馈</Link>
      <Link to={archivesLocation} onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault(); const researchReturn = rememberResearch(); close(); navigate(archivesLocation, { state: { researchReturn } });
      }}>已归档报告</Link>
      {session.member.is_admin && <Link to={adminLocation} onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        const researchReturn = rememberResearch(); close(); navigate(adminLocation, { state: { researchReturn } });
      }}>管理后台</Link>}
      <div className="wb-account-menu-divider" />
      <button type="button" onClick={() => { close(); void logout(false); }}><LogOut size={15} aria-hidden="true" />退出当前设备</button>
      <button type="button" onClick={() => { close(); void logout(true); }}>退出所有设备</button>
    </nav>
  </details>;
}
