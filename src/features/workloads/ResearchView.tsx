import { retainSelection } from "./view-state";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { RefreshCw } from "lucide-react";

type Workspace = Awaited<ReturnType<typeof import("./studio").createWorkspace>>;
export function session() {
  // Keep the current view only. A switched tab cancels both network reads
  // and JSON parsing; no late failure can evict the replacement workspace.
  let active: {
    key: string; controller: AbortController; promise: Promise<Workspace>;
    current: AbortSignal; ready: boolean;
  } | undefined;
  return (route: string, signal: AbortSignal) => {
    const key = route.split("/")[0] === "growth" ? "growth" : route;
    // The comparison plan is held only in the renderer that created it.
    // Retain that renderer for this transition. Leaving comparison discards the
    // plan together with the imported reports, even when navigating back.
    if (key === "runs/compare" && active?.ready && /^(instances|recipe|profiles)(\/|$)/.test(active.key))
      active.key = key;
    if (key !== active?.key) {
      active?.controller.abort();
      const controller = new AbortController();
      const promise = import("./studio").then(module => {
        controller.signal.throwIfAborted();
        return module.createWorkspace(route, controller.signal);
      }).then(workspace => {
        if (active?.controller === controller) active.ready = true;
        return workspace;
      }).catch(error => {
        if (active?.controller === controller) active = undefined;
        throw error;
      });
      active = { key, controller, promise, current: signal, ready: false };
    }
    const selected = active;
    selected.current = signal;
    signal.addEventListener("abort", () => queueMicrotask(() => {
      if (active === selected && selected.current === signal) {
        active = undefined;
        selected.controller.abort();
      }
    }), { once: true });
    return selected.promise;
  };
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

    // A picker may have already rendered its new selection and merely
    // replaced the URL. Reattaching here destroys the input and its focus.
    const reflectedHere = reflected.current === location.pathname;
    reflected.current = undefined;
    if (reflectedHere && attached.current) return;
    attached.current?.();
    attached.current = undefined;
    setPhase("loading");
    const controller = new AbortController();
    let detach: (() => void) | undefined;
    attached.current = () => { controller.abort(); detach?.(); };
    load(route, controller.signal).then(workspace => {
      if (controller.signal.aborted || !target.current) return;
      const release = workspace.attach(target.current, route, (to, replace, reloadSeries) => {
        const { navigate, location } = router.current;
        const transferFinished = to === "/workloads/runs" && location.pathname.startsWith("/workloads/runs/receive/");
        if (replace && !reloadSeries && (transferFinished || /^\/workloads\/catalog\/mods(?:\/|$)/.test(to) ||
            /^\/workloads\/library\/[^/]+$/.test(to))) reflected.current = to;
        navigate(to, { replace, state: replace ? location.state : undefined });
      }, recipe);
      const remember = retainSelection(load, location.key, target.current, route);
      detach = () => { remember?.(); release?.(); };
      setPhase("ready");
    }).catch(error => {
      if (!controller.signal.aborted) {
        controller.abort();
        target.current?.replaceChildren();
        console.error("负载研究视图载入失败", error);
        setPhase("error");
      }
    });

  }, [route, load, attempt, location.pathname, recipe]);
  return <div className="wk-research" aria-busy={phase === "loading"}>
    {phase === "loading" && <div className="wk-loading" role="status"><span />正在载入研究数据…</div>}
    {phase === "error" && <div className="wk-box" role="alert"><p>暂时无法打开这份研究数据。请核对链接或重试。</p>
      <button className="wk-secondary" onClick={() => retry(n => n + 1)}><RefreshCw size={15} />重新加载</button></div>}
    <div ref={target} hidden={phase === "error"} />
  </div>;
}
