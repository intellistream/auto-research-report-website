import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { WorkbenchAgentApi } from "../workbench-agent-api";
import type { StructuredReferenceChip as Chip } from "../workbench-agent-contracts";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "../workbench-agent-state";

type Change = { add: Chip[]; remove: string[]; studyId: string | null };
type Options = {
  api: WorkbenchAgentApi; state: AgentWorkspaceState; workspace: RefObject<AgentWorkspaceState>;
  enabled: boolean; auth: string; revision: string; dispatch: (action: AgentWorkspaceAction) => void;
  create: () => Promise<void>;
  deferCreate: boolean;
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
  const observed = useRef<Chip[]>([]);
  const seed = useRef<Chip[]>([]);
  const sync = useRef<(change?: Change) => void>(() => {});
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
    setError(""); setLoading(false);
    sync.current = () => {};
    if (!enabled || !id || !api.materials) return;
    const writeSignal = writeLifetime.current.signal;
    function schedule(change?: Change) {
      if (!id || controller.signal.aborted) return;
      const ticket = ++serial;
      clearTimeout(timer);
      const live = () => !controller.signal.aborted && ticket === serial && !writeSignal.aborted &&
        latest.current.workspace.current.activeSessionId === id && latest.current.workspace.current.activeProjectId === studyId;
      const work = async () => {
        let changes = failed.current.get(id) ?? [];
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
          result ??= await api.materials(id, controller.signal);
          if (!live() || result.studyId !== studyId) return;
          setError("");
          const current = latest.current.workspace.current.composer.references;
          const signature = (items: Chip[]) => JSON.stringify(items.map(chip => Object.entries(chip)
            .filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))));
          if (current === observed.current && signature(result.references) !== signature(current)) {
            observed.current = result.references;
            latest.current.dispatch({ type: "COMPOSER", patch: { references: result.references } });
          }
          if (result.pending) timer = setTimeout(schedule, 1800);
        } catch {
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
    const refresh = () => schedule();
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort(); clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [api, id, studyId, auth, enabled, retry]);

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
  return { loading, error, retry: () => { seed.current = []; setRetry(value => value + 1); } };
}
