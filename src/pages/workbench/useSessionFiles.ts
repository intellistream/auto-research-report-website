import { useCallback, useEffect, useRef, useState } from "react";
import { isAgentAbortError } from "../workbench-agent-contracts";
import { localFileError, type WorkbenchLocalFilesApi } from "../workbench-local-files-api";
import type { ComposerFile } from "../workbench-local-files-types";

type Scope = { sessionId: string | null };
type Snapshot = { scope: Scope; initial?: ComposerFile[]; files: ComposerFile[]; error: string };
const empty: ComposerFile[] = [];

// null waits for session authorization, [] is an authoritative empty catalog.
// The scope object changes on navigation and on every permission boundary.
export function useSessionFiles(api: WorkbenchLocalFilesApi, scope: Scope, available: boolean, initial?: ComposerFile[] | null) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const refreshRef = useRef<{ scope: Scope; read: () => void } | null>(null);
  const refresh = useCallback(() => {
    if (refreshRef.current?.scope === scope) refreshRef.current.read();
  }, [scope]);
  const enabled = available && !!scope.sessionId && initial !== null;
  useEffect(() => {
    const { sessionId } = scope;
    if (!enabled || !sessionId || initial === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: AbortController | undefined;
    function schedule(files: ComposerFile[]) {
      if (!document.hidden && files.some(file => file.state === "processing"))
        timer = setTimeout(resume, 2000);
    }
    async function read() {
      clearTimeout(timer);
      active?.abort();
      const controller = active = new AbortController();
      try {
        const files = await api.composerFiles(sessionId!, controller.signal);
        if (controller.signal.aborted) return;
        setSnapshot({ scope, initial: initial ?? undefined, files, error: "" });
        schedule(files);
      } catch (cause) {
        if (!controller.signal.aborted && !isAgentAbortError(cause))
          setSnapshot({ scope, initial: initial ?? undefined, files: [], error: localFileError(cause) });
      } finally {
        if (controller === active) active = undefined;
      }
    }
    function resume() {
      if (document.hidden) clearTimeout(timer);
      else if (!active) void read();
    }
    refreshRef.current = { scope, read };
    if (initial) schedule(initial);
    else void read();
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      refreshRef.current = null;
      clearTimeout(timer);
      active?.abort();
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [api, enabled, scope, initial]);
  const current = enabled && snapshot?.scope === scope && snapshot.initial === initial ? snapshot : undefined;
  return { files: enabled ? current?.files ?? initial ?? empty : empty, error: current?.error ?? "", refresh };
}
