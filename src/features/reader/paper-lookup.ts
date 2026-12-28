import type { AclGraphPaperCard, AclGraphProblem } from "../../pages/aclgraph-analysis";
import type { Report } from "../../pages/report-preview-data";
import type { EvidenceLocator, ProjectEvidenceItem } from "../../pages/workbench-research-contracts";
import { normalizeTerms } from "../../navigation-terms";
import { matchesPaperIdentity, parseArxivId, resolvePaperIdentity } from "./paper-identity";

// Reuse the evidence wire fields. Discovery does not grant access or create a pin.
export type PaperLookupRecord = Pick<ProjectEvidenceItem,
  "kind" | "paperIdentity" | "locator" | "readDepth" | "evidenceLevel" | "conditions" | "limitations"> & {
  key: string; title: string; summary: string; to: string; sourceLabel: string;
  sourceKey?: string; pinnedRevision?: string;
  experimentalConditions: string;
  references: {
    locator: EvidenceLocator; evidenceLevel: string | null; checkedAt: string | null;
    sourceRevision: string | null; applicability: string | null; sourceUrl: string | null;
  }[];
};

export const unknownPaperConditions = () => ({
  unknownFields: ["hardware", "model", "precision", "parallelism", "workload", "memoryBudget", "baselineTuning", "metric"],
});
const locator = (section: string | null, locationId: string | null = null): EvidenceLocator =>
  ({ page: null, section, locationId, parseVersion: null });
const readDepth = { fulltext: "full_text", sections: "sections", abstract_only: "abstract" } as const;
export const paperReadDepthLabel = { metadata: "阅读范围未提供", abstract: "基于摘要", sections: "正文重点核读", full_text: "全文精读", visual_checked: "已核对图表" } as const;

export function topicPaperRecord(card: AclGraphPaperCard, problemId: string, path: string, sourceLabel: string): PaperLookupRecord | null {
  const primary = parseArxivId(card.arxivId ?? "") ?? parseArxivId(card.url ?? "");
  const declared = [card.arxivId, parseArxivId(card.url ?? "") ? card.url : undefined,
    ...card.evidenceRefs.flatMap(ref => [
      /^v[1-9][0-9]*$/.test(ref.sourceRevision ?? "") && primary ? primary.arxivId + ref.sourceRevision!
        : parseArxivId(ref.sourceRevision ?? "") ? ref.sourceRevision : undefined,
      parseArxivId(ref.sourceUrl ?? "") ? ref.sourceUrl : undefined,
    ])];
  const identity = declared.some(Boolean) ? resolvePaperIdentity(declared)
    : { arxivId: null, version: null, prKey: null, baseSha: null, headSha: null, checkedAt: null };
  if (!identity) return null;
  const params = new URLSearchParams({ view: "analysis", problem: problemId, card: card.id });
  return {
    key: `${path}:${problemId}:${card.id}`, kind: "topic", paperIdentity: identity,
    title: card.title, summary: card.summaryLine, to: `${path}?${params}`, sourceLabel,
    locator: locator(null, card.id), readDepth: readDepth[card.readDepth], evidenceLevel: null,
    // Free prose is preserved verbatim, never guessed into structured conditions.
    conditions: unknownPaperConditions(), experimentalConditions: card.effectsAndLimits.experimentalConditions,
    limitations: [card.effectsAndLimits.limitations, card.effectsAndLimits.engineeringApplicability].filter(Boolean),
    references: card.evidenceRefs.map(ref => ({
      locator: locator(ref.section, ref.refId), evidenceLevel: ref.level ?? null,
      checkedAt: ref.checkedAt ?? null, sourceRevision: ref.sourceRevision ?? null,
      applicability: ref.applicability ?? null, sourceUrl: ref.sourceUrl ?? null,
    })),
  };
}

export function topicPaperRecords(problems: readonly AclGraphProblem[], path: string, sourceLabel: string): PaperLookupRecord[] {
  return problems.flatMap(problem => problem.papers.flatMap(card => {
    const record = topicPaperRecord(card, problem.id, path, sourceLabel);
    return record ? [record] : [];
  }));
}

export function dailyPaperRecords(report: Report): PaperLookupRecord[] {
  return report.sections.flatMap(section => section.blocks.flatMap(entry => {
    if (entry.kind !== "entry" || !entry.workId?.startsWith("paper:")) return [];
    const id = entry.workId.slice(6);
    const urls = [...(entry.source_links ?? []).map(link => link.url), ...entry.paragraphs.flatMap(parts => parts.flatMap(part => part.url ? [part.url] : []))];
    const primary = urls.find(url => parseArxivId(url));
    const identity = resolvePaperIdentity([id, primary]);
    if (!identity) return [];
    const params = new URLSearchParams({ section: entry.number, version: report.sha256 });
    return [{
      key: `daily:${report.day}@${report.sha256}:${entry.number}`, kind: "daily" as const,
      sourceKey: `daily:${report.day}@${report.sha256}`, pinnedRevision: report.sha256,
      paperIdentity: identity, title: entry.title,
      summary: entry.supplements?.find(item => item.kind === "paper_title")?.text ?? "",
      to: `/reports/${report.day}?${params}`, sourceLabel: `${report.day} 日报`,
      locator: locator(entry.number), readDepth: "metadata" as const, evidenceLevel: null,
      conditions: unknownPaperConditions(),
      experimentalConditions: entry.supplements?.filter(item => item.kind === "experiment_setup").map(item => item.text).join("\n") ?? "",
      limitations: ["日报摘录；论文阅读范围未提供。", ...(entry.structured ? [entry.structured.effect_and_boundary] : [])],
      references: [],
    }];
  }));
}

export function lookupPapers(records: readonly PaperLookupRecord[], raw: string): PaperLookupRecord[] {
  const query = raw.normalize("NFKC").trim();
  if (!query) return [];
  const identity = parseArxivId(query);
  if (identity) return records.filter(record => matchesPaperIdentity(identity, record.paperIdentity));
  // An invalid arXiv URL or version must not degrade to a title/substring match.
  if (/^(?:arxiv:|https?:\/\/|[0-9]{4}\.[0-9])/i.test(query)) return [];
  const terms = normalizeTerms(query).split(/\s+/).filter(Boolean);
  return records.filter(record => {
    const text = normalizeTerms([record.title, record.summary, record.paperIdentity.arxivId].join(" "));
    return terms.every(term => text.includes(term));
  });
}
