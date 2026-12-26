import supplements from "../../../data/group-research/research-comparisons.v1.json";
import audit from "../../../data/group-research/research-audit.v3.json";

import type { ComparisonStatus } from "./research-directory";

export const comparisonReviewedOn = [...new Set(audit.items.map(item => item.reviewedOn ?? audit.reviewedOn))].sort().join("、");

type Reference = { label: string; url: string };
type DetailedComparison = {
  modId: string; title: string; question: string; versions: string; next?: string;
  previousQuestion?: { id: string; snapshot: string };
  comparisons: { title: string; conclusion: string; rows: string[][]; sources: Reference[] }[];
};
export type ComparisonSource = Reference & {
  kind: string; condition: string; version?: string; note?: string; decisive?: boolean; relationId?: string;
};
type AuditRecord = {
  modId: string; kind: ComparisonStatus; axis: string; reason: string;
  sources: ComparisonSource[]; localSources: Reference[];
};
export type ResearchComparison = AuditRecord & { entry?: DetailedComparison };

export const comparisonEntries: DetailedComparison[] = supplements;
const detailed = new Map(comparisonEntries.map(item => [item.modId, item]));
export const researchComparisons = new Map<string, ResearchComparison>(
  (audit.items as AuditRecord[]).map(record => [record.modId, { ...record, entry: detailed.get(record.modId) }])
);
