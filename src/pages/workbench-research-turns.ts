import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import type { ResearchReference, ResearchTurnInput, SkillRunView } from "./workbench-research-contracts";
import type { SkillRunInvalidation, StageVerification, WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";

export type ResearchItem = Pick<SkillRunView, "sessionId" | "projectId" | "skillKey" | "revision" | "state" | "errorCode"> & {
  runId: string; createdAt: number; summary: string; stage: string | null;
  intent?: ResearchTurnInput["intent"] | "follow_up"; ref?: ResearchReference; accepted?: string; provisional?: boolean;
  artifactRefs: SkillRunView["artifacts"]; verification?: StageVerification;
  nextAction: "read" | "cancel" | "retry" | "confirm_cost" | "continue";
  recheck?: string[]; diff?: { op: "replace" | "insert"; before: string; after: string; blockId: string };
  answer?: string;
  successors?: Record<string,{runId:string; revision:number}>;
  anchors?: Record<string, LocalFileAnchor[]>; spanIds?: string[];
};
export type HistoryPage = { items: ResearchItem[]; cursor: string | null; writable: boolean };

export function mergeTurns(items: ResearchItem[], updates: ResearchItem[]) {
  const map = new Map(items.map(i => [i.runId, i]));
  for (const item of updates) {
    const current = map.get(item.runId);
    const next = current && current.revision > item.revision ? current : item;
    const history = !item.provisional ? item : current && !current.provisional ? current : undefined;
    const sameScope = history && next.runId === history.runId && next.projectId === history.projectId
      && next.sessionId === history.sessionId && next.skillKey === history.skillKey;
    const missingIdentity = (["intent", "ref", "spanIds", "summary", "createdAt"] as const)
      .some(key => next[key] === undefined && history?.[key] !== undefined);
    // History may fill creation-time identity only. Never copy its older execution,
    // artifacts, answer/diff, acceptance, verification, successors or artifact anchors.
    map.set(item.runId, sameScope && next !== history && (next.provisional || missingIdentity) ? {
      ...next,
      summary: next.provisional || next.summary === undefined ? history.summary : next.summary,
      createdAt: next.provisional || next.createdAt === undefined ? history.createdAt : next.createdAt,
      intent: next.intent === undefined ? history.intent : next.intent,
      ref: next.ref === undefined ? history.ref : next.ref,
      spanIds: next.spanIds === undefined ? history.spanIds : next.spanIds,
      provisional: false,
    } : next);
  }
  return [...map.values()].sort((a,b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId));
}

export function useResearchTurns(api: WorkbenchSkillRunsApi, scope: string, projectId: string | null, sid: string | null,
  enabled: boolean, invalidate: (notice: SkillRunInvalidation) => void, paused = false) {
  const [items, setItems] = useState<ResearchItem[]>([]);
  const [writable, allow] = useState(false);
  const [target, select] = useState<ResearchReference>();
  const [focused, focus] = useState("");
  const [epoch, bump] = useState(0);
  const [controller, setController] = useState(() => new AbortController());
  const version = useRef(0);
  const pausedRef = useRef(paused); pausedRef.current = paused;
  const historyRead = useRef({ complete: false, pending: false, resume: false });
  const activeController = useRef(controller);
  const refresh = useCallback(async (signal: AbortSignal, afterConfirmation = false) => {
    if (!enabled || pausedRef.current || !sid || !projectId || signal.aborted) return;
    const token = ++version.current;
    historyRead.current.pending = afterConfirmation || !historyRead.current.complete;
    let cursor: string | null = null;
    const rows: ResearchItem[] = [];
    try {
      let active = false;
      do {
        const page: HistoryPage = await api.researchTurns(sid, cursor, { projectId, signal, onInvalidated: notice => {
          if (!signal.aborted && version.current === token && !pausedRef.current && notice.reason !== "not_found") invalidate(notice);
        } });
        if (signal.aborted || pausedRef.current || version.current !== token) return;
        rows.push(...page.items);
        active = page.writable;
        cursor = page.cursor;
      } while (cursor);
      const revisions = new Map(rows.map(row => [row.runId, row.revision]));
      setItems(old => mergeTurns(rows, old.filter(i => (revisions.get(i.runId) ?? Infinity) < i.revision)));
      historyRead.current = { complete: true, pending: false, resume: false };
      allow(active);
      select(prev => prev && rows.some(i => i.runId === prev.runId) ? prev : undefined);
    } catch {
      if (!signal.aborted && version.current === token) { setItems([]); allow(false); select(undefined); }
    } finally { if (version.current === token) historyRead.current.pending = false; }
  }, [api, projectId, sid, enabled, invalidate]);
  useLayoutEffect(() => {
    const request = new AbortController();
    activeController.current = request; historyRead.current = { complete: false, pending: false, resume: false };
    setController(request); setItems([]); allow(false); select(undefined); focus("");
    void refresh(request.signal);
    return () => request.abort();
  }, [scope, refresh]);
  // Recover an interrupted initial or post-confirmation history read exactly
  // once per authorized resume. Never replay a preview, confirmation or task.
  useLayoutEffect(() => {
    if (paused) {
      if (historyRead.current.pending) historyRead.current.resume = true;
      version.current++;
    } else if (enabled && historyRead.current.resume) {
      historyRead.current.resume = false;
      void refresh(activeController.current.signal, true);
    }
  }, [paused, enabled, refresh]);
  const signal = controller.signal;
  const record = (view: SkillRunView) => {
    if (signal.aborted || view.sessionId !== sid || view.projectId !== projectId || view.workflowVersion !== "research-v2") return;
    setItems(old => {
      const prior = old.find(i => i.runId === view.id);
      if (prior && prior.revision >= view.revision && prior.state === view.state) return old;
      return mergeTurns(old, [{ createdAt: 0, summary: "", provisional: !prior, ...prior,
        projectId: view.projectId, sessionId: view.sessionId, skillKey: view.skillKey, runId: view.id, errorCode: view.errorCode,
        revision: view.revision, stage: view.phase, state: view.state, artifactRefs: view.artifacts,
        nextAction: view.state === "running" || view.state === "queued" ? "cancel" : "read" }]);
    });
  };
  return { items, writable: writable && enabled && !paused, target, select, record, focused, focus, epoch,
    options: { signal, projectId: projectId ?? undefined, onInvalidated: invalidate },
    reload: (afterConfirmation = false) => refresh(signal, afterConfirmation),
    async accepted(id: string) { await refresh(signal); if (!signal.aborted) { focus(id); bump(n => n+1); } },
  };
}
export type ResearchFeed = ReturnType<typeof useResearchTurns>;
