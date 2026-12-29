import type { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import type { MatrixPage, WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard, MechanismMatrixEntry, ProjectEvidenceItem } from "./workbench-research-contracts";

export type JudgmentProjection = { cards: FalsifiableJudgmentCard[]; evidence: ProjectEvidenceItem[]; matrix: MatrixPage };

async function complete<T>(read: (cursor?: string) => Promise<{ items: readonly T[]; nextCursor: string | null }>, signal: AbortSignal) {
  const items: T[] = [], cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await read(cursor);
    if (page.nextCursor !== null && (!page.nextCursor || cursors.has(page.nextCursor))) throw new Error("Incomplete judgment projection");
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return items;
}

/** One complete, current project view, using only established read contracts. */
export async function readJudgmentProjection(clients: { evidence: WorkbenchProjectEvidenceApi; judgments: WorkbenchProjectJudgmentsApi },
  project: string, signal: AbortSignal): Promise<JudgmentProjection> {
  const evidenceSections: Record<string, string | null> = {};
  const [cards, evidence, items] = await Promise.all([
    complete(cursor => clients.judgments.list(project, { cursor, limit: 100 }, signal), signal),
    complete(cursor => clients.evidence.list(project, { cursor, limit: 100 }, signal), signal),
    complete<MechanismMatrixEntry>(async cursor => {
      const page = await clients.judgments.matrix(project, { cursor, limit: 100 }, signal);
      Object.assign(evidenceSections, page.evidenceSections);
      return page;
    }, signal),
  ]);
  const value = { cards, evidence, matrix: { projectId: project, items, evidenceSections, nextCursor: null } };
  validateJudgmentProjection(value, project);
  return value;
}

export function validateJudgmentProjection({ cards, evidence, matrix }: JudgmentProjection, project: string) {
  if (matrix.projectId !== project || matrix.nextCursor !== null) throw new Error("Incomplete judgment projection");
  const heads = new Map(cards.map(card => [card.id, card]));
  const pins = new Map(evidence.map(pin => [pin.id, pin]));
  if (heads.size !== cards.length || pins.size !== evidence.length || cards.some(card => card.projectId !== project)
    || evidence.some(pin => pin.projectId !== project)) throw new Error("Unscoped judgment projection");
  const seen = new Set<string>();
  for (const entry of matrix.items) {
    const head = heads.get(entry.judgmentId);
    const key = JSON.stringify([entry.judgmentId, entry.judgmentRevision, entry.evidenceId]);
    if (!head || entry.judgmentRevision !== head.revision || !pins.has(entry.evidenceId) || seen.has(key)
      || !Object.hasOwn(matrix.evidenceSections, entry.evidenceId))
      throw new Error("Judgment projection changed while reading");
    seen.add(key);
  }
  for (const card of cards) {
    const unlinked = new Set(card.unlinkedEvidence?.map(pin => pin.id));
    for (const id of [...card.supportingEvidenceIds, ...card.counterEvidenceIds, ...card.experiment?.executionEvidenceIds ?? []])
      if (!unlinked.has(id) && !pins.has(id)) throw new Error("Missing judgment evidence");
    for (const [ids, relation] of [[card.supportingEvidenceIds, "supports"], [card.counterEvidenceIds, "refutes"]] as const)
      for (const id of ids) if (!unlinked.has(id) && !matrix.items.some(entry => entry.judgmentId === card.id
        && entry.evidenceId === id && entry.relation === relation)) throw new Error("Missing judgment relation");
  }
}

export function judgmentSourceIdentity(item: ProjectEvidenceItem) {
  const p = item.paperIdentity, l = item.locator;
  return JSON.stringify([item.projectId, item.id, item.revision, item.kind, item.sourceKey, item.pinnedRevision,
    l.page, l.section, l.locationId, l.parseVersion, p.arxivId, p.version, p.prKey, p.baseSha, p.headSha]);
}
