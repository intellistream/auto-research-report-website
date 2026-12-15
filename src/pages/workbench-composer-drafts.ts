import type { AgentWorkspaceState, AgentFailureRecord } from "./workbench-agent-state";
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
  pendingTurns: Map<string, PendingTurnOperation>;
  unresolved: Map<string, Record<string, AgentFailureRecord>>;
  researchSources: AgentWorkspaceState["researchComposerSources"];
  pendingNature: Map<string, PendingNatureOperation>;
};

/** Private, tab-memory-only storage. Revocation fences writes from old mounts. */
export function createComposerDraftStore() {
  let epoch = 0;
  let snapshot: ComposerDraftSnapshot | undefined;
  return {
    epoch: () => epoch,
    read: (lease: number) => lease === epoch ? snapshot : undefined,
    // The mounted workspace becomes the sole owner of private drafts. Advancing
    // the lease also prevents a previous mount from writing back an old copy.
    claim: () => {
      const saved = snapshot;
      snapshot = undefined;
      return { lease: ++epoch, snapshot: saved };
    },
    save: (lease: number, next: ComposerDraftSnapshot) => {
      if (lease === epoch) snapshot = next;
    },
    clear: () => { epoch++; snapshot = undefined; },
  };
}
export type ComposerDraftStore = ReturnType<typeof createComposerDraftStore>;
