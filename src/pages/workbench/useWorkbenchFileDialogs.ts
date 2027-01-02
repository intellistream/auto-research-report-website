import type { LocalFileAnchor, LocalFileContext, LocalFileRecord, LocalFileUploadTarget } from "../workbench-local-files-types";
import { useCallback, useState, type RefObject } from "react";
import { AgentApiError, type StructuredReferenceChip } from "../workbench-agent-contracts";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "../workbench-agent-state";
import type { WorkbenchLocalFilesApi } from "../workbench-local-files-api";
import type { useScopedLocalFiles } from "./useScopedLocalFiles";
import { fileBoundTo, fileReference } from "../workbench-local-files-types";

type FileContext = {
  current: RefObject<AgentWorkspaceState>;
  cleared: RefObject<boolean>;
  writeLock: RefObject<boolean>;
  available: boolean;
  localFilesApi: WorkbenchLocalFilesApi;
  localFiles: ReturnType<typeof useScopedLocalFiles>;
  dispatch: (action: AgentWorkspaceAction) => void;
  perform: (work: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  ensureSession: (signal: AbortSignal) => Promise<string>;
  refreshSessionMessages: (id: string) => Promise<void>;
  canWrite: () => boolean;
  contextCurrent: () => boolean;
  focusComposer: () => void;
  onVerifiedUpload?: (reference: StructuredReferenceChip) => void;
};

export function useWorkbenchFileDialogs(options: FileContext) {
  const { current, cleared, writeLock, available, localFilesApi, localFiles, dispatch, perform,
    ensureSession, refreshSessionMessages, canWrite, contextCurrent, focusComposer } = options;
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [filesMode, setFilesMode] = useState<"session" | "study" | "manage" | null>(null);
  const [fileListOpened, setFileListOpened] = useState(false);
  const [fileUpload, setFileUpload] = useState<{ target: LocalFileUploadTarget; returnMode: "session" | "study" | "manage" | null; batchId: string }>();
  const [fileReader, setFileReader] = useState<{ fileId: string; context: LocalFileContext; managedBindings?: LocalFileRecord["bindings"]; anchor?: LocalFileAnchor; visible?: boolean; fromAnswer?: boolean }>();
  const [filesRevision, setFilesRevision] = useState(0);
  function chooseUpload(file: LocalFileRecord, checked: boolean) {
    if (!contextCurrent() || !canWrite()) return;
    const { references, excludedFileIds } = current.current.composer;
    if (checked) {
      if (file.state !== "ready" || !file.parseVersion || excludedFileIds?.includes(file.fileId)
        || references.some(ref => ref.fileId === file.fileId)) return;
      dispatch({ type: "ADD_REFERENCE", reference: fileReference(file) });
    } else {
      dispatch({ type: "COMPOSER", patch: { references: references.filter(ref => ref.fileId !== file.fileId || ref.locationId || ref.page) } });
    }
  }
  const { resetTransfers } = localFiles;
  const resetDialogs = useCallback((cancel = true) => {
    if (cancel) resetTransfers();
    setSourcesOpen(false);
    setFilesMode(null);
    setFileListOpened(false);
    setFileUpload(undefined);
    setFileReader(undefined);
    setFilesRevision(0);
  }, [resetTransfers]);
  async function openFiles(mode: "session" | "study" | "manage") {
    if (!available || cleared.current) return;
    setFileListOpened(true);
    if (mode === "session" && !current.current.activeSessionId) {
      if (!canWrite()) return;
      await perform(async signal => { await ensureSession(signal); if (signal.aborted || !contextCurrent()) return; setFilesMode(mode); setFileReader(undefined); });
    } else { setFilesMode(mode); setFileReader(undefined); }
  }
  function uploadScope(_returnMode: "session" | "study" | "manage" | null): "session" | "study" {
    const active = current.current;
    return active.activeProjectId ? "study" : "session";
  }
  function uploadTargetReady(scope: "session" | "study") {
    if (!canWrite() || writeLock.current) return false;
    const active = current.current;
    const projectReady = !active.activeProjectId || !active.projectsLoading && !active.projectsError && active.projects.some(project => project.id === active.activeProjectId);
    if (scope === "study") return !!active.activeProjectId && projectReady;
    if (!active.activeSessionId) return !active.sessionLoading && projectReady;
    return !active.sessionLoading && active.sessionDetail?.sessionId === active.activeSessionId && active.sessionDetail.studyId === active.activeProjectId;
  }
  async function openFileUpload(returnMode: "session" | "study" | "manage" | null, scope?: "session" | "study") {
    const targetScope = scope ?? uploadScope(returnMode);
    if (!uploadTargetReady(targetScope)) return;
    const active = current.current;
    const show = (target: LocalFileUploadTarget) => {
      localFiles.clearCompletedTransfers();
      setFilesMode(returnMode); setFileListOpened(!!returnMode); setFileReader(undefined);
      setFileUpload({ target, returnMode, batchId: crypto.randomUUID() });
    };
    if (targetScope === "study" && active.activeProjectId) {
      const studyId = active.activeProjectId;
      if (!returnMode && !active.activeSessionId) await perform(async signal => {
        await ensureSession(signal);
        if (!signal.aborted && contextCurrent()) show({ studyId });
      });
      else show({ studyId });
    }
    else await perform(async signal => { const id = await ensureSession(signal); if (signal.aborted || !contextCurrent()) return; show({ sessionId: id }); });
  }
  function returnFromUpload() {
    const mode = fileUpload?.returnMode ?? null;
    setFilesMode(mode); setFileListOpened(!!mode); setFileUpload(undefined);
  }
  function selectLocalFileReference(reference: StructuredReferenceChip) {
    if (!contextCurrent() || !canWrite()) return;
    dispatch({ type: "COMPOSER", patch: { excludedFileIds: current.current.composer.excludedFileIds?.filter(id => id !== reference.fileId) } });
    dispatch({ type: "ADD_REFERENCE", reference });
    setFilesMode(null); focusComposer();
  }
  async function referenceUploadedFile(file: LocalFileRecord, signal: AbortSignal) {
    const active = current.current, sessionId = active.activeSessionId;
    if (!sessionId || !uploadTargetReady("session") || !contextCurrent() || signal.aborted) return;
    // Recheck the actual conversation scope; upload ownership alone does not grant use here.
    let latest: LocalFileRecord;
    try {
      latest = await localFilesApi.detail(file.fileId, { sessionId }, signal);
    } catch (error) {
      if (error instanceof AgentApiError && [403, 404, 410].includes(error.status)
        && !signal.aborted && contextCurrent() && current.current.activeSessionId === sessionId) chooseUpload(file, false);
      throw error;
    }
    if (!contextCurrent() || signal.aborted || !uploadTargetReady("session") || current.current.activeSessionId !== sessionId) return;
    if (latest.fileId !== file.fileId || latest.state !== "ready" || !latest.parseVersion) {
      chooseUpload(file, false);
      throw new AgentApiError("文件尚未入库或已不可用，请核对当前状态。", "file_not_ready", 409);
    }
    setFileUpload(undefined);
    const reference = fileReference(latest);
    selectLocalFileReference(reference);
    options.onVerifiedUpload?.(reference);
  }
  const openLocalFile = useCallback((anchor: LocalFileAnchor) => {
    const id = current.current.activeSessionId;
    if (!id || cleared.current) return;
    setFileUpload(undefined); setFilesMode("session"); setFileReader({ fileId: anchor.fileId, anchor, context: { sessionId: id }, fromAnswer: true });
  }, []);
  function uploadsChanged() { localFiles.refresh(); setFilesRevision(value => value + 1); }
  function filesChanged() {
    uploadsChanged();
    if (current.current.activeSessionId) void refreshSessionMessages(current.current.activeSessionId);
  }
  async function uploadFiles(files: File[]) {
    if (!fileUpload) return;
    const { target, batchId } = fileUpload;
    const valid = () => contextCurrent() && canWrite()
      && (target.studyId ? target.studyId === current.current.activeProjectId : target.sessionId === current.current.activeSessionId);
    if (!valid()) return;
    await localFiles.upload(files, target, batchId, valid, fileUpload.returnMode === null ? current.current.activeSessionId ?? undefined : undefined);
    if (valid()) uploadsChanged();
  }
  function openManagedFile(file: LocalFileRecord, context: LocalFileContext) {
    if (context.manage) {
      const active = current.current, id = active.activeSessionId;
      const currentAllowed = fileBoundTo(file.bindings, id, active.activeProjectId);
      const other = file.bindings.find(binding => binding.sessionId && active.sessions.some(item => item.sessionId === binding.sessionId));
      const sessionId = currentAllowed ? id : other?.sessionId;
      setFileReader(sessionId ? { fileId: file.fileId, context: { sessionId } }
        : { fileId: file.fileId, context, managedBindings: file.bindings });
      return;
    }
    if (context.studyId) {
      const active = current.current;
      if (active.sessionDetail?.sessionId === active.activeSessionId && active.sessionDetail?.studyId === context.studyId && active.activeSessionId) setFileReader({ fileId: file.fileId, context: { sessionId: active.activeSessionId } });
      else void perform(async signal => { const id = await ensureSession(signal); if (signal.aborted || !contextCurrent()) return; setFileReader({ fileId: file.fileId, context: { sessionId: id } }); });
    } else setFileReader({ fileId: file.fileId, context });
  }
  const readingFile = !!fileReader && fileReader.visible !== false;

  // A management or note link can open a different conversation for reading.
  // Recheck the live draft when the user actually chooses a paragraph.
  function canReferenceSegment(context: LocalFileContext) {
    if (!readingFile || !contextCurrent() || !canWrite()) return false;
    const { activeSessionId, activeProjectId } = current.current;
    if (context.manage) return fileBoundTo(fileReader?.managedBindings ?? [], activeSessionId, activeProjectId);
    return context.sessionId ? context.sessionId === activeSessionId : !!context.studyId && context.studyId === activeProjectId;
  }

  return { canReferenceSegment, resetDialogs, sourcesOpen, setSourcesOpen, openFiles, openLocalFile, openFileUpload, filesChanged,
    filesMode, setFilesMode, fileListOpened, setFileListOpened, fileUpload, fileReader, setFileReader,
    readingFile, filesRevision, returnFromUpload, uploadTargetReady, uploadScope, uploadFiles, uploadsChanged,
    chooseUpload, referenceUploadedFile, openManagedFile, selectLocalFileReference };
}
