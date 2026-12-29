import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { WorkbenchAgentApi } from "../workbench-agent-api";
import { AgentApiError, type StructuredReferenceChip as Chip } from "../workbench-agent-contracts";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "../workbench-agent-state";

type Choice = "merge" | "server" | "replace";
type Intent = { kind: "edit" | "switch" | "seed" | Choice; references: Chip[]; expectedServerRefs?: Chip[]; resolves?: number; previewIntent?: symbol };
const signature = (items: Chip[]) => JSON.stringify(items.map(chip => Object.entries(chip)
  .filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
// Presentation metadata may be normalized by the server. Ownership, locators,
// pinned versions and availability still identify the exact selected material.
function sameMaterialSelection(actual: Chip[], expected: Chip[]) {
  const fields = ["id", "kind", "evidenceId", "pinnedRevision", "noteVersion", "dailyVersion", "reportId", "reportVersion",
    "jsonPointer", "sectionId", "nodeId", "noteId", "dailyReportId", "studyId", "anchor", "fileId", "parseVersion", "locationId", "page"] as const;
  const keys = (items: Chip[]) => items.map(chip => JSON.stringify([...fields.map(field => chip[field]), chip.unavailable === true])).sort();
  return actual.length === expected.length && JSON.stringify(keys(actual)) === JSON.stringify(keys(expected));
}
type Options = {
  api: WorkbenchAgentApi; state: AgentWorkspaceState; workspace: RefObject<AgentWorkspaceState>;
  enabled: boolean; auth: string; revision: string; dispatch: (action: AgentWorkspaceAction) => void;
  create: () => Promise<void>; deferCreate: boolean; pauseRefresh?: boolean;
  seedSessionId?: string; writeReady?: boolean; canWrite?: () => boolean; preserveDraft?: boolean;
  previewIntent?: symbol;
  onError?: (error: unknown, context: { projectMaterial: boolean; current: boolean }) => boolean;
};

// Reads never replay a restored selection. Only explicit selection intents may
// write, after a fresh ownership/pending check against the confirmed baseline.
export function useConversationMaterials(options: Options) {
  const { state, api, enabled, auth, revision, writeReady = true } = options;
  const refs = state.composer.references;
  const id = state.activeSessionId, studyId = state.activeProjectId;
  const latest = useRef(options); latest.current = options;
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // Background reads and pending server processing block submission, but
  // keep the editor and alternative drafts accessible.
  const [pending, setPending] = useState(false);
  const [restoringSelection, setRestoringSelection] = useState(false);
  const scope = useMemo(() => ({}), [api, auth, id, studyId, enabled, writeReady]);
  const syncEpoch = useRef(0);
  const receipt = useRef<{ scope: object; epoch: number; references: string; revision: string; resolves?: number; previewIntent?: symbol } | undefined>(undefined);
  const [, renderReceipt] = useState(0);
  const conflict = useRef<{ scope: object; epoch: number; references: Chip[]; requiresChoice?: boolean } | undefined>(undefined);
  const baseline = useRef<{ scope: object; references: Chip[] } | undefined>(undefined);
  const writable = () => latest.current.enabled && latest.current.writeReady !== false && (latest.current.canWrite?.() ?? true);
  const isReady = () => {
    const live = latest.current, saved = receipt.current;
    return !!(writable() && !conflict.current && live.state.activeSessionId && saved?.scope === scope && saved.epoch === syncEpoch.current
      && live.auth === auth && live.workspace.current.activeProjectId === studyId && live.workspace.current.activeSessionId === id
      && saved.revision === live.revision && saved.references === signature(live.workspace.current.composer.references));
  };
  // A locally composed report can move before its first material write. A
  // previously saved selection disappearing is a deletion, even after a move.
  const localReports = useRef(new WeakMap<Chip[], { sessionId: string; moved: boolean }>());
  const verifiedUploads = useRef(new WeakSet<Chip>());
  const observed = useRef<Chip[]>([]);
  const seed = useRef<Chip[]>([]);
  const authorization = useRef(new AbortController());
  // A receipt to verify, never a command that a read may replay.
  const unverified = useRef<{ scope: object; source: Chip[]; desired: Chip[] } | undefined>(undefined);
  const sync = useRef<(intent?: Intent) => void>(() => {});
  const pendingChoice = useRef<{ conflict: object; kind: Intent["kind"]; references: Chip[] } | undefined>(undefined);
  const deferredFocus = useRef(false);
  const queues = useRef(new Map<string, Promise<void>>());
  useLayoutEffect(() => {
    const controller = new AbortController(); authorization.current = controller;
    localReports.current = new WeakMap(); verifiedUploads.current = new WeakSet();
    queues.current.clear(); seed.current = []; unverified.current = undefined;
    return () => { controller.abort(); queues.current.clear(); seed.current = []; unverified.current = undefined; };
  }, [api, auth]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, serial = 0;
    const authLifetime = authorization.current;
    observed.current = latest.current.workspace.current.composer.references;
    pendingChoice.current = undefined;
    receipt.current = undefined; conflict.current = undefined; baseline.current = undefined; unverified.current = undefined;
    setPending(false); setError(""); setLoading(false); setRestoringSelection(false); sync.current = () => {};
    if (!enabled || !id || !api.materials) return;
    // Local to this account/project/session lifetime. A duplicate must not
    // advance the ticket while the original GET, PATCH or reread is in flight.
    function schedule(next?: Intent) {
      if (!id || controller.signal.aborted) return;
      const explicitChoice = next && ["merge", "server", "replace"].includes(next.kind);
      const displayed = explicitChoice && conflict.current;
      if (displayed && pendingChoice.current?.conflict === displayed && pendingChoice.current.kind === next.kind
        && signature(pendingChoice.current.references) === signature(next.references)) return;
      pendingChoice.current = displayed ? { conflict: displayed, kind: next.kind, references: next.references } : undefined;
      // Capture and consume this click's grant before any network request.
      // An omitted grant always means a strictly read-only refresh.
      const selection = next && { ...next, expectedServerRefs: next.expectedServerRefs
        ?? (baseline.current?.scope === scope ? baseline.current.references : undefined) };
      const projectMaterial = (selection?.references ?? latest.current.workspace.current.composer.references)
        .some(chip => ["project", "public_selection", "daily_report"].includes(chip.kind));
      const upload = selection?.kind === "edit" && selection.references.find(ref => verifiedUploads.current.has(ref));
      if (upload) verifiedUploads.current.delete(upload);
      const ticket = ++serial, epoch = ++syncEpoch.current;
      if (!selection) setPending(true);
      receipt.current = undefined; renderReceipt(value => value + 1);
      clearTimeout(timer); timer = undefined;
      const authCurrent = () => !authLifetime.signal.aborted && latest.current.auth === auth;
      const inScope = () => !controller.signal.aborted && authCurrent() &&
        latest.current.workspace.current.activeSessionId === id && latest.current.workspace.current.activeProjectId === studyId;
      const live = () => inScope() && ticket === serial;
      const publish = (references: Chip[]) => {
        observed.current = references;
        latest.current.dispatch({ type: "COMPOSER", patch: { references } });
      };
      const verifySelection = (references: Chip[], desired: Chip[]) => {
        baseline.current = { scope, references };
        unverified.current = undefined;
        if (sameMaterialSelection(references, desired)) return true;
        receipt.current = undefined;
        conflict.current = { scope, epoch, references, requiresChoice: true };
        renderReceipt(value => value + 1);
        return false;
      };
      const work = async () => {
        if (!live()) return;
        try {
          // Every PATCH is preceded by a completed, same-owner, non-pending GET.
          let result = await api.materials(id, controller.signal);
          if (!live()) return;
          if (result.studyId !== studyId) { setError("会话归属尚未确认，请刷新状态。"); return; }
          if (result.pending) { timer = setTimeout(() => schedule(), 1800); return; }
          setError("");
          const previous = baseline.current?.scope === scope ? baseline.current.references : undefined;
          const changedElsewhere = previous && signature(previous) !== signature(result.references);
          baseline.current = { scope, references: result.references };
          let current = latest.current.workspace.current.composer.references;
          if (result.references.length) localReports.current.delete(current);
          const checking = unverified.current;
          if (!selection && checking?.scope === scope) {
            if (!verifySelection(result.references, checking.desired)) return;
            if (current === checking.source) { publish(result.references); current = result.references; }
          }
          if (!writable()) return;
          const same = signature(current) === signature(result.references);
          const expected = selection?.expectedServerRefs;
          const staleChoice = expected && signature(expected) !== signature(result.references);
          const requiresChoice = conflict.current?.scope === scope && conflict.current.requiresChoice;
          // No PATCH or receipt for local-only references. Deep research still
          // requires an exact server receipt, and any remote delta wins.
          const local = localReports.current.get(current);
          if (local?.moved && local.sessionId === id && !result.references.length && !selection
            && !conflict.current && !checking && !changedElsewhere && !latest.current.preserveDraft) return;
          // Upload already links the whole file on the server. Only the
          // session-authorized click can reconcile that exact extra pointer.
          const acceptsUpload = upload && !requiresChoice && !checking && !latest.current.preserveDraft
            && result.references.filter(ref => ref.fileId === upload.fileId).length === 1
            && result.references.some(ref => ref.kind === "local_file" && ref.id === upload.id && ref.fileId === upload.fileId
              && !ref.unavailable && !ref.locationId && !ref.page)
            && sameMaterialSelection(result.references.filter(ref => ref.id !== upload.id), current.filter(ref => ref !== upload));
          if (requiresChoice && !explicitChoice || staleChoice || !selection && !same && (conflict.current?.scope === scope || checking?.scope === scope
            || latest.current.preserveDraft || current.length > 0)
            || selection && !explicitChoice && !acceptsUpload && selection.kind !== "seed" && !same && (changedElsewhere
              || conflict.current?.scope === scope || !previous && selection?.kind === "switch")) {
            conflict.current = { scope, epoch, references: result.references, requiresChoice };
            renderReceipt(value => value + 1); return;
          }
          if (same) { conflict.current = undefined; unverified.current = undefined; }
          if (selection) {
            const desired = selection.kind === "server" ? result.references : (selection.kind === "merge" || selection.kind === "seed")
              ? [...result.references, ...current.filter(chip => !result.references.some(item => item.id === chip.id))]
              : selection.references;
            const add = desired.filter(chip => !chip.unavailable && !result.references.some(item => signature([item]) === signature([chip])));
            const remove = result.references.filter(item => !desired.some(chip => chip.id === item.id)).map(item => item.id);
            if (add.length || remove.length) {
              if (!live() || !writable()) return;
              unverified.current = { scope, source: current, desired };
              localReports.current.delete(current);
              await api.materials(id, controller.signal, { studyId, add, remove });
              if (!inScope()) return;
              result = await api.materials(id, controller.signal);
              if (!inScope() || result.studyId !== studyId || result.pending) {
                if (live()) timer = setTimeout(() => schedule(), 1800);
                return;
              }
              // Keep the baseline current even if a newer explicit click queued.
              baseline.current = { scope, references: result.references };
              if (!live() || !verifySelection(result.references, desired)) return;
            }
            seed.current = []; conflict.current = undefined; unverified.current = undefined;
            if (signature(result.references) !== signature(current)) publish(result.references);
          } else if (current === observed.current && signature(result.references) !== signature(current)) publish(result.references);
          setError("");
          receipt.current = { scope, epoch, resolves: selection?.resolves, previewIntent: selection?.previewIntent,
            revision: latest.current.revision, references: signature(result.references) };
          renderReceipt(value => value + 1);
        } catch (cause) {
          // Revocation belongs to the authorization generation, not the latest
          // read ticket. A queued focus must not hide a real 401/403.
          if (authCurrent() && latest.current.onError?.(cause, { projectMaterial, current: inScope() })) {
            authLifetime.abort(); controller.abort(); queues.current.clear();
            receipt.current = undefined; conflict.current = undefined; unverified.current = undefined;
            sync.current = () => {}; return;
          }
          if (live()) setError(cause instanceof AgentApiError && cause.status === 403
            ? cause.code === "public_source_disabled" ? "本项目已关闭公开资料，请取消选择相关材料后继续。草稿已保留。"
              : "资料权限核验未通过，请取消选择或刷新后核对项目权限。草稿已保留。"
            : selection ? "已选资料尚未保存，请重试或移除无效资料。" : "无法恢复已选资料，请重试。");
        } finally { if (live()) { pendingChoice.current = undefined; setLoading(false); setPending(timer !== undefined); } }
      };
      const queued = (queues.current.get(id) ?? Promise.resolve()).then(work);
      queues.current.set(id, queued);
      void queued.finally(() => { if (queues.current.get(id) === queued) queues.current.delete(id); });
    }
    sync.current = schedule;
    setRestoringSelection(observed.current.length > 0);
    setLoading(true);
    const initial = seed.current.filter(chip => observed.current.some(item => item.id === chip.id));
    seed.current = [];
    schedule(initial.length && latest.current.seedSessionId === id ? { kind: "seed", references: observed.current } : undefined);
    const refresh = () => {
      if (controller.signal.aborted) return;
      receipt.current = undefined; renderReceipt(value => value + 1);
      queueMicrotask(() => {
        if (controller.signal.aborted) return;
        if (latest.current.pauseRefresh) deferredFocus.current = true;
        else schedule();
      });
    };
    window.addEventListener("focus", refresh);
    return () => { controller.abort(); clearTimeout(timer); window.removeEventListener("focus", refresh); };
  }, [api, id, studyId, auth, enabled, writeReady, scope]);
  useLayoutEffect(() => {
    if (options.pauseRefresh || !deferredFocus.current) return;
    deferredFocus.current = false; sync.current();
  }, [options.pauseRefresh]);

  const previousRevision = useRef(revision);
  useLayoutEffect(() => {
    if (!enabled || !api.materials) return;
    if (!id) {
      if (refs.length && !seed.current.length) {
        seed.current = refs;
        if (!latest.current.deferCreate) void latest.current.create();
      } else seed.current = refs;
      return;
    }
    if (observed.current !== refs) {
      const before = observed.current; observed.current = refs;
      if ((!before.length || localReports.current.get(before)?.sessionId === id)
        && baseline.current?.scope === scope && !baseline.current.references.length
        && !conflict.current && !unverified.current && !pending && !error && refs.length && refs.every(ref =>
          (ref.kind === "report" || ref.kind === "section") && ref.studyId && ref.studyId === studyId && ref.reportId && !ref.unavailable))
        localReports.current.set(refs, { sessionId: id, moved: false });
      if (signature(before) !== signature(refs)) sync.current({ kind: "edit", references: refs });
    }
    if (revision !== previousRevision.current) { previousRevision.current = revision; sync.current(); }
  }, [refs, enabled, api, revision, id, studyId]);
  const displayedConflict = conflict.current?.scope === scope ? conflict.current : undefined;
  return { loading, pending, restoringSelection, error, ready: isReady(), isReady,
    verifiedUpload: (ref: Chip) => {
      const selected = latest.current.workspace.current.composer.references.find(item => item.id === ref.id);
      if (selected && !observed.current.some(item => item.fileId === ref.fileId) && sameMaterialSelection([selected], [ref])) verifiedUploads.current.add(selected);
    },
    recordMove: (sessionId: string, references: Chip[]) => {
      const local = localReports.current.get(references);
      if (local?.sessionId === sessionId) local.moved = true;
    },
    conflict: !!displayedConflict,
    conflictEpoch: displayedConflict?.epoch,
    isResolving: () => !!pendingChoice.current,
    resolvedPreviewIntent: receipt.current?.scope === scope ? receipt.current.previewIntent : undefined,
    resolvedConflictEpoch: receipt.current?.scope === scope ? receipt.current.resolves : undefined,
    serverReferences: displayedConflict?.references ?? [],
    canResolve: writable() && !loading && !pending && !!baseline.current && !error,
    resolve: (kind: Choice) => {
      // A callback retained from an earlier render cannot resolve a newer conflict.
      if (!displayedConflict || conflict.current !== displayedConflict || !writable()) return;
      if (options.previewIntent !== latest.current.previewIntent || state.composer !== latest.current.workspace.current.composer) return;
      sync.current({ kind, references: refs, previewIntent: options.previewIntent,
        resolves: displayedConflict.epoch === syncEpoch.current ? displayedConflict.epoch : undefined,
        expectedServerRefs: displayedConflict.references });
    },
    switchDraft: (update: () => void) => {
      update(); observed.current = latest.current.workspace.current.composer.references;
      sync.current({ kind: "switch", references: observed.current });
    },
    version: JSON.stringify([auth, studyId, id, revision, signature(refs)]), syncEpoch: syncEpoch.current,
    retry: () => { seed.current = []; sync.current(); } };
}
