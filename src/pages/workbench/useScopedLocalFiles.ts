import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSessionFiles } from "./useSessionFiles";
import { localFileError, type WorkbenchLocalFilesApi } from "../workbench-local-files-api";
import { fileBytes, type ComposerFile, type FileTransfer, type LocalFileUploadTarget } from "../workbench-local-files-types";
import { AgentApiError } from "../workbench-agent-contracts";

// A batch belongs to the authenticated workspace. A dialog only observes it.
// A retry, unlike an already admitted transfer, must come from its original view.
export function useScopedLocalFiles(api: WorkbenchLocalFilesApi, projectId: string | null, sessionId: string | null,
  authzEpoch: string, available: boolean, canWrite: () => boolean, contextCurrent: () => boolean,
  initial?: ComposerFile[] | null) {
  const writable = available && canWrite();
  const scope = useMemo(() => ({ projectId, authzEpoch }), [api, projectId, authzEpoch, writable]);
  const view = useMemo(() => ({ scope, sessionId }), [scope, sessionId]);
  const activeView = useRef(view);
  const { files, error, refresh } = useSessionFiles(api, view, available, initial);
  const controllers = useRef(new Map<string, AbortController>());
  const [queue, setQueue] = useState<FileTransfer[]>([]);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const resetTransfers = useCallback(() => {
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
    setQueue([]);
  }, []);
  useLayoutEffect(() => resetTransfers, [scope, resetTransfers]);
  useLayoutEffect(() => {
    activeView.current = view;
    setQueue(rows => rows.filter(row => row.state !== "failed" || !row.target.sessionId || row.target.sessionId === sessionId));
  }, [view, sessionId]);

  const transfers = queue.filter(item => writable && (!item.target.sessionId || item.target.sessionId === sessionId));
  const pending = queue.filter(row => !["failed", "uploaded"].includes(row.state)).length;
  useEffect(() => {
    if (!pending) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);

  function allowed() {
    return activeView.current.scope === scope && writable && canWrite();
  }
  function start(item: FileTransfer) {
    const controller = new AbortController();
    controllers.current.set(item.id, controller);
    return controller;
  }
  async function send(item: FileTransfer, controller: AbortController, retry = false) {
    const { signal } = controller;
    const live = () => !signal.aborted && allowed();
    const update = (patch: Partial<FileTransfer>) => {
      if (live()) setQueue(rows => rows.map(row => row.id === item.id ? { ...row, ...patch } : row));
    };
    try {
      if (!live()) return;
      update({ state: "checking", error: undefined, loaded: 0 });
      let record = retry && api.receipt ? await api.receipt(item.target, item.key, signal) : null;
      if (!record && live()) {
        const current = await api.quota(signal);
        if (!live()) return;
        const ext = item.file.name.split(".").pop()?.toLowerCase();
        const format = ext === "htm" ? "html" : ext;
        if (format !== "pdf" && format !== "txt" && format !== "md" && format !== "html") {
          update({ state: "failed", error: "仅支持 PDF、TXT、MD、HTML 文件。" });
          return;
        }
        const limit = current.limits?.singleFileBytes[format];
        if (limit && item.file.size > limit) {
          update({ state: "failed", error: `${format.toUpperCase()} 文件超过当前单文件上限 ${fileBytes(limit)}。` });
          return;
        }
        // The server reserves remaining quota atomically, including concurrent uploads.
        update({ state: "uploading" });
        const result = await api.upload(item.file, item.target, item.key, (loaded, total) => update({ loaded, total }), signal, item.referenceSession);
        record = result.file;
        if (result.reused) update({ reused: true });
        if (result.selectionFull) update({ error: "文件已保存。已选资料已达 16 份，请移除部分资料后手动选择。" });
      }
      if (!live() || !record) return;
      update({ state: "uploaded", record, loaded: item.file.size, total: item.file.size });
      setCatalogRevision(value => value + 1);
      refresh();
    } catch (cause) {
      update({ state: "failed", error: localFileError(cause) });
      if (live() && cause instanceof AgentApiError && [401, 403].includes(cause.status)) resetTransfers();
    } finally {
      if (controllers.current.get(item.id) === controller) controllers.current.delete(item.id);
    }
  }
  async function upload(selected: readonly File[], target: LocalFileUploadTarget, batchId: string, valid: () => boolean, referenceSession?: string) {
    if (!valid() || !allowed() || !contextCurrent() || activeView.current !== view ||
      (target.studyId ? target.studyId !== projectId : !target.sessionId || target.sessionId !== sessionId)) return;
    const items = Array.from(new Set(selected), file => ({
      id: crypto.randomUUID(), key: crypto.randomUUID(), file, target, referenceSession,
      batchId, state: "waiting" as const, loaded: 0, total: file.size,
    }));
    const batch = items.map(item => ({ item, controller: start(item) }));
    setQueue(rows => [...rows, ...items]);
    for (const { item, controller } of batch) await send(item, controller);
  }
  function retryTransfer(item: FileTransfer) {
    if (activeView.current !== view || !contextCurrent() || !allowed() || controllers.current.has(item.id)) return;
    if (item.state === "failed" && transfers.includes(item)) return send(item, start(item), true);
  }
  function dismissTransfer(id: string) {
    if (!transfers.some(row => row.id === id)) return;
    controllers.current.get(id)?.abort();
    controllers.current.delete(id);
    setQueue(rows => rows.filter(row => row.id !== id));
    setCatalogRevision(value => value + 1);
    refresh();
  }
  const clearCompletedTransfers = useCallback(() => {
    setQueue(rows => rows.some(row => row.state === "uploaded") ? rows.filter(row => row.state !== "uploaded") : rows);
  }, []);
  return { files, error, refresh, transfers, upload, retryTransfer, clearCompletedTransfers, resetTransfers,
    dismissTransfer, pending, catalogRevision, uploading: pending > 0 };
}
