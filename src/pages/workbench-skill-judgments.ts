import type { FalsifiableJudgmentCard as Card, JudgmentRef } from "./workbench-research-contracts";

export const maxJudgments = 8;
export const judgmentChanged = "项目判断已变更或不可用，请重新选择并核对。";

export function eligible(card: Card) {
  return card.lifecycle === "active" && !card.needsReview && !card.dependencyIssues?.length;
}

export function refsFor(cards: Card[]): JudgmentRef[] {
  return cards.map(({ id: judgmentId, revision }) => ({ judgmentId, revision }));
}

export function sameRefs(left: JudgmentRef[] = [], right: JudgmentRef[] = []) {
  return left.length === right.length && left.length <= maxJudgments
    && new Set(left.map(ref => ref.judgmentId)).size === left.length
    && left.every((ref, i) => ref.judgmentId === right[i].judgmentId && ref.revision === right[i].revision);
}

// Match judgment_context.resolve's UTF-8 projection. Key sorting does not change byte length.
export function judgmentLimit(cards: Card[]) {
  if (cards.length > maxJudgments) return "最多选择 8 条判断。";
  const projection = cards.map(({ id, revision, mechanismKey, claim, conditions, epistemicStatus,
    supportingEvidenceIds, counterEvidenceIds, route, experiment, readiness }) =>
    ({ id, revision, mechanismKey, claim, conditions, epistemicStatus, supportingEvidenceIds,
      counterEvidenceIds, route, experiment, readiness }));
  if (new TextEncoder().encode(JSON.stringify(projection)).length > 16 * 1024)
    return "所选判断合计超过 16 KiB，请减少选择。";
}
