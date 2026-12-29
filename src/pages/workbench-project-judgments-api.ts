import { researchValidator } from "./workbench-research-validator";
import { AgentHttpClient, agentObject, agentPathId, agentQuery } from "./workbench-agent-http";
import { AgentApiError } from "./workbench-agent-contracts";
import type { Conditions, FalsifiableJudgmentCard, JudgmentEvidenceRelation, JudgmentValidationError, MechanismMatrixEntry, ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";

export type JudgmentHistoryEvidence = { judgmentId: string; judgmentRevision: number; evidence: ProjectEvidenceItem[]; relations: JudgmentEvidenceRelation[] };
export type JudgmentPage = { items: FalsifiableJudgmentCard[]; nextCursor: string | null; historyEvidence?: JudgmentHistoryEvidence[] };
type Selection = { judgmentId?: string; cursor?: string; limit?: number; mechanismKey?: string; includeHistory?: boolean };
export type JudgmentFilters = Selection & { lifecycle?: FalsifiableJudgmentCard["lifecycle"]; epistemicStatus?: FalsifiableJudgmentCard["epistemicStatus"] };
export type MatrixPage = {
  projectId: string;
  evidenceSections: Readonly<Record<string, string | null>>;
  items: readonly MechanismMatrixEntry[];
  nextCursor: string | null;
};
export type MatrixFilters = Selection & Partial<Omit<Conditions, "unknownFields">>;
export type JudgmentFieldError = Pick<JudgmentValidationError, "field" | "message"> & { code: string };
export function judgmentFieldErrors(error: unknown): JudgmentFieldError[] {
  if (!(error instanceof AgentApiError) || error.status !== 422 || !Array.isArray(error.details?.errors)) return [];
  return error.details.errors.filter((value): value is JudgmentFieldError => agentObject(value)
    && typeof value.field === "string" && typeof value.code === "string" && typeof value.message === "string");
}
/** Array indexes refer to the submitted body, not a later selection or display order. */
export function judgmentSubmissionErrors(error: unknown, input?: WriteJudgment): Record<string, string> {
  return Object.fromEntries(judgmentFieldErrors(error).map(item => {
    const match = /^(supportingEvidenceIds|counterEvidenceIds)(?:\.(\d+)|\[(\d+)\])$/.exec(item.field);
    if (!match) return [item.field, item.message];
    const field = match[1] as "supportingEvidenceIds" | "counterEvidenceIds";
    const id = input?.[field][Number(match[2] ?? match[3])];
    return [id ? `evidence.${id}` : field, item.message];
  }));
}
const validateCard = researchValidator<FalsifiableJudgmentCard>("FalsifiableJudgmentCard");
const validateEntry = researchValidator<MechanismMatrixEntry>("MechanismMatrixEntry");
const validateEvidence = researchValidator<ProjectEvidenceItem>("ProjectEvidenceItem");
const validateRelation = researchValidator<JudgmentEvidenceRelation>("JudgmentEvidenceRelation");
function historyEvidence(value: unknown, items: FalsifiableJudgmentCard[], project: string): JudgmentHistoryEvidence[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length !== items.length) throw new Error("Incomplete history sources");
  const seen = new Set<string>();
  return value.map(source => {
    if (!agentObject(source) || !Array.isArray(source.evidence) || !Array.isArray(source.relations)) throw new Error("Invalid history sources");
    const current = items.find(item => item.id === source.judgmentId && item.revision === source.judgmentRevision);
    const key = JSON.stringify([source.judgmentId, source.judgmentRevision]);
    if (!current || seen.has(key)) throw new Error("Unscoped history sources");
    seen.add(key);
    const evidence = source.evidence as unknown[], relations = source.relations as unknown[];
    if (evidence.some(item => !validateEvidence(item) || item.projectId !== project)
      || new Set(evidence.map(item => (item as ProjectEvidenceItem).id)).size !== evidence.length
      || relations.some(item => !validateRelation(item) || !evidence.some(pin => (pin as ProjectEvidenceItem).id === item.evidenceId))
      || new Set(relations.map(item => (item as JudgmentEvidenceRelation).evidenceId)).size !== relations.length) throw new Error("Invalid history relation");
    for (const [ids, relation] of [[current.supportingEvidenceIds, "supports"], [current.counterEvidenceIds, "refutes"]] as const)
      if (ids.some(id => !relations.some(item => (item as JudgmentEvidenceRelation).evidenceId === id && (item as JudgmentEvidenceRelation).relation === relation))) throw new Error("Missing history relation");
    return { judgmentId: current.id, judgmentRevision: current.revision, evidence: evidence as ProjectEvidenceItem[], relations: relations as JudgmentEvidenceRelation[] };
  });
}
function card(value: unknown, project: string): FalsifiableJudgmentCard {
  if (!validateCard(value) || value.projectId !== project) throw new Error("Invalid judgment");
  return value;
}
function match(revision: number): Record<string, string> {
  if (!Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647) throw new AgentApiError("Invalid revision.", "invalid_request", 422, { dispatched: false });
  return { "If-Match": `"${revision}"` };
}
const root = (project: string) => `/api/agent/projects/${agentPathId(project)}`;
export class WorkbenchProjectJudgmentsApi extends AgentHttpClient {
  list(project: string, filters: JudgmentFilters = {}, signal?: AbortSignal): Promise<JudgmentPage> {
    return this.request(`${root(project)}/judgments${agentQuery(filters)}`, { signal, parse: value => {
      if (!agentObject(value) || !Array.isArray(value.items) || (value.nextCursor !== null && typeof value.nextCursor !== "string")) throw new Error("Invalid judgments page");
      const items = value.items.map(item => card(item, project));
      if (filters.judgmentId && items.some(item => item.id !== filters.judgmentId)) throw new Error("Unrelated judgment");
      return { items, nextCursor: value.nextCursor as string | null, historyEvidence: historyEvidence(value.historyEvidence, items, project) };
    } });
  }
  create(project: string, input: WriteJudgment, signal?: AbortSignal): Promise<FalsifiableJudgmentCard> {
    return this.request(`${root(project)}/judgments`, { method: "POST", body: input, signal, parse: value => card(value, project) });
  }
  revise(project: string, id: string, revision: number, input: WriteJudgment, signal?: AbortSignal): Promise<FalsifiableJudgmentCard> {
    return this.request(`${root(project)}/judgments/${agentPathId(id)}`, { method: "PATCH", headers: match(revision), body: { ...input, expectedRevision: revision }, signal, parse: value => {
      const result = card(value, project);
      if (result.id !== id || result.revision !== revision + 1) throw new Error("Invalid judgment revision");
      return result;
    } });
  }
  remove(project: string, id: string, revision: number, signal?: AbortSignal): Promise<void> {
    return this.request(`${root(project)}/judgments/${agentPathId(id)}`, { method: "DELETE", headers: match(revision), responseType: "none", signal });
  }
  matrix(project: string, filters: MatrixFilters = {}, signal?: AbortSignal): Promise<MatrixPage> {
    return this.request(`${root(project)}/mechanism-matrix${agentQuery(filters)}`, { signal, parse: value => {
      if (!agentObject(value) || value.projectId !== project || !Array.isArray(value.items)
        || (value.nextCursor !== null && typeof value.nextCursor !== "string")
        || !agentObject(value.evidenceSections)) throw new Error("Invalid comparison page");
      const sections = value.evidenceSections;
      const items = value.items.map(item => {
        if (!validateEntry(item) || (filters.judgmentId && item.judgmentId !== filters.judgmentId)
          || !Object.hasOwn(sections, item.evidenceId)
          || (sections[item.evidenceId] !== null && typeof sections[item.evidenceId] !== "string")) {
          throw new Error("Unscoped comparison");
        }
        return item;
      });
      return { projectId: project, items, nextCursor: value.nextCursor as string | null,
        evidenceSections: sections as Record<string, string | null> };
    } });
  }
}
