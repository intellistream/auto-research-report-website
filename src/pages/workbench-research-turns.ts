import { pendingSnapshot, pruneTurns } from "./workbench-turn-recovery";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import type { ResearchReference, ResearchTurnInput, SkillRunView } from "./workbench-research-contracts";
import type { SkillRunInvalidation, StageVerification, WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";

export type ResearchItem = Pick<SkillRunView, "sessionId" | "projectId" | "skillKey" | "revision" | "state" | "errorCode" | "judgmentRefs" | "judgmentsNeedReview"> & {
  routeDecision?: "supplement" | "withdraw";
  scopeDigest?: string;
  runId: string; createdAt: number; summary: string; stage: string | null;
  intent?: ResearchTurnInput["intent"] | "follow_up"; ref?: ResearchReference; accepted?: string; provisional?: boolean;
  artifactRefs: SkillRunView["artifacts"]; verification?: StageVerification;
  nextAction: null | "read" | "cancel" | "retry" | "confirm_cost" | "continue";
  recheck?: string[]; diff?: { op: "replace" | "insert"; before: string; after: string; blockId: string };
  answer?: string;
  successors?: Record<string,{runId:string; revision:number}>;
  anchors?: Record<string, LocalFileAnchor[]>; spanIds?: string[];
};
export type HistoryPage = { items: ResearchItem[]; cursor: string | null; writable: boolean };

type TurnScope = Pick<ResearchItem, "runId" | "projectId" | "sessionId" | "skillKey">;
function sameTurnScope(a: TurnScope, b: TurnScope) {
  return a.runId === b.runId && a.projectId === b.projectId && a.sessionId === b.sessionId && a.skillKey === b.skillKey;
}

export function mergeTurns(items: ResearchItem[], updates: ResearchItem[]) {
  const map = new Map(items.map(i => [i.runId, i]));
  for (const item of updates) {
    const current = map.get(item.runId);
    const winner = current && current.revision > item.revision ? current : item;
    const other = winner === item ? current : item;
    let merged = winner;
    if (other && !other.provisional && sameTurnScope(winner, other)) {
      // Either argument can carry authoritative identity. Keep all execution and
      // output fields on the winner; fill only absent creation-time metadata.
      const identity = {
        summary: (winner.summary == null || winner.summary === "") && other.summary != null ? other.summary : winner.summary,
        createdAt: (winner.createdAt == null || winner.createdAt === 0) && other.createdAt != null ? other.createdAt : winner.createdAt,
        intent: winner.intent === undefined ? other.intent : winner.intent,
        ref: winner.ref === undefined ? other.ref : winner.ref,
        spanIds: winner.spanIds === undefined ? other.spanIds : winner.spanIds,
      };
      if (winner.provisional || (Object.keys(identity) as (keyof typeof identity)[]).some(key => identity[key] !== winner[key]))
        merged = { ...winner, ...identity, provisional: false };
    }
    map.set(item.runId, merged);
  }
  return [...map.values()].sort((a,b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId));
}

export function useResearchTurns(api: WorkbenchSkillRunsApi, scope: string, projectId: string | null, sid: string | null,
  enabled: boolean, invalidate: (notice: SkillRunInvalidation) => void, paused = false, owner?: string) {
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
    const snapshot = owner ? pendingSnapshot() : [];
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
      if (owner) void pruneTurns(snapshot, owner, projectId, sid,
        rows.filter(i => !i.judgmentsNeedReview && i.state !== "revoked").map(i => i.runId),
        () => !signal.aborted && version.current === token && !pausedRef.current).catch(() => {});
      const revisions = new Map(rows.map(row => [row.runId, row.revision]));
      setItems(old => mergeTurns(rows, old.filter(i => (revisions.get(i.runId) ?? Infinity) < i.revision)));
      historyRead.current = { complete: true, pending: false, resume: false };
      allow(active);
      select(prev => prev && rows.some(i => i.runId === prev.runId && !i.judgmentsNeedReview) ? prev : undefined);
    } catch {
      if (!signal.aborted && version.current === token) { setItems([]); allow(false); select(undefined); }
    } finally { if (version.current === token) historyRead.current.pending = false; }
  }, [api, projectId, sid, enabled, invalidate, owner]);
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
      if (prior && !sameTurnScope(prior, { runId: view.id, projectId: view.projectId, sessionId: view.sessionId, skillKey: view.skillKey })) return old;
      if (prior && (prior.revision > view.revision || prior.revision === view.revision && prior.state === view.state && !!prior.judgmentsNeedReview === !!view.judgmentsNeedReview)) return old;
      return mergeTurns(old, [{ createdAt: 0, summary: "", provisional: !prior, ...prior,
        projectId: view.projectId, sessionId: view.sessionId, skillKey: view.skillKey, runId: view.id, errorCode: view.errorCode,
        revision: view.revision, stage: view.phase, state: view.state, artifactRefs: view.artifacts,
        judgmentRefs: view.judgmentRefs, judgmentsNeedReview: view.judgmentsNeedReview,
        nextAction: view.judgmentsNeedReview ? null : view.state === "running" || view.state === "queued" ? "cancel" : "read" }]);
    });
  };
  return { items, writable: writable && enabled && !paused, target, select, record, focused, focus, epoch,
    options: { signal, projectId: projectId ?? undefined, onInvalidated: invalidate },
    reload: (afterConfirmation = false) => refresh(signal, afterConfirmation),
    async accepted(id: string) { await refresh(signal); if (!signal.aborted) { focus(id); bump(n => n+1); } },
  };
}
export type ResearchFeed = ReturnType<typeof useResearchTurns>;
