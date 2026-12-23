import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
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
    // Retain that renderer for this transition. Leaving runs discards the
    // plan together with the imported reports, even when navigating back.
    if (key === "runs" && active?.ready && active.key !== "growth") active.key = key;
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
  const target = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let detach: (() => void) | undefined;
    setPhase("loading");
    load(route, controller.signal).then(workspace => {
      if (controller.signal.aborted || !target.current) return;
      detach = workspace.attach(target.current, route, (to, replace) => navigate(to, { replace }), recipe);
      setPhase("ready");
    }).catch(error => {
      if (!controller.signal.aborted) {
        controller.abort();
        target.current?.replaceChildren();
        console.error("负载研究视图载入失败", error);
        setPhase("error");
      }
    });
    return () => { controller.abort(); detach?.(); };
  }, [route, load, attempt, navigate, recipe]);
  return <div className="wk-research" aria-busy={phase === "loading"}>
    {phase === "loading" && <div className="wk-loading" role="status"><span />正在载入研究数据…</div>}
    {phase === "error" && <div className="wk-box" role="alert"><p>暂时无法打开这份研究数据。请核对链接或重试。</p>
      <button className="wk-secondary" onClick={() => retry(n => n + 1)}><RefreshCw size={15} />重新加载</button></div>}
    <div ref={target} hidden={phase === "error"} />
  </div>;
}
