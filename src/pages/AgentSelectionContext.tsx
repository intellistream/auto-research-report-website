import { createContext, useContext, type ReactNode } from "react";
import type { StructuredReferenceChip } from "./workbench-agent-contracts";

// The floating host outlives workspace remounts. Once deferred, a question
// must never become an automatic send just because the composer is empty.
export function selectionQuestion(text: string) {
  let status: "new" | "pending" | "accepted" = "new";
  return {
    text,
    get status() { return status; },
    defer() { if (status === "new") status = "pending"; },
    accept() {
      if (status === "accepted") return false;
      status = "accepted";
      return true;
    },
  };
}
export interface AgentSelectionDraft {
  id: string; reference: StructuredReferenceChip; quote: string; question?: ReturnType<typeof selectionQuestion>;
}
export interface AgentSelectionBridge {
  openSelection: (reference: StructuredReferenceChip, quote: string, question?: string) => boolean;
}
const Context = createContext<AgentSelectionBridge | null>(null);
export const useAgentSelection = () => useContext(Context);
export function AgentSelectionProvider({ value, children }: { value: AgentSelectionBridge | null; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
