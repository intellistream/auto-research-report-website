import { useLocation, useSearchParams } from "react-router-dom";
import ResearchWorkbench from "./ResearchWorkbench";
import { workbenchEntry, workbenchLoginEntry } from "./workbench-api";
import { homeQuestion } from "./research-prefill";
import "./research-query.css";

export default function ResearchQuery() {
  const [parameters] = useSearchParams();
  const { pathname } = useLocation();
  if (pathname !== "/research/admin" && parameters.has("task")) return <section className="research-query"><h1>研究助手</h1><p role="status">旧匿名任务不在个人工作台中提供访问，也不会自动归入当前账号。请登录研究助手查看自己的报告。</p></section>;
  if (import.meta.env.VITE_WORKBENCH_MODE === "enabled") return <ResearchWorkbench />;
  const question = pathname === "/research" ? homeQuestion() : "";
  const entry = workbenchEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);
  const loginEntry = workbenchLoginEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);
  return <section className="research-query research-query-gateway" aria-labelledby="research-title">
    <header className="research-query-heading"><h1 id="research-title">研究助手</h1></header>
    {question && <p>待研究的问题 · {question}</p>}
    <div className="research-query-feedback">
      {entry ? <div className="research-query-gateway-links"><a className="research-query-new-task" href={entry}>进入研究助手</a><a className="research-query-login-link" href={loginEntry}>登录 / 注册</a></div> : <p role="status">登录暂不可用，请联系管理员。</p>}
    </div></section>;
}
