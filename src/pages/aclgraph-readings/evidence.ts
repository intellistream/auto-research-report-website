import type { AclGraphCard, AclGraphEvidenceRef } from "../aclgraph-analysis";

// Keep card summaries distinct from source excerpts. Resolve them at render time so
// edits to the canonical method or result also reach the graph and discussion.
export function readingEvidence(card: AclGraphCard): AclGraphEvidenceRef[] {
  const fields: AclGraphEvidenceRef[] = [];
  function add(field: string, section: string, text: string) {
    fields.push({ refId: "card:" + field, section, quoteExcerpt: text, metrics: [] });
  }
  if (card.kind === "paper") {
    add("method", "论文方法", card.method.keyIdea);
    for (const point of card.method.designPoints) {
      add("design:" + point.title, point.title, point.mechanism);
    }
  } else {
    add("optimization", "工程改动", card.optimization);
    add("result", "验证结果", card.effectsAndLimits.resultSummary);
  }
  return [...fields, ...card.evidenceRefs];
}

export function selectReadingEvidence(card: AclGraphCard, ids: readonly string[]) {
  const available = new Map(readingEvidence(card).map(ref => [ref.refId, ref]));
  return ids.map(id => {
    const ref = available.get(id);
    if (!ref) throw new Error(`${card.id}: missing evidence ${id}`);
    return ref;
  });
}
