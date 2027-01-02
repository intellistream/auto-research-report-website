import { abortable, abortError, sleepWithAbort } from "../abort";
import { browserExplicitlyOffline } from "./workbench-agent-http";
import "./workbench-base.css";
import "./workbench.css";
import "./workbench-agent.css";
import "./workbench-agent-layout.css";
import { selectionPreviewFor } from "./WorkbenchSelectionPreview";
import { useWorkbenchFileDialogs } from "./workbench/useWorkbenchFileDialogs";
import { WorkbenchFileDialogs, ComposerFiles } from "./WorkbenchFileDialogs";
import { WorkbenchMaterialsMenu } from "./WorkbenchMaterialsMenu";
import { WorkbenchPaperGuard } from "./WorkbenchPaperGuard";
import { readerPath, type ReaderPatch, useReaderLayout, useDrawerFocus, useReportReferences } from "./workbench-reader-state";
import type { WorkbenchAgentWorkspaceProps, WorkbenchAgentReportSlotProps } from "./workbench-workspace-props";
export type { WorkbenchAgentWorkspaceProps, WorkbenchAgentReportSlotProps } from "./workbench-workspace-props";
import { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import { useConversationMaterials } from "./workbench/useConversationMaterials";
import { useScopedLocalFiles } from "./workbench/useScopedLocalFiles";
import { fileHasPublishedContent, fileReference } from "./workbench-local-files-types";
import "./workbench-local-files.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { Columns2, FileText, Maximize2, Minimize2, X } from "lucide-react";
import { WorkbenchError, errorMessage, validId, type Conversation, type Job, type OwnerReport, type Study, type WorkbenchApi } from "./workbench-api";
import { memberWritable } from "./workbench-session-access";
import { WorkbenchAgentApi } from "./workbench-agent-api";
import { PrivateResearchCardView, usePrivateResearchCards, type PrivateResearchClient } from "./WorkbenchPrivateResearchCard";
import { privateResearchError, revalidateProblemResearchParent, type ProblemResearchParent } from "./workbench-private-research";
import { useWorkspacePages } from "./workbench-agent-index";
import WorkbenchSessionProjectDialog from "./WorkbenchSessionProjectDialog";
import { MAX_REVALIDATION_EVENTS, WorkbenchAgentStreamClient, type AgentTurnStreamHandle } from "./workbench-agent-stream";
import { WorkbenchNotesApi } from "./workbench-notes-api";
import { WorkbenchMaterialManifestApi } from "./workbench-material-manifest-api";
import { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import { createDeepMaterialManifest, deepMaterialError, loadDeepMaterialChoices, type DeepMaterialsClient } from "./workbench-deep-materials";
import { WorkbenchMemoryApi } from "./workbench-memory-api";
import {
  AgentApiError, agentTurnErrorMessage, projectAgentDiagnostics, createAgentAuthProvider, isAgentAbortError,
  type AgentMemoryItem, type AgentSession, type AgentSessionDetail, type AgentSSEEvent, type AgentTurn, type CreateAgentTurnInput, type MemoryClientLike, type NotesClientLike,
  type ProjectKnowledgeSettings, type ResearchCard, type StructuredReferenceChip,
  type WorkbenchMemoryPanelProps, type WorkbenchMemoryProposalProps, type WorkbenchReportPanelAgentProps,
} from "./workbench-agent-contracts";
import {
  mergeMessagePage, compareHistoryTime,
  agentFailure, receiptFailure, voidTurnFailure, requestedTurnSkill, agentWorkspaceReducer, collectComposerDrafts, conflictingSessionProject, createInitialAgentWorkspaceState, DEFAULT_PROJECT_SETTINGS, hasComposerDraft, isTurnStreaming, normalizeResearchQuery,
  liveTurnContentUnavailable, savedAnswerState, researchReportAvailability, upsertReference, validResearchQuery, type AgentWorkspaceAction, type PendingFirstTurn, type AgentWorkspaceState, type LocalResearchDraft, type AgentTurnMemoryProposal, type AgentFailureRecord,
} from "./workbench-agent-state";
import type { PendingTurnOperation, PendingNatureOperation } from "./workbench-composer-drafts";
import { parseAgentResearchParams, researchPath, validSectionParam } from "./workbench-navigation";
import WorkbenchWorkspaceResize, { useAgentReaderWidth, useAgentSidebarWidth } from "./WorkbenchWorkspaceResize";
import { deferredPanel } from "./WorkbenchDeferredPanel";
import WorkbenchAgentSessionList from "./WorkbenchAgentSessionList";
import { submissionRecovery } from "./WorkbenchAgentToolCard";
import WorkbenchAgentConversation, { prepareConversation } from "./WorkbenchAgentConversation";
import WorkbenchAgentComposer, { SelectionSuggestions } from "./WorkbenchAgentComposer";
import WorkbenchAgentExamples from "./WorkbenchAgentExamples";
import { contentFailure, localizedRequestMessage } from "./WorkbenchContentState";
import { WorkbenchResearchArtifactsPanel } from "./WorkbenchResearchArtifactsPanel";
import { WorkbenchProjectPicker } from "./WorkbenchProjectPicker";
import { useWorkbenchNatureSkills } from "./workbench-nature-skills";
import { isNatureSkill, natureSkillRequest } from "./workbench-agent-skills";

const WorkbenchReportPanel = deferredPanel(() => import("./WorkbenchReportPanel"), "正在加载报告阅读器");
const WorkbenchReportOverview = deferredPanel(() => import("./WorkbenchReportOverview"), "正在加载报告列表");
const WorkbenchMemoryPanel = deferredPanel(() => import("./WorkbenchMemoryPanel"), "正在加载记忆");

function sessionConfirmed(state: AgentWorkspaceState) {
  const id = state.activeSessionId;
  return !conflictingSessionProject(state) && !state.sessionLoading && (!id || (!state.quarantinedSessions.has(id)
    && state.sessionDetail?.sessionId === id && state.sessionDetail.studyId === state.activeProjectId));
}
function authLoss(error: unknown): error is AgentApiError | WorkbenchError {
  return (error instanceof AgentApiError || error instanceof WorkbenchError)
    && !(error.status === 403 && error.code === "public_source_disabled" && !(error instanceof AgentApiError && error.authLost))
    && (error.status === 401 || error.status === 403 || error.code === "authz_stale" || error.code === "source_revoked" || (error instanceof AgentApiError && error.authLost));
}
function clearClient(client: object) { const clear = (client as { clear?: () => void }).clear; if (typeof clear === "function") clear.call(client); }
// Bound the write acknowledgement and each verification read, including clients
// that do not settle their promise when their signal is aborted.
async function cancellationRequest<T>(parent: AbortSignal, timeoutMs: number, work: (signal: AbortSignal) => Promise<T>) {
  if (parent.aborted) throw abortError();
  const controller = new AbortController();
  const abort = () => controller.abort();
  parent.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try { return await abortable(work(controller.signal), controller.signal); }
  finally { clearTimeout(timer); parent.removeEventListener("abort", abort); }
}
export default function WorkbenchAgentWorkspace(props: WorkbenchAgentWorkspaceProps) {
  const scope = JSON.stringify([props.session.member.user_id, props.session.member.authz_version,
    props.sessionValidation?.loginGeneration ?? props.api.sessionRevision?.()]);
  return <AgentWorkspaceSession key={scope} {...props} scope={scope} />;
}
function AgentWorkspaceSession(props: WorkbenchAgentWorkspaceProps & { scope: string }) {
  const { api, session } = props;
  const sidebarId = "wb-agent-sidebar";
  const readerId = "wb-agent-reader";
  const [state, reactDispatch] = useReducer(agentWorkspaceReducer, undefined, createInitialAgentWorkspaceState);
  const current = useRef(state), propsRef = useRef(props); current.current = state; propsRef.current = props;
  const alive = useRef(true), cleared = useRef(false), generation = useRef(0), contextEpoch = useRef(0);
  const sourceRevoked = useRef(false);
  const [revocationEditorEpoch, setRevocationEditorEpoch] = useState(0);
  const readerEpoch = useRef(0), originEpoch = useRef(0);
  const originFlight = useRef<number | null>(null);
  const initialQuestion = useRef(props.initialQuestion);
  const appliedSelection = useRef<string | null>(null);
  const controllers = useRef(new Map<AbortController, boolean>()), activeHandle = useRef<AgentTurnStreamHandle | null>(null);
  const streamGeneration = useRef(0);
  const streamQueue = useRef<{ reconcile: () => void; discard: () => void } | null>(null);
  useLayoutEffect(() => { streamQueue.current?.reconcile(); }, [props.available, props.routineRevalidating, props.sessionValidation, session]);
  const verification = useRef<AbortController | null>(null);
  const indexReady = useRef(false);
  const indexFlight = useRef<{ version: number; promise: Promise<void>; controller: AbortController; additions: Map<string, AgentSession> } | null>(null);
  const authLostRef = useRef<(error: AgentApiError | WorkbenchError) => void>(() => undefined);
  const authNotified = useRef(false), routeConversation = useRef<string | undefined>(undefined);
  const writeLock = useRef(false), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  const [publicSettingsRevision, requestPublicSettings] = useReducer((value: number) => value + 1, 0);
  const publicSettingsPending = useRef(false);
  const refreshPublicSettings = () => { publicSettingsPending.current = true; requestPublicSettings(); };
  const settingsVersion = useRef(0);
  const publicFailureReceipts = useRef(new WeakMap<AgentFailureRecord, number>());
  const readVersions = useRef({ usage: 0, index: 0, detail: 0, cards: 0, cardList: 0 });
  const detailRefreshing = useRef(false);
  const projectJobsRequest = useRef<AbortController | null>(null);
  const returnedDuringRead = useRef<string | undefined>(undefined);
  const observedReportIds = useRef(new Set<string>());
  const cardReads = useRef(new Map<string, number>());
  // Keep uncertain writes (and their original keys) in memory across session navigation.
  const pendingTurnOpRef = useRef(new Map<string, PendingTurnOperation>());
  const unresolvedBySessionRef = useRef(new Map<string, Record<string, AgentFailureRecord>>());
  const pendingResearchConfirm = useRef<AgentFailureRecord | null>(null);
  const pendingNatureRef = useRef(new Map<string, PendingNatureOperation>());
  const deadMemoryIdsRef = useRef(new Set<string>());
  const memoryHydrationEpochRef = useRef(new Map<string, number>());
  const supersededCards = useRef(new Set<string>());
  const [confirmedSupersedes, setConfirmedSupersedes] = useState<Record<string, string>>({});
  const [reconciling, setReconciling] = useState(false);
  const [overviewDismissed, setOverviewDismissed] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const [linkedConversation, setLinkedConversation] = useState<Pick<Conversation, "id" | "storageStudyId">>();
  const [legacyContext, setLegacyContext] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [movingSession, setMovingSession] = useState<AgentSession | null>(null);
  const [moveNotice, setMoveNotice] = useState("");
  const [sessionScopeRevision, setSessionScopeRevision] = useState(0);
  const newMoveProject = useRef<{ sessionId: string; name: string; key: string; project?: Study } | null>(null);
  const [inlineProjectId, setInlineProjectId] = useState("");
  const [inlineProjectName, setInlineProjectName] = useState("");
  const [inlineCreate, setInlineCreate] = useState(false);
  const [inlineProjectBusy, setInlineProjectBusy] = useState(false), [inlineProjectError, setInlineProjectError] = useState("");
  const inlineProjectFlight = useRef<symbol | null>(null);
  const inlineNewProject = useRef<{ name: string; key: string; project?: Study } | null>(null);
  const questionRevision = useRef(0);
  const [projectContinuation, setProjectContinuation] = useState<{
    questionRevision: number;
    projectId: string; sessionId: string | null; context: number; generation: number; draft: string; phase?: "creating" | "failed";
    loginGeneration?: number; allowMaterialRepair?: boolean; conflictEpoch?: number; previewIntent?: symbol; judgmentSelection?: symbol;
  } | null>(null);
  const [pendingSelectionId, setPendingSelectionId] = useState<string>();
  const [composerNotice, setComposerNotice] = useState("");
  const [blockedSourceAttempt, setBlockedSourceAttempt] = useState<{ projectId: string; sessionId: string | null; references: readonly StructuredReferenceChip[] }>();
  useEffect(() => { setBlockedSourceAttempt(undefined); }, [state.activeProjectId, state.activeSessionId, state.composer.references, state.composer.text]);
  const [originStatus, setOriginStatus] = useState<{ key: number; state: "loading" | "missing" | "error" } | null>(null);
  const [originTarget, setOriginTarget] = useState<{ sessionId: string; callId: string } | null>(null);
  const sidebarWidth = useAgentSidebarWidth(), readerWidth = useAgentReaderWidth();
  const params = useMemo(() => parseAgentResearchParams(props.researchSearch), [props.researchSearch]);
  const inlineGuideVisible = !state.activeProjectId && !props.floating && !!natureSkillRequest(state.composer.text, state.composer.selectedSkill);
  useLayoutEffect(() => {
    if (inlineGuideVisible) return;
    // Presentation state is independent of in-flight writes and recovery identities.
    setInlineProjectId(""); setInlineProjectName(""); setInlineCreate(false); setInlineProjectError("");
  }, [inlineGuideVisible]);
  const sessionCheckVersions = useRef(new Map<string, number>());
  const dispatch = useCallback((action: AgentWorkspaceAction) => {
    if (cleared.current && action.type !== "RESET_ALL" && !(action.type === "PATCH" && action.patch.authClearedNotice)) return;
    if (action.type === "RESET_ALL") sessionCheckVersions.current.clear();
    let next = agentWorkspaceReducer(current.current, action);
    // A clear and undo can share a React commit. Count the edit before the
    // restored text can make an older send look current again.
    if (action.type === "COMPOSER" && next.composer.text !== current.current.composer.text)
      questionRevision.current++;
    const restore = action.type === "SELECT_SESSION" || action.type === "SELECT_PROJECT"
      || (action.type === "VERIFY_SESSION" && action.sessionId === next.activeSessionId);
    if (restore && next.activeSessionId && !next.quarantinedSessions.has(next.activeSessionId)) {
      const pending = pendingTurnOpRef.current.get(next.activeSessionId);
      const failures = Object.fromEntries(Object.entries(unresolvedBySessionRef.current.get(next.activeSessionId) ?? {}).map(([key, failure]) =>
        [key, failure.projectId === undefined && pending && failure.operationKind === "turn" && failure.key === pending.failure.key
          ? { ...failure, projectId: pending.projectId } : failure]));
      if (Object.keys(failures).length) unresolvedBySessionRef.current.set(next.activeSessionId, failures);
      next = { ...next, pendingFailures: { ...(pending?.projectId === next.activeProjectId ? { [pending.failure.key]: pending.failure } : {}),
        ...Object.fromEntries(Object.entries(failures).filter(([, failure]) => failure.projectId === undefined || failure.projectId === next.activeProjectId)) } };
    }
    if (action.type === "FORGET_DRAFTS") {
      const selected = current.current;
      // Capture explicit ownership before deleting any records. A stale index must
      // never override a draft or operation that already identifies its project.
      const owners = new Map<string, Set<string | null>>();
      const rememberOwner = (id: string, project: string | null | undefined) => {
        if (project === undefined) return;
        const values = owners.get(id) ?? new Set<string | null>();
        values.add(project); owners.set(id, values);
      };
      for (const [id, operation] of pendingTurnOpRef.current) rememberOwner(id, operation.projectId);
      for (const [id, operation] of pendingNatureRef.current) rememberOwner(id, operation.projectId);
      for (const [id, failures] of unresolvedBySessionRef.current)
        for (const failure of Object.values(failures)) rememberOwner(id, failure.projectId);
      for (const draft of selected.parkedDrafts)
        if (draft.page.startsWith("session:")) rememberOwner(draft.page.slice(8), draft.projectId);
      for (const source of Object.values(selected.researchComposerSources)) rememberOwner(source.sessionId, source.projectId);
      for (const [id, saved] of Object.entries(selected.retainedSessionDrafts)) rememberOwner(id, saved.projectId);
      if (selected.activeSessionId) rememberOwner(selected.activeSessionId, selected.activeProjectId);
      const matches = (sessionId: string, projectId: string | null | undefined) => {
        if ("sessionId" in action) return sessionId === action.sessionId;
        if (action.pages && !action.pages.has(`session:${sessionId}`)) return false;
        if (projectId !== undefined) return projectId === action.projectId;
        const known = owners.get(sessionId);
        if (known?.size) return known.size === 1 && known.has(action.projectId);
        return selected.sessions.some(item => item.sessionId === sessionId && item.studyId === action.projectId);
      };
      const pending = pendingResearchConfirm.current;
      if (pending?.sessionId && matches(pending.sessionId, pending.projectId)) pendingResearchConfirm.current = null;
      for (const [id, operation] of pendingTurnOpRef.current) {
        if (matches(id, operation.projectId)) pendingTurnOpRef.current.delete(id);
      }
      for (const [id, failures] of unresolvedBySessionRef.current) {
        const retained = Object.fromEntries(Object.entries(failures).filter(([, failure]) => !matches(id, failure.projectId)));
        if (Object.keys(retained).length) unresolvedBySessionRef.current.set(id, retained);
        else unresolvedBySessionRef.current.delete(id);
      }
      for (const [id, operation] of pendingNatureRef.current) {
        if (!matches(id, operation.projectId)) continue;
        // Retain only the identity needed to resolve a possibly paid request.
        if ("projectId" in action && action.preserveNatureIdentity)
          pendingNatureRef.current.set(id, { ...operation, snapshot: undefined, resolveOnly: true });
        else pendingNatureRef.current.delete(id);
      }
    }
    if (next.activeSessionId && !next.quarantinedSessions.has(next.activeSessionId)) {
      const unresolved = Object.fromEntries(Object.entries(next.pendingFailures)
        .filter(([, failure]) => failure.category === "status_unknown" || failure.operationKind === "research_supersede")
        .map(([key, failure]) => [key, failure.projectId === undefined ? { ...failure, projectId: next.activeProjectId } : failure]));
      const retained = Object.fromEntries(Object.entries(unresolvedBySessionRef.current.get(next.activeSessionId) ?? {})
        .filter(([, failure]) => failure.projectId !== undefined && failure.projectId !== next.activeProjectId));
      const combined = { ...retained, ...unresolved };
      if (Object.keys(combined).length) unresolvedBySessionRef.current.set(next.activeSessionId, combined);
      else unresolvedBySessionRef.current.delete(next.activeSessionId);
    }
    if (next.activeTurn) next = { ...next, activeTurn: { ...next.activeTurn, memoryProposals: next.activeTurn.memoryProposals.map(item =>
      deadMemoryIdsRef.current.has(item.memoryId) ? { ...item, body: "", sourceRefs: [], state: "retracted", unavailable: true } : item) } };
    if (next.activeProjectId !== current.current.activeProjectId || next.activeSessionId !== current.current.activeSessionId
      || next.reader.jobId !== current.current.reader.jobId
      || (next.reader.jobId && conflictingSessionProject(next) !== conflictingSessionProject(current.current))) { readerEpoch.current++; originEpoch.current++; }
    else if (next.reader.open !== current.current.reader.open) originEpoch.current++;
    current.current = next;
    if (alive.current) reactDispatch({ type: "PATCH", patch: next });
  }, []);
  const auth = useMemo(() => createAgentAuthProvider(api, error => authLostRef.current(error)), [api]);
  const agentApi = useMemo(() => props.agentApi ?? new WorkbenchAgentApi(auth), [props.agentApi, auth]);
  const localFilesApi = useMemo(() => props.localFilesApi ?? new WorkbenchLocalFilesApi(auth), [props.localFilesApi, auth]);
  const streamClient = useMemo(() => props.streamClient ?? new WorkbenchAgentStreamClient(auth), [props.streamClient, auth]);
  const rawNotesApi = useMemo(() => props.notesApi ?? new WorkbenchNotesApi(auth), [props.notesApi, auth]);
  const deepEvidenceApi = useMemo(() => new WorkbenchProjectEvidenceApi(auth), [auth]);
  const deepManifestApi = useMemo(() => new WorkbenchMaterialManifestApi(auth), [auth]);
  const privateApi = useMemo(() => new WorkbenchAgentApi(auth), [auth]);
  const privatePreparations = useRef(new Map<string, { signature: string; actionId: string; view: import("./workbench-research-contracts").MaterialManifestView }>());
  const privatePrepareFlight = useRef(new Set<string>());
  const problemDraftActions = useRef(new Map<string, string>());
  const rawMemoryApi = useMemo(() => props.memoryApi ?? new WorkbenchMemoryApi(auth), [props.memoryApi, auth]);

  // Guard even injected clients: aborting transport alone does not fence late promises.
  const request = useCallback(async <T,>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, contextual = true): Promise<T> => {
    if (!alive.current || cleared.current) throw abortError();
    const epoch = generation.current, context = contextEpoch.current, controller = new AbortController();
    const abort = () => controller.abort(); controllers.current.set(controller, contextual);
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    const check = () => { if (controller.signal.aborted || !alive.current || cleared.current || epoch !== generation.current || (contextual && context !== contextEpoch.current)) throw abortError(); };
    try { check(); const result = await work(controller.signal); check(); return result; }
    catch (error) {
      if (epoch === generation.current && !cleared.current && authLoss(error)) authLostRef.current(error);
      check(); throw error;
    } finally { signal?.removeEventListener("abort", abort); controllers.current.delete(controller); }
  }, []);
  // A retained Track C client must not start new work in a different context.
  const renderedContext = contextEpoch.current, renderedGeneration = generation.current;
  const contextCurrent = useCallback(() => alive.current && !cleared.current
    && renderedContext === contextEpoch.current && renderedGeneration === generation.current, [renderedContext, renderedGeneration]);
  const contextRequest = useCallback(<T,>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, write = false): Promise<T> => {
    if (!contextCurrent()) return Promise.reject(abortError());
    if (!propsRef.current.available || (write && !canWrite())) return Promise.reject(new AgentApiError("当前为只读状态，无法修改私人知识。", "readonly", 400, { dispatched: false }));
    return request(work, signal).then(result => { if (!contextCurrent()) throw abortError(); return result; });
  }, [contextCurrent, request]);
  const privateClient = useMemo<PrivateResearchClient>(() => ({
    listPrivateResearchCards: (id, signal) => contextRequest(next => privateApi.listPrivateResearchCards(id, next), signal),
    confirmPrivateResearchCard: (card, signal) => contextRequest(next => privateApi.confirmPrivateResearchCard(card, next), signal, true),
    privateResearchAttempt: (card, signal) => contextRequest(next => privateApi.privateResearchAttempt(card, next), signal),
    cancelPrivateResearch: (card, signal) => contextRequest(next => privateApi.cancelPrivateResearch(card, next), signal, true),
  }), [contextRequest, privateApi]);
  const privateScope = JSON.stringify([props.scope, state.activeProjectId, state.activeSessionId, renderedContext, revocationEditorEpoch, props.researchSearch]);
  const privateCards = usePrivateResearchCards(privateClient, privateScope, state.activeSessionId, state.activeProjectId,
    props.available && !cleared.current && !sourceRevoked.current && sessionConfirmed(state));
  const natureComposer = useRef<typeof state.composer | null>(null);
  const materialSeedSession = useRef<string | undefined>(undefined);
  const layout = useReaderLayout(props.floating, dispatch);
  const { viewportWidth, defaultReaderOpen, setDefaultReaderOpen, readerRef, splitRef, textareaRef,
    sidebarRef, memoryDrawerRef, memoryBackdropRef, memoryReturnFocusRef } = layout;
  const canWrite = () => propsRef.current.available && memberWritable(propsRef.current.session.member) && !cleared.current && !sourceRevoked.current;
  const authzEpoch = `${session.member.user_id}:${session.member.authz_version ?? 0}:${session.member.role}:${session.member.read_only ? 1 : 0}:${renderedGeneration}:${renderedContext}`;
  const localFiles = useScopedLocalFiles(localFilesApi, state.activeProjectId, state.activeSessionId,
    `${session.member.user_id}:${session.member.authz_version ?? 0}:${session.member.role}:${session.member.read_only ? 1 : 0}:${renderedGeneration}`, props.available && !cleared.current, canWrite, contextCurrent,
    state.sessionDetail?.sessionId === state.activeSessionId ? state.sessionDetail.composerFiles : null);
  // File transfers can finish after navigation or while recovery owns the input.
  function dispatchFileDraft(action: AgentWorkspaceAction) {
    if (contextCurrent() && canPrefill()) dispatch(action);
  }
  const dialogs = useWorkbenchFileDialogs({ current, cleared, writeLock, available: props.available, localFilesApi,
    localFiles, dispatch: dispatchFileDraft, onVerifiedUpload: ref => materials.verifiedUpload(ref),
    perform, ensureSession, refreshSessionMessages, canWrite, contextCurrent, focusComposer });
  const { resetDialogs, setSourcesOpen, openLocalFile, openFileUpload } = dialogs;
  const quarantined = !!state.activeSessionId && state.quarantinedSessions.has(state.activeSessionId);
  const sessionReady = sessionConfirmed(state);
  const moveConfirmed = () => {
    const id = current.current.activeSessionId, move = id ? current.current.pendingSessionMoves[id] : undefined;
    return !move || move.phase === "confirmed";
  };
  const materials = useConversationMaterials({
    api: agentApi, state, workspace: current, dispatch,
    previewIntent: projectContinuation?.previewIntent,
    seedSessionId: materialSeedSession.current, writeReady: moveConfirmed(), canWrite: () => canWrite() && sessionConfirmed(current.current) && moveConfirmed(),
    preserveDraft: !!state.activeSessionId && state.retainedSessionDrafts[state.activeSessionId]?.projectId === state.activeProjectId,
    enabled: sessionReady && canWrite() && !state.sessionDetail?.archivedAt
      && !(state.activeSessionId && pendingNatureRef.current.has(state.activeSessionId)),
    auth: `${session.member.user_id}:${session.member.authz_version ?? 0}:${session.member.role}:${session.member.read_only ? 1 : 0}:${renderedGeneration}:${props.sessionValidation?.loginGeneration ?? 0}`,
    revision: `${localFiles.catalogRevision}:${dialogs.filesRevision}:${(state.activeProjectId ? state.projectSettingsById[state.activeProjectId] : undefined)?.use_public_daily ?? DEFAULT_PROJECT_SETTINGS.use_public_daily}`,
    pauseRefresh: props.routineRevalidating,
    onError: (error, context) => {
      // Public/project material policy is separate from login credentials.
      // Keep the legacy private-source revocation fence and unknown auth bodies.
      const materialDenied = error instanceof AgentApiError && !error.authLost && error.status === 403
        && (error.code === "not_found" || error.code === "public_source_disabled" || context.projectMaterial && error.code === "forbidden");
      if (authLoss(error) && !materialDenied) {
        authLostRef.current(error); return true;
      }
      if (context.current && error instanceof AgentApiError && !error.authLost && error.status === 403 && error.code === "public_source_disabled") refreshPublicSettings();
      return false;
    },
    deferCreate: !!params.overview || overviewDismissed || !!state.reader.jobId || !!props.initialSelection || !!projectContinuation,
    create: () => perform(async signal => { await ensureSession(signal); })
  });
  const natureMaterials = { ...materials, ready: materials.ready && moveConfirmed(),
    isReady: () => materials.isReady() && moveConfirmed() };
  useEffect(() => {
    const live = current.current;
    if (!contextCurrent()) return;
    const failures = Object.values(live.pendingFailures).filter(failure => failure.operationKind === "turn"
      && failure.category === "not_sent" && failure.code === "public_source_disabled"
      && failure.projectId === live.activeProjectId && failure.sessionId === live.activeSessionId);
    for (const failure of failures) {
      if (!publicFailureReceipts.current.has(failure)) publicFailureReceipts.current.set(failure, materials.syncEpoch);
    }
    if (!materials.isReady() || live.composer.references.some(ref => ref.unavailable)) return;
    const settings = live.activeProjectId ? live.projectSettingsById[live.activeProjectId] : undefined;
    if (!settings || !settings.use_public_daily && live.composer.references.some(ref => ["project", "public_selection", "daily_report"].includes(ref.kind))) return;
    // Only a refused, never-created turn can be dismissed by a verified
    // selection change. Accepted/uncertain turns retain their recovery state.
    for (const failure of failures) {
      if (materials.syncEpoch > publicFailureReceipts.current.get(failure)!)
        dispatch({ type: "CLEAR_FAILURE", key: failure.key });
    }
  }, [materials.ready, materials.syncEpoch, state.composer.references, state.projectSettingsById, state.pendingFailures, contextCurrent, dispatch]);
  const [draftGeneration, advanceDraft] = useReducer((value: number) => value + 1, 0);
  // Permission rechecks can rebuild the composer without replacing the user's draft.
  const draftOwner = useMemo(() => Symbol(), [session.member.user_id, props.sessionValidation?.loginGeneration,
    state.activeProjectId, state.activeSessionId, quarantined, draftGeneration]);
  const nature = useWorkbenchNatureSkills({
    onDeepResearchDraft: parent => startProblemResearchDraft(parent),
    draftOwner, draftUser: session.member.user_id,
    judgmentRequirements: props.floating ? undefined : props.composerDraftStore?.judgmentRequirements,
    publicSourcesEnabled: !state.activeProjectId || (state.projectSettingsById[state.activeProjectId] ?? DEFAULT_PROJECT_SETTINGS).use_public_daily,
    projectReader: dialogs.fileReader?.fromAnswer && dialogs.fileReader.anchor ? {
      anchor: dialogs.fileReader.anchor,
      close: () => { dialogs.setFileReader(undefined); dialogs.setFilesMode(null); },
    } : undefined,
    materials: natureMaterials,
    onMaterialsStale: () => queueNaturePreparation(),
    onMissingEvidence: missing => {
      // Remove all revoked pins in one update so batched dispatches cannot restore a sibling.
      const removed = new Set(missing);
      dispatch({ type: "COMPOSER", patch: { references: current.current.composer.references.filter(ref => !removed.has(ref)) } });
    },
    onSelection: (reference,checked) => dispatchFileDraft(checked ? {type:"ADD_REFERENCE",reference} : {
      type:"COMPOSER",patch:{references:current.current.composer.references.filter(item=>item.id!==reference.id)}
    }),
    recoveryReady: !!state.activeSessionId && sessionReady,
    catalog: localFiles.files, draft: state.composer, auth, projectId: state.activeProjectId, sessionId: state.activeSessionId,
    authzEpoch,
    routineRevalidating: props.routineRevalidating && !cleared.current && !sourceRevoked.current && !props.floating,
    sessionExpiresAt: session.expires_at, loginGeneration: props.sessionValidation?.loginGeneration,
    available: props.available && !cleared.current && !props.floating,
    canWrite: memberWritable(session.member) && !cleared.current,
    ensureSession, request,
    onChooseFiles: () => void dialogs.openFiles("session"),
    onProjectFileAction: action => {
      if (!state.activeProjectId || !canWrite() || !contextCurrent()) return;
      if (action === "upload") void openFileUpload("study", "study");
      else void dialogs.openFiles("study");
    },
    onRemoveFile: id => dispatchFileDraft({ type: "COMPOSER", patch: { references: current.current.composer.references.filter(ref => ref.fileId !== id) } }),
    onOpenHistory: () => dispatch({ type: "READER", patch: { open: true, mobilePane: "reader" } }),
    pendingOperation: state.activeSessionId && !quarantined ? pendingNatureRef.current.get(state.activeSessionId) : undefined,
    onSubmitting: operation => {
      if (cleared.current || !alive.current || !sessionConfirmed(current.current) || current.current.activeSessionId !== operation.sessionId || current.current.activeProjectId !== operation.projectId) return false;
      const prior = pendingNatureRef.current.get(operation.sessionId);
      if (prior) {
        if (!operation.resolveOnly && prior.snapshot !== current.current.composer) return false;
        if (prior.payload.requestKey !== operation.payload.requestKey || (prior.resolveOnly && !operation.resolveOnly)) return false;
        if (operation.resolveOnly && !prior.resolveOnly) {
          pendingNatureRef.current.set(operation.sessionId, { ...prior, resolveOnly: true });
          dispatch({ type: "PATCH", patch: {} });
        }
        return true;
      }
      if (operation.resolveOnly) return false;
      pendingNatureRef.current.set(operation.sessionId, { ...operation, snapshot: natureComposer.current ?? undefined });
      return true;
    },
    onSettled: (operation, started) => {
      const prior = pendingNatureRef.current.get(operation.sessionId);
      if (!prior || prior.payload.requestKey !== operation.payload.requestKey) return;
      pendingNatureRef.current.delete(operation.sessionId);
      if (started && current.current.activeSessionId === operation.sessionId && current.current.activeProjectId === operation.projectId) {
        dispatch({ type: "READER", patch: { open: true, mobilePane: "reader" } });
        if (current.current.composer === prior.snapshot) dispatch({ type: "COMPOSER", patch: { text: "", selectedSkill: null, excludedFileIds: [] } });
        natureComposer.current = null;
      }
      dispatch({ type: "PATCH", patch: {} });
    },
    onInvalidated: notice => {
      if (notice.reason === "authorization_expired") { authLostRef.current(new AgentApiError("登录授权已过期。", "unauthenticated", 401)); return; }
      const id = current.current.activeProjectId;
      const uncertain = notice.reason === "not_found";
      const recheckSession = uncertain && current.current.activeSessionId;
      const originalDraft = current.current.composer;
      const question = uncertain ? { text: current.current.composer.text, selectedSkill: current.current.composer.selectedSkill } : null;
      if (notice.reason === "source_revoked") {
        sourceRevoked.current = true;
        setRevocationEditorEpoch(epoch => epoch + 1);
      }
      localFiles.resetTransfers(); contextChange(); natureComposer.current = null;
      supersededCards.current.clear(); setConfirmedSupersedes({}); setLegacyContext(""); setLinkedConversation(undefined);
      clearClient(rawNotesApi); clearClient(rawMemoryApi); localFilesApi.clear();
      // Clear before selecting: selectContext would otherwise park the revoked draft again.
      dispatch({ type: "COMPOSER", patch: { text: "", selectedSkill: null, references: [], excludedFileIds: [] } });
      if (id && uncertain) {
        dispatch({ type: "PATCH", patch: { parkedDrafts: current.current.parkedDrafts.map(draft =>
          draft.projectId !== id || draft.page !== `session:${recheckSession}` ? draft : { ...draft, composer: {
            text: draft.composer.text, selectedSkill: draft.composer.selectedSkill, references: [],
          } }) } });
      } else if (id) dispatch({ type: "FORGET_DRAFTS", projectId: id, preserveNatureIdentity: true });
      if (recheckSession) {
        dispatch({ type: "SELECT_SESSION", projectId: id, sessionId: recheckSession });
        localFiles.refresh();
        // Re-enter through the detail loader, which checks for a moved session
        // before displaying any of its data in the old project.
        setSessionScopeRevision(value => value + 1);
      } else dispatch({ type: "SELECT_PROJECT", projectId: id });
      dispatch({ type: "READER", patch: createInitialAgentWorkspaceState().reader });
      if (question) dispatch({ type: "COMPOSER", patch: question });
      if (recheckSession && id) {
        const operation = pendingNatureRef.current.get(recheckSession);
        if (operation?.projectId === id) {
          const snapshot = operation.snapshot === originalDraft ? current.current.composer : undefined;
          pendingNatureRef.current.set(recheckSession, { ...operation, snapshot });
        }
      }
      // Drop stale summaries and recheck the project as well as the session.
      // A manifest 404 alone says nothing about sibling sessions.
      const checkProject = recheckSession && pendingNatureRef.current.get(recheckSession)?.resolveOnly ? id : null;
      invalidateIndex(true, checkProject);
      navigateContext(id, recheckSession || undefined); setComposerNotice(uncertain ? "暂时无法核对材料权限，已隐藏相关内容。请重新选择材料。" : "来源或访问已撤销，已清除项目正文、运行态和草稿。");
      if (question) return "references_hidden" as const;
    },
  });
  const resetNature = nature.reset;
  const showNatureReport = nature.showReport;
  const readCharge = useCallback((turnId: string, signal: AbortSignal) =>
    contextRequest(next => agentApi.getChargeReceipt(turnId, next), signal), [contextRequest, agentApi]);
  const loadTurnSources = useCallback((turnId: string, signal: AbortSignal) =>
    contextRequest(next => agentApi.getTurnSources(turnId, next), signal), [contextRequest, agentApi]);
  // The existing reader/catalog own their fetches. Apply the same revocation
  // fence to those reads without changing the shared Track 1 reader or SDK.
  const renderedReader = readerEpoch.current;
  const readerApi = useMemo(() => {
    const read = <T,>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) => {
      const check = () => { if (readerEpoch.current !== renderedReader) throw abortError(); };
      return request(async next => { check(); const result = await work(next); check(); return result; }, signal, false);
    };
    const guarded = {
      report: (...args: Parameters<WorkbenchApi["report"]>) => read(signal => api.report(args[0], args[1], args[2], signal), args[3]),
      ownerReport: (...args: Parameters<WorkbenchApi["ownerReport"]>) => read(signal => api.ownerReport(args[0], signal), args[1]),
      ownerReports: (...args: Parameters<WorkbenchApi["ownerReports"]>) => read(signal => api.ownerReports(args[0], signal), args[1]),
    };
    return new Proxy(api, { get(target, key) {
      if (Object.hasOwn(guarded, key)) return guarded[key as keyof typeof guarded];
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }, [api, request, renderedReader]);
  // These wrappers also cover calls initiated by independently composed Track C panels.
  const notesApi = useMemo<NotesClientLike>(() => {
    const read = <T,>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, write = false) => contextRequest(async next => {
      if (readerEpoch.current !== renderedReader) throw abortError();
      const result = await work(next);
      if (readerEpoch.current !== renderedReader) throw abortError();
      return result;
    }, signal, write);
    return {
      listItems: (params, signal) => read(next => rawNotesApi.listItems(params, next), signal),
      getItem: (id, app, signal) => read(next => rawNotesApi.getItem(id, app, next), signal),
      upsertItem: (event, options) => read(signal => rawNotesApi.upsertItem(event, { ...options, signal }), options.signal, true),
      deleteItem: (params, options) => read(signal => rawNotesApi.deleteItem(params, { ...options, signal }), options.signal),
    };
  }, [rawNotesApi, contextRequest, renderedReader]);
  const deepMaterials = useMemo<DeepMaterialsClient>(() => ({
    load: (projectId, sessionId, references, signal) => contextRequest(next => loadDeepMaterialChoices({
      projectId, sessionId, references, messages: current.current.activeProjectId === projectId
        && current.current.sessionDetail?.sessionId === sessionId ? current.current.sessionDetail?.messages ?? [] : [],
      evidence: deepEvidenceApi, notes: rawNotesApi, signal: next,
    }), signal),
    get: (id, signal) => contextRequest(next => deepManifestApi.get(id, next), signal),
  }), [contextRequest, deepEvidenceApi, deepManifestApi, rawNotesApi]);
  // Observe permanent removal before the contextual fence can replace a late
  // response with AbortError. Tombstones belong to the owner/auth scope.
  const memoryAction = useCallback((id: string, work: (signal: AbortSignal) => Promise<AgentMemoryItem>, signal?: AbortSignal, write = false) => {
    const authGen = generation.current;
    return contextRequest(async next => {
      try { return await work(next); }
      catch (error) {
        if (!cleared.current && authGen === generation.current && error instanceof AgentApiError && [404, 410].includes(error.status)) {
          deadMemoryIdsRef.current.add(id);
          memoryHydrationEpochRef.current.set(id, (memoryHydrationEpochRef.current.get(id) || 0) + 1);
          dispatch({ type: "SCRUB_MEMORY", memoryId: id, permanent: true });
        }
        throw error;
      }
    }, signal, write);
  }, [contextRequest, dispatch]);
  const memoryApi = useMemo<MemoryClientLike>(() => ({
    getMemory: rawMemoryApi.getMemory ? (id, signal) => memoryAction(id, next => rawMemoryApi.getMemory!(id, next), signal) : undefined,
    listMemories: (params, signal) => contextRequest(next => rawMemoryApi.listMemories(params, next), signal),
    confirmMemory: (id, signal) => memoryAction(id, next => rawMemoryApi.confirmMemory(id, next), signal, true),
    editMemory: (id, input, signal) => memoryAction(id, next => rawMemoryApi.editMemory(id, input, next), signal, true),
    rejectMemory: (id, signal) => memoryAction(id, next => rawMemoryApi.rejectMemory(id, next), signal),
    undoMemory: (id, signal) => memoryAction(id, next => rawMemoryApi.undoMemory(id, next), signal),
    deleteMemory: (id, signal) => memoryAction(id, next => rawMemoryApi.deleteMemory(id, next), signal),
    setSessionMemoryMode: (id, input, signal) => contextRequest(next => rawMemoryApi.setSessionMemoryMode(id, input, next), signal, input.memoryMode !== "confirm_first"),
  }), [rawMemoryApi, contextRequest, memoryAction]);
  const wipeAllMemory = useCallback(() => {
    // Logout clears consumers before starting its revocation request. A later
    // unmount must not cancel that new request by clearing the shared API twice.
    if (cleared.current) return;
    cleared.current = true; generation.current++; contextEpoch.current++; materialSeedSession.current = undefined;
    streamQueue.current?.discard();
    indexReady.current = false; indexFlight.current = null;
    verification.current?.abort();
    resetNature(true); natureComposer.current = null; pendingNatureRef.current.clear();
    for (const controller of controllers.current.keys()) controller.abort(); controllers.current.clear();
    // Every cleanup runs even if an injected client's clear method throws.
    for (const clear of [() => activeHandle.current?.abort(), () => streamClient.clear(), () => agentApi.clear(),
      () => localFilesApi.clear(), () => clearClient(rawNotesApi), () => clearClient(rawMemoryApi), () => api.cancelPending()]) {
      try { clear(); } catch { /* Continue wiping the remaining private consumers. */ }
    }
    activeHandle.current = null; streamGeneration.current++; writeLock.current = false; detailRefreshing.current = false;
    pendingTurnOpRef.current.clear(); pendingResearchConfirm.current = null; supersededCards.current.clear();
    if (alive.current) { setConfirmedSupersedes({}); setBlockedSourceAttempt(undefined); }
    unresolvedBySessionRef.current.clear(); deadMemoryIdsRef.current.clear(); memoryHydrationEpochRef.current.clear();
    routeConversation.current = undefined;
    readVersions.current = { usage: 0, index: 0, detail: 0, cards: 0, cardList: 0 }; cardReads.current.clear();
    dispatch({ type: "RESET_ALL" });
    inlineProjectFlight.current = null; inlineNewProject.current = null;
    if (alive.current) { setInlineProjectId(""); setInlineProjectName(""); setInlineCreate(false); setInlineProjectError(""); setInlineProjectBusy(false); setProjectContinuation(null); }
    if (alive.current) { resetDialogs(); setMovingSession(null); setMoveNotice(""); newMoveProject.current = null; setBusy(false); setReconciling(false); setOverviewDismissed(false); setFocusRequest(0); setLegacyContext(""); setLinkedConversation(undefined); setOriginStatus(null); setOriginTarget(null); dispatch({ type: "PATCH", patch: { authClearedNotice: "私人工作区已清空，请重新确认登录状态。" } }); }
  }, [api, agentApi, localFilesApi, streamClient, rawNotesApi, rawMemoryApi, dispatch, resetNature, resetDialogs]);

  authLostRef.current = error => {
    if (!alive.current) return;
    if (!cleared.current) wipeAllMemory();
    if (!authNotified.current) {
      authNotified.current = true;
      propsRef.current.notifyAuthRejected?.(new WorkbenchError(error.message, error.code, error.status));
    }
  };
  useEffect(() => {
    alive.current = true; cleared.current = false; authNotified.current = false;
    // RESET_ALL also discards the composer reference. Replay its incoming draft
    // when React reinitializes this lifetime (including StrictMode effect replay).
    // Ordinary removal, sending and context changes must not reapply the draft.
    appliedSelection.current = null;
    setPendingSelectionId(undefined);
    dispatch({ type: "RESET_ALL" });
    const store = props.floating ? undefined : props.composerDraftStore;
    const claimed = store?.claim();
    const lease = claimed?.lease, saved = claimed?.snapshot;
    if (saved) {
      pendingTurnOpRef.current = new Map(saved.pendingTurns);
      unresolvedBySessionRef.current = new Map(saved.unresolved);
      pendingNatureRef.current = new Map(saved.pendingNature);
      dispatch({ type: "PATCH", patch: { parkedDrafts: saved.parkedDrafts,
        rejectedSessionProjects: saved.sessionConflicts?.scope === props.scope ? saved.sessionConflicts.pairs : undefined,
        quarantinedSessions: saved.quarantinedSessions ?? new Set(), researchComposerSources: saved.researchSources,
        pendingSessionMoves: saved.pendingSessionMoves ?? {}, retainedSessionDrafts: saved.retainedSessionDrafts ?? {} } });
      const route = parseAgentResearchParams(propsRef.current.researchSearch);
      const projectId = route.projectId || route.legacyStudyId || null;
      dispatch(route.sessionId ? { type: "SELECT_SESSION", projectId, sessionId: route.sessionId }
        : route.newDraft ? { type: "START_NEW_SESSION", projectId }
        : { type: "SELECT_PROJECT", projectId, legacyConversationId: route.legacyConversationId });
      routeConversation.current = route.legacyConversationId;
    }
    if (initialQuestion.current && !current.current.activeSessionId && !hasComposerDraft(current.current.composer) && !props.floating && !props.researchSearch && memberWritable(session.member)) {
      dispatch({ type: "COMPOSER", patch: { text: initialQuestion.current } });
    }
    const unsubscribe = props.onClearMemory?.(wipeAllMemory);
    return () => {
      unsubscribe?.();
      // Save only at the normal route boundary, never during authorization cleanup.
      // A revoked lease cannot recreate a snapshot, even on a delayed unmount.
      if (!cleared.current && store && lease !== undefined) {
        const selected = current.current;
        const parkedDrafts = collectComposerDrafts(selected);
        const unresolved = new Map(unresolvedBySessionRef.current);
        const pending = pendingResearchConfirm.current;
        if (pending?.sessionId) unresolved.set(pending.sessionId, { ...unresolved.get(pending.sessionId), [pending.key]: pending });
        store.save(lease, { parkedDrafts,
          sessionConflicts: selected.rejectedSessionProjects?.size ? { scope: props.scope, pairs: selected.rejectedSessionProjects } : undefined,
          quarantinedSessions: selected.quarantinedSessions, pendingTurns: new Map(pendingTurnOpRef.current), unresolved,
          researchSources: selected.researchComposerSources, pendingNature: new Map(pendingNatureRef.current), pendingSessionMoves: selected.pendingSessionMoves,
          retainedSessionDrafts: selected.retainedSessionDrafts });
      }
      alive.current = false; wipeAllMemory();
    };
  }, [props.onClearMemory, props.composerDraftStore, props.floating, props.scope, wipeAllMemory, dispatch]);

  const requestedMaterials = useRef<string | null>(null);
  const contextChange = useCallback(() => {
    requestedMaterials.current = null;
    privatePreparations.current.clear(); privatePrepareFlight.current.clear(); problemDraftActions.current.clear();
    contextEpoch.current++; materialSeedSession.current = undefined; verification.current?.abort();
    streamQueue.current?.discard();
    const pending = pendingResearchConfirm.current;
    if (pending?.sessionId && pending.sessionId === current.current.activeSessionId) {
      dispatch({ type: "SET_FAILURE", failure: pending });
      pendingResearchConfirm.current = null;
    }
    resetNature(); natureComposer.current = null; setComposerNotice(""); setBlockedSourceAttempt(undefined);
    inlineProjectFlight.current = null; inlineNewProject.current = null;
    setInlineProjectBusy(false); setInlineProjectError(""); setInlineProjectId(""); setInlineProjectName(""); setInlineCreate(false); setProjectContinuation(null);
    resetDialogs(false); setMovingSession(null); setMoveNotice(""); newMoveProject.current = null;
    dispatch({ type: "PATCH", patch: { localDraftComposer: undefined } });
    detailRefreshing.current = false;
    cardReads.current.clear();
    streamGeneration.current++; activeHandle.current?.abort(); activeHandle.current = null; streamClient.clear();
    for (const [controller, contextual] of controllers.current) if (contextual) { controller.abort(); controllers.current.delete(controller); }
    writeLock.current = false; setBusy(false); setReconciling(false); setFocusRequest(0); setOriginStatus(null); setOriginTarget(null); originEpoch.current++;
  }, [streamClient, dispatch, resetNature, resetDialogs]);
  useEffect(() => {
    // Safari restores the mounted editor from BFCache without claiming the store.
    const restore = (event: PageTransitionEvent) => {
      const selected = current.current, id = selected.activeSessionId;
      if (!event.persisted || cleared.current || !selected.composer.selectedSkill || selected.draftId
        || hasComposerDraft(selected.composer) || writeLock.current || isTurnStreaming(selected.activeTurn)
        || Object.keys(selected.pendingFailures).length || selected.localDraftResearchCard
        || (id && (pendingTurnOpRef.current.has(id) || pendingNatureRef.current.has(id) || unresolvedBySessionRef.current.has(id)))) return;
      resetNature();
      dispatch({ type: "COMPOSER", patch: { selectedSkill: null } });
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, [dispatch, resetNature]);
  const showReadError = useCallback((error: unknown, patch: (message: string) => AgentWorkspaceAction) => {
    if (!cleared.current && !isAgentAbortError(error)) dispatch(patch(localizedRequestMessage(error)));
  }, [dispatch]);
  const loadUsage = useCallback(async () => {
    const version = ++readVersions.current.usage;
    try { const usage = await request(signal => agentApi.getUsage(signal), undefined, false); if (version === readVersions.current.usage) dispatch({ type: "PATCH", patch: { usage, usageError: "" } }); }
    catch (error) { if (version === readVersions.current.usage) showReadError(error, message => ({ type: "PATCH", patch: { usageError: message } })); }
  }, [request, agentApi, dispatch, showReadError]);
  const sessionGone = useCallback((id: string) => {
    dispatch({ type: "FORGET_DRAFTS", sessionId: id });
    if (current.current.activeSessionId !== id) return;
    resetNature(); natureComposer.current = null;
    dispatch({ type: "PATCH", patch: { sessionDetail: null, researchCards: [], activeTurn: null } });
  }, [dispatch, resetNature]);

  // A list can miss a valid session even with a consistent page count. Only
  // its detail can release a quarantined draft or establish deletion.
  const finishSessionCheck = useCallback((detail: AgentSessionDetail) => {
    const id = detail.sessionId;
    sessionCheckVersions.current.set(id, (sessionCheckVersions.current.get(id) ?? 0) + 1);
    dispatch({ type: "RECONCILE_SESSION_MOVE", sessionId: id, projectId: detail.studyId });
    // A moved session must enter its actual project before publishing its input.
    if (current.current.activeSessionId === id && current.current.activeProjectId !== detail.studyId) return;
    if (current.current.quarantinedSessions.has(id)) dispatch({ type: "VERIFY_SESSION", sessionId: id });
  }, [dispatch]);
  // Ordinary floating questions have no project navigator. Only request the
  // index if an explicit action needs a project picker or source titles.
  const needsIndex = !props.floating || !!dialogs.filesMode || !!movingSession || state.memoryDrawerOpen
    || (dialogs.sourcesOpen && !!state.activeProjectId)
    || !!state.localDraftResearchCard || state.researchCards.some(card => card.status === "pending_confirmation");
  const loadIndex = useCallback(async (checkProject: string | null = null) => {
    if (cleared.current || !needsIndex) return;
    if (indexFlight.current?.version === readVersions.current.index) return indexFlight.current.promise;
    const version = ++readVersions.current.index, epoch = generation.current;
    const additions = new Map<string, AgentSession>(), controller = new AbortController();
    indexReady.current = false;
    let failed = false;
    // An index can predate a locally created project or session. Only use it
    // to invalidate identities already known when the read began.
    const selected = current.current;
    const checksAtStart = new Map(sessionCheckVersions.current);
    const draftProjects = new Set([hasComposerDraft(selected.composer) ? selected.activeProjectId : null, ...selected.parkedDrafts.map(draft => draft.projectId),
      ...Object.values(selected.retainedSessionDrafts).map(saved => saved.projectId),
      ...Object.values(selected.pendingSessionMoves).flatMap(move => [move.sourceProjectId, move.targetProjectId]),
      ...[...pendingNatureRef.current.values()].map(operation => operation.projectId),
      ...[...pendingTurnOpRef.current.values()].map(operation => operation.projectId),
      ...Object.values(selected.researchComposerSources).map(source => source.projectId),
      ...[...unresolvedBySessionRef.current.values()].flatMap(failures => Object.values(failures).map(failure => failure.projectId))]);
    const rememberedSessions = new Set([
      ...selected.parkedDrafts.filter(draft => draft.page.startsWith("session:")).map(draft => draft.page.slice(8)),
      ...(selected.activeSessionId && hasComposerDraft(selected.composer) ? [selected.activeSessionId] : []),
      ...Object.values(selected.researchComposerSources).map(source => source.sessionId),
      ...pendingTurnOpRef.current.keys(), ...unresolvedBySessionRef.current.keys(), ...pendingNatureRef.current.keys(),
      ...Object.keys(selected.retainedSessionDrafts), ...Object.keys(selected.pendingSessionMoves),
    ]);
    // Compare the actual per-session state across the request. A draft may move
    // from the active composer to parking while the list is in flight, but a
    // newer edit or operation must not be erased by that older response.
    type Candidate = Map<string, { page: string; values: unknown[] }>;
    const draftMemory = (scope: { sessionId: string } | { projectId: string }): Candidate => {
      const state = current.current, records: Candidate = new Map();
      const matches = (sessionId: string, projectId: string | null | undefined) =>
        "sessionId" in scope ? sessionId === scope.sessionId : projectId === scope.projectId;
      for (const { projectId, page, composer } of collectComposerDrafts(state)) {
        if ("sessionId" in scope ? page === `session:${scope.sessionId}` : projectId === scope.projectId)
          records.set(JSON.stringify(["draft", projectId, page]), { page, values: [composer] });
      }
      for (const [id, saved] of Object.entries(state.retainedSessionDrafts))
        if (matches(id, saved.projectId)) records.set(`retained:${id}`, { page: `session:${id}`, values: [saved] });
      for (const [id, move] of Object.entries(state.pendingSessionMoves))
        if (matches(id, move.sourceProjectId) || matches(id, move.targetProjectId))
          records.set(`move:${id}`, { page: `session:${id}`, values: [move] });
      for (const [call, source] of Object.entries(state.researchComposerSources))
        if (matches(source.sessionId, source.projectId)) records.set(`source:${call}`, { page: `session:${source.sessionId}`, values: [source] });
      for (const [id, turn] of pendingTurnOpRef.current)
        if (matches(id, turn.projectId)) records.set(`turn:${id}`, { page: `session:${id}`, values: [turn, turn.failure, ...[...turn.checkedTerminalTurnIds].sort()] });
      for (const [id, operation] of pendingNatureRef.current)
        if (matches(id, operation.projectId)) records.set(`nature:${id}`, { page: `session:${id}`, values: [operation] });
      for (const [id, failures] of unresolvedBySessionRef.current)
        for (const [key, failure] of Object.entries(failures))
          if (matches(id, failure.projectId)) records.set(JSON.stringify(["failure", id, key]), { page: `session:${id}`, values: [failure] });
      const confirming = pendingResearchConfirm.current;
      if (confirming?.sessionId && matches(confirming.sessionId, confirming.projectId))
        records.set("confirm", { page: `session:${confirming.sessionId}`, values: [confirming] });
      return records;
    };
    const projectMemory = (projectId: string) => draftMemory({ projectId });
    const sessionMemory = (sessionId: string) => draftMemory({ sessionId });
    const projectCandidates = new Map([...draftProjects].filter((id): id is string => !!id).map(id => [id, projectMemory(id)]));
    const unchangedEntry = (before: Candidate, key: string, values: unknown[]) => {
      const original = before.get(key)?.values;
      return original?.length === values.length && values.every((value, i) => value === original[i]);
    };
    const same = (before: Candidate, now: Candidate) => before.size === now.size
      && [...now].every(([key, entry]) => unchangedEntry(before, key, entry.values));
    // Session deletion may have already removed a sibling. Keep a draft and its
    // recovery keys together, protecting only pages with new edits or operations.
    const unchangedPages = (before: Candidate, now: Candidate) => {
      const pages = new Set([...now.values()].map(entry => entry.page));
      for (const [key, { page, values }] of now) if (!unchangedEntry(before, key, values)) pages.delete(page);
      return pages;
    };
    const login = propsRef.current.sessionValidation?.loginGeneration;
    const indexCurrent = () => epoch === generation.current && version === readVersions.current.index && !controller.signal.aborted
      && login === propsRef.current.sessionValidation?.loginGeneration && !cleared.current && alive.current;
    const verifyProject = (id: string, before: Candidate) => {
      if (!indexCurrent() || !unchangedPages(before, projectMemory(id)).size) return;
      void request(signal => api.study(id, signal), controller.signal, false).catch(error => {
        if (!indexCurrent() || !(error instanceof WorkbenchError) || ![404, 410].includes(error.status)) return;
        const pages = unchangedPages(before, projectMemory(id));
        if (pages.size) dispatch({ type: "FORGET_DRAFTS", projectId: id, pages });
      });
    };
    if (checkProject && projectCandidates.has(checkProject)) verifyProject(checkProject, projectCandidates.get(checkProject)!);
    const rememberedMemory = new Map([...rememberedSessions].map(id => [id, sessionMemory(id)]));
    const publish = (action: AgentWorkspaceAction) => { if (indexCurrent()) dispatch(action); };
    dispatch({ type: "PATCH", patch: { projectsLoading: true, sessionsLoading: true, projectsError: "", sessionsError: "" } });
    const route = parseAgentResearchParams(propsRef.current.researchSearch);
    const projectId = selected.activeProjectId || route.projectId || route.legacyStudyId;
    const sessionId = selected.activeSessionId || route.sessionId;
    const query = { ...(projectId && { projectId }), ...(sessionId && { sessionId }) };
    const promise = request(signal => agentApi.workspace(query, signal), controller.signal, false)
      .then(page => {
        if (!indexCurrent()) return;
        const { projects, nextCursor } = page;
        const sessions = [...additions.values(), ...page.sessions.filter(item => !additions.has(item.sessionId))];
        if (propsRef.current.composerDraftStore) {
          const known = new Set(projects.map(project => project.id));
          for (const [id, before] of projectCandidates) {
            if (!known.has(id) && id !== checkProject) verifyProject(id, before);
          }
          // An incomplete page is never evidence of deletion. Resolve any
          // missing draft owners individually before exposing their contents.
          const owned = new Set(sessions.map(item => item.sessionId));
          for (const id of rememberedSessions) {
            const before = rememberedMemory.get(id)!;
            const unchanged = () => indexCurrent() && checksAtStart.get(id) === sessionCheckVersions.current.get(id)
              && same(before, sessionMemory(id));
            if (owned.has(id) && !current.current.quarantinedSessions.has(id)) continue;
            if (!unchanged()) continue;
            publish({ type: "QUARANTINE_SESSION", sessionId: id });
            // Initial and manual detail reads already in flight handle the active session.
            if (id === current.current.activeSessionId && (current.current.sessionLoading || detailRefreshing.current)) continue;
            void request(signal => agentApi.getSession(id, signal), controller.signal, false).then(detail => {
              if (unchanged() && detail.sessionId === id) finishSessionCheck(detail);
            }).catch(error => {
              if (!unchanged() || isAgentAbortError(error)) return;
              if (error instanceof AgentApiError && [404, 410].includes(error.status)) sessionGone(id);
              // Transient errors keep both the draft and its original key isolated.
            });
          }
        }
        const detail = current.current.sessionDetail, summary = sessions.find(item => item.sessionId === detail?.sessionId);
        publish({ type: "PATCH", patch: { projects, projectsLoading: false, sessions, sessionsLoading: false, indexCursor: nextCursor,
          ...(detail && summary ? { sessionDetail: { ...detail, title: summary.title } } : {}) } });
      })
      .catch(error => {
        failed = true;
        if (indexCurrent()) showReadError(error, message => ({ type: "PATCH", patch: {
          projectsError: message, projectsLoading: false, sessionsLoading: false,
        } }));
      }).then(() => {
      if (indexFlight.current?.promise === promise) {
        indexReady.current = !failed;
        indexFlight.current = null;
      }
    });
    indexFlight.current = { version, promise, controller, additions };
    return promise;
  }, [api, agentApi, request, dispatch, showReadError, finishSessionCheck, sessionGone, needsIndex]);
  const readCards = useCallback(async (id: string, signal?: AbortSignal) => {
    const version = ++readVersions.current.cardList, mutation = readVersions.current.cards;
    const result = await request(next => agentApi.listSessionResearchCards(id, next), signal);
    return version === readVersions.current.cardList && mutation === readVersions.current.cards
      ? { ...result, cards: result.cards.filter(card => !supersededCards.current.has(card.callId)) } : undefined;
  }, [agentApi, request]);
  useEffect(() => { if (props.available && !indexReady.current) void loadIndex(); }, [props.available, loadIndex]);
  useEffect(() => { if (props.available && !cleared.current) void loadUsage(); }, [props.available, loadUsage]);

  const pagination = useWorkspacePages(state, current, dispatch, agentApi, props.available,
    readVersions.current.index, props.sessionValidation?.loginGeneration, request);

  // Only the session endpoint can establish deletion. Cards, usage, turns
  // and other sibling reads may independently return 404/410.
  const readSession = useCallback(async (id: string, version: number, signal?: AbortSignal, turnsLimit?: number) => {
    const currentRead = () => version === readVersions.current.detail && current.current.activeSessionId === id;
    try {
      prepareConversation();
      const detail = await request(next => agentApi.getSession(id, next, { turnsLimit }), signal);
      if (!currentRead()) throw abortError();
      finishSessionCheck(detail);
      return detail;
    } catch (error) {
      if (!currentRead() || isAgentAbortError(error)) throw abortError();
      if (error instanceof AgentApiError && [404, 410].includes(error.status)) sessionGone(id);
      else if (current.current.quarantinedSessions.has(id)) {
        // An older background read cannot override a newer inconclusive check.
        sessionCheckVersions.current.set(id, (sessionCheckVersions.current.get(id) ?? 0) + 1);
      }
      throw error;
    }
  }, [request, agentApi, finishSessionCheck, sessionGone]);

  // URL changes within a report never reset chat state or remount the composer.
  useEffect(() => {
    if (cleared.current) return;
    const projectId = params.projectId || params.legacyStudyId || null, sessionId = params.sessionId || null;
    const selected = current.current;
    const page = params.newDraft ? "new" : params.legacyConversationId ? `legacy:${params.legacyConversationId}` : "project";
    if (routeConversation.current !== params.legacyConversationId || selected.activeSessionId !== sessionId || (!sessionId && (selected.activeProjectId !== projectId || selected.composerPage !== page))
      || (projectId && selected.activeProjectId !== projectId)) {
      if (sessionId || projectId !== selected.activeProjectId) sourceRevoked.current = false;
      contextChange();
      dispatch(sessionId ? { type: "SELECT_SESSION", sessionId, projectId: projectId || selected.sessions.find(item => item.sessionId === sessionId)?.studyId || null }
        : params.newDraft ? { type: "START_NEW_SESSION", projectId } : { type: "SELECT_PROJECT", projectId, legacyConversationId: params.legacyConversationId });
    }
    routeConversation.current = params.legacyConversationId;
    setLinkedConversation(undefined);
    setLegacyContext(params.legacyConversationId ? `历史对话 ${params.legacyConversationId}` : params.legacyStudyId ? "历史项目研究" : "");
    if (params.legacyConversationId) dispatch({ type: "PATCH", patch: { sessionLoading: true } });
  }, [params.projectId, params.sessionId, params.legacyStudyId, params.legacyConversationId, params.newDraft, contextChange, dispatch]);
  useEffect(() => {
    if (cleared.current) return;
    if (!params.jobId) {
      // Navigation may commit after SELECT_PROJECT. A project opened from the
      // picker has no report URL but still needs the materials drawer on mobile.
      const id = requestedMaterials.current;
      requestedMaterials.current = null;
      if (id && id === params.projectId && id === current.current.activeProjectId
        && !current.current.activeSessionId && props.available) {
        nature.panelProps.onTabChange?.("项目资料");
        requestAnimationFrame(() => {
          if (id === current.current.activeProjectId && current.current.reader.open) {
            readerRef.current?.querySelector<HTMLButtonElement>('.wb-research-tabs [aria-selected="true"]')?.focus();
          }
        });
        return;
      }
      // Closing a pane removes the URL coordinate, but retains the mounted
      // report and its scroll position until the project context changes.
      dispatch({ type: "READER", patch: { open: false, fullscreen: false, mobilePane: "chat" } });
      return;
    }
    const changed = current.current.reader.jobId !== params.jobId;
    dispatch({ type: "READER", patch: { jobId: params.jobId, open: !!params.jobId,
      tab: params.tab, sectionId: params.section, ...(changed ? { job: undefined, error: undefined, loading: !!params.jobId, knownSections: [], mobilePane: params.jobId ? "reader" : "chat" } : {}),
      ...(!params.jobId ? { fullscreen: false, mobilePane: "chat" } : {}) } });
  }, [params.jobId, params.tab, params.section, params.projectId, params.sessionId, params.legacyStudyId, params.legacyConversationId, dispatch]);

  useEffect(() => {
    if (!state.activeSessionId || state.activeSessionId !== current.current.activeSessionId || !props.available || cleared.current) return;
    const id = state.activeSessionId, controller = new AbortController();
    const pending = pendingTurnOpRef.current.get(id);
    if (!current.current.quarantinedSessions.has(id) && pending && pending.projectId === current.current.activeProjectId && !current.current.pendingFailures[pending.failure.key])
      dispatch({ type: "SET_FAILURE", failure: pending.failure });
    // Locally created sessions already have an empty authoritative detail. Do not
    // race an initial GET against the first turn and overwrite its user message.
    if (current.current.sessionDetail?.sessionId === id) return;
    dispatch({ type: "PATCH", patch: { sessionLoading: true, sessionError: "", sessionFailure: undefined, researchCardsLoading: true, researchCardsError: "" } });
    const version = ++readVersions.current.detail;
    void readSession(id, version, controller.signal).then(async detail => {
      if (current.current.activeSessionId !== id || version !== readVersions.current.detail) return;
      if (params.projectId && detail.studyId !== params.projectId) {
        // Only recover the known moved-session case. An unrelated mismatched
        // URL must not reveal or adopt another project's conversation.
        const nature = pendingNatureRef.current.get(id), turn = pendingTurnOpRef.current.get(id);
        const failures = Object.values(unresolvedBySessionRef.current.get(id) ?? {});
        const move = current.current.pendingSessionMoves[id];
        const recorded = move?.sourceProjectId === params.projectId && move.targetProjectId === detail.studyId
          || nature?.projectId === params.projectId || turn?.projectId === params.projectId
          || failures.some(failure => failure.projectId === params.projectId);
        dispatch({ type: "REJECT_SESSION_PROJECT", sessionId: id, projectId: params.projectId });
        if (!recorded) {
          throw new AgentApiError("会话与项目不匹配。", "context_mismatch", 400);
        }
        navigateContext(detail.studyId, id);
      }
      if (current.current.activeProjectId !== detail.studyId) {
        const reader = current.current.reader;
        dispatch({ type: "SELECT_SESSION", sessionId: id, projectId: detail.studyId });
        dispatch({ type: "READER", patch: { ...reader, projectJobs: [], projectJobsStatus: undefined } });
      }
      applySessionDetail(detail);
      dispatch({ type: "PATCH", patch: { sessionLoading: false } });
      try {
        const result = await readCards(id, controller.signal);
        if (result && current.current.activeSessionId === id) dispatch({ type: "PATCH", patch: { researchCards: result.cards.filter(card => card.sessionId === id), researchCardsLoading: false } });
      } catch (error) { showReadError(error, message => ({ type: "PATCH", patch: { researchCardsLoading: false, researchCardsError: message } })); }
    }).catch(error => {
      if (current.current.activeSessionId !== id || version !== readVersions.current.detail) return;
      showReadError(error, message => ({ type: "PATCH", patch: { sessionLoading: false, researchCardsLoading: false, sessionError: message, sessionFailure: contentFailure(error) } }));
    });
    return () => controller.abort();
  }, [state.activeSessionId, props.available, params.projectId, sessionScopeRevision, readSession, readCards, dispatch, showReadError]);
  useEffect(() => {
    if (!params.legacyConversationId || !props.available || cleared.current) return;
    const controller = new AbortController();
    void request(signal => api.conversation(params.legacyConversationId!, signal), controller.signal).then(conversation => {
      if (conversation.projectId !== current.current.activeProjectId) {
        const reader = current.current.reader;
        dispatch({ type: "SELECT_PROJECT", projectId: conversation.projectId, legacyConversationId: params.legacyConversationId });
        dispatch({ type: "READER", patch: { ...reader, projectJobs: [], projectJobsStatus: undefined } });
      }
      setLinkedConversation({ id: conversation.id, storageStudyId: conversation.storageStudyId });
      setLegacyContext(`历史对话：${conversation.name} · ${conversation.projectId ? "项目研究" : "独立研究"}`);
      dispatch({ type: "PATCH", patch: { sessionLoading: false } });
    }).catch(error => showReadError(error, message => ({ type: "PATCH", patch: { sessionLoading: false, sessionError: message } })));
    return () => controller.abort();
  }, [params.legacyConversationId, props.available, api, request, dispatch, showReadError]);
  useEffect(() => {
    const id = state.activeProjectId;
    // A route effect earlier in this commit may already have changed the context.
    if (!id || !props.available || cleared.current || renderedContext !== contextEpoch.current || current.current.activeProjectId !== id || current.current.settingsSaving) return;
    publicSettingsPending.current = false;
    const controller = new AbortController();
    const version = ++settingsVersion.current;
    const scopeCurrent = () => !controller.signal.aborted && !cleared.current
      && renderedContext === contextEpoch.current && current.current.activeProjectId === id
      && version === settingsVersion.current && !current.current.settingsSaving;
    dispatch({ type: "PATCH", patch: { settingsLoading: true, settingsError: "" } });
    void request(signal => agentApi.getProjectSettings(id, signal), controller.signal).then(settings => {
      if (scopeCurrent()) dispatch({ type: "PATCH", patch: {
        projectSettingsById: { ...current.current.projectSettingsById, [id]: settings }, settingsLoading: false,
      } });
    }).catch(error => {
      if (scopeCurrent()) dispatch({ type: "PATCH", patch: { settingsLoading: false,
        settingsError: localizedRequestMessage(error, "知识配置读取中断，请刷新后重试。") } });
    });
    return () => controller.abort();
  }, [state.activeProjectId, renderedContext, props.available, agentApi, request, dispatch, revision, sessionScopeRevision, publicSettingsRevision]);

  const refreshProjectJobs = useCallback(() => {
    const id = state.activeProjectId;
    if (!id || !props.available || !contextCurrent() || current.current.activeProjectId !== id || projectJobsRequest.current) return;
    const controller = new AbortController();
    projectJobsRequest.current = controller;
    const scopeCurrent = () => !controller.signal.aborted && contextCurrent() && current.current.activeProjectId === id;
    dispatch({ type: "READER", patch: { projectJobsStatus: "loading" } });
    void request(async signal => {
      const rows = new Map<string, Job>(); let offset = 0;
      for (;;) { const page = await api.jobs(id, offset, signal), before = rows.size;
        page.items.forEach(job => rows.set(job.id, job)); offset += page.items.length;
        if (signal.aborted) throw abortError();
        if (rows.size >= page.total) return [...rows.values()];
        if (offset >= page.total || before === rows.size) throw new WorkbenchError("项目报告列表不完整，请重新加载。", "invalid_response");
      }
    }, controller.signal).finally(() => {
      if (projectJobsRequest.current === controller) projectJobsRequest.current = null;
    }).then(projectJobs => {
      if (scopeCurrent()) dispatch({ type: "READER", patch: { projectJobs, projectJobsStatus: "ready" } });
    }).catch(error => {
      if (scopeCurrent()) showReadError(error, () => ({ type: "READER", patch: { projectJobsStatus: "error" } }));
    });
  }, [state.activeProjectId, props.available, contextCurrent, api, request, dispatch, showReadError]);

  useEffect(() => {
    returnedDuringRead.current = undefined;
    observedReportIds.current.clear();
    refreshProjectJobs();
    return () => {
      projectJobsRequest.current?.abort();
      projectJobsRequest.current = null;
    };
  }, [refreshProjectJobs, revision, sessionScopeRevision]);

  useEffect(() => {
    // A list read started before a card completed can still return its old snapshot.
    // Compare after the read settles so the completion triggers one catch-up read.
    if (!state.reader.projectJobsStatus || state.reader.projectJobsStatus === "loading") return;
    const includesReport = (id: string) => state.reader.projectJobs.some(job =>
      job.status === "complete" && (job.id === id || job.reportId === id));
    const returnedId = returnedDuringRead.current;
    returnedDuringRead.current = undefined;
    let needsRefresh = !!returnedId && state.reader.projectJobsStatus === "ready" && !includesReport(returnedId);
    for (const card of state.researchCards) {
      if (card.projectId !== state.activeProjectId) continue;
      const id = researchReportAvailability(card).readableId;
      if (!id || observedReportIds.current.has(id)) continue;
      observedReportIds.current.add(id);
      if (!includesReport(id)) needsRefresh = true;
    }
    if (needsRefresh) refreshProjectJobs();
  }, [state.researchCards, state.activeProjectId, state.reader.projectJobsStatus, state.reader.projectJobs, refreshProjectJobs]);
  useEffect(() => {
    const id = state.reader.jobId;
    if (!id || !props.available || cleared.current || props.deletedReports.has(id)) return;
    const controller = new AbortController();
    dispatch({ type: "READER", patch: { loading: true, error: undefined } });
    void request(signal => params.legacyStudyId ? api.job(params.legacyStudyId, id, signal) : api.ownerReport(id, signal), controller.signal)
      .then(job => { if (current.current.reader.jobId === id) dispatch({ type: "READER", patch: { job, loading: false } }); })
      .catch(error => showReadError(error, () => ({ type: "READER", patch: { job: undefined, loading: false, error: contentFailure(error) } })));
    return () => controller.abort();
  }, [state.reader.jobId, renderedContext, props.available, params.legacyStudyId, props.deletedReports, revision, api, request, dispatch, showReadError]);

  const pathForReader = useCallback((patch: ReaderPatch, close = false) =>
    readerPath(current.current, propsRef.current.researchSearch, patch, close), []);
  function navigateContext(projectId: string | null, sessionId?: string, newDraft = false) {
    const query = new URLSearchParams(); if (projectId) query.set("project", projectId); if (sessionId) query.set("session", sessionId);
    if (!sessionId && newDraft) query.set("draft", "new");
    propsRef.current.onNavigate(researchPath(query.toString()));
  }
  function confirmProjectChange(id: string | null) {
    return id === current.current.activeProjectId || !localFiles.pending ||
      window.confirm(`还有 ${localFiles.pending} 份文件未传完。切换项目将停止传输，已收到的文件会保留。继续切换？`);
  }
  function selectProject(projectId: string | null) {
    if (!confirmProjectChange(projectId)) return;
    if (!propsRef.current.available || cleared.current) return;
    const selected = current.current;
    if (sourceRevoked.current && selected.activeProjectId === projectId
      && !selected.activeSessionId && selected.composerPage === "project") return;
    sourceRevoked.current = false;
    contextChange(); dispatch({ type: "SELECT_PROJECT", projectId }); navigateContext(projectId);
  }
  function openProjectMaterials(id: string) {
    selectProject(id);
    if (current.current.activeProjectId !== id) return;
    requestedMaterials.current = id;
    dispatch({ type: "READER", patch: { open: true, mobilePane: "reader" } });
  }
  function createProject(name: string, open: (id: string) => void = selectProject) {
    return perform(async signal => {
      const project = await request(() => api.createStudy(name, "", crypto.randomUUID()), signal);
      dispatch({ type: "PATCH", patch: { projects: [...current.current.projects, project] } });
      invalidateIndex();
      open(project.id);
    }, error => dispatch({ type: "PATCH", patch: { projectsError: errorMessage(error) } }));
  }
  function selectSession(item: AgentSession): boolean {
    const epoch = generation.current, context = contextEpoch.current;
    if (!propsRef.current.available || cleared.current || !confirmProjectChange(item.studyId)) return false;
    if (!propsRef.current.available || cleared.current || epoch !== generation.current || context !== contextEpoch.current) return false;
    sourceRevoked.current = false;
    contextChange(); dispatch({ type: "SELECT_SESSION", projectId: item.studyId, sessionId: item.sessionId }); navigateContext(item.studyId, item.sessionId);
    return epoch === generation.current && contextEpoch.current === context + 1
      && current.current.activeProjectId === item.studyId && current.current.activeSessionId === item.sessionId;
  }
  const openReport = useCallback((id: string, sectionId?: string) => {
    if (!validId(id) || (sectionId && !validSectionParam(sectionId)) || cleared.current) return;
    showNatureReport();
    const selected = current.current;
    const jobId = selected.reader.projectJobs.find(job => job.id === id || job.reportId === id)?.id || id;
    const changed = selected.reader.jobId !== jobId, tab = changed ? "original" : selected.reader.tab;
    dispatch({ type: "READER", patch: { jobId, open: true, mobilePane: "reader", tab, sectionId: sectionId || undefined,
      ...(changed ? { job: undefined, error: undefined, loading: true, knownSections: [] } : {}) } });
    propsRef.current.onNavigate(pathForReader({ jobId, tab, sectionId: sectionId ?? "" }));
  }, [dispatch, pathForReader, showNatureReport]);
  function hideReader() {
    setDefaultReaderOpen(false);
    dispatch({ type: "READER", patch: { open: false, fullscreen: false, mobilePane: "chat" } });
  }
  function closeReader() {
    hideReader();
    if (params.jobId) propsRef.current.onNavigate(pathForReader({}, true));
    textareaRef.current?.focus();
  }
  function focusComposer() {
    if (viewportWidth < 1280) { setDefaultReaderOpen(false); dispatch({ type: "READER", patch: { open: false } }); }
    dispatch({ type: "READER", patch: { fullscreen: false, mobilePane: "chat" } });
    setFocusRequest(value => value + 1);
  }
  useEffect(() => { if (!params.overview || !params.jobId) setOverviewDismissed(false); }, [params.overview, params.jobId]);
  useEffect(() => {
    if (!focusRequest || (params.overview && !overviewDismissed) || state.sessionLoading || busy || reconciling) return;
    const frame = requestAnimationFrame(() => {
      if (!cleared.current && alive.current) textareaRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest, params.overview, overviewDismissed, state.sessionLoading, busy, reconciling]);
  async function perform(work: (signal: AbortSignal) => Promise<void>, onError?: (error: unknown) => void) {
    if (!canWrite() || writeLock.current) return;
    const epoch = generation.current, context = contextEpoch.current;
    let operationSignal: AbortSignal | undefined;
    writeLock.current = true; setBusy(true);
    dispatch({ type: "CLEAR_TRANSIENT_FAILURES" });
    try { await request(signal => { operationSignal = signal; return work(signal); }); }
    catch (error) {
      if (!operationSignal?.aborted && !cleared.current && epoch === generation.current && context === contextEpoch.current) {
        if (isAgentAbortError(error)) error = new AgentApiError("请求在传输过程中意外中断，状态未知，请刷新会话状态确认。", "network_aborted", 0, { write: true, failureCategory: "status_unknown" });
        if (error instanceof AgentApiError && !error.authLost && error.status === 403 && error.code === "public_source_disabled") refreshPublicSettings();
        if (onError) onError(error); else dispatch({ type: "SET_FAILURE", failure: { ...agentFailure(error), key: `general:${crypto.randomUUID()}`, canResendDraft: false } });
      }
    } finally { if (epoch === generation.current && context === contextEpoch.current) { writeLock.current = false; if (alive.current) setBusy(false); } }
  }
  async function ensureSession(signal: AbortSignal, onCreated?: (id: string) => void) {
    const selected = current.current;
    if (selected.activeSessionId) {
      if (!sessionConfirmed(selected)) throw new AgentApiError("请先重新读取并确认当前项目的对话。", "context_mismatch", 400, { dispatched: false });
      return selected.activeSessionId;
    }
    const projectId = selected.activeProjectId;
    // File and skill grants need a session before the first question. Recover
    // this draft after a lost response without claiming a different tab's files.
    const draftId = selected.draftId ?? crypto.randomUUID();
    if (!selected.draftId) dispatch({ type: "PATCH", patch: { draftId } });
    try {
      const item = await request(next => agentApi.createSession({ studyId: projectId, draftId }, next), signal);
      if (current.current.draftId !== draftId) throw abortError();
      return adoptCreatedSession(item, projectId, signal, onCreated);
    } catch (error) {
      if (!signal.aborted && current.current.draftId === draftId && error instanceof AgentApiError
        && (error.status === 404 || error.code === "state_conflict"))
        dispatch({ type: "PATCH", patch: { draftId: undefined } });
      throw error;
    }
  }
  function adoptCreatedSession(item: AgentSession, projectId: string | null, signal: AbortSignal, onCreated?: (id: string) => void) {
    if (signal.aborted || !canWrite() || current.current.activeProjectId !== projectId || current.current.activeSessionId
      || item.studyId !== projectId) throw abortError();
    // Only the request that created this session may adopt it before publication.
    onCreated?.(item.sessionId);
    materialSeedSession.current = item.sessionId;
    dispatch({ type: "PATCH", patch: { activeSessionId: item.sessionId, draftId: undefined, sessionLoading: false, sessionError: "", sessionFailure: undefined, researchCardsLoading: false, sessions: [...current.current.sessions.filter(old => old.sessionId !== item.sessionId), item], sessionDetail: { ...item, messages: [], turns: [], turnsNextCursor: null } } });
    indexFlight.current?.additions.set(item.sessionId, item);
    const query = new URLSearchParams(); if (item.studyId) query.set("project", item.studyId); query.set("session", item.sessionId);
    const reader = current.current.reader;
    if (reader.open && reader.jobId) { query.set("job", reader.jobId); query.set("tab", reader.tab); if (reader.sectionId) query.set("section", reader.sectionId); }
    propsRef.current.onNavigate(researchPath(query.toString()));
    return item.sessionId;
  }
  function startNewSession(projectId: string | null) {
    if (!confirmProjectChange(projectId)) return;
    if (!propsRef.current.available || cleared.current || !memberWritable(session.member) || writeLock.current) return;
    sourceRevoked.current = false;
    const selected = current.current;
    // A saved conversation can have files or skill results without any chat messages.
    if (selected.activeProjectId === projectId && !selected.activeSessionId && selected.composerPage === "new") {
      if (!hasComposerDraft(selected.composer) && !selected.draftId && !Object.keys(selected.pendingFailures).length
        && !selected.localDraftResearchCard && !nature.uncertain && !nature.preparing) {
        resetNature(); dispatch({ type: "COMPOSER", patch: { selectedSkill: null } });
      }
      dispatch({ type: "PATCH", patch: { drawerOpen: false } });
      focusComposer();
      return hasComposerDraft(selected.composer) ? "已保留草稿" : "已是新对话";
    }
    advanceDraft(); contextChange(); dispatch({ type: "START_NEW_SESSION", projectId }); navigateContext(projectId, undefined, true);
    focusComposer();
    return hasComposerDraft(current.current.composer) ? "已恢复草稿" : "新对话已就绪";
  }
  async function updateSettings(patch: Partial<ProjectKnowledgeSettings>) {
    const id = current.current.activeProjectId;
    if (!id || !canWrite() || writeLock.current) return;
    // A read started before or during an explicit setting write cannot replace
    // that write's receipt, even when its transport ignores cancellation.
    settingsVersion.current++;
    dispatch({ type: "PATCH", patch: { settingsSaving: true, settingsError: "" } });
    await perform(async signal => {
      const settings = await request(next => agentApi.updateProjectSettings(id, patch, next), signal);
      settingsVersion.current++;
      dispatch({ type: "PATCH", patch: { projectSettingsById: { ...current.current.projectSettingsById, [id]: settings }, settingsSaving: false, settingsLoading: false } });
      if (publicSettingsPending.current) requestPublicSettings();
    }, error => {
      settingsVersion.current++;
      dispatch({ type: "PATCH", patch: { settingsSaving: false, settingsLoading: false, settingsError: errorMessage(error) } });
      if (publicSettingsPending.current) requestPublicSettings();
    });
  }
  async function refreshResearch(callId: string) {
    if (writeLock.current || supersededCards.current.has(callId)) return;
    if (Object.values(current.current.pendingFailures).some(failure => failure.callId === callId)) { await refreshStatus(); return; }
    const version = (cardReads.current.get(callId) || 0) + 1, mutation = readVersions.current.cards;
    cardReads.current.set(callId, version);
    try {
      const card = await request(signal => agentApi.getToolCall(callId, signal));
      if (version === cardReads.current.get(callId) && mutation === readVersions.current.cards && !supersededCards.current.has(callId)) {
        readVersions.current.cardList++; dispatch({ type: "UPSERT_RESEARCH_CARD", card });
      }
    }
    catch (error) { showReadError(error, message => ({ type: "PATCH", patch: { researchCardsError: message } })); }
  }
  function resolveFailure(failure: AgentFailureRecord) {
    if (current.current.pendingFailures[failure.key] !== failure) return;
    if (failure.operationKind === "turn" && failure.sessionId) pendingTurnOpRef.current.delete(failure.sessionId);
    dispatch({ type: "CLEAR_FAILURE", key: failure.key });
  }
  const answerReadError = "执行已结束，读取回答失败，请手动刷新对话。";
  function missingCompletedAnswer(detail: AgentSessionDetail) {
    const live = current.current.activeTurn;
    return live?.terminalStatus === "completed"
      && savedAnswerState({ ...detail, turns: current.current.sessionDetail?.turns }, live) === "missing";
  }
  function applySessionDetail(detail: AgentSessionDetail, resume = true) {
    const selected = current.current;
    if (cleared.current || !propsRef.current.available || !propsRef.current.session.authenticated
      || detail.sessionId !== selected.activeSessionId || detail.studyId !== selected.activeProjectId) return;
    if (selected.pendingSessionMoves[detail.sessionId]?.phase === "confirmed")
      dispatch({ type: "CLEAR_SESSION_MOVE", sessionId: detail.sessionId });
    if (selected.quarantinedSessions.has(detail.sessionId)) finishSessionCheck(detail);
    dispatch({ type: "SESSION_DETAIL", detail });
    const active = current.current.sessionDetail?.turns?.find(turn => turn.state === "running");
    if (!active) {
      if (current.current.activeTurn?.terminalStatus) { streamQueue.current?.discard(); streamGeneration.current++; activeHandle.current?.abort(); activeHandle.current = null; }
      return;
    }
    if (!resume || !canWrite() || detail.archivedAt) return;
    if (current.current.activeTurn?.turnId === active.turnId && activeHandle.current) return;
    const samePage = current.current.activeTurn?.turnId === active.turnId && !current.current.activeTurn.resumeUnavailable;
    if (!samePage) dispatch({ type: "TURN_START", turn: active });
    // Server lastEventId is a high-water mark, never a browser acknowledgement.
    connectTurn(active, samePage ? current.current.activeTurn?.lastEventId : null);
  }
  async function loadEarlierTurns() {
    const selected = current.current, detail = selected.sessionDetail, cursor = detail?.turnsNextCursor;
    if (!propsRef.current.available || cleared.current || selected.sessionLoading || selected.turnsPageLoading
      || detailRefreshing.current || writeLock.current || !detail || !cursor) return;
    const version = readVersions.current.detail, context = contextEpoch.current;
    dispatch({ type: "PATCH", patch: { turnsPageLoading: true, turnsPageError: "" } });
    try {
      const page = await request(signal => agentApi.getSession(detail.sessionId, signal, { turnsLimit: 50, turnsCursor: cursor }));
      if (version !== readVersions.current.detail || context !== contextEpoch.current) return;
      if (page.turnsNextCursor === cursor) throw new AgentApiError("无法继续加载请求状态，请刷新后重试。", "invalid_response", 200);
      dispatch({ type: "SESSION_TURNS_PAGE", detail: page, cursor });
    } catch (error) {
      if (version === readVersions.current.detail && context === contextEpoch.current) showReadError(error, message => ({ type: "PATCH", patch: { turnsPageError: message } }));
    } finally {
      if (version === readVersions.current.detail && context === contextEpoch.current) dispatch({ type: "PATCH", patch: { turnsPageLoading: false } });
    }
  }
  async function readExpandedSession(sessionId: string, abort?: AbortSignal) {
    const previousTurns = current.current.sessionDetail?.turns || [];
    const remainingTurnIds = new Set(previousTurns.map(turn => turn.turnId));
    const maxPages = Math.min(Math.max(Math.ceil(previousTurns.length / 50) + 2, 4), 20);
    const active = (turn: AgentTurn) => ["prepared", "running"].includes(turn.state);
    const compareTurns = (left: AgentTurn, right: AgentTurn) => {
      return compareHistoryTime(left.createdAt, right.createdAt)
        || (left.turnId < right.turnId ? -1 : left.turnId > right.turnId ? 1 : 0);
    };
    return request(async signal => {
      // Keep already visible history covered on a routine refresh. The first
      // visit gets only recent turns, later pages have a wider window.
      const limit = previousTurns.length && current.current.sessionDetail?.turnsNextCursor
        ? Math.min(100, previousTurns.length) : undefined;
      const detail = await readSession(sessionId, readVersions.current.detail, signal, limit);
      let messages = detail.messages;
      const turns = new Map((detail.turns || []).map(turn => [turn.turnId, turn]));
      for (const turnId of turns.keys()) remainingTurnIds.delete(turnId);
      // Ignore a covered active turn's pinned position; an unseen former active turn may now be terminal.
      const boundaryTurns = previousTurns.filter(turn => !active(turn) || remainingTurnIds.has(turn.turnId));
      const oldest = boundaryTurns.length && boundaryTurns.every(turn => Number.isFinite(Date.parse(turn.createdAt)))
        ? boundaryTurns.reduce((left, right) => compareTurns(left, right) < 0 ? left : right) : null;
      const passedBoundary = (page: AgentSessionDetail) => oldest && (page.turns || []).some(turn => !active(turn)
        && Number.isFinite(Date.parse(turn.createdAt)) && compareTurns(turn, oldest) < 0);
      const cursors = new Set<string>();
      let cursor = detail.turnsNextCursor, pages = 1, pastBoundary = passedBoundary(detail);
      // Cover previously visible turns using only authoritative pages, even when new turns arrive.
      while (cursor && remainingTurnIds.size && !pastBoundary && pages < maxPages) {
        if (signal.aborted) throw abortError();
        if (cursors.has(cursor)) throw new AgentApiError("无法刷新请求状态，请稍后重试。", "invalid_response", 200);
        cursors.add(cursor);
        const page = await agentApi.getSession(sessionId, signal, { turnsLimit: 50, turnsCursor: cursor });
        if (page.sessionId !== detail.sessionId || page.studyId !== detail.studyId) throw new AgentApiError("会话与项目不匹配。", "context_mismatch", 400);
        for (const turn of page.turns || []) { turns.set(turn.turnId, turn); remainingTurnIds.delete(turn.turnId); }
        messages = mergeMessagePage(messages, page);
        cursor = page.turnsNextCursor;
        pages++; pastBoundary = passedBoundary(page);
      }
      return { ...detail, messages, turns: [...turns.values()], turnsNextCursor: cursor ?? null };
    }, abort);
  }
  async function refreshSessionMessages(sessionId: string, signal?: AbortSignal) {
    if (!propsRef.current.available || cleared.current || current.current.activeSessionId !== sessionId) return;
    // A background message-only refresh cannot establish ownership or load cards.
    if (!sessionConfirmed(current.current)) return;
    agentApi.beginRefresh();
    const version = ++readVersions.current.detail;
    detailRefreshing.current = true;
    dispatch({ type: "PATCH", patch: { turnsPageLoading: false, turnsPageError: "" } });
    try {
      const detail = await readExpandedSession(sessionId, signal);
      if (version !== readVersions.current.detail || current.current.activeSessionId !== sessionId) return;
      applySessionDetail(detail, false);
    } catch (error) {
      if (version === readVersions.current.detail && current.current.activeSessionId === sessionId)
        showReadError(error, message => ({ type: "PATCH", patch: { sessionError: message } }));
    } finally { if (version === readVersions.current.detail) detailRefreshing.current = false; }
  }
  async function refreshStatus(failureKey?: string, turnId?: string, resume = true) {
    if (!propsRef.current.available || cleared.current || writeLock.current) return;
    agentApi.beginRefresh();
    verification.current?.abort();
    const selected = current.current, version = ++readVersions.current.detail, epoch = generation.current, context = contextEpoch.current;
    const ownsDetail = () => epoch === generation.current && context === contextEpoch.current
      && version === readVersions.current.detail && selected.activeSessionId === current.current.activeSessionId;
    const restoring = !!selected.activeSessionId && !sessionConfirmed(selected);
    if (restoring) dispatch({ type: "PATCH", patch: { sessionLoading: true, sessionError: "", sessionFailure: undefined } });
    const failures = Object.values(selected.pendingFailures).filter(failure => !failureKey || failure.key === failureKey);
    detailRefreshing.current = true;
    dispatch({ type: "PATCH", patch: { turnsPageLoading: false, turnsPageError: "" } });
    writeLock.current = true; setReconciling(true);
    for (const failure of failures) dispatch({ type: "SET_FAILURE", failure: { ...failure, inspected: false } });
    setRevision(value => value + 1); void loadIndex();
    try {
      const usageVersion = ++readVersions.current.usage;
      try {
        const usage = await request(signal => agentApi.getUsage(signal));
        if (usageVersion === readVersions.current.usage) dispatch({ type: "PATCH", patch: { usage, usageError: "" } });
      } catch (error) {
        if (isAgentAbortError(error) || cleared.current || context !== contextEpoch.current) throw error;
        if (usageVersion === readVersions.current.usage) showReadError(error, message => ({ type: "PATCH", patch: { usageError: message } }));
      }
      const inspectTurnId = turnId || selected.activeTurn?.turnId;
      // Conflict recovery already requested this receipt. The manual action
      // still reads a fresh session snapshot before reconnecting the same turn.
      const checkedConflict = selected.activeTurn?.failure?.code === "stream_conflict"
        && selected.activeTurn.turnId === inspectTurnId;
      if (inspectTurnId && !checkedConflict) {
        try {
          const receipt = await request(signal => agentApi.getTurn(inspectTurnId, signal));
          if (receipt.turnId === inspectTurnId && receipt.sessionId === selected.activeSessionId) {
            dispatch({ type: "TURN_STATUS", turn: receipt });
            if (current.current.cancellation?.turnId === receipt.turnId) {
              const observed = current.current.sessionDetail?.turns?.find(turn => turn.turnId === receipt.turnId);
              const message = observed?.state === "running" ? "任务仍在运行，取消尚未确认。" : "任务仍在等待执行，取消尚未确认。";
              dispatch({ type: "PATCH", patch: { cancellation: { turnId: receipt.turnId, message } } });
            }
            if (current.current.activeTurn?.turnId === receipt.turnId && current.current.activeTurn.terminalStatus) {
              streamQueue.current?.discard();
              streamGeneration.current++; activeHandle.current?.abort(); activeHandle.current = null;
            }
          }
        } catch (error) {
          if (cleared.current || context !== contextEpoch.current) throw error;
          showReadError(error, message => ({ type: "PATCH", patch: { sessionError: message } }));
        }
      }
      if (selected.activeSessionId) {
        if (version !== readVersions.current.detail || context !== contextEpoch.current) return;
        const previousPause = current.current.pendingFailures[`turn:${selected.activeSessionId}`];
        const detail = await readExpandedSession(selected.activeSessionId);
        if (version !== readVersions.current.detail || current.current.activeTurn?.turnId !== selected.activeTurn?.turnId) return;
        const projectId = parseAgentResearchParams(propsRef.current.researchSearch).projectId;
        if (detail.sessionId === selected.activeSessionId && projectId && detail.studyId !== projectId)
          dispatch({ type: "REJECT_SESSION_PROJECT", sessionId: detail.sessionId, projectId });
        if (detail.sessionId !== selected.activeSessionId || (projectId && detail.studyId !== projectId) || (selected.sessionDetail && detail.studyId !== selected.activeProjectId))
          throw new AgentApiError("会话与项目不匹配。", "context_mismatch", 400);
        if (current.current.activeProjectId !== detail.studyId) {
          contextChange(); dispatch({ type: "SELECT_SESSION", sessionId: detail.sessionId, projectId: detail.studyId });
          setSessionScopeRevision(value => value + 1);
          return;
        }
        applySessionDetail(detail, resume);
        const paused = current.current.pendingFailures[`turn:${detail.sessionId}`];
        if (paused?.code === "usage_pending" && paused === previousPause && (detail.usageBlocked === false
          || (detail.usageBlocked === undefined && !detail.turnsNextCursor && detail.turns?.length
            && detail.turns.every(turn => turn.settlementState === "settled"))))
          resolveFailure(paused);
        dispatch({ type: "PATCH", patch: { sessionLoading: false, sessionFailure: undefined,
          sessionError: missingCompletedAnswer(detail) ? answerReadError : "" } });
        const result = await readCards(selected.activeSessionId!);
        if (version !== readVersions.current.detail || !result) return;
        dispatch({ type: "PATCH", patch: { researchCards: result.cards.filter(card => card.sessionId === selected.activeSessionId), researchCardsError: "" } });
        for (const snapshot of failures) {
          const failure = current.current.pendingFailures[snapshot.key];
          if (!failure || failure.sessionId !== detail.sessionId || (failure.category !== "status_unknown" && failure.operationKind !== "research_supersede")) continue;
          if (failure.operationKind === "turn") {
            const operation = pendingTurnOpRef.current.get(detail.sessionId);
            if (!operation) continue;
            const candidates = [...new Set(detail.messages.map(message => message.turnId)
              .filter(id => id && !operation.baselineTurnIds.has(id) && !operation.checkedTerminalTurnIds.has(id)))].reverse();
            // Bound recovery reads; observed turns cannot identify the uncertain request.
            for (const id of candidates.slice(0, 5)) {
              try {
                const turn = await request(signal => agentApi.getTurn(id, signal));
                if (turn.sessionId !== detail.sessionId || turn.turnId !== id) continue;
                if (turn.state === "prepared") dispatch({ type: "TURN_STATUS", turn });
                else if (resume && turn.state === "running") {
                  if (!activeHandle.current) { dispatch({ type: "TURN_START", turn }); connectTurn(turn); }
                } else if (["completed", "cancelled", "failed"].includes(turn.state)) operation.checkedTerminalTurnIds.add(id);
              } catch (error) { if (cleared.current || context !== contextEpoch.current) throw error; }
            }
            // Even identical content cannot release the original idempotency key.
            dispatch({ type: "SET_FAILURE", failure: { ...failure, inspected: false,
              message: (operation.failure.message || failure.message) + (candidates.length > 5 ? " 本次仅核对最近 5 个执行，请继续刷新状态核对其余执行。" : "") } });
          } else if (failure.callId) {
            try {
              const card = result.cards.find(item => item.callId === failure.callId)
                ?? await request(signal => agentApi.getToolCall(failure.callId!, signal));
              if (card.callId !== failure.callId || card.sessionId !== detail.sessionId) continue;
              if (failure.operationKind === "research_confirm" && card.status === "confirmed")
                dispatch({ type: "CLEAR_SUBMITTED_COMPOSER", callId: card.callId, sessionId: card.sessionId });
              dispatch({ type: "UPSERT_RESEARCH_CARD", card });
              if (failure.operationKind === "research_supersede") {
                reconcileSupersededDraft(card);
              } else if (card.jobId || ["confirmed", "rejected", "expired", "deleted"].includes(card.status)
                || (card.status === "pending_confirmation" && (!card.confirmStartedAt || Boolean(card.lastErrorCode)))) resolveFailure(failure);
            } catch (error) {
              if (cleared.current || context !== contextEpoch.current) throw error;
              const unavailable = error instanceof AgentApiError && [404, 410].includes(error.status);
              dispatch({ type: "SET_FAILURE", failure: { ...failure, inspected: unavailable, authoritativeUnavailable: unavailable,
                ...(unavailable ? { message: "服务端返回该研究草案已不存在或已失效（404/410）。这不代表未扣费，系统不会自动重试；请在核对研究记录后手动关闭此提示。" } : {}) } });
            }
          }
        }
      }
    } catch (error) {
      if (ownsDetail() && (!isAgentAbortError(error) || restoring))
        dispatch({ type: "PATCH", patch: { sessionError: localizedRequestMessage(error), sessionFailure: undefined } });
    } finally {
      if (epoch === generation.current && context === contextEpoch.current) {
        if (ownsDetail()) {
          detailRefreshing.current = false;
          // A superseded initial GET can no longer settle either loading flag.
          if (restoring) dispatch({ type: "PATCH", patch: { sessionLoading: false, researchCardsLoading: false } });
        }
        writeLock.current = false; if (alive.current) setReconciling(false);
      }
    }
  }
  // A login recheck may hide server data temporarily. Keep the local failure
  // visible, then read only the original receipt. Never reopen the event stream.
  const resumeVerification = useRef<(() => void) | null>(null);
  useEffect(() => { if (props.available) resumeVerification.current?.(); }, [props.available]);
  function verifyDisconnected(turnId: string, sessionId: string, needsReceipt = true) {
    verification.current?.abort();
    const controller = new AbortController(), { signal } = controller;
    verification.current = controller;
    const matches = () => !signal.aborted && alive.current && !cleared.current && !sourceRevoked.current
      && propsRef.current.session.authenticated && current.current.activeSessionId === sessionId
      && current.current.activeTurn?.turnId === turnId;
    const available = async () => {
      if (propsRef.current.available || signal.aborted) return;
      await new Promise<void>(resolve => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          if (resumeVerification.current === wake) resumeVerification.current = null;
          resolve();
        };
        resumeVerification.current = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
    };
    async function reload() {
      agentApi.beginRefresh();
      const version = ++readVersions.current.detail;
      detailRefreshing.current = true;
      try {
        for (const delay of [0, 500, 1500]) {
          if (delay) await sleepWithAbort(delay, signal);
          await available();
          if (!matches() || version !== readVersions.current.detail) return;
          try {
            const detail = await cancellationRequest(signal, 15000, next => readExpandedSession(sessionId, next));
            await available();
            if (!matches() || version !== readVersions.current.detail) return;
            if (detail.sessionId !== sessionId || detail.studyId !== current.current.activeProjectId) return;
            applySessionDetail(detail, false);
            if (missingCompletedAnswer(detail)) continue;
            dispatch({ type: "PATCH", patch: { sessionError: "", turnsPageLoading: false } });
            return;
          } catch {
            if (!matches()) return;
          }
        }
        if (matches() && version === readVersions.current.detail)
          dispatch({ type: "PATCH", patch: { sessionError: answerReadError, turnsPageLoading: false } });
      } finally {
        if (version === readVersions.current.detail) detailRefreshing.current = false;
      }
    }
    async function poll() {
      if (!needsReceipt) return reload();
      for (const delay of [0, 1000, 2000, 4000, 8000, 8000, 8000, 8000]) {
        if (delay) await sleepWithAbort(delay, signal);
        await available();
        if (!matches()) return;
        try {
          const receipt = await cancellationRequest(signal, 10000, parent =>
            request(next => agentApi.getTurn(turnId, next), parent));
          await available();
          if (!matches() || receipt.turnId !== turnId || receipt.sessionId !== sessionId) return;
          if (receipt.errorCode === "source_revoked") { wipeAllMemory(); return; }
          dispatch({ type: "TURN_STATUS", turn: receipt });
          if (["completed", "failed", "cancelled"].includes(receipt.state)) {
            // A failed detail read must not hide an authoritative terminal receipt.
            return reload();
          }
        } catch {
          if (!matches()) return;
        }
      }
      const failure = current.current.activeTurn?.failure;
      if (matches() && failure && failure.code !== "usage_pending") dispatch({ type: "TURN_FAILURE", turnId, failure: {
        ...failure, message: "暂时无法确认执行结果，请手动刷新状态。系统不会自动重发。",
      } });
    }
    void poll().catch(() => { /* cancelled by navigation or manual reconciliation */ });
  }
  function connectTurn(turn: AgentTurn, lastEventId: string | null = null, allowStart = false) {
    // Opening events for a prepared turn executes it. Passive recovery must not.
    if (turn.state === "prepared" && !allowStart) return;
    if (!canWrite() || !propsRef.current.session.authenticated || current.current.activeSessionId !== turn.sessionId
      || !["prepared", "running"].includes(turn.state)) return;
    verification.current?.abort();
    streamQueue.current?.discard();
    activeHandle.current?.abort(); activeHandle.current = null;
    const epoch = generation.current, context = contextEpoch.current, stream = ++streamGeneration.current;
    const projectId = current.current.activeProjectId, login = propsRef.current.sessionValidation;
    const owner = propsRef.current.session.member.user_id, authzVersion = propsRef.current.session.member.authz_version;
    const apiAuthEpoch = api.currentAuthEpoch();
    dispatch({ type: "STREAM_STATE", turnId: turn.turnId, streamState: "connecting" });
    const sameTurn = () => !cleared.current && alive.current && generation.current === epoch && contextEpoch.current === context
      && streamGeneration.current === stream && current.current.activeSessionId === turn.sessionId && current.current.activeTurn?.turnId === turn.turnId;
    const sameAuthorization = () => sameTurn() && !sourceRevoked.current && current.current.activeProjectId === projectId
      && propsRef.current.session.authenticated && propsRef.current.session.member.user_id === owner
      && propsRef.current.session.member.authz_version === authzVersion && api.currentAuthEpoch() === apiAuthEpoch
      && propsRef.current.sessionValidation?.loginGeneration === login?.loginGeneration
      && Date.parse(propsRef.current.session.expires_at) > Date.now();
    const valid = () => sameAuthorization() && propsRef.current.available && !propsRef.current.routineRevalidating;
    const routine = () => sameAuthorization() && !!propsRef.current.routineRevalidating && !!login;
    let pending = false, settled = false;
    const queue: AgentSSEEvent[] = [];
    let awaitingCheck: number | null = null, draining = false, transportDone: string | null = null;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const discard = () => {
      clearTimeout(expiry);
      queue.length = 0; awaitingCheck = null; transportDone = null;
      if (streamQueue.current?.reconcile === reconcile) streamQueue.current = null;
    };
    const trace = (reason: string, received?: number) => {
      try { console.debug("agent_stream", { received, applied: current.current.activeTurn?.lastAppliedSeq, reason }); }
      catch { /* diagnostics cannot change delivery */ }
    };
    const finish = (reason: string, error?: AgentApiError) => {
      if (epoch === generation.current && alive.current && !cleared.current && error && authLoss(error)
        && (error.code !== "source_revoked" || sameTurn())) { authLostRef.current(error); return; }
      if (settled || !sameTurn()) return;
      // The transport can finish before a buffered terminal frame is approved.
      if (!error && !pending && (routine() || awaitingCheck !== null || queue.length || draining)) { transportDone = reason; return; }
      settled = true;
      trace(reason);
      const live = current.current.activeTurn!;
      const verify = pending || live.bodyIncomplete || live.replayIncomplete || !live.terminalStatus;
      discard();
      streamGeneration.current++;
      activeHandle.current = null;
      if (!live.terminalStatus) {
        const failure = error ?? new AgentApiError("正在核对执行结果。", "stream_disconnected", 0);
        dispatch({ type: "TURN_FAILURE", turnId: turn.turnId, failure: { ...agentFailure(failure, { write: false }),
          ...projectAgentDiagnostics({ code: failure.code, traceId: failure.traceId, turnId: turn.turnId }),
          category: failure.code === "usage_pending" ? "execution_failed" : "status_unknown",
          awaitingVerification: true, retryable: false, canResendDraft: false,
          ...(failure.code === "stream_disconnected" ? { message: "连接已中断，正在核对执行结果。请勿重复发送。" } : {}) } });
      }
      verifyDisconnected(turn.turnId, turn.sessionId, verify);
    };
    const onError = (error: AgentApiError) => {
      if (sameTurn() && error.code === "public_source_disabled") {
        if (!authLoss(error)) refreshPublicSettings();
        skip("public_source_disabled");
      }
      else if (sameTurn() && !authLoss(error) && (awaitingCheck !== null || queue.length)) skip("stream_failed");
      finish("error", error);
    };
    const skip = (reason: string, seq = current.current.activeTurn?.lastSeq ?? 0) => {
      for (const event of queue) seq = Math.max(seq, event.seq);
      discard(); pending = true;
      dispatch({ type: "SSE_SKIPPED", turnId: turn.turnId, seq, invalidate: true });
      trace(reason, seq);
    };
    const apply = (event: AgentSSEEvent) => {
      const before = current.current.activeTurn;
      dispatch({ type: "SSE_EVENT", event });
      trace(current.current.activeTurn?.lastAppliedSeq === event.seq ? "applied" : "ignored", event.seq);
      if (!before || before.terminalStatus || event.seq <= before.lastSeq || current.current.activeTurn?.lastSeq !== event.seq) return;
      if (current.current.activeTurn.bodyIncomplete && event.event !== "turn.completed") return;
      if (event.event === "memory.updated" && event.payload.operation === "retracted") {
        deadMemoryIdsRef.current.add(event.payload.memoryId);
        memoryHydrationEpochRef.current.set(event.payload.memoryId, (memoryHydrationEpochRef.current.get(event.payload.memoryId) || 0) + 1);
      }
      if (event.event === "memory.proposed" || event.event === "memory.updated") {
        const memoryId = event.event === "memory.proposed" ? event.payload.proposalId : event.payload.memoryId;
        if (deadMemoryIdsRef.current.has(memoryId)) { dispatch({ type: "SCRUB_MEMORY", memoryId, permanent: true }); return; }
      }
      if (event.event === "tool.called" && event.payload.tool === "research_query" && event.payload.status === "pending_confirmation") void refreshResearch(event.payload.callId);
      if (event.event === "memory.updated" && current.current.memoryDrawerOpen) setMemoryRefresh(value => value + 1);
      if (event.event === "turn.completed") { finish("completed"); void loadUsage(); void loadIndex(); }
    };
    const reconcile = () => {
      if (!sameTurn() || settled) { discard(); return; }
      // Hosts without a validation snapshot retain the existing skip-and-verify path.
      if (!login) return;
      if (!sameAuthorization()) { discard(); wipeAllMemory(); return; }
      armExpiry();
      if (routine()) { awaitingCheck = propsRef.current.sessionValidation!.checkGeneration; return; }
      if (!valid() || (awaitingCheck !== null && (propsRef.current.sessionValidation?.checkGeneration !== awaitingCheck
        || propsRef.current.sessionValidation?.confirmedGeneration !== awaitingCheck))) {
        skip("validation_failed"); activeHandle.current?.abort(); finish("validation_failed"); return;
      }
      awaitingCheck = null;
      if (draining) return;
      draining = true;
      try { while (queue.length && valid() && !settled) apply(queue.shift()!); }
      finally { draining = false; }
      if (transportDone && !queue.length) finish(transportDone);
    };
    const armExpiry = () => {
      clearTimeout(expiry);
      expiry = setTimeout(() => {
        if (!sameTurn()) { discard(); return; }
        if (Date.parse(propsRef.current.session.expires_at) <= Date.now()) { discard(); wipeAllMemory(); }
        else armExpiry();
      }, Math.min(2_147_483_647, Math.max(0, Date.parse(propsRef.current.session.expires_at) - Date.now())));
    };
    streamQueue.current = { reconcile, discard };
    // Expiry must revoke even when the server is quiet or its session check stalls.
    armExpiry();
    try {
      const handle = streamClient.streamTurn(turn.turnId, {
        eventsUrl: turn.eventsUrl, lastEventId,
        appliedCursor: () => current.current.activeTurn?.turnId === turn.turnId ? current.current.activeTurn?.lastEventId ?? null : null,
        ...((turn.references?.length ? turn.references : current.current.sessionDetail?.messages.find(message => message.turnId === turn.turnId && message.role === "user")?.references ?? []).some(reference => reference.kind === "local_file") ? { initialConnectTimeoutMs: 60_000 } : {}),
        onEvent: event => {
          if (!sameTurn() || event.turnId !== turn.turnId) return;
          // Injected streams are subject to the same authentication policy as the SDK.
          if (epoch === generation.current && alive.current && !cleared.current && event.event === "error" && ["unauthenticated", "forbidden", "authz_stale", "source_revoked"].includes(event.payload.code)) {
            authLostRef.current(new AgentApiError(event.payload.message, event.payload.code, event.payload.code === "forbidden" ? 403 : 401)); return;
          }
          if (!sameAuthorization()) { discard(); wipeAllMemory(); return; }
          const before = current.current.activeTurn;
          if (pending || before?.resumeUnavailable) { skip("pending", event.seq); return; }
          if (event.seq <= (before?.lastAppliedSeq ?? 0)) return;
          if (routine() || awaitingCheck !== null || draining || queue.length) {
            if (routine()) awaitingCheck = propsRef.current.sessionValidation!.checkGeneration;
            if (event.event === "error" && event.payload.code === "stream_resume_unavailable") {
              skip("resume_unavailable", event.seq); activeHandle.current?.abort(); finish("resume_unavailable"); return;
            }
            if (event.seq > (queue.at(-1)?.seq ?? before?.lastAppliedSeq ?? 0) + 1) {
              skip("sequence_gap", event.seq); activeHandle.current?.abort(); finish("sequence_gap"); return;
            }
            if (queue.some(buffered => buffered.seq === event.seq)) return;
            if (queue.length >= MAX_REVALIDATION_EVENTS) { skip("queue_overflow", event.seq); activeHandle.current?.abort(); finish("queue_overflow"); return; }
            queue.push(event); reconcile(); return;
          }
          if (!valid()) { skip("unavailable", event.seq); return; }
          apply(event);
        },
        onStateChange: streamState => { if (valid()) dispatch({ type: "STREAM_STATE", turnId: turn.turnId, streamState }); }, onError,
      });
      if (!settled) activeHandle.current = handle;
      void handle.done.then(result => finish(result?.state ?? "resolved")).catch(error => onError(error instanceof AgentApiError ? error : new AgentApiError("连接状态未知，请刷新查看当前执行。", "stream_disconnected", 0, { failureCategory: "status_unknown" })));
    } catch (error) { onError(error instanceof AgentApiError ? error : new AgentApiError("执行流连接未能确认。", "stream_failed", 0, { failureCategory: "status_unknown" })); }
  }
  function composerInput(composer: typeof state.composer, draft = composer.text): CreateAgentTurnInput {
    const message = draft;
    const automatic = !composer.selectedSkill && !message.trimStart().startsWith("@");
    return { ...(composer.excludedFileIds?.length ? { excludedFileIds: [...composer.excludedFileIds] } : {}), message, tool: automatic ? "auto_retrieval" : isNatureSkill(composer.selectedSkill) ? undefined : composer.selectedSkill ?? undefined,
      ...(automatic ? { arguments: { query: message, automatic: true } } : {}),
      ...(composer.selectedSkill === "note_lookup" && composer.noteLookup ? { arguments: { ...composer.noteLookup } } : {}),
      ...(composer.selectedSkill === "feedback_lookup" ? { arguments: composer.feedbackLookup ? { ...composer.feedbackLookup } : { query: "", offset: 0, limit: 10 } } : {}),
      references: composer.references.filter(item => !item.fileId || !composer.excludedFileIds?.includes(item.fileId)).map(item => ({ ...item })) };
  }
  // Floating selections can arrive even while the composer is locked. Only
  // remove the submitted prefix when it still matches the original request.
  function clearAcknowledgedInput(operation: Pick<PendingTurnOperation, "input" | "requestFingerprint">) {
    const composer = current.current.composer;
    // A completed upload or a newer selection can change the list in flight.
    // Only acknowledge the text and tool belonging to this operation.
    const submitted = { ...composerInput(composer), references: operation.input.references };
    if (JSON.stringify(submitted) === operation.requestFingerprint)
      dispatch({ type: "COMPOSER", patch: { text: "", selectedSkill: null, excludedFileIds: [] } });
  }
  // Recheck live ownership inside callbacks, including callbacks held by a reader
  // rendered before quarantine. Recovery submits its immutable snapshot separately.
  function canEditDraft() {
    const selected = current.current, id = selected.activeSessionId;
    return canWrite() && sessionConfirmed(selected) && !writeLock.current && !turnUncertain()
      && selected.activeTurn?.failure?.category !== "status_unknown"
      && !selected.activeTurn?.failure?.awaitingVerification
      && (!id || (!pendingNatureRef.current.has(id) && !pendingTurnOpRef.current.has(id)));
  }
  function canEditComposer() {
    return contextCurrent() && canEditDraft() && foreignPendingProject() === undefined
      && !busy && !reconciling && !nature.preparing && !nature.uncertain;
  }
  // Unrelated session writes block external prefills, but do not own the current draft.
  function canPrefill() {
    const id = current.current.activeSessionId;
    return canEditDraft() && (!id || (!unresolvedBySessionRef.current.has(id) && pendingResearchConfirm.current?.sessionId !== id));
  }
  const resendAfterChoice = "草稿已保留。请在资料处理完成后重新发送。";
  function cancelEditedPreview() {
    if (projectContinuation?.previewIntent) setProjectContinuation(null);
    setComposerNotice(materials.isResolving() ? resendAfterChoice : "");
  }
  function editText(text: string) {
    if (!contextCurrent() || sourceRevoked.current || turnUncertain() || foreignPendingProject() !== undefined
      || (nature.uncertain && !nature.retryMatches)) return;
    const selected = current.current, id = selected.activeSessionId;
    // A last textarea edit can be delivered as the index hides the editor.
    // Keep it private with its original references, never copy the placeholder.
    if (id && selected.quarantinedSessions.has(id)) {
      if (pendingTurnOpRef.current.has(id) || pendingNatureRef.current.has(id) || unresolvedBySessionRef.current.has(id)) return;
      dispatch({ type: "PATCH", patch: { parkedDrafts: selected.parkedDrafts.map(item =>
        item.projectId === selected.activeProjectId && item.page === `session:${id}` && text.trim()
          ? { ...item, composer: { ...item.composer, text } } : item) } });
      return;
    }
    if (!text.trim() && selected.composer.text.trim()) advanceDraft();
    cancelEditedPreview(); dispatch({ type: "COMPOSER", patch: { text } });
  }
  function prepareFeedback(callId: string) {
    const selected = current.current, page = selected.activeTurn?.toolCalls.find(call => call.callId === callId)?.feedbackPage;
    if (!page?.hasMore || page.nextOffset === null || !canPrefill() || isTurnStreaming(selected.activeTurn) || selected.activeTurn?.failure || selected.activeTurn?.resumeUnavailable || selected.composer.text.trim() || selected.composer.references.length) return;
    dispatch({ type: "COMPOSER", patch: { text: "继续查询我的反馈", selectedSkill: "feedback_lookup", feedbackLookup: { ...page.lookup, offset: page.nextOffset } } });
    setComposerNotice("已准备下一页反馈；发送后查询，修改问题会从第一页重新查询。");
    focusComposer();
  }
  function prepareNotes(callId: string, noteId?: string) {
    const selected = current.current, page = selected.activeTurn?.toolCalls.find(call => call.callId === callId)?.notePage;
    if (!page || !canPrefill() || isTurnStreaming(selected.activeTurn) || selected.activeTurn?.failure || selected.activeTurn?.resumeUnavailable || selected.composer.text.trim() || selected.composer.references.length) return;
    if (noteId) {
      if (!page.notes.some(note => note.noteId === noteId)) return;
      dispatch({ type: "ADD_REFERENCE", reference: { id: `note:${noteId}`, kind: "note", label: "我的笔记", noteId } });
      setComposerNotice("已引用笔记，请输入问题后发送。");
    } else {
      if (!page.hasMore || page.nextOffset === null) return;
      dispatch({ type: "COMPOSER", patch: { text: page.lookup.query ? `继续检索我的笔记：${page.lookup.query}` : "继续检索我的笔记", selectedSkill: "note_lookup",
        noteLookup: { ...page.lookup, offset: page.nextOffset } } });
      setComposerNotice("已准备下一页；发送后沿用原关键词，编辑问题或引用会重新开始检索。");
    }
    focusComposer();
  }

  function foreignPendingProject() {
    const selected = current.current, id = selected.activeSessionId;
    if (!id || selected.sessionDetail?.sessionId !== id || selected.sessionDetail.studyId !== selected.activeProjectId) return undefined;
    const nature = pendingNatureRef.current.get(id), turn = pendingTurnOpRef.current.get(id);
    if (nature && nature.projectId !== selected.activeProjectId) return nature.projectId;
    if (turn && turn.projectId !== selected.activeProjectId) return turn.projectId;
    const failure = Object.values(unresolvedBySessionRef.current.get(id) ?? {}).find(item => item.projectId !== undefined && item.projectId !== selected.activeProjectId);
    return failure?.projectId;
  }
  async function acceptTurn(turn: AgentTurn, input: CreateAgentTurnInput, allowStart = false) {
    const sessionId = turn.sessionId;
    dispatch({ type: "TURN_START", turn, userMessage: current.current.sessionDetail?.messages.some(message => message.turnId === turn.turnId && message.role === "user")
      ? undefined : { messageId: turn.userMessageId || `${turn.turnId}:user`, turnId: turn.turnId, sessionId,
        role: "user", body: input.message, references: input.references, sourceRefs: [], createdAt: new Date().toISOString() } });
    connectTurn(turn, null, allowStart);
    if (["completed", "failed", "cancelled"].includes(turn.state)) await refreshSessionMessages(sessionId);
  }
  async function submitFirstTurn(operation: PendingFirstTurn, mode: "send" | "observe") {
    const { input, projectId, idempotencyKey } = operation;
    const selected = current.current;
    if (selected.activeSessionId || selected.activeProjectId !== projectId || !sessionConfirmed(selected)
      || selected.composer.pendingStart !== (mode === "observe" ? operation : undefined)) return;
    const receiptOnly = mode === "observe";
    if (receiptOnly && (!idempotencyKey || operation.failure.category !== "status_unknown"
      || JSON.stringify(input) !== operation.requestFingerprint)) return;
    if (blockDisabledSources(operation.input.references ?? [])) return;
    await perform(async signal => {
      readVersions.current.detail++;
      prepareConversation();
      dispatch({ type: "PATCH", patch: { composer: { ...selected.composer, pendingStart: operation } } });
      const { session: item, turn } = await request(next =>
        agentApi.startConversation(projectId, input, { idempotencyKey, receiptOnly, signal: next }), signal);
      if (current.current.composer.pendingStart !== operation) throw abortError();
      if (receiptOnly && !["running", "completed", "failed", "cancelled"].includes(turn.state))
        throw new AgentApiError("原请求尚未启动。", "state_conflict", 409);
      adoptCreatedSession(item, projectId, signal);
      dispatch({ type: "PATCH", patch: { composer: { ...current.current.composer, pendingStart: undefined } } });
      dispatch({ type: "CLEAR_FAILURE", key: operation.failure.key });
      clearAcknowledgedInput(operation);
      await acceptTurn(turn, input, !receiptOnly);
    }, error => {
      const composer = current.current.composer;
      if (composer.pendingStart !== operation) return;
      const failure = receiptOnly ? receiptFailure(operation.failure, error)
        : { ...operation.failure, ...agentFailure(error), key: operation.failure.key };
      const pendingStart = failure.category === "status_unknown" ? { ...operation, failure } : undefined;
      dispatch({ type: "PATCH", patch: { composer: { ...composer, pendingStart } } });
      dispatch({ type: "TURN_FAILURE", failure });
    });
  }
  function disabledSourceIssue(references: readonly StructuredReferenceChip[]) {
    const selected = current.current, id = selected.activeProjectId;
    if (!id || selected.projectSettingsById[id]?.use_public_daily !== false) return null;
    const evidence = [...(nature.panelProps.data?.evidence ?? []), ...(nature.panelProps.citationEvidence ?? [])];
    let unverified = false;
    for (const ref of references) {
      if (ref.kind === "public_selection" || ref.kind === "daily_report") return "public";
      if (ref.kind !== "project") continue;
      // Project pointers also name private files and reports. Classify only
      // from the current authorized project's exact pin, never a chip label.
      const pin = evidence.find(item => item.projectId === id && item.id === ref.evidenceId && item.pinnedRevision === ref.pinnedRevision);
      if (!pin) { unverified = true; continue; }
      if (pin.kind === "topic" || pin.kind === "daily" || /^(card|daily|topic|page|mod):/.test(pin.sourceKey)) return "public";
    }
    return unverified ? "unverified" : null;
  }
  function blockDisabledSources(references: readonly StructuredReferenceChip[]) {
    const issue = disabledSourceIssue(references), projectId = current.current.activeProjectId;
    if (!issue || !projectId) return false;
    setBlockedSourceAttempt({ projectId, sessionId: current.current.activeSessionId, references });
    if (issue === "unverified") void nature.panelProps.onCitationEvidenceNeeded?.(references.flatMap(ref => ref.evidenceId ? [ref.evidenceId] : []));
    return true;
  }
  function usagePaused(selected: AgentWorkspaceState, input?: CreateAgentTurnInput) {
    if (input && (input.tool !== "auto_retrieval" || input.arguments?.automatic !== true)) return false;
    const id = selected.activeSessionId;
    if (!id) return false;
    const live = selected.activeTurn;
    if (selected.pendingFailures[`turn:${id}`]?.code === "usage_pending") return true;
    const detail = selected.sessionDetail;
    // Only a verified first page can distinguish an optional classifier hold.
    if (detail?.sessionId === id && typeof detail.usageBlocked === "boolean") return detail.usageBlocked;
    return !!selected.sessionDetail?.turns?.some(turn => turn.sessionId === id && turn.settlementState === "pending"
        && (turn.state === "failed" || turn.state === "cancelled"))
      || (live?.sessionId === id && live.settlementState === "pending"
        && (live.terminalStatus === "failed" || live.terminalStatus === "cancelled"));
  }
  async function sendTurn(retryInput?: CreateAgentTurnInput, text?: string) {
    const selected = current.current, draft = text ?? selected.composer.text;
    if (!sessionConfirmed(selected) || foreignPendingProject() !== undefined) return;
    if (!canWrite() || isTurnStreaming(selected.activeTurn) || hasActiveServerTurn() || turnUncertain() || (selected.activeSessionId && pendingNatureRef.current.get(selected.activeSessionId)?.projectId === selected.activeProjectId) || selected.activeTurn?.failure?.category === "status_unknown" || !(retryInput?.message ?? draft).trim()) return;
    const submitted = retryInput ?? composerInput(selected.composer, draft);
    if (browserExplicitlyOffline()) {
      dispatch({ type: "SET_FAILURE", failure: {
        ...agentFailure(new AgentApiError("当前处于离线状态，本次请求未提交，未产生模型预算扣费；恢复网络后可再次点击发送", "offline", 0, { dispatched: false, write: true })),
        key: `turn:${selected.activeSessionId || "new"}`, operationKind: "turn", requestedSkill: requestedTurnSkill(submitted),
        sessionId: selected.activeSessionId || undefined, projectId: selected.activeProjectId,
      } });
      return;
    }
    if (usagePaused(selected, submitted)) return;
    if (blockDisabledSources(submitted.references ?? [])) return;
    if (!retryInput && materials.isResolving()) {
      if (!projectContinuation?.previewIntent || projectContinuation.draft !== JSON.stringify(selected.composer))
        setComposerNotice(resendAfterChoice);
      return;
    }
    if (composerNotice === resendAfterChoice) setComposerNotice("");
    const natureRequest = !retryInput && !props.floating ? natureSkillRequest(draft, selected.composer.selectedSkill) : null;
    if (retryInput ? retryInput.references?.some(ref => ref.evidenceId && (ref.unavailable || nature.unverifiedPin(ref))) : nature.selectionUnverified) {
      setComposerNotice("请重新读取项目资料，核实已选引用后再发送。"); return;
    }
    if ((retryInput ? retryInput.references ?? [] : selected.composer.references).some(item => item.unavailable)) {
      setComposerNotice("已选资料中有版本变化或已失效的原件，请移除或重新选择。"); return;
    }
    if (natureRequest && nature.previewBlocked) { setProjectContinuation(null); return; }
    if (natureRequest && selected.activeProjectId && (!selected.activeSessionId || !natureMaterials.isReady())) {
      // Only the composer submit supplies text. Automatic preparations cannot
      // authorize a preview through an already visible material conflict.
      queueNaturePreparation(text === selected.composer.text && materials.canResolve ? materials.conflictEpoch : undefined); return;
    }
    if (materials.error) return;
    if (materials.loading || materials.pending) { setComposerNotice("正在恢复已选资料，请稍后发送。"); return; }
    if (materials.conflict) return;
    if (natureRequest) {
      if (!selected.activeProjectId) { focusComposer(); return; }
      natureComposer.current = selected.composer;
      await nature.prepare(natureRequest.skill, natureRequest.query, selected.composer.references, selected.composer.excludedFileIds);
      return;
    }
    if (!retryInput && selected.composer.selectedSkill === "research_query") {
      dispatch({ type: "PATCH", patch: { localDraftResearchCard: { projectId: selected.activeProjectId || "", query: draft, days: 30 }, localDraftComposer: selected.composer } }); return;
    }
    const input: CreateAgentTurnInput = retryInput ? structuredClone(retryInput) : submitted;
    setComposerNotice("");
    if (!selected.activeSessionId && !selected.draftId && !retryInput && !input.references?.length && !input.excludedFileIds?.length) {
      const idempotencyKey = crypto.randomUUID(), projectId = selected.activeProjectId;
      return submitFirstTurn({ idempotencyKey, projectId, input, requestFingerprint: JSON.stringify(input), failure: {
        ...agentFailure(new AgentApiError("发送结果尚未确认。", "network_error", 0, { write: true })),
        key: "turn:new", operationKind: "turn", requestedSkill: requestedTurnSkill(input), projectId, idempotencyKey,
      } }, "send");
    }
    await perform(async signal => {
      readVersions.current.detail++;
      prepareConversation();
      const sessionId = await ensureSession(signal);
      const operation = { idempotencyKey: crypto.randomUUID(), sessionId, projectId: current.current.activeProjectId, input, baselineTurnIds: new Set(current.current.sessionDetail?.messages.map(message => message.turnId) || []), checkedTerminalTurnIds: new Set<string>(),
        requestFingerprint: JSON.stringify(input) };
      const failure: AgentFailureRecord = { ...agentFailure(new AgentApiError("发送结果尚未确认，请刷新会话状态。", "network_error", 0, { write: true })),
        key: `turn:${sessionId}`, operationKind: "turn", requestedSkill: requestedTurnSkill(input), sessionId,
        projectId: operation.projectId, idempotencyKey: operation.idempotencyKey };
      pendingTurnOpRef.current.set(sessionId, { ...operation, failure });
      const turn = await request(next => agentApi.createTurn(sessionId, input, { idempotencyKey: operation.idempotencyKey, signal: next }), signal);
      pendingTurnOpRef.current.delete(sessionId);
      dispatch({ type: "CLEAR_FAILURE", key: `turn:${sessionId}` });
      if (!retryInput && current.current.composer.text === selected.composer.text)
        dispatch({ type: "COMPOSER", patch: { text: "", selectedSkill: null, excludedFileIds: [] } });
      else if (!retryInput && props.floating) clearAcknowledgedInput(operation);
      await acceptTurn(turn, input, true);
    }, error => {
      const sessionId = current.current.activeSessionId, operation = sessionId ? pendingTurnOpRef.current.get(sessionId) : undefined;
      const failure: AgentFailureRecord = { ...agentFailure(error), key: `turn:${sessionId || "new"}`, operationKind: "turn", requestedSkill: requestedTurnSkill(input), sessionId: sessionId || undefined, ...(operation ? {
        sessionId: operation.sessionId, projectId: operation.projectId, idempotencyKey: operation.idempotencyKey,
      } : {}) };
      if (operation) {
        if (failure.category === "status_unknown") operation.failure = failure;
        else pendingTurnOpRef.current.delete(operation.sessionId);
      }
      dispatch({ type: "TURN_FAILURE", failure });
    });
  }
  async function verifyTurnReceipt(operation: PendingFirstTurn | PendingTurnOperation, verify: () => Promise<void>) {
    if (writeLock.current || operation.failure.verifying || operation.failure.voiding) return;
    const { composerPage, draftId } = current.current;
    operation.failure = { ...operation.failure, verifying: true };
    dispatch({ type: "SET_FAILURE", failure: operation.failure });
    try { await verify(); }
    finally {
      const selected = current.current;
      const active = selected.activeProjectId === operation.projectId && ("sessionId" in operation
        ? selected.activeSessionId === operation.sessionId && pendingTurnOpRef.current.get(operation.sessionId) === operation
        : !selected.activeSessionId && selected.composerPage === composerPage && selected.draftId === draftId && selected.composer.pendingStart === operation);
      if (operation.failure.verifying) {
        // Parked drafts can still share this transient record after unmount.
        operation.failure.verifying = false;
        if (active) dispatch({ type: "SET_FAILURE", failure: operation.failure });
      }
    }
  }
  async function retryUncertainTurn(sessionId?: string) {
    if (!sessionId) {
      const pending = current.current.composer.pendingStart;
      if (pending) await verifyTurnReceipt(pending, () => submitFirstTurn(pending, "observe"));
      return;
    }
    const operation = pendingTurnOpRef.current.get(sessionId), selected = current.current;
    if (!sessionConfirmed(selected) || !operation || operation.projectId !== selected.activeProjectId
      || selected.activeSessionId !== sessionId || isTurnStreaming(selected.activeTurn)) return;
    if (operation.sessionId !== sessionId || !operation.idempotencyKey || operation.failure.category !== "status_unknown"
      || JSON.stringify(operation.input) !== operation.requestFingerprint) return;
    if (blockDisabledSources(operation.input.references ?? []) || materials.conflict || materials.error) return;
    // An explicit empty selection cannot inherit references during restoration.
    // Only look up the original receipt, never submit the current composer.
    if ((materials.loading || materials.pending) && (operation.input.references?.length !== 0
      || operation.input.excludedFileIds?.length || selected.composer.references.length)) return;
    await verifyTurnReceipt(operation, () => perform(async signal => {
      readVersions.current.detail++;
      const turn = await request(next => agentApi.createTurn(operation.sessionId, operation.input, { idempotencyKey: operation.idempotencyKey, receiptOnly: true, signal: next }), signal);
      if (turn.sessionId !== sessionId || !["running", "completed", "failed", "cancelled"].includes(turn.state)) throw new AgentApiError("原请求尚未启动。", "state_conflict", 409);
      pendingTurnOpRef.current.delete(sessionId);
      dispatch({ type: "CLEAR_FAILURE", key: `turn:${sessionId}` });
      clearAcknowledgedInput(operation);
      await acceptTurn(turn, operation.input);
    }, error => {
      operation.failure = receiptFailure(operation.failure, error);
      dispatch({ type: "SET_FAILURE", failure: operation.failure });
    }));
  }
  function turnUncertain() {
    const selected = current.current;
    return !!selected.activeTurn?.failure?.awaitingVerification || !!selected.composer.pendingStart || Object.values(selected.pendingFailures).some(failure => failure.sessionId === selected.activeSessionId && failure.category === "status_unknown" && failure.operationKind === "turn")
      || (!!selected.activeSessionId && pendingTurnOpRef.current.get(selected.activeSessionId)?.projectId === selected.activeProjectId);
  }
  async function voidUncertainTurn(sessionId?: string) {
    const selected = current.current;
    const operation = sessionId ? pendingTurnOpRef.current.get(sessionId) : selected.composer.pendingStart;
    if (!operation || operation.failure.verifying || operation.failure.voiding) return;
    // perform takes the shared write lock before the module starts loading.
    await perform(async signal => {
      const { voidSubmission } = await submissionRecovery.load();
      if (signal.aborted || !canWrite()) return;
      await voidSubmission(selected, operation, sessionId, () => current.current,
        () => alive.current && !cleared.current, pendingTurnOpRef.current, sessionConfirmed,
        request, agentApi, dispatch, setComposerNotice, focusComposer, signal, canWrite);
    }, error => {
      const next = current.current;
      if (!alive.current || cleared.current || next.activeProjectId !== selected.activeProjectId
        || next.activeSessionId !== selected.activeSessionId || next.composerPage !== selected.composerPage || next.draftId !== selected.draftId
        || (sessionId ? pendingTurnOpRef.current.get(sessionId) : next.composer.pendingStart) !== operation) return;
      operation.failure = voidTurnFailure(operation.failure, error);
      dispatch({ type: "SET_FAILURE", failure: operation.failure });
    });
  }
  function hasActiveServerTurn() { return current.current.sessionDetail?.turns?.some(turn => ["prepared", "running"].includes(turn.state)) === true; }
  async function retryTerminalTurn(turnId: string) {
    const selected = current.current, turn = selected.sessionDetail?.turns?.find(item => item.turnId === turnId);
    if (!turn || turn.sessionId !== selected.activeSessionId || !["failed", "cancelled"].includes(turn.state)
      || turn.errorCode === "usage_pending" || !turn.retryable || turn.settlementState !== "settled" || turn.referencesUnavailable || !turn.retryInput || selected.sessionDetail?.archivedAt) return;
    if (selected.sessionDetail?.messages.some(message => message.role === "user" && message.turnId === turnId && message.sourceRedacted)) return;
    if (!materials.isReady()) return;
    await sendTurn(turn.retryInput);
  }
  function editTerminalTurn(turnId: string) {
    const selected = current.current, turn = selected.sessionDetail?.turns?.find(item => item.turnId === turnId);
    if (!canPrefill() || isTurnStreaming(selected.activeTurn) || !turn
      || !["failed", "cancelled"].includes(turn.state) || turn.settlementState !== "settled") return;
    const message = selected.sessionDetail?.messages.find(item => item.messageId === turn.userMessageId && item.role === "user");
    if (message?.sourceRedacted) return;
    const restored = { text: turn.retryInput?.message || message?.body || "", selectedSkill: turn.requestedSkill ?? turn.retryInput?.tool ?? null,
      references: turn.referencesUnavailable ? [] : turn.references.map(item => ({ ...item })), excludedFileIds: [...(turn.retryInput?.excludedFileIds || turn.excludedFileIds || [])] };
    const draft = selected.composer;
    const replacesDraft = (draft.text !== "" && draft.text !== restored.text)
      || (draft.selectedSkill !== null && draft.selectedSkill !== restored.selectedSkill)
      || draft.references.some(ref => !restored.references.some(item => item.id === ref.id && item.reportVersion === ref.reportVersion));
    if (replacesDraft && !window.confirm("用原请求替换当前草稿？取消可保留已写的文字、技能和引用。")) return;
    dispatch({ type: "COMPOSER", patch: restored });
    setComposerNotice(turn.referencesUnavailable ? "部分引用已不可用，请重新选择资料后发送。" : "已填入原问题，请核对后发送。");
    focusComposer();
  }
  function restoreTurnQuestion(turnId: string) {
    const selected = current.current, turn = selected.sessionDetail?.turns?.find(item => item.turnId === turnId);
    const live = selected.activeTurn?.turnId === turnId ? selected.activeTurn : undefined;
    if (!canEditComposer() || isTurnStreaming(selected.activeTurn) || (turn?.sessionId ?? live?.sessionId) !== selected.activeSessionId
      || !["failed", "cancelled"].includes(turn?.state ?? live?.terminalStatus ?? "")) return;
    const message = selected.sessionDetail?.messages.find(item => item.role === "user"
      && (turn?.userMessageId ? item.messageId === turn.userMessageId : item.turnId === turnId));
    if (message?.sourceRedacted) return;
    const text = turn?.retryInput?.message || message?.body;
    if (!text) return;
    if (selected.composer.text && selected.composer.text !== text) {
      setComposerNotice("输入框已有草稿，已保留。请先保存或清空后再恢复原问题。");
      focusComposer(); return;
    }
    // Text only: do not replay a skill, material selection or billable request.
    dispatch({ type: "COMPOSER", patch: { text } });
    setComposerNotice(usagePaused(selected) ? "" : "已恢复原问题到输入框，尚未发送。");
    focusComposer();
  }
  function researchLocked(callId?: string) {
    return !sessionConfirmed(current.current) || turnUncertain() || Object.values(current.current.pendingFailures).some(failure => !!callId && failure.callId === callId
      && (failure.category === "status_unknown" || failure.operationKind === "research_supersede"));
  }
  function researchFailure(error: unknown, operationKind: AgentFailureRecord["operationKind"], callId?: string) {
    dispatch({ type: "SET_FAILURE", failure: { ...agentFailure(error), key: `${operationKind}:${callId}`, canResendDraft: false,
      operationKind, requestedSkill: "research_query", callId, sessionId: current.current.activeSessionId || undefined, projectId: current.current.activeProjectId } });
  }
  async function cancelTurn(turnId?: string) {
    const turn = turnId ? current.current.sessionDetail?.turns?.find(item => item.turnId === turnId) : current.current.activeTurn;
    if (!turn || ("state" in turn ? !["prepared", "running"].includes(turn.state) : turn.terminalStatus)) return;
    await perform(async signal => {
      verification.current?.abort();
      const { turnId: id, sessionId } = turn;
      const notice = (message: string) => dispatch({ type: "PATCH", patch: { cancellation: { turnId: id, message } } });
      const handle = current.current.activeTurn?.turnId === id ? activeHandle.current : null;
      if (handle) {
        // Closing the local stream says nothing about the server's execution state.
        streamGeneration.current++;
        streamQueue.current?.discard();
        activeHandle.current = null;
        dispatch({ type: "STREAM_STATE", turnId: id, streamState: "cancelled" });
      }
      let lastObserved: AgentTurn | undefined;
      const applyReceipt = (receipt: AgentTurn) => {
        if (receipt.turnId !== id || receipt.sessionId !== sessionId) return undefined;
        dispatch({ type: "TURN_STATUS", turn: receipt });
        return current.current.sessionDetail?.turns?.find(item => item.turnId === id);
      };
      const reloadTerminal = () => {
        const live = current.current.activeTurn;
        if (live?.turnId === id && (live.bodyIncomplete || live.terminalStatus === "completed")) verifyDisconnected(id, sessionId, false);
        else void refreshSessionMessages(sessionId);
      };
      const isTerminal = (observed: AgentTurn) => observed.state !== "prepared" && observed.state !== "running";
      notice("正在发送取消请求…");
      try {
        const receipt = await cancellationRequest(signal, 8000, next =>
          handle ? handle.cancelTurn(next) : agentApi.cancelTurn(id, next));
        if (signal.aborted) return;
        if (receipt) lastObserved = applyReceipt(receipt);
        if (lastObserved && isTerminal(lastObserved)) { reloadTerminal(); return; }
      } catch (error) {
        if (authLoss(error)) throw error;
        if (signal.aborted) return;
        // The stream has been closed even if the server rejected the write.
        // Only a receipt for this turn can tell us what is running now.
      }
      notice("取消结果尚未确认，正在核实执行状态…");
      for (const delay of [0, 500, 1500, 3000]) {
        if (delay) await sleepWithAbort(delay, signal);
        try {
          const receipt = await cancellationRequest(signal, 3000, next => agentApi.getTurn(id, next));
          if (signal.aborted) return;
          const observed = receipt && applyReceipt(receipt);
          if (!observed) continue;
          lastObserved = observed;
          if (isTerminal(observed)) { reloadTerminal(); return; }
          notice(observed.state === "running" ? "任务仍在运行，正在核实取消结果…" : "任务仍在等待执行，正在核实取消结果…");
        } catch (error) {
          if (authLoss(error)) throw error;
          if (signal.aborted) return;
        }
      }
      if (lastObserved) {
        notice(lastObserved.state === "running" ? "最近一次核实显示任务仍在运行，取消尚未确认。" : "最近一次核实显示任务仍在等待执行，取消尚未确认。");
        const live = current.current.activeTurn;
        if (live?.turnId !== id || live.terminalStatus) return;
        // A running receipt does not prove the local event cursor is usable.
        // Only trust saved messages across a gap. Do not restart a throttled stream.
        if (live.bodyIncomplete || live.resumeUnavailable || live.replayIncomplete || live.failure?.code === "rate_limited"
          || liveTurnContentUnavailable(lastObserved)) {
          void refreshSessionMessages(sessionId);
        } else {
          connectTurn(lastObserved, live.lastEventId);
        }
      } else {
        notice("暂时无法核实取消结果，可稍后查看此请求的状态。");
      }
    });
  }
  async function startProblemResearchDraft(parent: ProblemResearchParent) {
    if (!canWrite() || current.current.activeProjectId !== parent.projectId || current.current.activeSessionId !== parent.sessionId) return;
    await perform(async signal => {
      const evidenceIds = await request(next => revalidateProblemResearchParent(nature.panelProps.skillRunsApi, parent,
        current.current.activeProjectId!, current.current.activeSessionId!, next), signal);
      const key = JSON.stringify([parent.runId, parent.artifactId, parent.revision]);
      const actionId = problemDraftActions.current.get(key) ?? crypto.randomUUID();
      problemDraftActions.current.set(key, actionId);
      dispatch({ type: "PATCH", patch: { localDraftResearchCard: { projectId: parent.projectId, query: "", days: 7,
        materialMode: "private", actionId, parent: { ...parent, evidenceIds } }, localDraftComposer: { text: "", selectedSkill: "research_query", references: [] } } });
      if (viewportWidth < 1280) closeReader();
    }, error => setComposerNotice(privateResearchError(error)));
  }
  async function prepareResearch(draft: LocalResearchDraft, previous?: ResearchCard) {
    if (!canWrite() || researchLocked(previous?.callId) || !validResearchQuery(draft.query) || !current.current.projects.some(project => project.id === draft.projectId)) return;
    const callId = crypto.randomUUID();
    const privateMode = draft.materialMode === "private", actionId = draft.actionId ?? callId;
    if (privateMode && (previous || privatePrepareFlight.current.has(actionId))) return;
    if (privateMode) privatePrepareFlight.current.add(actionId);
    const source = previous ? current.current.researchComposerSources[previous.callId]?.snapshot : current.current.localDraftComposer;
    let created: ResearchCard | undefined;
    await perform(async signal => {
      readVersions.current.cards++;
      const sessionId = await ensureSession(signal);
      if (draft.parent) await request(next => revalidateProblemResearchParent(nature.panelProps.skillRunsApi, draft.parent!, draft.projectId, sessionId, next), signal);
      const input = { projectId: draft.projectId, query: normalizeResearchQuery(draft.query), days: draft.days };
      if (privateMode && !draft.materialChoices?.some(c => c.selection.selected !== false && c.selection.expectedUse === "private_context" && !c.unavailable))
        throw new AgentApiError("请至少选择一项有效私有材料。", "private_confirmation_conflict", 409);
      const signature = JSON.stringify([sessionId, input, draft.parent, draft.materialChoices?.map(c => [c.selection, c.file, c.unavailable, c.recordExclusion])]);
      const prior = privateMode ? privatePreparations.current.get(actionId) : undefined;
      const view = prior?.signature === signature ? prior.view : draft.materialChoices === undefined ? undefined : await request(next =>
        createDeepMaterialManifest({ evidence: deepEvidenceApi, manifests: deepManifestApi }, sessionId, input, draft.materialChoices!, next), signal);
      if (view && (!view.manifest || view.state !== "draft" || view.manifest.mode !== "deep_research"
        || view.sessionId !== sessionId || view.projectId !== input.projectId || view.manifest.query !== input.query || view.manifest.days !== input.days))
        throw new AgentApiError("材料清单与当前研究不一致，请重新核对。", "manifest_rebuild_required", 409);
      if (privateMode) {
        if (!view?.manifest || !view.manifest.materials.some(m => m.selected && m.expectedUse === "private_context" && m.textDigest && m.textBytes))
          throw new AgentApiError("需要有效私有摘录。", "private_confirmation_conflict", 409);
        const issuedActionId = prior?.signature === signature ? prior.actionId : prior ? crypto.randomUUID() : actionId;
        privatePreparations.current.set(actionId, { signature, actionId: issuedActionId, view });
        const card = await request(next => privateApi.issuePrivateResearchCard(sessionId, {
          manifestId: view.id, revision: view.revision, digest: view.manifest!.digest, actionId: issuedActionId,
          ...(draft.parent ? { parent: { artifactId: draft.parent.artifactId, revision: draft.parent.revision } } : {}),
        }, next), signal);
        if (card.projectId !== input.projectId || card.sessionId !== sessionId || card.manifestId !== view.id || card.revision !== view.revision
          || card.digest !== view.manifest.digest || card.actionId !== issuedActionId || card.query !== input.query || card.days !== input.days)
          throw new AgentApiError("私有卡绑定不一致。", "private_confirmation_conflict", 409);
        privateCards.add(card); privateCards.reload();
        dispatch({ type: "PATCH", patch: { localDraftResearchCard: null, localDraftComposer: undefined } });
        return;
      }
      const card = await request(next => agentApi.createResearchDraft(sessionId, { ...input, callId,
        ...(view ? { manifestId: view.id, manifestRevision: view.revision } : {}) }, next), signal);
      if (view && (card.manifestId !== view.id || card.manifestRevision !== view.revision || card.manifestDigest !== view.manifest?.digest))
        throw new AgentApiError("确认卡未绑定本次材料，请重新核对。", "manifest_rebuild_required", 409);
      readVersions.current.cards++;
      if (source && card.callId === callId && card.sessionId === sessionId) dispatch({ type: "BIND_RESEARCH_COMPOSER", callId: card.callId, sessionId, snapshot: source });
      dispatch({ type: "PATCH", patch: { localDraftResearchCard: null, localDraftComposer: undefined, researchCardsLoading: false } });
      dispatch({ type: "UPSERT_RESEARCH_CARD", card });
      if (previous?.status === "pending_confirmation") await supersedeResearch(previous.callId, signal);
      const previousStarted = previous && current.current.researchCards.some(item => item.callId === previous.callId && (item.jobId || ["confirmed", "confirming"].includes(item.status)));
      if (!previousStarted && !Object.values(current.current.pendingFailures).some(failure => failure.operationKind === "research_supersede")) created = card;
    }, error => {
      if (privateMode) {
        const local = current.current.localDraftResearchCard;
        if (local) dispatch({ type: "PATCH", patch: { localDraftResearchCard: { ...local, privateError: privateResearchError(error) } } });
        else setComposerNotice(privateResearchError(error));
        return;
      }
      if (draft.materialChoices !== undefined) setComposerNotice(deepMaterialError(error));
      researchFailure(error, "research_draft", callId);
    });
    privatePrepareFlight.current.delete(actionId);
    return created;
  }
  async function startResearch(draft: LocalResearchDraft, previous?: ResearchCard) {
    // Material drafts always require a second, explicit action on the bound card.
    if (draft.materialChoices !== undefined || previous?.manifestId) { await prepareResearch(draft, previous); return; }
    const selected = current.current;
    const uncertainSameDraft = !previous && Object.values(selected.pendingFailures).some(failure =>
      failure.operationKind === "research_confirm" && failure.category === "status_unknown" && (
        (!!failure.callId && selected.researchComposerSources[failure.callId]?.snapshot === selected.composer) ||
        selected.researchCards.some(card => card.callId === failure.callId && card.projectId === draft.projectId
          && card.query === normalizeResearchQuery(draft.query) && card.days === draft.days)));
    if (uncertainSameDraft || writeLock.current || !canWrite() || researchLocked(previous?.callId) || Object.values(selected.pendingFailures).some(failure => failure.operationKind === "research_supersede")) return;
    const context = contextEpoch.current;
    const reusable = previous && previous.projectId === draft.projectId && previous.query === normalizeResearchQuery(draft.query) && previous.days === draft.days
      && previous.confirmationExpiresAt * (previous.confirmationExpiresAt < 1e12 ? 1000 : 1) > Date.now();
    const card = reusable ? previous : await prepareResearch(draft, previous);
    if (card && context === contextEpoch.current && !cleared.current) await confirmResearch(card, draft);
  }
  function finishSupersede(callId: string) {
    supersededCards.current.add(callId); readVersions.current.cards++;
    dispatch({ type: "PATCH", patch: { researchCards: current.current.researchCards.filter(card => card.callId !== callId) } });
    dispatch({ type: "RELEASE_RESEARCH_COMPOSER_SOURCE", callId });
    dispatch({ type: "CLEAR_FAILURE", key: `research_supersede:${callId}` });
  }
  function reconcileSupersededDraft(card: ResearchCard) {
    if (card.jobId || ["confirming", "confirmed"].includes(card.status)) {
      readVersions.current.cards++;
      dispatch({ type: "UPSERT_RESEARCH_CARD", card });
      dispatch({ type: "CLEAR_FAILURE", key: `research_supersede:${card.callId}` });
      setConfirmedSupersedes(previous => ({ ...previous, [card.callId]: card.sessionId }));
    } else if (["rejected", "expired", "deleted"].includes(card.status)) finishSupersede(card.callId);
  }
  async function supersedeResearch(callId: string, signal: AbortSignal) {
    const failure: AgentFailureRecord = { ...agentFailure(new AgentApiError("新草案已生成，但旧草案作废尚未被服务端确认；为避免重复扣费，请重试作废旧草案或刷新状态。", "supersede_unconfirmed", 0, { write: true })),
      key: `research_supersede:${callId}`, operationKind: "research_supersede", callId, sessionId: current.current.activeSessionId || undefined, canResendDraft: false };
    dispatch({ type: "SET_FAILURE", failure });
    try { await request(next => agentApi.rejectResearchToolCall(callId, "superseded", next), signal); finishSupersede(callId); }
    catch (error) {
      if (signal.aborted || cleared.current) throw error;
      if (error instanceof AgentApiError && error.status === 404) finishSupersede(callId);
      if (error instanceof AgentApiError && error.status === 409) {
        try {
          const authoritative = await request(next => agentApi.getToolCall(callId, next), signal);
          if (authoritative.callId === callId && authoritative.sessionId === failure.sessionId) reconcileSupersededDraft(authoritative);
        } catch (readError) { if (signal.aborted || cleared.current) throw readError; }
      }
      // Keep the cleanup warning and the old card locked until authoritative reconciliation.
    }
  }
  async function retrySupersede(failure: AgentFailureRecord) {
    if (!sessionConfirmed(current.current) || current.current.pendingFailures[failure.key] !== failure || !failure.callId) return;
    await perform(signal => supersedeResearch(failure.callId!, signal));
  }
  async function confirmResearch(card: ResearchCard, draft: LocalResearchDraft) {
    const selected = current.current, live = selected.researchCards.find(item => item.callId === card.callId);
    if (!canWrite() || !selected.activeSessionId || card.sessionId !== selected.activeSessionId || selected.sessionDetail?.sessionId !== selected.activeSessionId || selected.sessionDetail.studyId !== selected.activeProjectId) return;
    if (researchLocked(card.callId) || !live || live.status !== "pending_confirmation" || !live.confirmationHash || live.confirmationHash !== card.confirmationHash
      || card.rebuildRequired || live.rebuildRequired || !!card.manifestId && (!card.manifestDigest || card.manifestDigest !== live.manifestDigest)
      || live.draftVersion !== card.draftVersion || draft.projectId !== card.projectId || normalizeResearchQuery(draft.query) !== card.query || draft.days !== card.days
      || card.confirmationExpiresAt * (card.confirmationExpiresAt < 1e12 ? 1000 : 1) <= Date.now()
      || card.quota.remainingDaily <= 0 || card.quota.remainingActive <= 0) return;
    await perform(async signal => {
      readVersions.current.cards++;
      pendingResearchConfirm.current = { ...agentFailure(new AgentApiError("研究确认结果尚未核实，请刷新状态。", "network_error", 0, { write: true, failureCategory: "status_unknown" })),
        key: `research_confirm:${card.callId}`, operationKind: "research_confirm", callId: card.callId, sessionId: card.sessionId, projectId: card.projectId, requestedSkill: "research_query", canResendDraft: false };
      const receipt = await request(next => agentApi.confirmResearchToolCall(card.callId, {
        projectId: draft.projectId, query: normalizeResearchQuery(draft.query), days: draft.days,
        confirmationHash: card.confirmationHash, argumentsDigest: card.argumentsDigest,
        ...(card.manifestId ? { manifestDigest: card.manifestDigest } : {}),
      }, next), signal);
      pendingResearchConfirm.current = null;
      readVersions.current.cards++;
      if (receipt.callId === card.callId && receipt.sessionId === card.sessionId && receipt.status === "confirmed") {
        dispatch({ type: "CLEAR_SUBMITTED_COMPOSER", callId: receipt.callId, sessionId: receipt.sessionId });
      }
      dispatch({ type: "UPSERT_RESEARCH_CARD", card: receipt }); dispatch({ type: "PATCH", patch: { researchCardsLoading: false } }); void loadUsage();
    }, error => {
      pendingResearchConfirm.current = null;
      if (card.manifestId && error instanceof AgentApiError && error.code === "manifest_rebuild_required") {
        dispatch({ type: "UPSERT_RESEARCH_CARD", card: { ...card, rebuildRequired: true, confirmationHash: "" } });
      }
      researchFailure(error, "research_confirm", card.callId);
    });
  }
  async function rejectResearch(card?: ResearchCard) {
    if (!card) { dispatch({ type: "PATCH", patch: { localDraftResearchCard: null, localDraftComposer: undefined } }); return; }
    if (!canWrite() || researchLocked(card.callId)) return;
    await perform(async signal => { readVersions.current.cards++; const receipt = await request(next => agentApi.rejectResearchToolCall(card.callId, "用户取消", next), signal); readVersions.current.cards++; dispatch({ type: "UPSERT_RESEARCH_CARD", card: receipt }); dispatch({ type: "PATCH", patch: { researchCardsLoading: false } }); }, error => researchFailure(error, "research_reject", card.callId));
  }
  useEffect(() => {
    if (!state.activeSessionId || !props.available || cleared.current || !state.researchCards.some(card => card.status === "confirming" || (card.status === "confirmed" && !["ready", "archived", "failed", "deleted"].includes(card.progressPhase || "")))) return;
    const id = state.activeSessionId, controller = new AbortController();
    const timer = setInterval(() => {
      if (document.hidden || cleared.current || writeLock.current) return;
      void readCards(id, controller.signal).then(result => { if (result) dispatch({ type: "PATCH", patch: { researchCards: result.cards.filter(card => card.sessionId === id), researchCardsError: "" } }); })
        .catch(error => showReadError(error, message => ({ type: "PATCH", patch: { researchCardsError: message } })));
    }, 8000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [state.activeSessionId, state.researchCards, props.available, readCards, dispatch, showReadError]);

  function memoryChanged(memory: AgentMemoryItem) {
    if (!contextCurrent()) return;
    if (memory.state === "retracted" || memory.status === "retracted" || memory.deletedAt != null) {
      nature.onMemoryRemoved(memory.memoryId);
      deadMemoryIdsRef.current.add(memory.memoryId);
      memoryHydrationEpochRef.current.set(memory.memoryId, (memoryHydrationEpochRef.current.get(memory.memoryId) || 0) + 1);
    }
    dispatch({ type: "MEMORY_CHANGED", memory });
  }
  function proposalProps(proposal: AgentTurnMemoryProposal): WorkbenchMemoryProposalProps {
    const turnId = state.activeTurn?.turnId;
    const accessible = (id: string) => {
      const live = current.current.activeTurn?.memoryProposals.find(item => item.memoryId === id);
      return contextCurrent() && propsRef.current.available && !propsRef.current.session.member.read_only
        && current.current.activeTurn?.turnId === turnId && proposal.memoryId === id
        && !deadMemoryIdsRef.current.has(id) && !!live && !live.conflict && !live.unavailable && live.state !== "retracted";
    };
    const writable = (id: string) => accessible(id) && canWrite();
    const mutate = async (id: string, work: () => Promise<AgentMemoryItem>, allowed: (id: string) => boolean, attemptedVersion = proposal.version) => {
      if (!allowed(id)) return;
      const authGen = generation.current, context = contextEpoch.current;
      try { const memory = await work(); if (!allowed(id)) throw abortError(); memoryChanged(memory); return memory; }
      catch (error) {
        const liveVersion = current.current.activeTurn?.memoryProposals.find(item => item.memoryId === id)?.version;
        if (!cleared.current && authGen === generation.current && contextCurrent() && error instanceof AgentApiError
          && contextEpoch.current === context && current.current.activeTurn?.turnId === turnId
          && error.status === 409 && error.code === "state_conflict"
          && (attemptedVersion === undefined || liveVersion === undefined || liveVersion <= attemptedVersion)) {
          memoryHydrationEpochRef.current.set(id, (memoryHydrationEpochRef.current.get(id) || 0) + 1);
          dispatch({ type: "SCRUB_MEMORY", memoryId: id, permanent: false });
        }
        throw error;
      }
    };
    const scrubbed = proposal.state === "retracted" || proposal.unavailable || proposal.conflict;
    return {
      memoryId: proposal.memoryId, body: scrubbed ? "" : proposal.body, version: proposal.version, memoryType: proposal.memoryType,
      sourceRefs: scrubbed ? [] : proposal.sourceRefs, state: proposal.state === "proposed" ? "proposed" : proposal.state === "retracted" ? "retracted" : "committed",
      autoCommitted: proposal.autoCommitted, memberRole: session.member.role, readOnly: session.member.read_only === true, disabled: !props.available || Boolean(scrubbed),
      onConfirm: scrubbed ? undefined : id => mutate(id, () => memoryApi.confirmMemory(id), writable),
      onEditAndConfirm: scrubbed ? undefined : (id, body, version) => mutate(id, () => memoryApi.editMemory(id, { body, version, confirm: true }), writable, version),
      onReject: scrubbed ? undefined : id => mutate(id, () => memoryApi.rejectMemory(id), accessible),
      onUndo: scrubbed ? undefined : id => mutate(id, () => memoryApi.undoMemory(id), accessible),
      onOpenMemoryPanel: openMemoryDrawer,
    };
  }
  function openMemoryDrawer() {
    if (!contextCurrent()) return;
    // Native inert blurs the opener during React's commit, before drawer effects run.
    memoryReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dispatch({ type: "PATCH", patch: { memoryDrawerOpen: true, drawerOpen: false } });
  }
  const [memoryRefresh, setMemoryRefresh] = useState(0);
  const memoryPanelProps: WorkbenchMemoryPanelProps = {
    refreshKey: memoryRefresh,
    hideWriteMode: true, backdropRef: memoryBackdropRef,
    projects: state.projects, sourceTitles: Object.fromEntries(state.sessions.map(item => [item.sessionId, item.title])),
    open: state.memoryDrawerOpen, disabled: !props.available, onClose: () => { if (contextCurrent()) dispatch({ type: "PATCH", patch: { memoryDrawerOpen: false } }); },
    memoryApi, sessionId: state.activeSessionId, studyId: state.activeProjectId, memoryMode: state.sessionDetail?.memoryMode ?? "confirm_first",
    consentVersion: state.sessionDetail?.consentVersion, memberRole: session.member.role, readOnly: session.member.read_only === true,
    onMemoryModeChanged: result => {
      if (!contextCurrent()) return;
      const detail = current.current.sessionDetail;
      if (detail?.sessionId === result.sessionId) dispatch({ type: "PATCH", patch: { sessionDetail: { ...detail, ...result },
        sessions: current.current.sessions.map(item => item.sessionId === result.sessionId ? { ...item, ...result } : item) } });
    },
    onMemoryChanged: memoryChanged, onAuthLost: error => { if (renderedGeneration === generation.current && alive.current) authLostRef.current(error); },
    onOpenEvidence: source => {
      if (!contextCurrent() || !validId(source.studyId) || !validId(source.reportId) || !validSectionParam(source.nodeId)) return;
      contextChange();
      dispatch({ type: "SELECT_PROJECT", projectId: source.studyId });
      dispatch({ type: "PATCH", patch: { memoryDrawerOpen: false } });
      propsRef.current.onNavigate(researchPath(new URLSearchParams({ project: source.studyId, job: source.reportId, tab: "outline", section: source.nodeId }).toString()));
    },
  };
  const reportJobId = state.reader.jobId;
  const reportContextCurrent = () => contextCurrent() && renderedReader === readerEpoch.current && reportJobId === current.current.reader.jobId;
  const originKey = originEpoch.current;
  const originState = originStatus?.key === originKey ? originStatus.state : undefined;
  // The owner endpoint spans projects. Resolve the URL context before mounting
  // a reader, even when navigation retains the same report identifier.
  const linkedProject = params.projectId || params.legacyStudyId;
  // An explicit project can bind an owner read before session verification.
  // Session-only links need the detail first. Draft actions still require canPrefill().
  const conflictingSession = !!params.projectId && !!params.sessionId && conflictingSessionProject(state);
  const contextPending = conflictingSession || (linkedProject && linkedProject !== state.activeProjectId)
    || (params.sessionId && (params.sessionId !== state.activeSessionId || (!linkedProject && !sessionReady)))
    || (params.legacyConversationId && linkedConversation?.id !== params.legacyConversationId);
  const originJob: OwnerReport | undefined = contextPending ? undefined : state.reader.job;
  const expectedStudy = linkedProject || (params.sessionId ? state.activeProjectId : params.legacyConversationId && linkedConversation?.storageStudyId);
  const outsideProject = !!originJob && (expectedStudy
    ? originJob.studyId !== expectedStudy || (!!originJob.projectId && originJob.projectId !== expectedStudy)
    : !!params.sessionId && !!originJob.projectId);
  const canOpenOrigin = !!originJob && originJob.status === "complete" && (!originJob.deleteState || originJob.deleteState === "none")
    && !originJob.reportArchived && !originJob.reportExpired
    && !props.deletedReports.has(originJob.reportId || originJob.id) && !state.reader.error;
  async function openReportOrigin() {
    if (!canOpenOrigin || !originJob || !propsRef.current.available || writeLock.current || turnUncertain() || !reportContextCurrent() || originState === "loading") return;
    const key = originEpoch.current, epoch = generation.current;
    if (originFlight.current === key) return;
    originFlight.current = key;
    const stillReading = () => reportContextCurrent() && key === originEpoch.current && current.current.reader.open && propsRef.current.available
      && !writeLock.current && !turnUncertain() && !propsRef.current.deletedReports.has(originJob.reportId || originJob.id);
    setOriginStatus({ key, state: "loading" });
    try {
      const source = await request(signal => agentApi.getReportOrigin(originJob.studyId, originJob.id, signal));
      if (!stillReading()) return;
      if (!source) { setOriginStatus({ key, state: "missing" }); return; }
      // Verify the session through the existing owner-authorized session endpoint.
      const target = await request(signal => agentApi.getSession(source.sessionId, signal));
      if (!stillReading()) return;
      if (target.studyId !== source.projectId || target.sessionId !== source.sessionId) {
        setOriginStatus({ key, state: "missing" }); return;
      }
      // Load the source cards with its verified detail before changing routes.
      // A route render must not leave an adopted detail without its history cards.
      const sourceCards = await request(signal => agentApi.listSessionResearchCards(source.sessionId, signal));
      if (!stillReading()) return;
      const selected = current.current;
      const changing = selected.activeSessionId !== source.sessionId || selected.activeProjectId !== source.projectId;
      if (changing && !selectSession(target)) return;
      if (cleared.current || epoch !== generation.current || originFlight.current !== key
        || current.current.activeProjectId !== source.projectId || current.current.activeSessionId !== source.sessionId) return;
      setOriginStatus(null); setDefaultReaderOpen(false); routeConversation.current = undefined;
      dispatch({ type: "READER", patch: { open: false, fullscreen: false, mobilePane: "chat" } });
      applySessionDetail(target);
      dispatch({ type: "PATCH", patch: { sessionLoading: false, researchCardsLoading: false,
        researchCards: sourceCards.cards.filter(card => card.sessionId === source.sessionId && !supersededCards.current.has(card.callId)) } });
      setOriginTarget({ sessionId: source.sessionId, callId: source.callId });
      if (!changing) navigateContext(source.projectId, source.sessionId);
    } catch (error) {
      if (stillReading() && !isAgentAbortError(error)) setOriginStatus({ key, state: error instanceof AgentApiError && error.status === 404 ? "missing" : "error" });
    } finally {
      if (originFlight.current === key) originFlight.current = null;
      setOriginStatus(old => old?.key === key && old.state === "loading" ? null : old);
    }
  }
  function newQuestionFromReport() {
    if (!canOpenOrigin || !originJob || !canWrite() || writeLock.current || turnUncertain() || !reportContextCurrent()) return;
    setDefaultReaderOpen(false);
    const selected = current.current;
    if (selected.activeProjectId !== originJob.studyId || selected.activeSessionId || routeConversation.current) {
      routeConversation.current = undefined;
      selectProject(originJob.studyId);
    } else if (params.overview) navigateContext(originJob.studyId);
    else closeReader();
    hideReader();
    focusComposer();
  }
  useEffect(() => {
    if (!originTarget || originTarget.sessionId !== state.activeSessionId || state.researchCardsLoading) return;
    if (!state.researchCards.some(card => card.callId === originTarget.callId)) return;
    const history = splitRef.current?.querySelector<HTMLElement>(".wb-message-history");
    const target = Array.from(history?.querySelectorAll<HTMLElement>("[data-call-id]") ?? [])
      .find(element => element.dataset.callId === originTarget.callId);
    if (target && history && !history.hidden) {
      const viewport = history.getBoundingClientRect(), item = target.getBoundingClientRect();
      if (item.bottom > viewport.bottom || item.height > viewport.height) history.scrollTop += item.bottom - viewport.bottom;
      else if (item.top < viewport.top) history.scrollTop += item.top - viewport.top;
      target.focus({ preventScroll: true }); setOriginTarget(null);
    }
  }, [originTarget, state.activeSessionId, state.researchCards, state.researchCardsLoading, params.overview, overviewDismissed]);
  function prefillFromReport(referenceProject: string | undefined, projectId: string | undefined, apply: (target: string | null) => void) {
    if (!parseAgentResearchParams(propsRef.current.researchSearch).overview) { apply(current.current.activeProjectId); focusComposer(); return; }
    if (writeLock.current) return;
    const selected = current.current, reader = selected.reader;
    const target = [referenceProject, projectId, reader.job?.studyId].find(id => id && selected.projects.some(project => project.id === id)) || null;
    if (target !== selected.activeProjectId) {
      contextChange(); dispatch({ type: "SELECT_PROJECT", projectId: target });
      dispatch({ type: "READER", patch: { ...reader, projectJobs: [], projectJobsStatus: undefined } });
    }
    routeConversation.current = undefined;
    if (target) {
      const query = new URLSearchParams({ project: target });
      if (reader.jobId) { query.set("job", reader.jobId); query.set("tab", reader.tab); if (reader.sectionId) query.set("section", reader.sectionId); }
      setOverviewDismissed(false);
      propsRef.current.onNavigate(researchPath(query.toString()));
    } else setOverviewDismissed(true);
    apply(target); focusComposer();
  }

  const prefillDisabled = !canPrefill() || nature.preparing || nature.uncertain;
  const reportAgent: WorkbenchReportPanelAgentProps = {
    defaultStructured: true, askDisabled: prefillDisabled,
    enabled: true, projectId: state.activeProjectId ?? undefined, memberRole: session.member.role, readOnly: session.member.read_only === true, notesApi,
    activeTab: state.reader.tab, activeSectionId: state.reader.sectionId,
    onTabChange: tab => { if (!reportContextCurrent()) return; dispatch({ type: "READER", patch: { tab } }); propsRef.current.onNavigate(pathForReader({ tab })); },
    onSelectSection: reference => {
      if (!reportContextCurrent() || (!params.overview && reference.studyId && reference.studyId !== current.current.activeProjectId)
        || !reference.sectionId || !validSectionParam(reference.sectionId)) return;
      dispatch({ type: "READER", patch: { sectionId: reference.sectionId, knownSections: upsertReference(current.current.reader.knownSections, reference) } });
      propsRef.current.onNavigate(pathForReader({ sectionId: reference.sectionId }));
    },
    onAskAgentAboutSection: payload => {
      if (!reportContextCurrent() || !canPrefill() || nature.preparing || (!params.overview && payload.reference.studyId && payload.reference.studyId !== current.current.activeProjectId)) return;
      prefillFromReport(payload.reference.studyId, undefined, projectId => {
        dispatch({ type: "ADD_REFERENCE", reference: { ...payload.reference, studyId: projectId || undefined } });
        const text = current.current.composer.text;
        dispatch({ type: "COMPOSER", patch: { text: text.trim() ? `${text.trimEnd()}\n${payload.promptDraft}` : payload.promptDraft } });
        setComposerNotice("已加入输入框");
      });
    },
    onDeriveSubResearch: payload => {
      if (!reportContextCurrent() || !canPrefill() || nature.preparing || (!params.overview && ((payload.projectId && payload.projectId !== current.current.activeProjectId)
        || (payload.sourceReference?.studyId && payload.sourceReference.studyId !== current.current.activeProjectId)))) return;
      prefillFromReport(payload.sourceReference?.studyId, payload.projectId, projectId => {
        dispatch({ type: "PATCH", patch: { localDraftResearchCard: { projectId: projectId || "", query: payload.queryDraft, days: payload.days ?? 30 }, localDraftComposer: undefined } });
        dispatch({ type: "COMPOSER", patch: { selectedSkill: "research_query" } });
        if (payload.sourceReference) dispatch({ type: "ADD_REFERENCE", reference: { ...payload.sourceReference, studyId: projectId || undefined } });
        setComposerNotice("已加入输入框");
      });
    },
    onNotesChanged: () => { /* The Notes client is authoritative; the next turn retrieves fresh notes. */ },
    onAuthLost: error => { if (renderedGeneration === generation.current && alive.current) authLostRef.current(error); },
  };
  const slotProps: WorkbenchAgentReportSlotProps = {
    onFullscreen: () => { if (reportContextCurrent()) dispatch({ type: "READER", patch: { fullscreen: !state.reader.fullscreen, open: true } }); }, readerFullscreen: state.reader.fullscreen,
    api: readerApi, available: props.available, job: originJob, jobId: state.reader.jobId, outsideProject,
    jobs: contextPending ? [] : state.reader.projectJobs.filter(job => job.studyId === state.activeProjectId && !props.deletedReports.has(job.reportId || job.id)),
    error: state.reader.error ?? (conflictingSession
      ? { kind: "missing", message: "会话与项目不匹配。请从本人报告总览打开。", retryable: false } : undefined),
    context: outsideProject || contextPending ? "本人报告" : [state.projects.find(project => project.id === state.activeProjectId)?.name || "未归入项目的对话", legacyContext || state.sessionDetail?.title].filter(Boolean).join(" · "),
    deleted: !!state.reader.jobId && props.deletedReports.has(state.reader.job?.reportId || state.reader.jobId), onClose: () => { if (reportContextCurrent()) closeReader(); },
    returnLabel: "收起报告", onSource: canOpenOrigin ? () => void openReportOrigin() : undefined,
    sourcePending: originState === "loading" || busy || turnUncertain(),
    sourceNotice: originState === "missing" ? "未找到可打开的生成对话。" : originState === "error" ? "来源对话查询失败，请重试。" : undefined,
    onNewQuestion: !outsideProject && originState === "missing" && canWrite() ? newQuestionFromReport : undefined,
    onSelect: id => { if (reportContextCurrent()) openReport(id); }, onRetry: () => { if (reportContextCurrent()) setRevision(value => value + 1); },
    onCopy: () => { if (reportContextCurrent()) void navigator.clipboard?.writeText(`${window.location.origin}${window.location.pathname}#${pathForReader({})}`).catch(() => undefined); }, agent: reportAgent,
  };
  const { reports, exampleReports } = useReportReferences(slotProps.jobs, state);
  const pauseSend = usagePaused(state, composerInput(state.composer));
  const pendingTurn = !!state.activeSessionId && pendingTurnOpRef.current.has(state.activeSessionId);
  const selectionBusy = prefillDisabled || localFiles.uploading ||
    isTurnStreaming(state.activeTurn) || hasActiveServerTurn();
  useEffect(() => {
    const draft = props.initialSelection;
    const active = current.current.activeSessionId;
    const awaitingTurn = !!active && pendingTurnOpRef.current.has(active);
    if (props.floating && (!canPrefill() || selectionBusy)) draft?.question?.defer();
    if (active && (pendingNatureRef.current.has(active) || (!props.floating && awaitingTurn))) {
      if (draft && !draft.question) appliedSelection.current = draft.id;
      return;
    }
    if (!draft || appliedSelection.current === draft.id || !canWrite()) return;
    if (nature.uncertain || foreignPendingProject() !== undefined || (active && current.current.quarantinedSessions.has(active))) return;
    if (!draft.question && (!sessionConfirmed(current.current) || (!awaitingTurn && !canPrefill()))) return;
    if (draft.reference.studyId && draft.reference.studyId !== current.current.activeProjectId) return;
    const question = draft.question;
    if (!question) {
      if (awaitingTurn) {
        // Add to the local draft only. The pending turn owns a separate copy
        // of its input and must retain its lookup arguments and original key.
        dispatch({ type: "PATCH", patch: { composer: { ...current.current.composer,
          references: upsertReference(current.current.composer.references, draft.reference) } } });
      } else dispatch({ type: "ADD_REFERENCE", reference: { ...draft.reference } });
      appliedSelection.current = draft.id;
      setComposerNotice(awaitingTurn ? "已放入选文，核实原请求后可继续编辑。" : props.floating ? "" : "已放入选文，请输入问题后发送。");
      focusComposer();
      return;
    }
    appliedSelection.current = draft.id;
    if (!props.floating || question.status === "accepted") return;
    if (question.status === "pending" || hasComposerDraft(current.current.composer) ||
        selectionBusy || !canPrefill()) {
      question.defer();
      setPendingSelectionId(draft.id);
      return;
    }
    // dispatch updates current synchronously. Keep both pieces in the composer
    // until the regular send path acknowledges success, including on failure.
    if (!question.accept()) return;
    dispatch({ type: "COMPOSER", patch: { text: question.text, references: upsertReference(current.current.composer.references,draft.reference) } });
    setComposerNotice("");
    void sendTurn();
  }, [props.initialSelection, props.available, session.member.role, state.activeProjectId, quarantined, pendingTurn, sessionReady, selectionBusy, dispatch]);
  function handlePendingQuestion(append: boolean) {
    const draft = props.initialSelection;
    if (!draft?.question || draft.id !== pendingSelectionId || !canWrite() ||
        (append && (selectionBusy || !canPrefill())) || !draft.question.accept()) return;
    setPendingSelectionId(undefined);
    if (!append) return;
    const { text, references } = current.current.composer;
    dispatch({ type: "COMPOSER", patch: { text: [text, draft.question.text].filter(Boolean).join("\n\n"),
      references: upsertReference(references,draft.reference) } });
    setComposerNotice("已追加选文和问题，请核对后发送。");
    focusComposer();
  }
  function queueNaturePreparation(conflictEpoch?: number) {
    const selected = current.current;
    if (!canWrite() || !selected.activeProjectId || !natureSkillRequest(selected.composer.text, selected.composer.selectedSkill)?.query) return;
    if (nature.previewBlocked) { setProjectContinuation(null); return; }
    // The same conflict can outlive multiple submissions, even of identical text.
    setProjectContinuation({ questionRevision: questionRevision.current, conflictEpoch, judgmentSelection: nature.judgmentSelection, previewIntent: conflictEpoch === undefined ? undefined : Symbol(), projectId: selected.activeProjectId, sessionId: selected.activeSessionId, context: contextEpoch.current,
      generation: generation.current, loginGeneration: props.sessionValidation?.loginGeneration, draft: JSON.stringify(selected.composer) });
  }
  useEffect(() => {
    if (!projectContinuation) return;
    const selected = current.current;
    if (cleared.current || !memberWritable(session.member) || projectContinuation.generation !== generation.current || projectContinuation.context !== contextEpoch.current
      || projectContinuation.loginGeneration !== props.sessionValidation?.loginGeneration
      || selected.activeProjectId !== projectContinuation.projectId || projectContinuation.sessionId !== null && selected.activeSessionId !== projectContinuation.sessionId
      || questionRevision.current !== projectContinuation.questionRevision
      || JSON.stringify(selected.composer) !== projectContinuation.draft) { setProjectContinuation(null); return; }
    // Judgment picks live outside the composer. Recovery must never revive
    // a send made before a failed collection read or a changed selection.
    if (nature.previewBlocked || projectContinuation.judgmentSelection !== nature.judgmentSelection) {
      setProjectContinuation(null); return;
    }
    const waitingFor = projectContinuation.conflictEpoch;
    if (waitingFor !== undefined) {
      if (!materials.error && materials.conflictEpoch === waitingFor) return;
      if (materials.resolvedConflictEpoch !== waitingFor || materials.resolvedPreviewIntent !== projectContinuation.previewIntent) {
        setProjectContinuation(null); return;
      }
    }
    // Explicit project assignment supports retry/merge before its first receipt.
    // A failed send must not resume on a later background refresh.
    if (materials.error || materials.conflict) {
      if (!projectContinuation.allowMaterialRepair) setProjectContinuation(null);
      return;
    }
    // A moved conversation must finish its authoritative detail/material read first.
    if (!props.available || !sessionReady || busy || writeLock.current) return;
    if (!selected.activeSessionId) {
      if (projectContinuation.phase) return;
      const intent = projectContinuation;
      setProjectContinuation({ ...intent, phase: "creating" });
      void perform(async signal => { await ensureSession(signal); }, () => {
        setProjectContinuation({ ...intent, phase: "failed" });
      });
      return;
    }
    // The receipt ref can be ready one render before loading clears. sendTurn
    // still rejects that render, so keep the intent until both agree.
    if (!materials.ready || !materials.isReady() || !moveConfirmed()) return;
    if (materials.loading) {
      if (projectContinuation.allowMaterialRepair || !projectContinuation.sessionId)
        setProjectContinuation({ ...projectContinuation, sessionId: selected.activeSessionId, allowMaterialRepair: false });
      return;
    }
    setProjectContinuation(null);
    void sendTurn();
  }, [projectContinuation, nature.previewBlocked, nature.judgmentSelection, props.available, props.sessionValidation?.loginGeneration, session.member.role, state.activeProjectId, sessionReady, materials.loading,
    materials.ready, materials.version, materials.error, materials.conflict, materials.conflictEpoch, materials.resolvedConflictEpoch, materials.resolvedPreviewIntent,
    busy, state.composer, state.activeSessionId, state.pendingSessionMoves]);
  const composerTurnId = isTurnStreaming(state.activeTurn) ? state.activeTurn?.turnId
    : state.sessionDetail?.turns?.find(turn => turn.state === "prepared" || turn.state === "running")?.turnId;
  const showOverview = !props.floating && params.overview && !overviewDismissed;
  const readerOpen = !props.floating && (state.reader.open || defaultReaderOpen);
  const readerDrawer = readerOpen && viewportWidth < 1280;
  useDrawerFocus(layout, state, readerDrawer, cleared, dispatch, closeReader);
  if (state.authClearedNotice) return <section className="wb-agent-workspace"><p role="status">{state.authClearedNotice}</p></section>;
  function showReader() {
    if (readerOpen) return;
    if (state.reader.jobId) openReport(state.reader.jobId, state.reader.sectionId);
    else dispatch({ type: "READER", patch: { open: true, mobilePane: "reader" } });
  }
  const mobileTabs = !props.floating && <div className="wb-agent-mobile-tabs" aria-label="工作区面板">
    <button aria-pressed={!readerOpen && !state.drawerOpen} onClick={closeReader}>对话</button>
    <button aria-controls={readerId} aria-pressed={readerOpen && nature.panelProps.activeTab === "当前成果"} onClick={() => {
      showReader(); nature.panelProps.onTabChange?.("当前成果");
    }}>成果</button>
    <button aria-controls={readerId} aria-pressed={readerOpen && nature.panelProps.activeTab === "项目资料"} onClick={() => {
      dispatch({ type: "READER", patch: { open: true, mobilePane: "reader" } });
      nature.panelProps.onTabChange?.("项目资料");
    }}>资料</button>
  </div>;
  const foreignProject = foreignPendingProject();
  const uncertain = nature.uncertain || foreignProject !== undefined || turnUncertain() || state.activeTurn?.failure?.category === "status_unknown" || reconciling;
  const projectSettings = state.activeProjectId ? state.projectSettingsById[state.activeProjectId] ?? DEFAULT_PROJECT_SETTINGS : DEFAULT_PROJECT_SETTINGS;
  const sourceIssue = disabledSourceIssue(state.composer.references) || (blockedSourceAttempt?.projectId === state.activeProjectId
    && blockedSourceAttempt.sessionId === state.activeSessionId ? disabledSourceIssue(blockedSourceAttempt.references) : null);
  const exampleProject = state.projects.find(project => project.id === state.activeProjectId);
  function invalidateIndex(clearSummaries = false, checkProject: string | null = null) {
    readVersions.current.index++;
    const stale = indexFlight.current;
    indexFlight.current = null;
    indexReady.current = false;
    stale?.controller.abort();
    if (clearSummaries) dispatch({ type: "PATCH", patch: { sessions: [], sessionsLoading: false, projectsLoading: false } });
    if (propsRef.current.available) void loadIndex(checkProject);
  }
  const renameSession = (id: string, title: string) => perform(async signal => { const item = await request(next => agentApi.renameSession(id, title, next), signal); const detail = current.current.sessionDetail;
    dispatch({ type: "PATCH", patch: { sessions: current.current.sessions.map(old => old.sessionId === id ? item : old), ...(detail?.sessionId === id ? { sessionDetail: { ...detail, ...item } } : {}) } }); invalidateIndex(); });
  async function moveSession(target: AgentSession, projectId: string | null, newProjectName?: string) {
    const selected = current.current;
    const confirmed = selected.activeSessionId === target.sessionId && sessionConfirmed(selected);
    const currentOwner = confirmed ? selected.activeProjectId : target.studyId;
    const naturePending = pendingNatureRef.current.get(target.sessionId);
    const foreignProject = confirmed ? foreignPendingProject() : undefined;
    const localTurn = pendingTurnOpRef.current.get(target.sessionId);
    const localFailures = Object.values(unresolvedBySessionRef.current.get(target.sessionId) ?? {}).some(failure => failure.projectId === undefined || failure.projectId === currentOwner);
    const canReturn = confirmed && foreignProject !== undefined && projectId === foreignProject && !newProjectName
      && !(naturePending && naturePending.projectId === currentOwner) && !(localTurn && localTurn.projectId === currentOwner) && !localFailures;
    if (selected.quarantinedSessions.has(target.sessionId) || !canWrite() || writeLock.current || (!canReturn && (turnUncertain() || !!naturePending
      || pendingTurnOpRef.current.has(target.sessionId) || unresolvedBySessionRef.current.has(target.sessionId))))
      throw new Error("请等待当前操作完成后再移动对话。");
    const epoch = generation.current, context = contextEpoch.current;
    let moveAttemptId: string | undefined;
    writeLock.current = true; setBusy(true);
    try {
      let project = current.current.projects.find(item => item.id === projectId);
      if (projectId !== null && !project && !newProjectName) throw new Error("请选择一个可用项目。");
      if (newProjectName) {
        if (newMoveProject.current?.sessionId !== target.sessionId || newMoveProject.current.name !== newProjectName)
          newMoveProject.current = { sessionId: target.sessionId, name: newProjectName, key: crypto.randomUUID() };
        const attempt = newMoveProject.current;
        project = attempt.project ?? await request(() => api.createStudy(newProjectName, "", attempt.key));
        if (cleared.current || epoch !== generation.current || context !== contextEpoch.current) return;
        attempt.project = project;
        dispatch({ type: "PATCH", patch: { projects: [...current.current.projects.filter(item => item.id !== project!.id), project] } });
      }
      const destination = project?.id ?? null;
      if (destination === currentOwner) return;
      if (!canReturn) {
        moveAttemptId = crypto.randomUUID();
        dispatch({ type: "RECORD_SESSION_MOVE", sessionId: target.sessionId, sourceProjectId: currentOwner, targetProjectId: destination, attemptId: moveAttemptId });
      }
      const item = await request(signal => agentApi.moveSession(target.sessionId, destination, signal, currentOwner));
      if (cleared.current || epoch !== generation.current || context !== contextEpoch.current) return;
      sessionCheckVersions.current.set(item.sessionId, (sessionCheckVersions.current.get(item.sessionId) ?? 0) + 1);
      dispatch({ type: "PATCH", patch: { sessions: current.current.sessions.map(old => old.sessionId === item.sessionId ? item : old),
        collapsedProjectIds: new Set([...current.current.collapsedProjectIds].filter(id => id !== destination)) } });
      const active = current.current.activeSessionId === item.sessionId;
      if (active) contextChange();
      // A return for an unresolved request must restore the original project's
      // snapshot, not move the current project's separate draft over it.
      if (canReturn) dispatch({ type: "SELECT_SESSION", sessionId: item.sessionId, projectId: destination });
      else {
        const move = current.current.pendingSessionMoves[item.sessionId];
        if (move && move.attemptId === moveAttemptId) materials.recordMove(item.sessionId, move.snapshot.references);
        dispatch({ type: "MOVE_SESSION_DRAFT", sessionId: item.sessionId, projectId: destination });
      }
      if (active) {
        navigateContext(destination, item.sessionId);
        // Normally the new URL reloads the session. If it already names the
        // destination, trigger the same read without waiting for navigation.
        if (destination === (params.projectId ?? null)) setSessionScopeRevision(value => value + 1);
      }
      setMoveNotice(project ? `已移入项目「${project.name}」` : "对话已移出项目。"); setSourcesOpen(false);
      invalidateIndex();
      return item;
    } catch (error) {
      if (!cleared.current && epoch === generation.current && moveAttemptId) {
        if (error instanceof AgentApiError && [400, 404, 409].includes(error.status))
          dispatch({ type: "CLEAR_SESSION_MOVE", sessionId: target.sessionId, attemptId: moveAttemptId });
        else dispatch({ type: "SESSION_MOVE_UNKNOWN", sessionId: target.sessionId, attemptId: moveAttemptId });
      }
      if (error instanceof AgentApiError && error.status === 409) {
        invalidateIndex();
        throw new Error("对话正在处理回答或已归档，或项目归属已变更。请核对当前状态后重试。");
      }
      throw new Error(localizedRequestMessage(error, "移动失败，请重试；也可刷新侧栏确认当前归属。"));
    } finally {
      if (!cleared.current && epoch === generation.current && context === contextEpoch.current) { writeLock.current = false; if (alive.current) setBusy(false); }
    }
  }
  async function assignInlineProject(projectId: string | null, newProjectName?: string) {
    const selected = current.current;
    if (inlineProjectFlight.current || !canEditComposer() || selected.activeProjectId
      || !natureSkillRequest(selected.composer.text, selected.composer.selectedSkill)
      || !confirmProjectChange(projectId ?? "new-project")) return;
    const token = Symbol(), epoch = generation.current, context = contextEpoch.current, source = selected.composer;
    inlineProjectFlight.current = token; setInlineProjectBusy(true); setInlineProjectError("");
    try {
      let destination = projectId;
      if (selected.activeSessionId) {
        const target = selected.sessionDetail;
        if (!target || target.sessionId !== selected.activeSessionId) return;
        const moved = await moveSession(target, destination, newProjectName);
        if (!moved || !moved.studyId || cleared.current || epoch !== generation.current
          || current.current.activeSessionId !== moved.sessionId || current.current.activeProjectId !== moved.studyId
          || current.current.composer !== source) return;
        destination = moved.studyId;
      } else {
        if (selected.draftId) throw new Error("请先确认当前对话的创建状态，再选择项目。");
        if (newProjectName) {
          if (inlineNewProject.current?.name !== newProjectName)
            inlineNewProject.current = { name: newProjectName, key: crypto.randomUUID() };
          const attempt = inlineNewProject.current;
          writeLock.current = true; setBusy(true);
          const project = attempt.project ?? await request(() => api.createStudy(newProjectName, "", attempt.key));
          attempt.project = project; destination = project.id;
          dispatch({ type: "PATCH", patch: { projects: [...current.current.projects.filter(item => item.id !== project.id), project] } });
        }
        if (!destination || !current.current.projects.some(item => item.id === destination)) throw new Error("请选择一个可用项目。");
        if (current.current.parkedDrafts.some(item => item.projectId === destination && item.page === "new"
          && (item.draftId || hasComposerDraft(item.composer)))) throw new Error("该项目有未发送的新对话草稿，请先处理后再继续。");
        writeLock.current = false;
        contextChange();
        dispatch({ type: "ASSIGN_DRAFT_PROJECT", projectId: destination });
        navigateContext(destination, undefined, true);
        if (newProjectName) invalidateIndex();
      }
      const next = current.current;
      if (next.activeSessionId && next.retainedSessionDrafts[next.activeSessionId]?.drafts.length) { focusComposer(); return; }
      if (!nature.previewBlocked && natureSkillRequest(next.composer.text, next.composer.selectedSkill)?.query) {
        setProjectContinuation({ questionRevision: questionRevision.current, judgmentSelection: nature.judgmentSelection, projectId: destination, sessionId: next.activeSessionId, context: contextEpoch.current,
          generation: generation.current, loginGeneration: props.sessionValidation?.loginGeneration, allowMaterialRepair: true, draft: JSON.stringify(next.composer) });
      }
      focusComposer();
    } catch (error) {
      if (!cleared.current && epoch === generation.current && context === contextEpoch.current && !isAgentAbortError(error))
        setInlineProjectError(localizedRequestMessage(error, "项目归属未完成，请重试。"));
    } finally {
      if (inlineProjectFlight.current === token) {
        inlineProjectFlight.current = null; setInlineProjectBusy(false);
        if (epoch === generation.current && context === contextEpoch.current) { writeLock.current = false; setBusy(false); }
      }
    }
  }
  const returnToReportList = () => {
    nature.showHistory();
    setDefaultReaderOpen(true);
    const { job } = current.current.reader;
    if (projectJobsRequest.current && job?.status === "complete" && job.studyId === current.current.activeProjectId) {
      returnedDuringRead.current = job.id;
    }
    refreshProjectJobs();
    dispatch({ type: "READER", patch: { jobId: undefined, job: undefined, error: undefined, open: true, fullscreen: false } });
    props.onNavigate(pathForReader({}, true));
  };
  const openSources = () => { if (propsRef.current.available) setSourcesOpen(true); };
  const selectionPreviewSlot = selectionPreviewFor(props, state);
  const draft = props.initialSelection;
  const selectionLength = props.floating && props.available && draft?.reference.kind === "public_selection"
    && state.composer.references.some(ref => ref.id === draft.reference.id)
    ? Array.from(draft.quote).length : undefined;
  const suggestions = selectionLength && !state.composer.text && !state.composer.selectedSkill
    ? <SelectionSuggestions disabled={!canEditComposer() || !!composerTurnId} onChoose={text => {
      if (!canEditComposer() || current.current.composer.text) return;
      setComposerNotice("");
      dispatch({ type: "COMPOSER", patch: { text } });
      textareaRef.current?.focus();
    }} /> : null;
  const fileProps = { dialogs, state, localFiles, localFilesApi, dispatch: dispatchFileDraft, setComposerNotice, prefillDisabled };
  return <section className={`wb-agent-workspace${state.drawerOpen ? " wb-agent-drawer-open" : ""}`} aria-label="个人 Agent 研究工作区"
    style={{ ...sidebarWidth.style, ...readerWidth.style }} data-reader-open={readerOpen} data-reader-fullscreen={state.reader.fullscreen} data-sidebar-collapsed={sidebarCollapsed && !state.drawerOpen}
    data-mobile-pane={state.reader.mobilePane} data-memory-open={state.memoryDrawerOpen}>
    {!props.floating && <>
    <button className="wb-agent-drawer-backdrop" hidden={!state.drawerOpen} tabIndex={-1} aria-label="关闭项目抽屉" onClick={() => dispatch({ type: "PATCH", patch: { drawerOpen: false } })} />
    <aside id={sidebarId} ref={sidebarRef} className="wb-agent-sidebar" aria-label="项目与对话" role={state.drawerOpen ? "dialog" : undefined} aria-modal={state.drawerOpen || undefined} tabIndex={-1} inert={state.memoryDrawerOpen || (readerDrawer && !state.drawerOpen) || (viewportWidth < 1024 && !state.drawerOpen)}>
      <WorkbenchAgentSessionList pagination={pagination} state={state} evidenceCounts={nature.evidenceCounts} memberRole={session.member.role} readOnly={session.member.read_only === true} disabled={!props.available} busy={busy} collapsed={sidebarCollapsed && !state.drawerOpen} onToggleSidebar={() => setSidebarCollapsed(value => !value)}
        onSearch={searchQuery => dispatch({ type: "PATCH", patch: { searchQuery } })} onToggleProject={projectId => dispatch({ type: "TOGGLE_PROJECT", projectId })}
        onSelectProject={selectProject} onSelectSession={selectSession} onNewSession={startNewSession}
        onCreateProject={createProject}
        onRenameProject={(id, name) => perform(async signal => { const project = await request(() => api.renameStudy(id, name), signal); dispatch({ type: "PATCH", patch: { projects: current.current.projects.map(item => item.id === id ? project : item) } }); invalidateIndex(); }, error => dispatch({ type: "PATCH", patch: { projectsError: errorMessage(error) } }))}
        onDeleteProject={id => perform(async signal => {
          await request(() => api.deleteStudy(id), signal);
          nature.forgetProject(id);
          if (current.current.activeProjectId === id) selectProject(null);
          dispatch({ type: "FORGET_DRAFTS", projectId: id });
          dispatch({ type: "PATCH", patch: { projects: current.current.projects.filter(item => item.id !== id), sessions: current.current.sessions.filter(item => item.studyId !== id) } });
          invalidateIndex();
        }, error => dispatch({ type: "PATCH", patch: { projectsError: errorMessage(error) } }))}
        onRenameSession={renameSession}
        onMoveSession={item => { setSourcesOpen(false); setMovingSession(item); }}
        onDropSession={(item, projectId) => {
          const context = contextEpoch.current;
          void moveSession(item, projectId).catch(error => {
            if (!cleared.current && context === contextEpoch.current) setMoveNotice(errorMessage(error));
          });
        }}
        onDeleteSession={id => perform(async signal => {
          await request(next => agentApi.deleteSession(id, next), signal);
          if (current.current.activeSessionId === id) selectProject(current.current.activeProjectId);
          dispatch({ type: "FORGET_DRAFTS", sessionId: id });
          dispatch({ type: "PATCH", patch: { sessions: current.current.sessions.filter(item => item.sessionId !== id) } });
          invalidateIndex();
        })}
        onProjectSettings={id => { if (id !== state.activeProjectId) selectProject(id); setSourcesOpen(true); }}
        onMemory={openMemoryDrawer} onCloseDrawer={() => dispatch({ type: "PATCH", patch: { drawerOpen: false } })} />
    </aside>
    <WorkbenchWorkspaceResize width={sidebarWidth.width} onChange={sidebarWidth.change} label="调整左侧栏宽度" min={184} max={360} edge="left" unit="px" ariaControls={sidebarId} />
    </>}
    <div className="wb-agent-split" ref={splitRef} inert={state.drawerOpen || state.memoryDrawerOpen}>
      <main className="wb-agent-main" inert={readerDrawer}>{mobileTabs}
        {moveNotice && <p className="wb-agent-meta" role="status">{moveNotice}</p>}
        {Object.entries(confirmedSupersedes).filter(([, sessionId]) => sessionId === state.activeSessionId).map(([callId]) =>
          <p role="alert" key={callId}>原研究草案已确认执行，已保留原任务进度卡；请勿重复确认新草案以免二次扣费。草案：{callId}</p>)}
        {params.invalid && <p role="alert">链接包含无效参数，已忽略不安全的坐标。</p>}
        {showOverview && <><button className="wb-agent-drawer-toggle" aria-pressed={state.drawerOpen} aria-controls={sidebarId} onClick={() => dispatch({ type: "PATCH", patch: { drawerOpen: true } })}>项目与对话</button>
          <WorkbenchReportOverview api={readerApi} available={props.available} revision={revision} deletedReports={props.deletedReports}
            onOpen={(_conversation, jobId) => openReport(jobId)} onClose={closeReader} onSource={(conversation, job) => props.onNavigate(researchPath(new URLSearchParams({ conversation, ...(job ? { job } : {}) }).toString()))} onArchives={props.onArchives} /></>}
        <WorkbenchAgentConversation researchTurns={nature.researchTurns} state={state} hidden={showOverview} memberRole={session.member.role} readOnly={session.member.read_only === true} disabled={!props.available || uncertain || !sessionReady} busy={busy} legacyContext={legacyContext}
          sourcesDisabled={!props.available}
          floating={props.floating} sidebarId={sidebarId} readerId={readerId}
          onOpenLocalFile={openLocalFile}
          onStartNewSession={() => void startNewSession(current.current.activeProjectId)}
          onRestoreTurnQuestion={restoreTurnQuestion}
          knowledgeCount={[projectSettings.use_reports, projectSettings.use_notes, projectSettings.use_public_daily, projectSettings.use_global_memory].filter(Boolean).length} onAvailableSources={openSources} onRenameTitle={title => state.activeSessionId ? renameSession(state.activeSessionId, title) : Promise.resolve()}
          examples={props.floating ? suggestions : <WorkbenchAgentExamples key={`${state.activeProjectId}/${state.activeSessionId}`}
            projectName={state.activeProjectId ? state.projects.find(project => project.id === state.activeProjectId)?.name || state.activeProjectId : undefined}
            reports={exampleReports} draft={state.composer} disabled={prefillDisabled}
            status={state.projectsError || state.settingsError || state.reader.projectJobsStatus === "error" ? "error"
              : !exampleProject || state.settingsLoading || state.settingsSaving || !state.projectSettingsById[state.activeProjectId || ""] || state.reader.projectJobsStatus !== "ready" ? "loading"
              : projectSettings.use_reports ? "ready" : "excluded"}
            onProjects={() => {
              setSidebarCollapsed(false);
              dispatch({ type: "PATCH", patch: { drawerOpen: viewportWidth < 1024, searchQuery: "" } });
              requestAnimationFrame(() => {
                const sidebar = sidebarRef.current;
                (sidebar?.querySelector<HTMLElement>(".wb-agent-project-link") || sidebar?.querySelector<HTMLElement>('[aria-label="新建项目"]'))?.focus();
              });
            }}
          onSources={openSources} onRetry={() => setRevision(value => value + 1)}
            onDraft={draft => { if (contextCurrent() && canPrefill()) { dispatch({ type: "COMPOSER", patch: draft }); focusComposer(); } }} />}
          onOpenReport={openReport} readerOpen={readerOpen} onToggleReader={readerOpen ? closeReader : showReader}
          onToggleDrawer={() => dispatch({ type: "PATCH", patch: { drawerOpen: !state.drawerOpen } })}
          onNextFeedback={callId => prepareFeedback(callId)} onNextNotes={callId => prepareNotes(callId)} onReferenceNote={(callId, noteId) => prepareNotes(callId, noteId)}
          onRefresh={() => void refreshStatus()} onResend={() => void sendTurn()}
          onLoadEarlierTurns={() => void loadEarlierTurns()} onRefreshTurn={turnId => void refreshStatus(undefined, turnId)}
          chargeReader={props.available && session.authenticated && sessionReady && !reconciling && !sourceRevoked.current && !cleared.current
            && !props.routineRevalidating && !state.sessionError && !state.sessionFailure && memberWritable(session.member)
            ? { read: readCharge, scope: JSON.stringify([authzEpoch, props.sessionValidation?.loginGeneration, state.activeProjectId, state.activeSessionId]) }
            : undefined}
          onLoadTurnSources={loadTurnSources}
          onRefreshFailure={failure => { if (sessionConfirmed(current.current)) void refreshStatus(failure.key); }}
          onRetryUncertainTurn={sessionId => void retryUncertainTurn(sessionId)}
          onVoidSubmission={sessionId => void voidUncertainTurn(sessionId)}
          retryUsagePaused={input => usagePaused(state, input)}
          retryMaterials={materials.error || materials.conflict ? "blocked"
            : materials.loading || materials.pending || !materials.ready ? "syncing" : "ready"}
          composerTurnId={composerTurnId} onRetryTurn={turnId => void retryTerminalTurn(turnId)} onEditTurn={editTerminalTurn} onStopTurn={turnId => void cancelTurn(turnId)}
          onDismissFailure={failure => { if (sessionConfirmed(current.current) && failure.inspected && !reconciling && !writeLock.current && (failure.operationKind !== "turn" || !isTurnStreaming(current.current.activeTurn))) resolveFailure(failure); }}
          onRetrySupersede={failure => void retrySupersede(failure)} recoveryBusy={!props.available || !sessionReady || busy || reconciling}
          onPrepareResearch={(draft, card) => void prepareResearch(draft, card)} onConfirmResearch={(card, draft) => void confirmResearch(card, draft)} onRejectResearch={card => void rejectResearch(card)} onRefreshResearch={id => void refreshResearch(id)}
          onStartResearch={(draft, card) => void startResearch(draft, card)}
          deepMaterials={deepMaterials}
          privateResearchCards={privateCards.cards.map(card => <PrivateResearchCardView key={`${privateScope}:${card.callId}`} card={card}
            client={privateClient} disabled={!props.available || busy || !canWrite()} onChange={privateCards.add} />)}
          memoryProposalProps={proposalProps} renderMemoryProposal={props.renderMemoryProposal} />
        <div hidden={showOverview} className="wb-agent-composer-slot">{selectionPreviewSlot}
          <div className="wb-nature-composer-status">{nature.manifestCard}{nature.preparing && <p role="status">正在准备科研材料确认清单…</p>}
            {nature.notice && <p role="alert">{nature.notice}</p>}</div>
          <ComposerFiles {...fileProps} />
          {foreignProject !== undefined && <p role="status">该会话在原项目仍有待核实的请求，请将会话移回原项目后核实。 <button type="button" disabled={!sessionReady || busy || reconciling || !canWrite()} onClick={() => {
            const item = current.current.sessionDetail?.sessionId === current.current.activeSessionId
              ? current.current.sessionDetail : current.current.sessions.find(session => session.sessionId === current.current.activeSessionId);
            if (item) setMovingSession(item);
          }}>移回原项目</button></p>}
          {draft?.question && draft.id === pendingSelectionId && props.available && <div className="wb-agent-composer-notice wb-selection-pending">
            <strong>选文问题暂存中</strong>
            <p role="status">{draft.question.text}</p>
            <button type="button" disabled={selectionBusy} onClick={() => handlePendingQuestion(true)}>追加到草稿</button>
            <button type="button" onClick={() => handlePendingQuestion(false)}>放弃新问题</button>
          </div>}
          {quarantined && <p role="status">会话详情尚未确认，草稿已暂存。若加载失败，请刷新状态。</p>}
          {materials.loading && <p className="wb-agent-composer-notice" role="status">{materials.restoringSelection ? "正在恢复已选资料…" : "正在加载资料清单…"}</p>}
          {materials.error && <p className="wb-agent-composer-notice" role="status">{materials.error}<button type="button" onClick={materials.retry}>重试恢复已选资料</button></p>}
          {materials.conflict && <div role="status" className="wb-agent-composer-notice">
            <span>检测到会话资料已在其他位置更新</span>
            <span>请确认本次选择后再发送。</span>
            <span>当前会话资料：{materials.serverReferences.map(ref => ref.label).join("、") || "未选择资料"}</span>
            <button type="button" disabled={!materials.canResolve} onClick={() => materials.resolve("merge")}>合并双方资料</button>
            <button type="button" disabled={!materials.canResolve} onClick={() => materials.resolve("server")}>使用服务端当前资料</button>
            <button type="button" disabled={!materials.canResolve} onClick={() => materials.resolve("replace")}>替换为本草稿所选资料</button>
          </div>}
          {projectContinuation?.phase === "failed" && <p className="wb-agent-composer-notice" role="status">创建对话未确认，草稿已保留。
            <button type="button" disabled={busy || !canWrite()} onClick={() => setProjectContinuation(previous => previous && ({ ...previous, phase: undefined }))}>重试创建对话</button></p>}
          {sourceIssue &&
            <p role="status" className="wb-agent-composer-notice">{sourceIssue === "public"
              ? "本项目已关闭公开资料。请取消已选公开资料，或在“使用范围”主动开启后再发送；重试原问题可先重新编辑。"
              : "所选资料的当前来源尚未核实，请在“项目资料”刷新并核对后再发送，或取消该引用。草稿已保留。"}</p>}
          {pauseSend && state.pendingFailures[`turn:${state.activeSessionId}`]?.code !== "usage_pending" && <p role="status" className="wb-agent-composer-notice">{agentTurnErrorMessage("usage_pending")}</p>}
          {composerNotice && <p role="status" className="wb-agent-composer-notice">
            {composerNotice === resendAfterChoice && materials.ready && !materials.loading ? "资料已就绪，请重新发送草稿。" : composerNotice}
          </p>}
          {state.activeSessionId && state.retainedSessionDrafts[state.activeSessionId]?.projectId === state.activeProjectId
            && !!state.retainedSessionDrafts[state.activeSessionId]?.drafts.length && sessionReady && <p role="status" className="wb-agent-composer-notice">
            此对话还有一份保留草稿。<button type="button" disabled={!canEditComposer()} onClick={() => {
              if (!canEditComposer() || !current.current.activeSessionId) return;
              advanceDraft(); resetNature(); setProjectContinuation(null);
              materials.switchDraft(() => dispatch({ type: "RECOVER_SESSION_MOVE_DRAFT", sessionId: current.current.activeSessionId! })); focusComposer();
            }}>切换保留草稿</button></p>}
          {inlineGuideVisible &&
            <section className="wb-agent-inline-project" aria-label="选择项目保存本次成果" aria-busy={inlineProjectBusy}>
              <div className="wb-agent-inline-project-bar"><span>选择项目保存本次成果</span>
                <button type="button" disabled={!canEditComposer() || inlineProjectBusy} aria-expanded={inlineCreate}
                  onClick={() => { setInlineCreate(value => !value); setInlineProjectError(""); }}>新建项目</button></div>
              <form onSubmit={event => { event.preventDefault(); if (inlineCreate ? inlineProjectName.trim() : inlineProjectId)
                void assignInlineProject(inlineCreate ? null : inlineProjectId, inlineCreate ? inlineProjectName.trim() : undefined); }}>
                {inlineCreate ? <input aria-label="新项目名称" placeholder="新项目名称" maxLength={120} value={inlineProjectName}
                  disabled={!canEditComposer() || inlineProjectBusy} onChange={event => setInlineProjectName(event.target.value)} />
                  : <select aria-label="本次成果所属项目" value={inlineProjectId} disabled={!canEditComposer() || inlineProjectBusy}
                    onChange={event => setInlineProjectId(event.target.value)}><option value="">选择已有项目…</option>
                    {state.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select>}
                <button type="submit" disabled={!canEditComposer() || inlineProjectBusy || !(inlineCreate ? inlineProjectName.trim() : inlineProjectId)}>
                  {inlineProjectBusy ? "正在保存…" : inlineCreate ? "新建并继续" : "使用该项目"}</button>
                {pagination.hasMore && !inlineCreate && <button type="button" disabled={inlineProjectBusy || pagination.busy} onClick={pagination.more}>加载更多项目</button>}
              </form>
              {(inlineProjectError || pagination.error) && <p role="alert">{inlineProjectError || pagination.error}</p>}
            </section>}
          <div className="wb-agent-composer-scroll"><WorkbenchAgentComposer sendPaused={pauseSend} selectionLength={selectionLength} composer={state.composer} unverifiedPins={nature.unverifiedPins} memberRole={session.member.role} readOnly={session.member.read_only === true} disabled={!canEditComposer() || materials.loading}
          textDisabled={materials.loading || !props.available || sourceRevoked.current || cleared.current || busy || nature.preparing || (uncertain && !nature.retryMatches) || !sessionReady}
          revocationEditorEpoch={revocationEditorEpoch}
          floatingMode={props.floating ? state.sessionDetail?.messages.length ? "followUp" : "welcome" : undefined}
          onAvailableSources={props.floating ? openSources : undefined} sourcesDisabled={!props.available}
          settings={projectSettings} autoRetrieval={props.floating} natureSkills={!props.floating} onUpload={() => void openFileUpload(null)} localReferences={localFiles.files.filter(fileHasPublishedContent).map(fileReference)}
          streaming={!!composerTurnId} textareaRef={textareaRef} reports={reports} sections={state.reader.knownSections}
          onTextInput={editText}
          onChange={patch => {
            if (!canEditComposer()) return;
            cancelEditedPreview();
            dispatch({ type: "COMPOSER", patch });
          }} onSelectSkill={skill => {
            if (!canEditComposer()) return;
            dispatch({ type: "COMPOSER", patch: { selectedSkill: skill } });
          }} onAddReference={reference => { if (!canEditComposer()) return; if (reference.fileId && state.composer.excludedFileIds?.includes(reference.fileId)) { setComposerNotice("该文件已选择本轮略过，请先取消略过。"); return; } dispatch({ type: "ADD_REFERENCE", reference }); }} onSend={text => void sendTurn(undefined, text)} onCancelTurn={() => void cancelTurn(isTurnStreaming(state.activeTurn) ? undefined : composerTurnId)} /></div></div>
      </main>
      {!props.floating && <>
      <WorkbenchWorkspaceResize width={readerWidth.width} onChange={readerWidth.change} label="调整右侧报告栏宽度" min={30} max={62} step={2} shiftStep={5} edge="right" unit="%" containerWidth={() => splitRef.current?.getBoundingClientRect().width || window.innerWidth || 1280} className="wb-agent-reader-resizer" ariaControls={readerId} />
      <section ref={readerRef} className="wb-agent-reader" id={readerId} role={readerDrawer ? "dialog" : undefined} aria-modal={readerDrawer || undefined} aria-label="报告阅读面板" tabIndex={-1}><div className="wb-agent-mobile-tabs"><button onClick={closeReader}>回对话</button></div>
        <WorkbenchResearchArtifactsPanel {...nature.panelProps}
          renderEvidenceTools={() => <>
            {nature.panelProps.renderEvidenceTools?.()}
            {props.loadPaperGuard && props.available && readerOpen && nature.panelProps.activeTab === "项目资料"
              && state.activeProjectId && state.activeProjectId === nature.panelProps.projectId && session.read_binding
              && <WorkbenchPaperGuard project={state.activeProjectId} session={session} load={props.loadPaperGuard} />}
          </>}
          projectPicker={<WorkbenchProjectPicker projects={state.projects} pagination={pagination}
            loading={state.projectsLoading} error={state.projectsError} disabled={!props.available || busy}
            onRetry={() => void loadIndex()} onOpen={openProjectMaterials} onArchives={props.onArchives}
            onCreate={canWrite() ? name => createProject(name, openProjectMaterials) : undefined} />}
          onChooseSkill={skill => {
          if (!canEditComposer()) return;
          cancelEditedPreview();
          dispatch({ type: "COMPOSER", patch: { selectedSkill: skill } });
          if (readerDrawer || state.reader.fullscreen) closeReader();
          requestAnimationFrame(() => textareaRef.current?.focus());
        }} headerActions={<>
        {!readerDrawer && !state.reader.fullscreen && <button type="button" className="wb-reader-preset"
          aria-label={readerWidth.width >= 52 ? "均衡三栏" : "阅读优先"} title={readerWidth.width >= 52 ? "均衡三栏" : "阅读优先"}
          onClick={() => readerWidth.width >= 52 ? readerWidth.reset() : readerWidth.change(52)}>
          <Columns2 size={16} aria-hidden="true" />
        </button>}
        <button className="wb-agent-icon-button" aria-label={state.reader.fullscreen ? "退出全屏" : "全屏阅读"} title={state.reader.fullscreen ? "退出全屏" : "全屏阅读"} onClick={() => dispatch({ type: "READER", patch: { fullscreen: !state.reader.fullscreen, open: true } })}>{state.reader.fullscreen ? <Minimize2 size={17} aria-hidden="true" /> : <Maximize2 size={17} aria-hidden="true" />}</button>
        <button className="wb-agent-icon-button" aria-label="关闭报告栏" title="关闭报告栏" onClick={closeReader}><X size={18} aria-hidden="true" /></button></>}
          onOriginal={openLocalFile} onQuote={() => { if (readerDrawer) closeReader(); }} renderMarkdown={props.renderResearchMarkdown}
          renderReportPanel={() => props.renderReportPanel ? props.renderReportPanel(slotProps) : state.reader.jobId ? <WorkbenchReportPanel {...slotProps} onBack={returnToReportList} /> : null}
          reports={{ api: readerApi, projectId: state.activeProjectId, jobs: slotProps.jobs, status: state.reader.projectJobsStatus,
            onRetry: refreshProjectJobs, available: props.available, readOnly: !memberWritable(session.member), onOpen: openReport, onDeleted: props.onReportDeleted }} />
      </section>
      </>}
    </div>
    {!props.floating && <button className="wb-agent-reader-backdrop" hidden={!readerDrawer} tabIndex={-1} aria-label="关闭报告抽屉" onClick={closeReader} />}
    <button ref={memoryBackdropRef} className="wb-agent-memory-backdrop" hidden={!state.memoryDrawerOpen} tabIndex={-1} aria-label="关闭记忆抽屉" onClick={memoryPanelProps.onClose} />
    <div className="wb-agent-memory-drawer" ref={memoryDrawerRef} hidden={!state.memoryDrawerOpen} tabIndex={-1}>
      {state.memoryDrawerOpen && (props.renderMemoryPanel ? props.renderMemoryPanel(memoryPanelProps) : <WorkbenchMemoryPanel {...memoryPanelProps} />)}
    </div>
    {movingSession && <WorkbenchSessionProjectDialog pagination={pagination} title={movingSession.title} projects={state.projects} currentProjectId={state.sessionDetail?.sessionId === movingSession.sessionId ? state.sessionDetail.studyId : movingSession.studyId}
      onMove={async (projectId, newProjectName) => { await moveSession(movingSession, projectId, newProjectName); }} onClose={() => setMovingSession(null)} />}
    <WorkbenchMaterialsMenu {...{ dialogs, state, session, projectSettings, updateSettings }} setMovingSession={props.floating ? undefined : setMovingSession}
      available={props.available} disabled={busy || uncertain} />
    <WorkbenchFileDialogs {...fileProps} onReaderDenied={nature.onReaderDenied} {...{ rawNotesApi, canWrite, focusComposer }} floating={props.floating}
      onNotesChanged={() => { if (current.current.activeSessionId) void refreshSessionMessages(current.current.activeSessionId); }} />
  </section>;
}
