import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { WorkbenchAgentApi } from "../workbench-agent-api";
import type { StructuredReferenceChip as Chip } from "../workbench-agent-contracts";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "../workbench-agent-state";

type Change = { add: Chip[]; remove: string[]; studyId: string | null };
const signature = (items: Chip[]) => JSON.stringify(items.map(chip => Object.entries(chip)
  .filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))));
type Options = {
  api: WorkbenchAgentApi; state: AgentWorkspaceState; workspace: RefObject<AgentWorkspaceState>;
  enabled: boolean; auth: string; revision: string; dispatch: (action: AgentWorkspaceAction) => void;
  create: () => Promise<void>;
  deferCreate: boolean;
  pauseRefresh?: boolean;
  onError?: (error: unknown) => boolean;
};

// Serialize small deltas for each conversation. A late read must never undo a
// newer click, replace a pending upload or put a chip into a different chat.
export function useConversationMaterials(options: Options) {
  const { state, api, enabled, auth, revision } = options;
  const refs = state.composer.references;
  const id = state.activeSessionId, studyId = state.activeProjectId;
  const latest = useRef(options);
  latest.current = options;
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(false);
  const scope = useMemo(() => ({}), [api, auth, id, studyId, enabled, retry]);
  const syncEpoch = useRef(0);
  const receipt = useRef<{ scope: object; epoch: number; references: string; revision: string } | undefined>(undefined);
  const [, renderReceipt] = useState(0);
  const isReady = () => {
    const live = latest.current, saved = receipt.current;
    return !!(live.enabled && live.state.activeSessionId && saved?.scope === scope && saved.epoch === syncEpoch.current
      && live.auth === auth && live.workspace.current.activeProjectId === studyId && live.workspace.current.activeSessionId === id
      && saved.revision === live.revision && saved.references === signature(live.workspace.current.composer.references));
  };
  const observed = useRef<Chip[]>([]);
  const seed = useRef<Chip[]>([]);
  const sync = useRef<(change?: Change) => void>(() => {});
  const deferredFocus = useRef(false);
  const queues = useRef(new Map<string, Promise<void>>());
  const failed = useRef(new Map<string, Change[]>());
  const writeLifetime = useRef(new AbortController());
  useLayoutEffect(() => {
    const controller = new AbortController();
    writeLifetime.current = controller;
    return () => {
      controller.abort();
      failed.current.clear();
      queues.current.clear();
      seed.current = [];
    };
  }, [api, auth]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>, serial = 0;
    observed.current = latest.current.workspace.current.composer.references;
    receipt.current = undefined;
    setError(""); setLoading(false);
    sync.current = () => {};
    if (!enabled || !id || !api.materials) return;
    const writeSignal = writeLifetime.current.signal;
    function schedule(change?: Change) {
      if (!id || controller.signal.aborted) return;
      const ticket = ++serial;
      const epoch = ++syncEpoch.current;
      receipt.current = undefined; renderReceipt(value => value + 1);
      clearTimeout(timer);
      const live = () => !controller.signal.aborted && ticket === serial && !writeSignal.aborted &&
        latest.current.auth === auth &&
        latest.current.workspace.current.activeSessionId === id && latest.current.workspace.current.activeProjectId === studyId;
      const work = async () => {
        let changes = (failed.current.get(id) ?? []).filter(item => item.studyId === studyId);
        if (change) changes = [...changes, change];
        try {
          let result;
          while (changes.length) {
            if (writeSignal.aborted) return;
            result = await api.materials(id, writeSignal, changes[0]);
            changes = changes.slice(1);
            failed.current.delete(id);
          }
          if (!live()) return;
          // A PATCH acknowledgement is not a completed synchronization read.
          result = await api.materials(id, controller.signal);
          if (!live() || result.studyId !== studyId) return;
          setError("");
          const current = latest.current.workspace.current.composer.references;
          if (current === observed.current && signature(result.references) !== signature(current)) {
            observed.current = result.references;
            latest.current.dispatch({ type: "COMPOSER", patch: { references: result.references } });
          }
          if (result.pending) timer = setTimeout(schedule, 1800);
          else {
            receipt.current = { scope, epoch, revision: latest.current.revision, references: signature(result.references) };
            renderReceipt(value => value + 1);
          }
        } catch (cause) {
          if (live() && latest.current.onError?.(cause)) return;
          if (!writeSignal.aborted && changes.length) failed.current.set(id, changes);
          if (live()) setError(changes.length ? "已选资料尚未保存，请重试或移除无效资料。" : "无法恢复已选资料，请重试。");
        } finally {
          if (live()) setLoading(false);
        }
      };
      const queued = (queues.current.get(id) ?? Promise.resolve()).then(work);
      queues.current.set(id, queued);
      void queued.finally(() => { if (queues.current.get(id) === queued) queues.current.delete(id); });
    }
    sync.current = schedule;
    setLoading(true);
    const initial = seed.current.filter(chip => observed.current.some(item => item.id === chip.id));
    seed.current = [];
    schedule(initial.length ? { studyId, add: initial, remove: [] } : undefined);
    const refresh = () => {
      if (controller.signal.aborted) return;
      // Fence a same-task confirmation before React or a microtask can run.
      receipt.current = undefined; renderReceipt(value => value + 1);
      queueMicrotask(() => {
        if (controller.signal.aborted) return;
        if (latest.current.pauseRefresh) deferredFocus.current = true;
        else schedule();
      });
    };
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort(); clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [api, id, studyId, auth, enabled, retry, scope]);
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
      const before = observed.current;
      observed.current = refs;
      const add = refs.filter(chip => !chip.unavailable && !before.some(item => JSON.stringify(item) === JSON.stringify(chip)));
      const remove = before.filter(item => !refs.some(chip => chip.id === item.id)).map(item => item.id);
      if (add.length || remove.length) {
        if (remove.length) {
          const pending = failed.current.get(id) ?? [];
          failed.current.set(id, pending.map(update => ({ ...update, add: update.add.filter(item => !remove.includes(item.id)) })));
        }
        sync.current({ studyId, add, remove });
      }
    }
    if (revision !== previousRevision.current) {
      previousRevision.current = revision;
      sync.current();
    }
  }, [refs, enabled, api, revision, id, studyId]);
  return { loading, error, ready: isReady(), isReady,
    version: JSON.stringify([auth, studyId, id, revision, signature(refs)]), syncEpoch: syncEpoch.current,
    retry: () => { seed.current = []; setRetry(value => value + 1); } };
}
