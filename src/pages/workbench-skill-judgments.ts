import type { FalsifiableJudgmentCard as Card, JudgmentRef, ProjectEvidenceItem } from "./workbench-research-contracts";

export const maxJudgments = 8;
export const judgmentChanged = "项目判断已变更或不可用，请核对支持和反证定位，修订后重新选择。";

export function currentCard(card: Card) {
  return card.lifecycle === "active" && !card.needsReview && !card.dependencyIssues?.length;
}

export function relationIds(card: Card) {
  return [...card.supportingEvidenceIds, ...card.counterEvidenceIds];
}

export function sameSelection(old: Card, card: Card) {
  return old.id === card.id && old.projectId === card.projectId && old.revision === card.revision
    && old.epistemicStatus === card.epistemicStatus && old.readiness === card.readiness
    && JSON.stringify(old.supportingEvidenceIds) === JSON.stringify(card.supportingEvidenceIds)
    && JSON.stringify(old.counterEvidenceIds) === JSON.stringify(card.counterEvidenceIds);
}

export function eligible(card: Card, pins: ReadonlyMap<string, ProjectEvidenceItem>) {
  if (!currentCard(card)) return false;
  const { supportingEvidenceIds: support, counterEvidenceIds: counter, epistemicStatus: status } = card;
  if (!support.length && !counter.length) return false;
  if (status === "refuted" ? !counter.length : status !== "inconclusive" && !support.length) return false;
  return relationIds(card).every(id => {
    const pin = pins?.get(id);
    if (!pin?.pinnedRevision || pin.projectId !== card.projectId) return false;
    const loc = pin.locator;
    return !!(loc.page || loc.section?.trim() || (loc.locationId && loc.parseVersion));
  });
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
