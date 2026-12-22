import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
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
  const location = useLocation();
  const router = useRef({ navigate, location });
  useLayoutEffect(() => { router.current = { navigate, location }; }, [navigate, location]);
  const attached = useRef<(() => void) | undefined>(undefined);
  const reflected = useRef<string | undefined>(undefined);
  useEffect(() => () => { attached.current?.(); attached.current = undefined; }, []);
  const target = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    // A picker may have already rendered its new selection and merely
    // replaced the URL. Reattaching here destroys the input and its focus.
    const reflectedHere = reflected.current === location.pathname;
    reflected.current = undefined;
    if (reflectedHere && attached.current) return;
    attached.current?.();
    attached.current = undefined;
    setPhase("loading");
    load().then(workspace => {
      if (cancelled || !target.current) return;
      attached.current = workspace.attach(target.current, route, (to, replace) => {
        const { navigate, location } = router.current;
        if (replace && (/^\/workloads\/catalog\/mods(?:\/|$)/.test(to) ||
            /^\/workloads\/library\/[^/]+$/.test(to))) reflected.current = to;
        navigate(to, { replace, state: replace ? location.state : undefined });
      }, recipe);
      setPhase("ready");
    }).catch(error => {
      if (!cancelled) {
        console.error("负载研究视图载入失败", error);
        setPhase("error");
      }
    });
    return () => { cancelled = true; };
  }, [route, load, attempt, location.pathname, recipe]);
  return <>
    {phase === "loading" && <div className="wk-loading" role="status"><span />正在载入研究数据…</div>}
    {phase === "error" && <div className="wk-box" role="alert"><p>暂时无法打开这份研究数据。请核对链接或重试。</p>
      <button className="wk-secondary" onClick={() => retry(n => n + 1)}><RefreshCw size={15} />重新加载</button></div>}
    <div ref={target} hidden={phase === "error"} />
  </>;
}
