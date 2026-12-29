import { hasComposerDraft, type AgentWorkspaceState, type AgentFailureRecord } from "./workbench-agent-state";
import type { CreateAgentTurnInput } from "./workbench-agent-contracts";
import type { WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";

export interface PendingTurnOperation {
  idempotencyKey: string; sessionId: string; projectId: string | null; baselineTurnIds: ReadonlySet<string>; requestFingerprint: string;
  input: CreateAgentTurnInput; checkedTerminalTurnIds: Set<string>;
  failure: AgentFailureRecord;
}

export type PendingNatureOperation = {
  projectId: string; sessionId: string; manifestId: string;
  payload: Parameters<WorkbenchSkillRunsApi["confirmAndStartSkillRun"]>[2];
  snapshot?: AgentWorkspaceState["composer"];
  resolveOnly?: true;
};

export type ComposerDraftSnapshot = {
  parkedDrafts: AgentWorkspaceState["parkedDrafts"];
  sessionConflicts?: { scope: string; pairs: ReadonlySet<string> };
  quarantinedSessions?: ReadonlySet<string>;
  pendingTurns: Map<string, PendingTurnOperation>;
  unresolved: Map<string, Record<string, AgentFailureRecord>>;
  researchSources: AgentWorkspaceState["researchComposerSources"];
  pendingNature: Map<string, PendingNatureOperation>;
  pendingSessionMoves?: AgentWorkspaceState["pendingSessionMoves"];
  retainedSessionDrafts?: AgentWorkspaceState["retainedSessionDrafts"];
};

/** Private, tab-memory-only storage. Revocation fences writes from old mounts. */
export function createComposerDraftStore() {
  let epoch = 0;
  // A parked composer is the only key. No card, authorization or send intent.
  let judgmentRequirements = new WeakMap<AgentWorkspaceState["composer"], string>();
  let snapshot: ComposerDraftSnapshot | undefined;
  const meaningful = (next: ComposerDraftSnapshot): ComposerDraftSnapshot => {
    const parkedDrafts = next.parkedDrafts.filter(item => {
      const id = item.page.startsWith("session:") ? item.page.slice(8) : undefined;
      return item.draftId || hasComposerDraft(item.composer) || (id && (next.pendingTurns.has(id)
        || next.pendingNature.has(id) || Object.keys(next.unresolved.get(id) ?? {}).length));
    });
    return parkedDrafts.length === next.parkedDrafts.length ? next : { ...next, parkedDrafts };
  };
  return {
    epoch: () => epoch,
    get judgmentRequirements() { return judgmentRequirements; },
    // Only claim() can transfer quarantined records to a workspace for a new
    // detail check. A normal read must never publish their text or replay keys.
    read: (lease: number): ComposerDraftSnapshot | undefined => {
      if (lease !== epoch || !snapshot) return;
      const hidden = snapshot.quarantinedSessions;
      if (!hidden?.size) return snapshot;
      const visible = <T,>(items: Map<string, T>) => new Map([...items].filter(([id]) => !hidden.has(id)));
      return {
        parkedDrafts: snapshot.parkedDrafts.filter(item => !item.page.startsWith("session:") || !hidden.has(item.page.slice(8))),
        pendingTurns: visible(snapshot.pendingTurns), pendingNature: visible(snapshot.pendingNature),
        unresolved: visible(snapshot.unresolved),
        researchSources: Object.fromEntries(Object.entries(snapshot.researchSources).filter(([, source]) => !hidden.has(source.sessionId))),
        pendingSessionMoves: Object.fromEntries(Object.entries(snapshot.pendingSessionMoves ?? {}).filter(([id]) => !hidden.has(id))),
        retainedSessionDrafts: Object.fromEntries(Object.entries(snapshot.retainedSessionDrafts ?? {}).filter(([id]) => !hidden.has(id))),
      };
    },
    // The mounted workspace becomes the sole owner of private drafts. Advancing
    // the lease also prevents a previous mount from writing back an old copy.
    claim: () => {
      const saved = snapshot && meaningful(snapshot);
      snapshot = undefined;
      return { lease: ++epoch, snapshot: saved };
    },
    save: (lease: number, next: ComposerDraftSnapshot) => {
      if (lease === epoch) snapshot = meaningful(next);
    },
    clear: () => { epoch++; snapshot = undefined; judgmentRequirements = new WeakMap(); },
  };
}
export type ComposerDraftStore = ReturnType<typeof createComposerDraftStore>;
