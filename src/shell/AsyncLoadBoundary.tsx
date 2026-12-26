import { Component, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Recovery } from "./Recovery";

/** Keep a failed optional section from unmounting the surrounding application. */
export class AsyncLoadBoundary extends Component<{
  children: ReactNode; fallback: ReactNode; onError?: () => void;
}, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError?.(); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export function PageLoadError({ siteUnavailable = false }: { siteUnavailable?: boolean }) {
  const { pathname } = useLocation();
  const research = pathname.startsWith("/research");
  const home = pathname === "/";
  const back = pathname.startsWith("/reports/") ? <Link to="/reports">返回日报档案</Link>
    : pathname.startsWith("/topics/") ? <Link to="/topics">返回技术专题</Link>
    : research && pathname !== "/research" ? <Link to="/research">返回研究助手</Link>
    : home ? <Link to="/reports">查看日报档案</Link> : <Link to="/">返回优化总览</Link>;
  return <Recovery message={home ? "优化总览暂时无法打开" : "页面未能加载"}
    description={research ? "请先保存未发送的内容，再重新加载网页。" : "请检查网络连接，重新加载当前页面。"}
    onRetry={() => window.location.reload()} retryLabel="重新加载网页">
    {!siteUnavailable && back}
  </Recovery>;
}
