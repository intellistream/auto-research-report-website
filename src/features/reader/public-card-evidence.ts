import type { AclGraphCard, AclGraphProblem } from "../../pages/aclgraph-analysis";
import type { ProjectEvidenceItem } from "../../pages/workbench-research-contracts";
import { topicPaperRecord, unknownPaperConditions } from "./paper-lookup";

export type PublicCardEvidence = {
  sourceKey: string; title: string; url: string; to: string;
  paperIdentity: ProjectEvidenceItem["paperIdentity"]; readDepth: ProjectEvidenceItem["readDepth"];
  conditions: ProjectEvidenceItem["conditions"]; limitations: string[];
  references: { refId: string; section: string; sourceUrl?: string; level?: string; checkedAt?: string; sourceRevision?: string; applicability?: string }[];
};
export const cardSourceKey = (topic: string, problem: string, card: string) => `card:${topic}:${problem}:${card}`;
export function publicCardEvidence(card: AclGraphCard, problem: string, topic: string): PublicCardEvidence | null {
  const paper = card.kind === "paper" ? topicPaperRecord(card, problem, `/topics/${topic}`, topic) : null;
  if (card.kind === "paper" && !paper) return null;
  const identity = paper?.paperIdentity ?? { arxivId: null, version: null, prKey: card.kind === "pr" ? `${card.repository.toLowerCase()}#${card.number}` : null, baseSha: null, headSha: null, checkedAt: null };
  return { sourceKey: cardSourceKey(topic, problem, card.id), title: card.kind === "paper" ? card.title : card.displayTitle,
    url: card.url ?? "", to: `/topics/${topic}?${new URLSearchParams({ view: "analysis", problem, card: card.id })}`,
    paperIdentity: identity, readDepth: paper?.readDepth ?? "metadata", conditions: unknownPaperConditions(),
    limitations: [card.effectsAndLimits.limitations, `实验条件：${card.effectsAndLimits.experimentalConditions}`,
      ...(card.kind === "paper" ? [card.effectsAndLimits.engineeringApplicability] : [`PR 状态：${card.state}${card.mergedAt ? `；合并于 ${card.mergedAt}` : ""}`])].filter(Boolean),
    references: card.evidenceRefs.map(({ refId, section, sourceUrl, level, checkedAt, sourceRevision, applicability }) =>
      ({ refId, section, sourceUrl, level, checkedAt, sourceRevision, applicability })),
  };
}
export function publicCardCatalog(topics: Record<string, readonly AclGraphProblem[]>) {
  return { schemaVersion: 1, cards: Object.entries(topics).flatMap(([topic, problems]) => problems.flatMap(problem =>
    [...problem.papers, ...problem.prs].flatMap(card => { const record = publicCardEvidence(card, problem.id, topic); return record ? [record] : []; }))) };
}
