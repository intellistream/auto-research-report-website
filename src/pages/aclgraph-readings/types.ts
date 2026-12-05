import type { LifecycleMap } from "../aclgraph-lifecycle-maps";

export type ResearchThread = {
  label: string; question: string; entry: string; source: string;
  evidence: string | readonly string[]; inference: string; annotations: Partial<Record<string, string>>;
};
export type TopicOutline = {
  question: string; title: string;
  background: readonly string[]; progress: readonly string[]; limits: readonly string[];
  objects: Record<string, { title: string; detail: string; x: number; y: number }>;
  relations: Record<string, {
    from: string; to: string; verb: string; background: { lead: string; detail: string }; future: string; experiment: string;
  }>;
  research: readonly ResearchThread[];
};
export type Placement = {
  kind: string; primary: string; notes: Partial<Record<string, { finding: string; limit: string }>>;
};
export type ReadingModel = TopicOutline & {
  id: string; defaultSource: string; works: readonly LifecycleMap[]; placements: Record<string, Placement>;
};
export type WorkStudy = {
  id: string; name: string; edge: string; question: string; contribution?: string;
  input: string; dependency: string; actor: string; observer: string; observation: string;
  inputs: readonly [string, string]; links: readonly [string, string, string];
  states: readonly [string, string]; actions: readonly [string, string]; effects: readonly [string, string];
  limit: string;
};
