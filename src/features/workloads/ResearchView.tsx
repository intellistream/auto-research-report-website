import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw } from "lucide-react";

type Workspace = Awaited<ReturnType<typeof import("./studio").createWorkspace>>;
export function session() {
  let pending: Promise<Workspace> | undefined;
  return () => pending ??= import("./studio").then(m => m.createWorkspace()).catch(error => {
    pending = undefined;
    throw error;
  });
}

export type LoadWorkspace = ReturnType<typeof session>;

export function ResearchView({ load, route, recipe }: { load: LoadWorkspace; route: string; recipe?: object }) {
  const navigate = useNavigate();
  const target = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let detach: (() => void) | undefined;
    setPhase("loading");
    load().then(workspace => {
      if (cancelled || !target.current) return;
      detach = workspace.attach(target.current, route, (to, replace) => navigate(to, { replace }), recipe);
      setPhase("ready");
    }).catch(error => {
      if (!cancelled) {
        console.error("负载研究视图载入失败", error);
        setPhase("error");
      }
    });
    return () => { cancelled = true; detach?.(); };
  }, [route, load, attempt, navigate, recipe]);
  return <>
    {phase === "loading" && <div className="wk-loading" role="status"><span />正在载入研究数据…</div>}
    {phase === "error" && <div className="wk-box" role="alert"><p>暂时无法打开这份研究数据。请核对链接或重试。</p>
      <button className="wk-secondary" onClick={() => retry(n => n + 1)}><RefreshCw size={15} />重新加载</button></div>}
    <div ref={target} hidden={phase === "error"} />
  </>;
}
