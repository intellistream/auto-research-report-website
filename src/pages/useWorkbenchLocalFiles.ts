import { useCallback, useEffect, useRef, useState } from "react";
import { isAgentAbortError } from "./workbench-agent-contracts";
import { localFileError, type WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import type { LocalFileQuota, LocalFileRecord } from "./workbench-local-files-types";
export interface FileTransfer { id: string; file: File; key: string; state: "uploading" | "failed"; loaded: number; total: number; error?: string; target: { sessionId: string } | { studyId: string }; }
export function useWorkbenchLocalFiles(api: WorkbenchLocalFilesApi, sessionId: string | null, available: boolean) {
  const [files, setFiles] = useState<LocalFileRecord[]>([]), [quota, setQuota] = useState<LocalFileQuota>();
  const [error, setError] = useState(""), [loading, setLoading] = useState(false), [transfers, setTransfers] = useState<FileTransfer[]>([]), [revision, setRevision] = useState(0);
  const epoch = useRef(0), transferControllers = useRef(new Set<AbortController>()), mounted = useRef(true);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; for (const controller of transferControllers.current) controller.abort(); transferControllers.current.clear(); }; }, []);
  useEffect(() => {
    const generation = ++epoch.current, controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    setFiles([]); setError(""); setLoading(!!sessionId && available);
    if (!sessionId || !available) { setLoading(false); return () => controller.abort(); }
    const read = async () => {
      try {
        const [page, limits] = await Promise.all([api.list({ sessionId, limit: 100 }, controller.signal), api.quota(controller.signal)]);
        if (controller.signal.aborted || generation !== epoch.current) return;
        setFiles(page.files); setQuota(limits); setError("");
        if (page.files.some(file => file.state === "processing")) timer = setTimeout(() => { void read(); }, 2000);
      } catch (cause) { if (!controller.signal.aborted && !isAgentAbortError(cause)) { setFiles([]); setError(localFileError(cause)); } }
      finally { if (!controller.signal.aborted && generation === epoch.current) setLoading(false); }
    };
    void read();
    const focus = () => { clearTimeout(timer); void read(); };
    window.addEventListener("focus", focus);
    return () => { controller.abort(); clearTimeout(timer); window.removeEventListener("focus", focus); };
  }, [api, sessionId, available, revision]);
  useEffect(() => { if (!available) { setTransfers([]); setQuota(undefined); for (const controller of transferControllers.current) controller.abort(); } }, [available]);
  async function transfer(item: FileTransfer) {
    if (!available || !mounted.current) return;
    const controller = new AbortController(); transferControllers.current.add(controller);
    const update = (patch: Partial<FileTransfer>) => { if (mounted.current && !controller.signal.aborted) setTransfers(old => old.map(value => value.id === item.id ? { ...value, ...patch } : value)); };
    update({ state: "uploading", error: undefined, loaded: 0 });
    try {
      await api.upload(item.file, item.target, item.key, (loaded, total) => update({ loaded, total }), controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setTransfers(old => old.filter(value => value.id !== item.id)); refresh();
    } catch (cause) { if (!controller.signal.aborted) update({ state: "failed", error: localFileError(cause) }); }
    finally { transferControllers.current.delete(controller); }
  }
  async function upload(selected: FileList | readonly File[], target: { sessionId: string } | { studyId: string }) {
    for (const file of Array.from(selected)) {
      const item: FileTransfer = { id: crypto.randomUUID(), file, key: crypto.randomUUID(), state: "uploading", loaded: 0, total: file.size, target };
      setTransfers(old => [...old, item]); await transfer(item);
    }
  }
  return { files, quota, error, loading, transfers, refresh, upload, retryTransfer: transfer,
    dismissTransfer: (id: string) => setTransfers(old => old.filter(item => item.id !== id)),
    uploading: transfers.some(item => item.state === "uploading") };
}
