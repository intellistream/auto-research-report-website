import supplements from "../../../data/group-research/research-comparisons.v1.json";
import audit from "../../../data/group-research/research-audit.v2.json";

export const comparisonLabels = {
  direct: "有据对照",
  context: "局部参照",
  no: "已核查，未建立对照",
} as const;

export type ComparisonStatus = keyof typeof comparisonLabels;

type Reference = { label: string; url: string };
type DetailedComparison = {
  modId: string; title: string; question: string; versions: string; next: string;
  comparisons: { title: string; conclusion: string; rows: string[][]; sources: Reference[] }[];
};
type Recheck = {
  id: string; judgement: string; mechanism: string; evidence: string; conclusion: string;
  source: Reference; version: string;
};
type AuditRecord = {
  modId: string; kind: ComparisonStatus; axis?: string; mechanism?: string; evidence?: string;
  conclusion?: string; sources?: Reference[]; localSources: Reference[]; rechecked?: Recheck[];
};
export type ResearchComparison = AuditRecord & { entry?: DetailedComparison };

export const comparisonEntries: DetailedComparison[] = supplements;
const detailed = new Map(comparisonEntries.map(item => [item.modId, item]));
export const researchComparisons = new Map<string, ResearchComparison>(
  (audit as AuditRecord[]).map(record => [record.modId, { ...record, entry: detailed.get(record.modId) }])
);

export function findComparisonByRelation(relation: string) {
  return [...researchComparisons.values()].find(record => record.rechecked?.some(item => item.id === relation));
}

export function comparisonSearchText(id: string) {
  const record = researchComparisons.get(id);
  if (!record) return "";
  const sources = [
    ...(record.sources ?? []),
    ...(record.rechecked?.map(item => item.source) ?? []),
    ...(record.entry?.comparisons.flatMap(item => item.sources) ?? []),
  ];
  const sourceTerms = sources.flatMap(({ label, url }) => {
    const pr = url.match(/\/pull\/(\d+)/)?.[1];
    return [label, url, pr ? "#" + pr : ""];
  });
  return [record.axis, record.mechanism, ...sourceTerms].join(" ");
}
