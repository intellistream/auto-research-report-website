import type { AgentWorkspaceState, AgentFailureRecord } from "./workbench-agent-state";
import type { CreateAgentTurnInput } from "./workbench-agent-contracts";
import type { CreateSkillRun } from "./workbench-research-contracts";

export interface PendingTurnOperation {
  idempotencyKey: string; sessionId: string; baselineTurnIds: ReadonlySet<string>; requestFingerprint: string;
  input: CreateAgentTurnInput; checkedTerminalTurnIds: Set<string>;
  failure: AgentFailureRecord;
}

export type PendingNatureOperation = {
  projectId: string; sessionId: string; payload: CreateSkillRun;
  snapshot?: AgentWorkspaceState["composer"];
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
    save: (lease: number, next: ComposerDraftSnapshot) => {
      if (lease === epoch) snapshot = next;
    },
    clear: () => { epoch++; snapshot = undefined; },
  };
}
export type ComposerDraftStore = ReturnType<typeof createComposerDraftStore>;
