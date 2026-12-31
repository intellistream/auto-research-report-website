import { useResearchTurns } from "./workbench-research-turns";
import { BookOpen, FolderOpen, Link2, Plus, Upload } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentApiError, isAgentAbortError, type AgentClientAuthProvider, type StructuredReferenceChip } from "./workbench-agent-contracts";
import { currentCard, eligible, judgmentChanged, relationIds, refsFor, sameRefs, sameSelection } from "./workbench-skill-judgments";
import { NATURE_SKILLS, natureSkillRequest, type NatureSkillKey } from "./workbench-agent-skills";
import { isManifestRebuildError } from "./workbench-material-manifest-api";
import { accessLoss, LibraryPreviewApi, previewScope, selectionScope, selectedFiles, type ScopeLine, type LibraryPreview } from "./workbench-library-preview";
import { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import { judgmentSourceIdentity } from "./workbench-judgment-projection";
import type { ComposerFile, LocalFileAnchor } from "./workbench-local-files-types";
import { deferredPanel } from "./WorkbenchDeferredPanel";
import { WorkbenchProjectEvidenceApi, type AddProjectEvidence } from "./workbench-project-evidence-api";
import { WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import { WorkbenchNotesApi } from "./workbench-notes-api";
import { useProjectPages } from "./workbench-project-pages";
import { createProjectEpochGuard, skillRunErrorMessage, WorkbenchSkillRunsApi, type SkillRunInvalidation } from "./workbench-skill-runs-api";
import type { ResearchArtifactsData, ResearchArtifactsTab, WorkbenchResearchArtifactsPanelProps } from "./WorkbenchResearchArtifactsPanel";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem } from "./workbench-research-contracts";
import type { AgentWorkspaceState } from "./workbench-agent-state";

import type { PendingNatureOperation } from "./workbench-composer-drafts";

// An empty workspace has no research runs to render or operate on.
const WorkbenchResearchTurn = deferredPanel(
  async () => ({ default: (await import("./WorkbenchResearchTurn")).WorkbenchResearchTurn }), "正在读取研究任务",
);
const judgments = () => import("./WorkbenchSkillJudgments");
const JudgmentSummary = deferredPanel(
  async () => ({ default: (await judgments()).JudgmentSummary }), "正在读取项目判断",
);
const SkillJudgmentPicker = deferredPanel(
  async () => ({ default: (await judgments()).SkillJudgmentPicker }), "正在读取项目判断",
);

const manifest = () => import("./WorkbenchMaterialManifestCard");
const WorkbenchMaterialManifestCard = deferredPanel(
  async () => ({ default: (await manifest()).WorkbenchMaterialManifestCard }), "正在加载材料清单",
);
const ScopeComparison = deferredPanel(
  async () => ({ default: (await manifest()).ScopeComparison }), "正在加载材料范围",
);
const WorkbenchPublicCardPicker = deferredPanel(() => import("./WorkbenchPublicCardPicker"), "正在加载公开论文卡");

type Options = {
  onDeepResearchDraft?: WorkbenchResearchArtifactsPanelProps["onDeepResearchDraft"];
  draftOwner?: symbol; draftUser?: string;
  judgmentRequirements?: WeakMap<AgentWorkspaceState["composer"], string>;
  catalog: ComposerFile[];
  draft: AgentWorkspaceState["composer"]; auth: AgentClientAuthProvider; projectId: string | null; sessionId: string | null; authzEpoch: string;
  available: boolean; canWrite: boolean; recoveryReady: boolean;
  routineRevalidating?: boolean; sessionExpiresAt?: string; loginGeneration?: number;
  publicSourcesEnabled?: boolean;
  materials?: { ready: boolean; version: string; isReady: () => boolean };
  onMaterialsStale?: () => void;
  ensureSession: (signal: AbortSignal, onCreated?: (id: string) => void) => Promise<string>;
  request: <T,>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) => Promise<T>;
  onInvalidated: (notice: SkillRunInvalidation) => void | "references_hidden";
  onChooseFiles: () => void;
  onProjectFileAction?: (action: "upload" | "browse") => void;
  onRemoveFile: (id: string) => void;
  projectReader?: { anchor: LocalFileAnchor; close: () => void };
  onMissingEvidence?: (references: StructuredReferenceChip[]) => void;
  onSelection?: (reference: StructuredReferenceChip, checked: boolean) => void;
  onOpenHistory: () => void;

  pendingOperation?: PendingNatureOperation;
  onSubmitting: (operation: PendingNatureOperation) => boolean;
  onSettled: (operation: PendingNatureOperation, started: boolean) => void;
};
type Attempt = { session: string | null; scope: string; draft: string; skill: NatureSkillKey; query: string; references: StructuredReferenceChip[]; excludedFileIds: string[]; requestKey: string };
type Pending = Attempt & { preview: LibraryPreview; materialsVersion?: string };
type Start = {
  sessionId: string; projectId: string; manifestId: string;
  payload: Parameters<WorkbenchSkillRunsApi["confirmAndStartSkillRun"]>[2];
};
// Match WorkbenchApi's write budget. This waits for queue acceptance, not execution.
const CONFIRMATION_TIMEOUT_MS = 30_000;
type Retry = Start & { identity: string; login: Options["loginGeneration"]; draft: string };
const aborted = () => new DOMException("Aborted", "AbortError");
const quotaRejected = (error: unknown) => error instanceof AgentApiError
  && error.status === 409 && error.code === "quota_exceeded";
const keyConflict = (error: unknown) => error instanceof AgentApiError && error.status === 409
  && [error.code, error.details?.reason].includes("request_key_conflict");
const needsStartResolution = (error: unknown) => isManifestRebuildError(error) || quotaRejected(error) || keyConflict(error);
function authorizationIdentity({ authzEpoch, auth }: Pick<Options, "authzEpoch" | "auth">) {
  return JSON.stringify([authzEpoch.replace(/(:[^:]+):\d+:\d+$/, "$1"), auth.currentAuthEpoch?.() ?? auth.getCsrfToken()]);
}
function composerSnapshot(draft: Options["draft"], evidenceIds: string[]) {
  const references = draft.references.map(ref => JSON.stringify([ref.kind, ref.id, ref.evidenceId, ref.pinnedRevision, ref.fileId, ref.parseVersion, ref.locationId, ref.page,
    ref.reportId, ref.reportVersion, ref.jsonPointer, ref.sectionId, ref.nodeId, ref.noteId, ref.dailyReportId, ref.studyId, ref.anchor]));
  return JSON.stringify([draft.text, draft.selectedSkill, [...new Set(references)].sort(), [...new Set(evidenceIds)].sort(),
    [...new Set(draft.excludedFileIds ?? [])].sort()]);
}

/** All private bodies stay in React memory and are stamped with their requesting scope. */
export function useWorkbenchNatureSkills(options: Options) {
  const latest = useRef(options); latest.current = options;
  const { projectId, sessionId, authzEpoch, auth } = options;
  const [expiryTick, tickExpiry] = useState(0);
  const unexpired = options.sessionExpiresAt === undefined || Date.parse(options.sessionExpiresAt) > Date.now();
  const available = options.available && unexpired;
  useEffect(() => {
    if (!options.sessionExpiresAt || !unexpired) return;
    const timer = setTimeout(() => tickExpiry(n => n + 1),
      Math.min(2_147_483_647, Math.max(0, Date.parse(options.sessionExpiresAt) - Date.now())));
    return () => clearTimeout(timer);
  }, [options.sessionExpiresAt, unexpired, expiryTick]);
  const [revocationEpoch, setRevocationEpoch] = useState(0);
  const [repair, setRepair] = useState<Attempt & { fileId: string }>();
  const evidenceIds = options.draft.references.flatMap(ref => ref.evidenceId && !ref.unavailable ? [ref.evidenceId] : []);
  const [retry, setRetry] = useState<Retry>();
  const [comparison, setComparison] = useState<{ scope: string; session: string; lines: ScopeLine[] }>();
  const [pending, setPending] = useState<Pending>();
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState(""), [activeTab, setTab] = useState<ResearchArtifactsTab>("当前成果");
  const [reportFocused, focusReport] = useState(false);
  const [evidenceCounts, setCounts] = useState<Record<string, number>>({});
  const [guard] = useState(createProjectEpochGuard);
  // A dispatched confirmation has its own lifetime. Routine validation still
  // cancels previews/readers, but cannot undo a write already at the server.
  const [confirmationGuard] = useState(createProjectEpochGuard);
  const confirming = useRef(false);
  const resumeConfirmation = useRef<(() => void) | undefined>(undefined);
  const [unknownConfirmation, setUnknownConfirmation] = useState(false);
  const [citationGuard] = useState(createProjectEpochGuard);
  const citationRequested = useRef<string | null>(null);
  const citationDenied = useRef(false);
  // The host appends UI generation/context counters to the permission identity.
  const authIdentity = authorizationIdentity(options);
  const [citationEvidence, setCitationEvidence] = useState<{ key: string; scope: string; session: string; evidence: ProjectEvidenceItem[] }>();
  const legacyRuns = useRef<Record<string, Record<string, string[]>>>({});
  const busy = useRef(false);
  const scope = JSON.stringify([projectId, authzEpoch, revocationEpoch, options.loginGeneration]);
  const viewIdentity = JSON.stringify([scope, sessionId, authIdentity, options.canWrite]);
  const authorizedView = useRef<string | undefined>(undefined);
  // Only an already authorized, identical view can survive a routine check.
  // This is a display lease, never permission to issue a new request.
  const viewAvailable = available || !!(options.routineRevalidating && unexpired && authorizedView.current === viewIdentity);
  useLayoutEffect(() => { authorizedView.current = viewAvailable ? viewIdentity : undefined; }, [viewAvailable, viewIdentity]);
  const [judgmentLoss, setJudgmentLoss] = useState(false);
  useLayoutEffect(() => { setJudgmentLoss(false); }, [projectId, sessionId, authIdentity, options.loginGeneration]);
  const currentScope = useRef(scope); currentScope.current = scope;
  const activeSkill = natureSkillRequest(options.draft.text, options.draft.selectedSkill)?.skill;
  const [selectedCards, selectCards] = useState<FalsifiableJudgmentCard[]>([]);
  const judgmentRefs = refsFor(selectedCards);
  const [reselectJudgment, setReselectJudgment] = useState(false);
  // Only the workspace identifies a retained draft. Keep no card, label or
  // question in this marker when a permission check clears the picker.
  const { draftOwner } = options;
  const [localRequirements] = useState(() => new WeakMap<Options["draft"], string>());
  const parkedRequirements = options.judgmentRequirements ?? localRequirements;
  const draftScope = JSON.stringify([options.draftUser, options.loginGeneration, projectId, sessionId]);
  const [judgmentRequiredFor, requireJudgment] = useState<symbol | undefined>(() =>
    parkedRequirements.get(options.draft) === draftScope ? draftOwner : undefined);
  const [activeOwner, setActiveOwner] = useState(draftOwner);
  if (activeOwner !== draftOwner) {
    setActiveOwner(draftOwner);
    requireJudgment(parkedRequirements.get(options.draft) === draftScope ? draftOwner : undefined);
  }
  const required = !!draftOwner && judgmentRequiredFor === draftOwner;
  useLayoutEffect(() => {
    if (!draftOwner) return;
    if (required) parkedRequirements.set(options.draft, draftScope);
    else parkedRequirements.delete(options.draft);
  }, [draftOwner, options.draft, draftScope, required, parkedRequirements]);
  const needsReselection = required && !selectedCards.length;
  // Selecting the same revision again is still a new user choice.
  const judgmentSelection = useMemo(() => selectedCards.length ? Symbol() : undefined, [selectedCards]);
  const baseDraft = composerSnapshot(options.draft, evidenceIds);
  const draftSnapshot = judgmentRefs.length ? JSON.stringify([baseDraft, judgmentRefs]) : baseDraft;
  const currentDraft = useRef(draftSnapshot); currentDraft.current = draftSnapshot;
  const createdSession = useRef<{ id: string; scope: string; draft: string; identity: string; token: ReturnType<typeof guard.capture> } | undefined>(undefined);
  const previousSession = useRef(sessionId), sessionGeneration = useRef(0);
  if (previousSession.current !== sessionId) {
    const own = createdSession.current;
    const adoption = previousSession.current === null && own?.id === sessionId && own.scope === scope
      && own.draft === draftSnapshot && own.identity === authIdentity && own.token.isCurrent() && available && options.canWrite;
    if (!adoption) sessionGeneration.current++;
    previousSession.current = sessionId; createdSession.current = undefined;
  }
  // Advance for every real session switch, with one explicit, request-owned creation handoff.
  const sessionBoundary = sessionGeneration.current;
  const pickerScope = JSON.stringify([scope, sessionBoundary, authIdentity, activeSkill, viewAvailable, options.canWrite]);
  const [pickerVersion, resetPicker] = useState(0);
  useLayoutEffect(() => { selectCards([]); setReselectJudgment(false); }, [pickerScope, draftOwner]);
  function clearJudgments(reason?: "stale") {
    if (!reason) requireJudgment(undefined);
    setReselectJudgment(reason === "stale"); selectCards([]); resetPicker(n => n + 1); setPending(undefined); setRepair(undefined);
    setError(reason === "stale" ? judgmentChanged : "");
  }
  const clients = useMemo(() => {
    const runs = new WorkbenchSkillRunsApi(auth);
    // Panels also call this client directly; keep their new reads/writes paused.
    const gatedRuns = new Proxy(runs, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function" || key === "clear") return typeof value === "function" ? value.bind(target) : value;
      return (...args: unknown[]) => {
        if (!latest.current.available || latest.current.sessionExpiresAt !== undefined
          && !(Date.parse(latest.current.sessionExpiresAt) > Date.now())) return Promise.reject(aborted());
        return value.apply(target, args);
      };
    } });
    return { evidence: new WorkbenchProjectEvidenceApi(auth), judgments: new WorkbenchProjectJudgmentsApi(auth), notes: new WorkbenchNotesApi(auth),
    library: new LibraryPreviewApi(auth), files: new WorkbenchLocalFilesApi(auth), runs: gatedRuns };
  }, [auth]);

  const reset = useCallback((all = false) => {
    setReselectJudgment(false); selectCards([]); confirmationGuard.advance(); confirming.current = false; setUnknownConfirmation(false);
    createdSession.current = undefined; focusReport(false);
    guard.advance(); busy.current = false;
    citationGuard.advance(); citationRequested.current = null; setCitationEvidence(undefined);
    for (const client of Object.values(clients)) client.clear();
    setComparison(undefined); setRetry(undefined); setRepair(undefined); setPending(undefined); setPreparing(false); setError(""); setTab("当前成果");
    setRevocationEpoch(value => value + 1);
    if (all) { requireJudgment(undefined); citationDenied.current = false; legacyRuns.current = {}; setCounts({}); }
  }, [clients, guard, citationGuard, confirmationGuard]);
  const invalidate = useCallback((notice: SkillRunInvalidation) => {
    const id = latest.current.projectId;
    if (id) { delete legacyRuns.current[id]; }
    reset(); setCounts({});
    return latest.current.onInvalidated(notice);
  }, [reset]);
  // Keep controls stable, but hold new private results until access is confirmed.
  const confirmed = available && !options.routineRevalidating;
  const recoveryOwner = authzEpoch.replace(/:\d+:\d+$/, "");
  const feed = useResearchTurns(clients.runs, scope, projectId, sessionId, viewAvailable, invalidate, !confirmed, recoveryOwner);
  const scopedRequest = useCallback(async <T,>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const capturedScope = currentScope.current, token = guard.capture();
    const check = () => { if (!token.isCurrent() || capturedScope !== currentScope.current || !latest.current.available
      || latest.current.sessionExpiresAt !== undefined && !(Date.parse(latest.current.sessionExpiresAt) > Date.now())) throw aborted(); };
    check();
    const result = await latest.current.request(async signal => {
      try { return { value: await work(signal) }; }
      catch (error) {
        // The generic workspace transport treats every 403 as account loss.
        // Domain denials must be classified by code at the project boundary.
        if (error instanceof AgentApiError && error.status === 403 && !error.authLost) return { error };
        throw error;
      }
    }, token.signal);
    check();
    if (result.error) throw result.error;
    return result.value;
  }, [guard]);

  const pageScope = JSON.stringify([scope, sessionBoundary, authIdentity, viewAvailable]);
  const pages = useProjectPages({
    clients, projectId, available, selected: evidenceIds, request: scopedRequest, onInvalidated: invalidate,
    identity: pageScope,
    onJudgmentLoss: () => setJudgmentLoss(true),
    onEvidence(items, complete) {
      if (!projectId) return;
      citationGuard.advance(); citationRequested.current = null; setCitationEvidence(undefined);
      setCounts(previous => {
        const counts = { ...previous };
        if (complete) counts[projectId] = items.length;
        else delete counts[projectId];
        return counts;
      });
      citationDenied.current = false;
      if (!complete) return;
      const pins = new Map(items.map(item => [item.id, item]));
      const stale = options.draft.references.filter(ref => {
        if (!ref.evidenceId || ref.unavailable) return false;
        const pin = pins.get(ref.evidenceId);
        return !pin || ref.pinnedRevision !== pin.pinnedRevision;
      });
      if (!stale.length) return;
      setPending(undefined); setRepair(undefined); setComparison(undefined);
      // Only absence from the complete collection confirms removal. A different
      // revision still needs an explicit choice from the author.
      const missing = stale.filter(ref => !pins.has(ref.evidenceId!));
      if (!missing.length) return;
      if (options.onMissingEvidence) options.onMissingEvidence(missing);
      else for (const ref of missing) options.onSelection?.(ref, false);
    },
  });
  // A completed collection read supersedes the picker even without composer pins.
  // Missing rows are conclusive only after the corresponding cursor is exhausted.
  useLayoutEffect(() => {
    const page = pages.current;
    if (!page) return;
    const pins = new Map(page.evidence.map(pin => [pin.id, pin]));
    const stale = selectedCards.some(old => {
      const card = page.judgments.find(item => item.id === old.id);
      if (!card && !page.nextCard) return true;
      const live = card ?? old;
      if (live.projectId !== projectId || !sameSelection(old, live) || !currentCard(live)) return true;
      if (page.cursors.all && relationIds(live).some(id => !pins.has(id))) return false;
      return !eligible(live, pins);
    });
    if (stale) {
      setComparison(undefined);
      clearJudgments("stale");
    }
  }, [pages.current]);
  const { current: data, loading, unverified } = pages;
  function onMemoryRemoved(memoryId: string) {
    if (currentScope.current !== scope || !data?.judgments.some(card =>
      card.projectId === projectId && card.memoryId === memoryId)) return;
    setJudgmentLoss(true);
    reset();
  }
  // Only close a reader previously tied to this project's exact pin. A partial
  // page, transient failure or independent session attachment proves no loss.
  const anchor = options.projectReader?.anchor;
  const readerPin = useRef<{ anchor: LocalFileAnchor; scope: string; identity: string } | undefined>(undefined);
  useLayoutEffect(() => {
    if (readerPin.current?.anchor !== anchor || readerPin.current?.scope !== pageScope) readerPin.current = undefined;
    if (!anchor || !data) return;
    const pin = data.evidence.find(item => item.projectId === projectId && item.kind === "local_file"
      && item.sourceKey === "local_file:" + anchor.fileId && item.pinnedRevision === anchor.parseVersion
      && item.locator.locationId === anchor.locationId && item.locator.parseVersion === anchor.parseVersion);
    if (!readerPin.current && pin) readerPin.current = { anchor, scope: pageScope, identity: judgmentSourceIdentity(pin) };
    if (readerPin.current && !data.cursors.all && !data.evidence.some(item => judgmentSourceIdentity(item) === readerPin.current?.identity)) {
      readerPin.current = undefined;
      options.projectReader?.close();
    }
  }, [anchor, data, pageScope, projectId]);
  function onReaderDenied() {
    if (anchor && readerPin.current?.anchor === anchor && readerPin.current.scope === pageScope
      && latest.current.projectReader?.anchor === anchor) invalidate({ reason: "not_found" });
  }
  const allowCitationRead = !unverified && (!data || !!data.cursors.all);
  const citationWindow = useRef(allowCitationRead);
  useLayoutEffect(() => { citationWindow.current = allowCitationRead; }, [allowCitationRead]);
  useLayoutEffect(() => { citationDenied.current = false; }, [projectId, sessionId, auth, authIdentity, options.canWrite]);
  useLayoutEffect(() => {
    citationGuard.advance(); citationRequested.current = null;
    return () => { citationGuard.advance(); };
  }, [scope, sessionBoundary, available, clients, citationGuard, authIdentity]);
  useLayoutEffect(() => { setCitationEvidence(undefined); }, [scope, sessionBoundary, viewAvailable, clients, authIdentity]);
  const loadCitationEvidence = useCallback(async (ids: readonly string[]) => {
    const id = projectId, session = sessionId, capturedScope = scope;
    const key = JSON.stringify([scope, session, [...new Set(ids)].sort()]);
    if (!citationWindow.current || !id || !session || capturedScope !== currentScope.current || latest.current.sessionId !== session || !latest.current.available
      || citationDenied.current || citationRequested.current === key) return;
    citationGuard.advance();
    citationRequested.current = key;
    if (citationEvidence?.key === key) return;
    setCitationEvidence(undefined);
    const token = citationGuard.capture();
    const active = () => token.isCurrent() && currentScope.current === capturedScope && latest.current.sessionId === session && latest.current.available;
    try {
      const evidence = await clients.evidence.byIds(id, ids, token.signal);
      if (active()) setCitationEvidence({ key, scope: capturedScope, session, evidence });
    } catch (failure) {
      if (!active() || isAgentAbortError(failure)) return;
      const reason = accessLoss(failure);
      if (!reason && failure instanceof AgentApiError && [403, 404, 410].includes(failure.status)) citationDenied.current = true;
      if (reason || citationDenied.current) invalidate({ reason: reason ?? "not_found" });
      // Keep authorized text readable as plain citations on a transient failure.
      // Do not loop: an explicit visit to project materials can retry the read.
    }
  }, [scope, projectId, sessionId, citationGuard, clients, invalidate, authIdentity, citationEvidence?.key]);
  useLayoutEffect(() => {
    if (confirming.current) {
      if (!viewAvailable) setUnknownConfirmation(true);
      confirming.current = false; busy.current = false; setPreparing(false);
    }
    return () => { confirmationGuard.advance(); };
  }, [confirmationGuard, clients, viewIdentity, viewAvailable, sessionBoundary, draftSnapshot]);
  useLayoutEffect(() => {
    if (confirmed) resumeConfirmation.current?.();
  }, [confirmed]);
  useLayoutEffect(() => { setUnknownConfirmation(false); }, [viewIdentity, sessionBoundary]);
  useLayoutEffect(() => {
    // Clearing evidence on a failed check must not dismiss the warning.
    if (latest.current.available) setUnknownConfirmation(false);
  }, [draftSnapshot]);
  useLayoutEffect(() => {
    guard.advance();
    if (!confirming.current) { busy.current = false; setPreparing(false); }
    return () => { guard.advance(); };
  }, [scope, sessionBoundary, available, authIdentity, clients, guard]);
  useLayoutEffect(() => () => { for (const client of Object.values(clients)) client.clear(); },
    [scope, sessionBoundary, viewAvailable, authIdentity, clients]);
  useLayoutEffect(() => { setRepair(undefined); }, [scope, sessionBoundary, viewAvailable, authIdentity, clients]);
  useLayoutEffect(() => { setComparison(undefined); }, [scope, sessionBoundary, viewAvailable, authIdentity]);
  const previous = viewAvailable && comparison?.scope === scope && comparison.session === sessionId ? comparison.lines : undefined;
  // Opening a report or changing project does not imply access to research collections.
  useEffect(() => { setPending(undefined); setTab("当前成果"); setError(""); busy.current = false; setPreparing(false); }, [scope, sessionBoundary, viewAvailable, authIdentity]);

  useLayoutEffect(() => {
    if ((pending && (pending.draft !== draftSnapshot || pending.session !== sessionId || pending.scope !== scope))
      || (repair && (repair.draft !== draftSnapshot || repair.session !== sessionId || repair.scope !== scope)) || !viewAvailable || !options.canWrite) {
      setRepair(undefined);
      setPending(undefined);
      setRetry(undefined);
      if (pending || repair) setError("问题或材料已变更，旧确认卡已失效，请重新核对");
    }
  }, [pending, repair, draftSnapshot, scope, sessionId, viewAvailable, authIdentity, options.canWrite]);
  useLayoutEffect(() => {
    if (pending && options.materials && pending.materialsVersion !== options.materials.version && !confirming.current && !options.pendingOperation) {
      setPending(undefined);
      if (pending.draft === draftSnapshot && pending.scope === scope && pending.session === sessionId && !confirming.current)
        options.onMaterialsStale?.();
    }
  }, [options.materials?.ready, options.materials?.version, pending, draftSnapshot, scope, sessionId]);
  // A transient failure deliberately hides private references. Only the exact
  // resulting composer may reuse the original immutable manifest CAS and key.
  const retryMatches = !!retry && retry.identity === authIdentity && retry.login === options.loginGeneration
    && retry.projectId === projectId && retry.sessionId === sessionId && retry.draft === draftSnapshot;
  useLayoutEffect(() => {
    if (retry && (!retryMatches || !viewAvailable || !options.canWrite)) {
      setRetry(undefined);
      if (retry.projectId === projectId && retry.sessionId === sessionId) setUnknownConfirmation(true);
    }
  }, [retry, retryMatches, viewAvailable, options.canWrite, projectId, sessionId]);
  const matches = viewAvailable && !!data;
  const citationMatches = allowCitationRead && viewAvailable && citationEvidence?.scope === scope && citationEvidence.session === sessionId;
  useEffect(() => {
    if (evidenceIds.length && sessionId && available && !matches && !citationMatches) void loadCitationEvidence(evidenceIds);
  }, [evidenceIds.length, sessionId, available, matches, citationMatches, loadCitationEvidence]);
  const runIds = [...(projectId && sessionId ? legacyRuns.current[projectId]?.[sessionId] ?? [] : []), ...feed.items.map(i => i.runId)];
  const visible: ResearchArtifactsData = { projectId: projectId ?? "", authzEpoch, revocationEpoch,
    evidence: matches ? data.evidence : [], judgments: matches ? data.judgments : [], matrix: matches ? data.matrix : undefined, runIds };

  // Keep the saved pointer intact. In particular, do not PATCH a removal
  // or replace its version when displaying a restored draft.
  function unverifiedPin(ref: StructuredReferenceChip) {
    if (!ref.evidenceId || ref.unavailable) return false;
    const pin = visible.evidence.find(item => item.id === ref.evidenceId)
      ?? (citationMatches ? citationEvidence.evidence.find(item => item.id === ref.evidenceId) : undefined);
    return unverified || !pin || pin.projectId !== projectId || pin.pinnedRevision !== ref.pinnedRevision;
  }
  const unverifiedPins = new Set(options.draft.references.filter(unverifiedPin).map(ref => ref.id));
  const selectionUnverified = unverifiedPins.size > 0;
  const previewInvalid = unverified || selectionUnverified || reselectJudgment || needsReselection
    || options.draft.references.some(ref => ref.unavailable);
  const previewBlocked = previewInvalid || (loading && !!(judgmentRefs.length || evidenceIds.length));
  const previewLease = useMemo(() => Symbol(), [previewBlocked, judgmentSelection]);
  const livePreview = useRef(previewLease); livePreview.current = previewLease;
  useLayoutEffect(() => {
    if (!previewInvalid || confirming.current || options.pendingOperation) return;
    setPending(undefined); setRepair(undefined);
  }, [previewInvalid, options.pendingOperation]);

  async function prepare(skill: NatureSkillKey, query: string, references: StructuredReferenceChip[], excludedFileIds: string[] = [], bindId?: string) {
    if (previewBlocked || livePreview.current !== previewLease) return;
    if (busy.current || latest.current.pendingOperation || retry || unknownConfirmation || !latest.current.canWrite || !latest.current.available || !available || scope !== currentScope.current) return;
    if (!projectId) { setError("选择项目保存本次成果"); return; }
    if (latest.current.materials && !latest.current.materials.isReady()) { latest.current.onMaterialsStale?.(); return; }
    if (!query) { setError("请填写本次科研问题后发送。"); return; }
    if (judgmentRefs.length && skill !== activeSkill) {
      clearJudgments("stale"); return;
    }
    const attempt = { session: sessionId, scope, draft: draftSnapshot, skill, query, references, excludedFileIds, requestKey: crypto.randomUUID() };
    setRetry(undefined); setRepair(undefined); setError(""); setPending(undefined);
    if (!evidenceIds.length && !references.some(ref => ref.kind === "local_file" && ref.fileId && !excludedFileIds.includes(ref.fileId))) {
      setError("当前技能需要可读的文件或项目资料。笔记和其他选文仍保留在已选资料中。"); options.onChooseFiles(); return;
    }
    // Fetch only the UI code alongside the preview. Authorization and draft
    // checks still gate whether any response can mount a confirmation card.
    void WorkbenchMaterialManifestCard.preload();
    busy.current = true; setPreparing(true);
    const token = guard.capture();
    const materialsVersion = latest.current.materials?.version;
    let targetSession = sessionId;
    try {
      const files = selectedFiles(references.filter(ref => !ref.evidenceId), excludedFileIds);
      const preview = await scopedRequest(async signal => {
        const id = await latest.current.ensureSession(signal, id => {
          if (attempt.session !== null || signal.aborted || !token.isCurrent() || currentScope.current !== scope
            || currentDraft.current !== attempt.draft || latest.current.sessionId !== null || !latest.current.available
            || !latest.current.canWrite || authorizationIdentity(latest.current) !== authIdentity
            || latest.current.sessionExpiresAt !== undefined && !(Date.parse(latest.current.sessionExpiresAt) > Date.now())) throw aborted();
          createdSession.current = { id, scope, draft: attempt.draft, identity: authIdentity, token };
        });
        targetSession = attempt.session = id;
        if (bindId) await clients.files.bind(bindId, { scope: "study", studyId: projectId }, signal);
        if (signal.aborted || livePreview.current !== previewLease || currentScope.current !== scope || currentDraft.current !== attempt.draft || !latest.current.canWrite) throw aborted();
        return clients.library.preview(id, { projectId, query, files, evidenceIds, ...(judgmentRefs.length ? { judgmentRefs } : {}), requestKey: crypto.randomUUID() }, signal);
      });
      if (livePreview.current !== previewLease || scope !== currentScope.current || (latest.current.sessionId && latest.current.sessionId !== targetSession)
        || currentDraft.current !== attempt.draft || !latest.current.canWrite) return;
      if (latest.current.materials && (!latest.current.materials.isReady() || latest.current.materials.version !== materialsVersion)) {
        latest.current.onMaterialsStale?.(); return;
      }
      setPending({ ...attempt, preview, materialsVersion });
    } catch (failure) {
      if (scope !== currentScope.current || isAgentAbortError(failure)) return;
      const reason = accessLoss(failure);
      if (reason) { invalidate({ reason }); return; }
      if (failure instanceof AgentApiError) {
        if (failure.code === "judgment_changed" || failure.code === "invalid_judgment_selection") {
          clearJudgments("stale"); return;
        }
        if (failure.code === "judgment_context_too_large") {
          setError("所选判断合计超过 16 KiB，请减少选择。"); return;
        }
        const id = failure.details?.fileId;
        if (failure.status === 404 && failure.code === "binding_missing" && typeof id === "string"
          && references.some(ref => ref.fileId === id && !excludedFileIds.includes(id))) {
          setRepair({ ...attempt, fileId: id }); return;
        }
        if (failure.status === 409 && failure.code === "version_conflict") {
          if (currentDraft.current !== attempt.draft || targetSession !== latest.current.sessionId) return;
          if (targetSession && !previous) setComparison({ scope, session: targetSession,
            lines: selectionScope(references, excludedFileIds, visible.evidence.filter(item => evidenceIds.includes(item.id)
              && !references.some(ref => ref.fileId && ref.evidenceId === item.id)), options.catalog) });
          setError("原选定范围或版本已变化，请移除旧引用，重新选择并核对新范围。"); return;
        }
        if (failure.status === 422 && failure.code === "duplicate_evidence") {
          setError("同一材料已从两处重复选入，请取消其中一项后重试"); return;
        }
        if (failure.status === 422) {
          setError("没有可读取的材料，请选择已解析的正文或段落。"); options.onChooseFiles(); return;
        }
      }
      invalidate({ reason: "not_found" });
    } finally { if (token.isCurrent() && scope === currentScope.current) { busy.current = false; setPreparing(false); } }
  }

  async function mutate(work: (signal: AbortSignal) => Promise<unknown>, target?: "evidenceId" | "judgmentId") {
    if (!latest.current.canWrite) throw aborted();
    try {
      const result = await scopedRequest(work);
      if (selectedCards.length) clearJudgments("stale");
      else { setPending(undefined); resetPicker(n => n + 1); }
      const id = result && typeof result === "object" && "id" in result && typeof result.id === "string" ? result.id : undefined;
      await pages.load(undefined, "all", target && id ? { [target]: id } : {});
    } catch (failure) {
      if (scope === currentScope.current && !isAgentAbortError(failure)) {
        const reason = accessLoss(failure);
        if (reason || failure instanceof AgentApiError && [403, 404, 410].includes(failure.status)) {
          invalidate({ reason: reason ?? "not_found" });
        }
      }
      throw failure;
    }
  }
  function forgetProject(id: string) {
    delete legacyRuns.current[id]; setCounts(previous => { const next = { ...previous }; delete next[id]; return next; });
  }
  const selectionLease = useRef<symbol | undefined>(undefined);
  const lease = useMemo(() => Symbol(), [data, available, options.canWrite, options.publicSourcesEnabled, loading, preparing, draftSnapshot, sessionBoundary, scope]);
  useLayoutEffect(() => {
    selectionLease.current = lease;
    return () => { selectionLease.current = undefined; };
  }, [lease]);
  const panelProps: Omit<WorkbenchResearchArtifactsPanelProps, "renderReportPanel"> = {
    onDeepResearchDraft: options.onDeepResearchDraft,
    judgmentScopeKey: JSON.stringify([scope, sessionBoundary, authIdentity]),
    feed, projectId: projectId ?? "", authzEpoch, revocationEpoch, data: visible, skillRunsApi: clients.runs,
    canWrite: options.canWrite && available, activeTab, onTabChange: tab => {
      setTab(tab);
      if (tab === "项目资料" && projectId && !matches) void pages.load();
    },
    reportFocused, onShowRun: () => focusReport(false), onMatrix: () => { if (!data?.matrix) void pages.load("matrix"); },
    onMoreMatrix: () => { void pages.load("matrix"); },
    onMoreCards: data?.nextCard ? () => { void pages.load("cards"); } : undefined,
    evidencePaging: data?.cursors.all ? {
      cursors: data.cursors, more: kind => { void pages.load("evidence", kind); },
    } : undefined,
    citationEvidence: citationMatches ? citationEvidence.evidence : undefined,
    onCitationEvidenceNeeded: allowCitationRead && available ? loadCitationEvidence : undefined,
    onInvalidated: invalidate,
    evidenceActions: { loading, error: pages.retry ? "项目资料读取未完成。" : "", onRetry: pages.retry ?? (() => { void pages.load(); }),
      onRemove: item => mutate(signal => clients.evidence.remove(item.projectId, item.id, item.revision, signal)) },
    judgmentActions: {
      unavailable: judgmentLoss,
      currentProjection: data?.projection ?? null,
      loadProjection: pages.judgmentProjection,
      loadNotes: pages.judgmentNotes,
      history: pages.history,
      verifySource: pages.verifySource,
      resolveEvidence: pages.resolveEvidence,
      onSave: (card, input, revision) => mutate(signal => clients.judgments.revise(card.projectId, card.id, revision, input, signal), "judgmentId"),
      onDelete: (card, revision) => mutate(async signal => {
        await clients.judgments.remove(card.projectId, card.id, revision, signal);
        invalidate({ reason: "source_revoked" });
      }),
    },
    renderEvidenceTools: () => projectId && <>
      {options.publicSourcesEnabled === false && <p role="status">本项目已关闭公开资料。可取消已选公开资料；如需使用，请在“使用范围”主动开启。</p>}
      {options.canWrite && <ResearchEvidenceForm disabled={loading || !available} onFiles={options.onProjectFileAction}
        publicSourcesEnabled={options.publicSourcesEnabled !== false}
        onAdd={input => mutate(signal => clients.evidence.add(projectId, input, signal), "evidenceId")} />}</>,
    renderEvidenceChoice: (item, index, details) => {
      const fileId = item.kind === "local_file" ? item.sourceKey.slice(11) : undefined;
      const {locationId,page}=item.locator;
      const file = options.catalog.find(record=>record.fileId===fileId && record.parseVersion===item.pinnedRevision);
      const selected = options.draft.references.find(ref => !unverifiedPins.has(ref.id) &&
        (ref.evidenceId === item.id || (ref.unavailable && ref.id === "project:" + item.id) || (!!fileId && ref.fileId === fileId &&
        ref.parseVersion===item.pinnedRevision && (ref.locationId ?? null)===locationId && (!!locationId || (ref.page ?? null)===page))));
      const publicDisabled = options.publicSourcesEnabled === false && (item.kind === "topic" || item.kind === "daily");
      const name = item.displayName || file?.filename || (fileId ? "本地文件 " + (index + 1) : item.sourceKey);
      const label = name + (page ? ` · 第 ${page} 页` : "") + (locationId ? " · 选段" : "") + (item.kind==="arxiv" ? " · 暂无正文" : "");
      const reference: StructuredReferenceChip = fileId ? {
        id: locationId ? JSON.stringify([fileId, item.pinnedRevision, locationId])
          : page ? JSON.stringify([fileId, item.pinnedRevision, page]) : "local:" + fileId,
        kind:"local_file", fileId, evidenceId:item.id, pinnedRevision:item.pinnedRevision, parseVersion:item.pinnedRevision,label,locationId:locationId??undefined,page:page??undefined
      } : {id:"project:"+item.id,kind:"project",evidenceId:item.id,pinnedRevision:item.pinnedRevision,label};
      return <label className="wb-material-choice" key={item.id}><input type="checkbox" checked={!!selected}
        disabled={loading || preparing || !options.canWrite || !available || (publicDisabled && !selected)} onChange={event => {
          if (selectionLease.current !== lease || !available || loading || preparing || !options.canWrite) return;
          if (publicDisabled && (!selected || event.target.checked)) return;
          setPending(undefined); setRepair(undefined);
          latest.current.onSelection?.(selected ?? reference, event.target.checked);
        }} aria-label={label + " · " + item.pinnedRevision} />
        <span>{name}<small>{details}</small></span>
      </label>;
    },
    onCreateJudgment: projectId ? input =>
      mutate(signal => clients.judgments.create(projectId, input, signal), "judgmentId") : undefined,
  };
  const outstanding = options.pendingOperation && options.pendingOperation.projectId === projectId && options.pendingOperation.sessionId === sessionId
    ? options.pendingOperation : undefined;
  async function start(input: PendingNatureOperation) {
    if (busy.current || !latest.current.available || !latest.current.canWrite || scope !== currentScope.current
      || !input.resolveOnly && retry && (!retryMatches || retry !== input || retry.draft !== currentDraft.current
        || retry.identity !== authorizationIdentity(latest.current) || retry.login !== latest.current.loginGeneration)
      || pending && pending.draft !== currentDraft.current
      || input.sessionId !== latest.current.sessionId || input.projectId !== latest.current.projectId) return;
    const recovering = !!latest.current.pendingOperation || !!retry;
    if (!recovering && (previewBlocked || livePreview.current !== previewLease)) return;
    if (!recovering && latest.current.materials && (!latest.current.materials.isReady()
      || pending?.materialsVersion !== latest.current.materials.version)) return;
    if (recovering && !latest.current.recoveryReady) return;
    if (!latest.current.onSubmitting(input)) return;
    if (input.resolveOnly) { setRetry(undefined); setPending(undefined); }
    const token = confirmationGuard.capture();
    confirming.current = true; busy.current = true; setPreparing(true); setError("");
    const current = () => token.isCurrent() && scope === currentScope.current && draftSnapshot === currentDraft.current
      && input.sessionId === latest.current.sessionId && latest.current.canWrite && authIdentity === authorizationIdentity(latest.current)
      && (latest.current.sessionExpiresAt === undefined || Date.parse(latest.current.sessionExpiresAt) > Date.now());
    // Keep the original promise pending (and the card locked) until a successful
    // check. Leaving the authorized view wakes the waiter only to discard it.
    const waitForAuthorization = () => new Promise<void>(resolve => {
      const wake = () => {
        token.signal.removeEventListener("abort", wake);
        resumeConfirmation.current = undefined;
        resolve();
      };
      resumeConfirmation.current = wake;
      token.signal.addEventListener("abort", wake, { once: true });
    });
    const deadline = new AbortController();
    const send = async () => {
      const timer = setTimeout(() => deadline.abort(), CONFIRMATION_TIMEOUT_MS);
      try {
        const options = { projectId: input.projectId, epoch: token, signal: deadline.signal,
          onInvalidated: (notice: SkillRunInvalidation) => {
            if (notice.reason === "not_found") latest.current.onSubmitting({ ...input, resolveOnly: true });
            return invalidate(notice);
          } };
        return input.resolveOnly
          ? await clients.runs.resolveSkillStart(input.sessionId, input.manifestId, input.payload, options)
          : await clients.runs.confirmAndStartSkillRun(input.sessionId, input.manifestId, input.payload, options);
      } finally { clearTimeout(timer); }
    };
    try {
      const run = await send();
      while (current() && (!latest.current.available || latest.current.routineRevalidating)) await waitForAuthorization();
      if (!current()) return;
      setUnknownConfirmation(false);
      if (!run) {
        clearJudgments();
        latest.current.onSettled(input, false);
        setError("原科研运行未启动，旧材料清单已停用。请重新发送以重建确认卡。");
        return;
      }
      if (run.workflowVersion !== input.payload.workflowVersion || run.skillKey !== input.payload.skillKey)
        throw new AgentApiError("Invalid skill run response.", "invalid_response", 200);
      if (run.state === "revoked" || run.sourceRedacted) {
        latest.current.onSettled(input, true);
        invalidate({ reason: "source_revoked", runId: run.id });
        return;
      }
      if (pending && !sameRefs(run.judgmentRefs, pending.preview.view.manifest?.judgmentRefs))
        throw new AgentApiError("Invalid judgment binding.", "invalid_response", 200);
      clearJudgments();
      if (run.workflowVersion === "research-v2") {
        feed.record(run); feed.focus(run.id); void feed.reload(true);
      } else {
        const project = legacyRuns.current[input.projectId] ??= {};
        project[run.sessionId] = [...new Set([...(project[run.sessionId] ?? []), run.id])];
      }
      setComparison(undefined); focusReport(false); setRetry(undefined); setPending(undefined); setTab("当前成果"); latest.current.onSettled(input, true);
    } catch (error) {
      // A local timeout says nothing about server execution. Don't wait for
      // validation to release the busy lock, or offer another submit button.
      if (deadline.signal.aborted && current()) {
        latest.current.onSubmitting({ ...input, resolveOnly: true });
        setPending(undefined); setRetry(undefined); setUnknownConfirmation(true); return;
      }
      while (current() && (!latest.current.available || latest.current.routineRevalidating)) await waitForAuthorization();
      if (!current()) return;
      if (input.resolveOnly) throw error;
      if (error instanceof AgentApiError && error.code === "judgment_changed") {
        if (recovering) latest.current.onSubmitting({ ...input, resolveOnly: true });
        else latest.current.onSettled(input, false);
        setRetry(undefined); clearJudgments("stale"); return;
      }
      if (recovering && needsStartResolution(error)) {
        latest.current.onSubmitting({ ...input, resolveOnly: true });
        setRetry(undefined); setPending(undefined);
        setError(quotaRejected(error)
          ? "当前科研配额不足，请先核实原运行；核实不会启动新任务。"
          : "原请求状态需要核实；若未启动，将停用旧清单并保留草稿。");
        return;
      }
      if (!recovering && error instanceof AgentApiError && (error.status === 422
        || error.code === "stage_executor_unavailable" || isManifestRebuildError(error) || quotaRejected(error)))
        latest.current.onSettled(input, false);
      if (isAgentAbortError(error) || error instanceof AgentApiError && error.code === "invalid_response") {
        latest.current.onSubmitting({ ...input, resolveOnly: true });
        setPending(undefined); setRetry(undefined); setUnknownConfirmation(true); return;
      }
      if (error instanceof AgentApiError && (error.status === 0 || error.status >= 500 && error.code !== "stage_executor_unavailable")) {
        if (recovering) { latest.current.onSubmitting({ ...input, resolveOnly: true }); setRetry(undefined); setUnknownConfirmation(true); return; }
        const hidden = invalidate({ reason: "not_found" }) === "references_hidden";
        const draft = hidden ? { text: options.draft.text, selectedSkill: options.draft.selectedSkill, references: [] } : options.draft;
        setRetry({ ...input, identity: authIdentity, login: options.loginGeneration, draft: composerSnapshot(draft, []) });
        return;
      }
      if (error instanceof AgentApiError && error.status === 409 && error.code === "version_conflict"
        && pending && pending.session === latest.current.sessionId && pending.draft === currentDraft.current) {
        setComparison({ scope, session: input.sessionId, lines: previewScope(pending.preview) });
      }
      if (retry) {
        setError(skillRunErrorMessage(error));
        if (error instanceof AgentApiError && error.code === "version_conflict") setRetry(undefined);
      } else throw error;
    } finally {
      if (token.isCurrent()) { confirming.current = false; busy.current = false; setPreparing(false); }
    }
  }
  const recoveryDisabled = preparing || !options.canWrite || !available || !options.recoveryReady;
  const priorRoute = pending?.skill === "method_design" && !feed.options.signal.aborted
    ? feed.items.filter(row => row.projectId === projectId && row.sessionId === sessionId
      && row.skillKey === "problem_definition" && !row.intent && row.state === "completed")
      .sort((a, b) => b.createdAt - a.createdAt)[0] : undefined;
  const manifestCard = !viewAvailable || !options.canWrite ? null : retry && retryMatches ? <section aria-label="材料确认清单">
    <p role="alert">确认结果尚未返回，请检查网络。重试仅核对并提交原确认，可能启动尚未创建的任务。请先查看研究任务记录。</p>
    <button type="button" disabled={recoveryDisabled} onClick={() => void start(retry)}>重试原确认</button>
  </section> : repair && repair.scope === scope && repair.session === sessionId && repair.draft === draftSnapshot ? <section role="alert" className="wb-nature-confirmation">
    <p>该文件目前仅绑定在当前对话，是否加入当前项目并重新检查？</p>
    <strong>{repair.references.find(ref => ref.fileId === repair.fileId)?.label}</strong>
    <button type="button" disabled={loading || preparing || !options.canWrite || !available} onClick={() => void prepare(repair.skill, repair.query, repair.references, repair.excludedFileIds, repair.fileId)}>加入本项目并重新检查</button>
    <button type="button" onClick={() => { setRepair(undefined); options.onRemoveFile(repair.fileId); }}>移除此文件</button>
  </section> : pending && pending.scope === scope && pending.session === sessionId && pending.draft === draftSnapshot && pending.preview.view.projectId === projectId && <div className="wb-nature-confirmation">
    {pending.references.filter(item => !item.evidenceId && item.kind !== "local_file").map(item =>
      <p key={item.id}>{item.label} · 当前技能暂不支持，仍保留在已选资料中。</p>)}
    {!!selectedCards.length && <div className="wb-confirmed-judgments">
      <strong>本次引用 {selectedCards.length} 条项目判断</strong>
      {selectedCards.map(card => <JudgmentSummary key={card.id} card={card}/>)}
    </div>}
    {priorRoute?.routeDecision && <p role="alert" className="wb-research-warning">
      本会话最近的问题卡建议{priorRoute.routeDecision === "withdraw" ? "撤回原问题" : "先补充证据"}。
      如沿用该问题，建议先核对问题卡。确认后会独立运行方法设计并使用模型预算。
    </p>}
    <WorkbenchMaterialManifestCard skill={NATURE_SKILLS[pending.skill].label} evidence={visible.evidence} previous={previous} preview={pending.preview} view={pending.preview.view} disabled={!options.canWrite || !available
      || !!options.materials && !(outstanding?.manifestId === pending.preview.manifestId && outstanding.payload.requestKey === pending.requestKey)
        && ((!options.materials.ready && !options.routineRevalidating) || pending.materialsVersion !== options.materials.version)}
      rebuildDisabled={!options.canWrite || !available}
      feeSummary="模型调用按实际用量结算。生成失败也可能产生费用，重试前会再次确认。"
      onRebuild={() => prepare(pending.skill, pending.query, pending.references, pending.excludedFileIds)} onConfirm={async manifest => {
        await start({ sessionId: manifest.sessionId, projectId: manifest.projectId, manifestId: manifest.id,
          payload: { skillKey: pending.skill, workflowVersion: pending.preview.workflowVersion ?? "v1", expectedDigest: pending.preview.scopeDigest,
            expectedRevision: pending.preview.revision, confirmExplicit: true, requestKey: pending.requestKey } });
      }} />
    <button type="button" disabled={preparing} onClick={() => { setComparison(undefined); clearJudgments(); }}>取消材料确认</button>
    <small>仅取消本次分析，已存入项目的资料保留</small>
  </div>;
  // Checking a receipt must never be a disguised paid start. Keep the
  // existing explicit same-key continuation separate from safe resolution.
  function recover(operation: PendingNatureOperation) {
    void start(operation).catch(failure => {
      if (isAgentAbortError(failure)) return;
      setError(operation.resolveOnly && keyConflict(failure)
        ? "运行版本或请求标识冲突，请联系管理员核实原请求；不会自动重新启动。"
        : skillRunErrorMessage(failure));
    });
  }
  const recoveryCard = viewAvailable && outstanding && <div className="wb-nature-confirmation" role="status">
    <p>科研运行的启动回执尚未确认。核实不会启动或扣费；若未启动，将停用旧材料清单并保留草稿。</p>
    {!options.recoveryReady && <p>正在核对会话详情和项目归属，确认后可操作。若加载失败，请刷新状态。</p>}
    <button type="button" disabled={recoveryDisabled}
      onClick={() => recover({ ...outstanding, resolveOnly: true })}>
      {outstanding.resolveOnly ? "核实并处置原科研运行" : "核实原科研运行"}
    </button>
    {!outstanding.resolveOnly && outstanding.snapshot === options.draft && !retry && !pending && !unknownConfirmation &&
      <button type="button" disabled={recoveryDisabled}
        onClick={() => recover(outstanding)}>沿用原确认继续启动</button>}
  </div>;
  const showReport = useCallback(() => { focusReport(true); setTab("当前成果"); }, []);
  const researchTurns = feed.items.map(item => <WorkbenchResearchTurn key={scope + item.runId} item={item}
    owner={recoveryOwner} feed={feed} canWrite={options.canWrite && available} api={clients.runs} open={() => {
      setTab("当前成果"); focusReport(false); latest.current.onOpenHistory();
    }} />);
  const picker = viewAvailable && options.canWrite && projectId && activeSkill && !retry && !outstanding && !unknownConfirmation &&
    <SkillJudgmentPicker key={pickerScope + pickerVersion} api={clients.judgments} evidence={clients.evidence} project={projectId}
      collection={data} selected={selectedCards} disabled={preparing || !confirmed} previewing={!!pending}
      onStale={() => clearJudgments("stale")}
      onDenied={failure => { invalidate({ reason: accessLoss(failure) ?? "not_found" }); setError("无法访问项目判断。"); }}
      onChange={cards => {
        requireJudgment(cards.length ? draftOwner : undefined);
        setReselectJudgment(false); selectCards(cards); setPending(undefined); setRepair(undefined); setError("");
      }} />;
  // A failed read is not evidence of deletion. Redact the view until retry
  // without persisting a removal to the conversation's saved selection.
  return { previewBlocked, judgmentSelection, unverifiedPin, unverifiedPins, onMemoryRemoved, onReaderDenied, selectionUnverified, researchTurns, prepare, reset, forgetProject, evidenceCounts, panelProps, manifestCard: <>{!unverified && !selectionUnverified && <>{picker}{manifestCard || (previous && <ScopeComparison previous={previous} />)}</>}{recoveryCard}</>,
    preparing, uncertain: !!outstanding, retryMatches,
    notice: unknownConfirmation ? "确认已发出，暂时无法核实结果。请先查看研究任务记录，不要重复提交。修改问题或材料后可重新核对。" : error || (needsReselection && activeSkill && confirmed ? "请重新选择项目判断后再发送，或清空问题开始新稿。" : ""), showReport, showHistory: () => { focusReport(true); panelProps.onTabChange?.("项目资料"); } };
}

function ResearchEvidenceForm({ disabled, onAdd, onFiles, publicSourcesEnabled = true }: {
  disabled: boolean; onAdd: (input: AddProjectEvidence) => Promise<unknown>; onFiles?: Options["onProjectFileAction"];
  publicSourcesEnabled?: boolean;
}) {
  const [sourceKey, setSource] = useState(""), [revision, setRevision] = useState(""), [page, setPage] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [manual, setManual] = useState(false), [publicCards, setPublicCards] = useState(false);
  const showManual = manual || (!onFiles && !publicCards);
  return <details className="wb-evidence-add" onToggle={event => {
    if (event.currentTarget.open) event.currentTarget.scrollIntoView?.({ block: "nearest" });
  }}>
    <summary><Plus size={15} aria-hidden="true" />添加资料</summary>
    <div className="wb-material-options">
      {onFiles && <>
        <button type="button" disabled={disabled || busy} onClick={() => onFiles("upload")}><Upload size={15} aria-hidden="true" />上传文献</button>
        <button type="button" disabled={disabled || busy} onClick={() => onFiles("browse")}><FolderOpen size={15} aria-hidden="true" />项目文件</button>
      </>}
      {publicSourcesEnabled && <button type="button" disabled={busy} aria-expanded={publicCards}
        onClick={() => { setPublicCards(open => !open); setManual(false); }}><BookOpen size={15} aria-hidden="true" />公开论文卡</button>}
      <button type="button" disabled={busy} aria-expanded={manual} onClick={() => { setManual(open => !open); setPublicCards(false); }}><Link2 size={15} aria-hidden="true" />按标识添加</button>
    </div>
    {publicSourcesEnabled && publicCards && <WorkbenchPublicCardPicker disabled={disabled || busy} onAdd={onAdd} />}
    {showManual && <form onSubmit={event => {
      event.preventDefault(); if (busy || disabled) return; setBusy(true); setError("");
      void onAdd({ sourceKey: sourceKey.trim(), pinnedRevision: revision.trim(), locator: { page: page ? Number(page) : null,
        section: null, locationId: null, parseVersion: sourceKey.startsWith("local_file:") ? revision.trim() : null } })
        .then(() => { setSource(""); setRevision(""); setPage(""); }).catch(() => setError("加入未完成，请检查来源、版本及访问权限后重试。"))
        .finally(() => setBusy(false));
    }}><label>来源标识<input required value={sourceKey} placeholder="arxiv:… / daily:… / local_file:…" onChange={event => setSource(event.target.value)} /></label>
      <label>固定版本<input required value={revision} onChange={event => setRevision(event.target.value)} /></label>
      <label>原文页码（可选）<input type="number" min="1" step="1" value={page} onChange={event => setPage(event.target.value)} /></label>
      <button type="submit" disabled={disabled || busy}>加入证据</button>{error && <p role="alert">{error}</p>}</form>}
  </details>;
}
