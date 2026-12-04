import type { Bundle } from "./types";
import { relationState } from "./selectors";
import supplements from "../../../data/group-research/research-comparisons.v1.json";
import screening from "../../../data/group-research/research-screening.v1.json";

export const comparisonLabels = {
  supported: "有据对照",
  candidate: "线索待核查",
  rejected: "已核查，未建立对照",
  review_needed: "来源变更，需复核",
  unassessed: "尚未核查",
} as const;

type Reference = { label: string; url: string };
type EditorialComparison = {
  modId: string; title: string; question: string; versions: string; next: string;
  comparisons: { title: string; conclusion: string; rows: string[][]; sources: Reference[] }[];
};
type ScreeningRow = { id: string; count: number; candidates: Reference[] };
export const comparisonEntries: EditorialComparison[] = supplements;
export const screeningEntries: { corpusId: string; totalPRs: number; mods: ScreeningRow[] } = screening;
export type ComparisonStatus = keyof typeof comparisonLabels;
export type ResearchComparison = {
  status: ComparisonStatus;
  legacy?: string;
  entry?: (typeof comparisonEntries)[number];
  screen?: (typeof screeningEntries.mods)[number];
};

export function getResearchComparisons(bundle?: Bundle): Map<string, ResearchComparison> {
  const result = new Map<string, ResearchComparison>();
  for (const screen of screeningEntries.mods) {
    result.set(screen.id, { status: screen.count ? "candidate" : "unassessed", screen });
  }
  if (bundle) {
    for (const mod of bundle.payload.mods) {
      const status = relationState(bundle, mod.id);
      const coverage = bundle.payload.coverage.find(row => row.modId === mod.id);
      const previous = result.get(mod.componentId);
      const hasPending = Boolean(coverage?.screening?.pendingCount || previous?.screen?.count);
      result.set(mod.componentId, {
        ...previous,
        status: status === "unassessed" && hasPending ? "candidate" : status,
        legacy: status !== "unassessed" ? mod.componentId : undefined,
      });
    }
  }
  for (const entry of comparisonEntries) {
    result.set(entry.modId, { ...result.get(entry.modId), status: "supported", entry });
  }
  return result;
}
