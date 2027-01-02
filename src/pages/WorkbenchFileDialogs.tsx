import { deferredPanel } from "./WorkbenchDeferredPanel";
import WorkbenchLocalFileStatus from "./WorkbenchLocalFileStatus";
import { FileTransfers } from "./WorkbenchLocalFileUpload";
import WorkbenchAgentDialog from "./WorkbenchAgentDialog";
import type { useWorkbenchFileDialogs } from "./workbench/useWorkbenchFileDialogs";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "./workbench-agent-state";
import type { NotesClientLike } from "./workbench-agent-contracts";
import type { useScopedLocalFiles } from "./workbench/useScopedLocalFiles";
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";

const WorkbenchLocalNotesLibrary = deferredPanel(() => import("./WorkbenchLocalNotesLibrary"), "正在加载文献笔记");
const WorkbenchLocalFilesPanel = deferredPanel(() => import("./WorkbenchLocalFilesPanel"), "正在加载文献");
const WorkbenchLocalFileUploadPanel = deferredPanel(() => import("./WorkbenchLocalFileUploadPanel"), "正在加载上传工具");
const WorkbenchLocalFileReader = deferredPanel(() => import("./WorkbenchLocalFileReader"), "正在加载文献阅读器");
const WorkbenchNoteReferencePicker = deferredPanel(() => import("./WorkbenchNoteReferencePicker"), "正在加载笔记");

type FileProps = {
  dialogs: ReturnType<typeof useWorkbenchFileDialogs>;
  state: AgentWorkspaceState;
  localFiles: ReturnType<typeof useScopedLocalFiles>;
  localFilesApi: WorkbenchLocalFilesApi;
  prefillDisabled: boolean;
  dispatch: (action: AgentWorkspaceAction) => void;
  setComposerNotice: (notice: string) => void;
};

export function ComposerFiles({ dialogs: { fileUpload, filesMode, filesChanged }, state, localFiles, localFilesApi, dispatch, setComposerNotice, prefillDisabled }: FileProps) {
  return <>
          {!!localFiles.pending && !fileUpload && !filesMode && <p role="status" className="wb-agent-composer-notice">还有 {localFiles.pending} 份文件未传完，请保持网页打开。</p>}
          {!fileUpload && !filesMode && <FileTransfers transfers={localFiles.transfers} onRetry={item => void localFiles.retryTransfer(item)} onDismiss={localFiles.dismissTransfer} />}
          {localFiles.error && <p role="alert" className="wb-agent-composer-notice">{localFiles.error}<button type="button" onClick={localFiles.refresh}>重试读取文件</button></p>}
          <div className="wb-composer-files">{localFiles.files.filter(file => file.state === "processing" || file.state === "failed" || state.composer.excludedFileIds?.includes(file.fileId)).map(file => <article key={file.fileId}>
            <strong>{file.filename}</strong><WorkbenchLocalFileStatus file={file} />
            {file.state !== "failed" && <label><input type="checkbox" disabled={prefillDisabled} checked={state.composer.excludedFileIds?.includes(file.fileId) || false} onChange={event => {
              const ids = new Set(state.composer.excludedFileIds); if (event.target.checked) ids.add(file.fileId); else ids.delete(file.fileId);
              dispatch({ type: "COMPOSER", patch: { excludedFileIds: [...ids] } });
            }} />本轮略过</label>}
            {file.state === "failed" && file.error?.retryable !== false && <button type="button" disabled={prefillDisabled} onClick={() => {
              if (prefillDisabled) return;
              void localFilesApi.retry(file.fileId).then(filesChanged).catch(() => setComposerNotice("重试处理失败，请从文件管理查看详情。"));
            }}>重试处理</button>}
          </article>)}</div>
  </>;
}

export function WorkbenchFileDialogs({ dialogs, state, localFiles, localFilesApi, dispatch, setComposerNotice, prefillDisabled,
  onReaderDenied, floating, rawNotesApi, canWrite, focusComposer, onNotesChanged }: FileProps & {
  onReaderDenied?: () => void;
  floating?: boolean;
  rawNotesApi: NotesClientLike;
  canWrite: () => boolean;
  focusComposer: () => void;
  onNotesChanged: () => void;
}) {
  const { filesMode, setFilesMode, fileListOpened, setFileListOpened, fileUpload, fileReader, setFileReader,
    readingFile, filesRevision, returnFromUpload, uploadTargetReady, uploadScope, uploadFiles, uploadsChanged,
    referenceUploadedFile, openManagedFile, selectLocalFileReference, filesChanged, openFileUpload } = dialogs;
  return <>
    {(filesMode || fileUpload) && <WorkbenchAgentDialog title={fileUpload ? "上传文献" : readingFile ? "本地文献阅读" : filesMode === "manage" ? "文件管理" : filesMode === "study" ? "项目资料" : "本地文献与引用"} compactHeader={readingFile && !fileUpload} onClose={() => { if (fileUpload) returnFromUpload(); else { setFilesMode(null); setFileReader(undefined); } }}>
      {fileUpload ? <WorkbenchLocalFileUploadPanel batchId={fileUpload.batchId} api={localFilesApi} target={fileUpload.target}
        targetLabel={fileUpload.target.studyId ? `项目 · ${state.projects.find(project => project.id === fileUpload.target.studyId)?.name || "当前项目"}` : `对话 · ${state.sessions.find(item => item.sessionId === fileUpload.target.sessionId)?.title || "当前对话"}`}
        targetOptions={state.activeProjectId ? [{ scope: "session", label: `仅此对话 · ${state.sessionDetail?.title || "当前新对话"}` }, { scope: "study", label: `本项目的对话可用 · ${state.projects.find(project => project.id === state.activeProjectId)?.name || "当前项目"}` }] : undefined}
        onTargetChange={scope => void openFileUpload(fileUpload.returnMode, scope)} canWrite={canWrite()} transfers={localFiles.transfers.filter(item => item.batchId === fileUpload.batchId)}
        returnLabel={fileUpload.returnMode === "manage" ? "返回文件管理" : fileUpload.returnMode === "study" ? "返回项目资料" : fileUpload.returnMode === "session" ? "返回本地文献" : undefined}
        referenceContext={state.activeSessionId && uploadTargetReady("session") ? { sessionId: state.activeSessionId, studyId: state.activeProjectId } : undefined}
        onChoose={dialogs.chooseUpload} uploadAndReference={fileUpload.returnMode === null}
        selectedIds={state.composer.references.flatMap(ref => ref.fileId && !ref.locationId && !ref.page && !ref.unavailable ? [ref.fileId] : [])}
        onReference={referenceUploadedFile}
        onReturn={returnFromUpload} onUpload={uploadFiles} onRetry={item => void localFiles.retryTransfer(item)} onDismiss={localFiles.dismissTransfer} onChanged={uploadsChanged} />
      : <>
        {fileReader && <div hidden={!readingFile} className="wb-file-reader-view"><WorkbenchLocalFileReader onAccessDenied={fileReader.fromAnswer ? onReaderDenied : undefined} key={fileReader.fileId} api={localFilesApi} notesApi={rawNotesApi} fileId={fileReader.fileId} context={fileReader.context} anchor={fileReader.anchor} backLabel={fileReader.fromAnswer ? "返回回答" : filesMode === "manage" ? "文件管理" : "返回选材"} active={readingFile} canWrite={canWrite()}
          canSelectSegment={dialogs.canReferenceSegment}
          onSelectSegment={floating || prefillDisabled ? undefined : (segment, filename) => {
            if (segment.fileId !== fileReader.fileId || !dialogs.canReferenceSegment(fileReader.context)) return;
            setFilesMode(null); setFileReader(undefined);
            if (state.composer.excludedFileIds?.includes(segment.fileId)) { setComposerNotice("该文件已选择本轮略过，请先取消略过。"); return; }
            const { fileId, parseVersion, locationId, location } = segment;
            const page = location?.kind === "pdf" ? location.page : undefined;
            dispatch({ type: "ADD_REFERENCE", reference: {
              id: JSON.stringify([fileId, parseVersion, locationId]), kind: "local_file", fileId, parseVersion, locationId, page,
              label: `${filename} · ${page ? `第 ${page} 页 · ` : ""}选段`,
            } });
            setComposerNotice("已选入原文段落，请核对问题后发送。"); focusComposer();
          }}
          onBack={() => { if (fileReader.fromAnswer) { setFilesMode(null); setFileReader(undefined); } else { setFileListOpened(true); setFileReader(previous => previous && { ...previous, visible: false }); } }}
          onChanged={onNotesChanged} /></div>}
        <div hidden={readingFile}>{fileListOpened && <>
        <FileTransfers transfers={localFiles.transfers} onRetry={item => void localFiles.retryTransfer(item)} onDismiss={localFiles.dismissTransfer} />
        <WorkbenchLocalFilesPanel refreshKey={localFiles.catalogRevision} key={filesMode} api={localFilesApi} context={filesMode === "manage" ? { manage: true } : filesMode === "study" && state.activeProjectId ? { studyId: state.activeProjectId } : { sessionId: state.activeSessionId! }}
          projects={state.projects} sessions={state.sessions} canWrite={canWrite()} onChanged={filesChanged} onOpen={openManagedFile} onUpload={() => void openFileUpload(filesMode)} uploadDisabled={!uploadTargetReady(uploadScope(filesMode))}
          selectedIds={state.composer.references.flatMap(ref => ref.fileId && !ref.locationId && !ref.page && !ref.unavailable ? [ref.fileId] : [])} onUnselect={file => dialogs.chooseUpload(file, false)} onSelect={prefillDisabled ? undefined : selectLocalFileReference} selectionScope={{ sessionId: state.activeSessionId, studyId: state.activeProjectId }} />
          {filesMode === "manage" && <WorkbenchLocalNotesLibrary key={filesRevision} api={rawNotesApi} onOpen={(anchor, sessionId) => setFileReader({ fileId: anchor.fileId, anchor, context: { sessionId } })} />}
          {filesMode === "session" && !prefillDisabled && state.activeSessionId && <WorkbenchNoteReferencePicker notesApi={rawNotesApi} sessionId={state.activeSessionId} projectId={state.activeProjectId || undefined} onSelect={reference => { dispatch({ type: "ADD_REFERENCE", reference }); setFilesMode(null); focusComposer(); }} />}
        </>}
        </div>
      </>}
    </WorkbenchAgentDialog>}
  </>;
}
