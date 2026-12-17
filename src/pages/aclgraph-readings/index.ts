import { ACLGRAPH_PROBLEMS } from "../aclgraph-problems";
import { type AclGraphCard, type AclGraphProblem } from "../aclgraph-analysis";
import { lifecycleLayouts, type LifecycleMap } from "../aclgraph-lifecycle-maps";
import systemLayout from "../aclgraph-system";
import { systemEvidence } from "../aclgraph-system-evidence";
import { readingEvidence } from "./evidence";
import p1 from "./p1";
import p2 from "./p2";
import p3 from "./p3";
import p4 from "./p4";
import p6 from "./p6";
import works1 from "./p1-works";
import works2 from "./p2-works";
import works3 from "./p3-works";
import works4 from "./p4-works";
import works5 from "./p5-works";
import works6 from "./p6-works";
import type { Placement, ReadingModel, TopicLayout, WorkLayout } from "./types";

const layouts: Record<string, TopicLayout> = { p1, p2, p3, p4, p5: systemLayout, p6 };
const studies: Record<string, WorkLayout[]> = { p1: works1, p2: works2, p3: works3, p4: works4, p5: works5, p6: works6 };
// Evidence IDs are local to each card, e.g. both P2 sources use ev-1.
const evidenceKey = (cardId: string, refId: string) => JSON.stringify([cardId, refId]);

function comparison(card: AclGraphCard, layout?: WorkLayout): LifecycleMap {
  const lifecycle = lifecycleLayouts.find(item => item.cardId === card.id);
  const reading = card.reading;
  const name = lifecycle?.name ?? layout?.name ?? (card.kind === "pr" ? `${card.repository.split("/").at(-1)} #${card.number}` : card.title);
  const mechanism = card.kind === "paper" ? card.method.keyIdea : card.optimization;
  const result = card.kind === "paper" ? card.effectsAndLimits.performanceSummary : card.effectsAndLimits.resultSummary;
  const problem = card.kind === "paper" ? "question" in card.problem ? card.problem.question : card.problem.scenario : card.problem;
  const common = {
    cardId: card.id, name, question: reading?.question ?? problem,
    states: lifecycle?.states ?? layout?.states ?? ["场景与约束", "材料中的机制"] as const,
    takeaway: reading?.after, shortBoundary: reading?.boundary, conditions: card.effectsAndLimits.experimentalConditions,
    effect: [reading?.before ?? problem, result] as const, boundary: card.effectsAndLimits.limitations,
  };
  if (lifecycle) return {
    ...common, intervention: { object: lifecycle.interventionObject, action: card.summaryLine },
    outcomeObject: lifecycle.outcomeObject,
    objects: lifecycle.objects.map(object => ({ ...object,
      detail: reading?.nodes[object.id] ?? object.title,
    })), relations: lifecycle.relations,
  };
  return {
    ...common, outcomeObject: "observer", intervention: { object: "actor", action: card.summaryLine },
    objects: [
      { id: "input", column: 1, row: 1, kind: "场景", title: layout?.input ?? "输入与场景", detail: reading?.nodes.input ?? problem },
      { id: "dependency", column: 1, row: 2, kind: "适用条件", title: layout?.dependency ?? "运行条件", detail: reading?.nodes.dependency ?? card.effectsAndLimits.experimentalConditions },
      { id: "actor", column: 2, row: 1, span: 2, kind: "机制", title: layout?.actor ?? "材料中的实现", detail: reading?.nodes.actor ?? [problem, mechanism], tone: ["neutral", "active"] },
      { id: "observer", column: 3, row: 1, span: 2, kind: "作者报告", title: layout?.observer ?? "观察结果", detail: reading?.nodes.observer ?? [problem, result] },
    ],
    relations: [
      { from: "input", to: "actor", label: layout?.links[0] ?? "输入" },
      { from: "dependency", to: "actor", label: layout?.links[1] ?? "约束" },
      { from: "actor", to: "observer", label: layout?.links[2] ?? "观察", tone: ["neutral", "active"] },
    ],
  };
}

/** All scientific prose is projected from the PR1 JSON. TS owns only topology and reading order. */
export function createReadingModel(problem: AclGraphProblem): ReadingModel {
  const layout = layouts[problem.id];
  if (!layout) throw new Error(`No reading layout for ${problem.id}`);
  const cards = [...problem.papers, ...problem.prs];
  const placements: Record<string, Placement> = {};
  for (const card of cards) {
    const study = studies[problem.id]?.find(work => work.id === card.id);
    const system = problem.id === "p5" ? systemEvidence[card.id] : undefined;
    const primary = study?.edge ?? system?.primary;
    if (!primary || !layout.relations[primary]) continue;
    const relationIds = system?.relations ?? [primary];
    placements[card.id] = {
      kind: card.kind === "paper" ? "论文" : "PR", primary,
      notes: Object.fromEntries(relationIds.filter(id => layout.relations[id] && id !== "drain").map(id => [id, card.reading?.notes?.[id] ?? {
        finding: card.summaryLine, limit: card.reading?.boundary ?? card.effectsAndLimits.limitations,
        evidenceRefIds: card.reading?.evidenceRefIds ?? card.evidenceRefs.map(ref => ref.refId),
      }])),
    };
  }
  const relations: ReadingModel["relations"] = Object.fromEntries(Object.entries(layout.relations).map(([id, relation]) => {
    const sources = cards.filter(card => placements[card.id]?.notes[id]);
    return [id, { ...relation,
      background: problem.reading?.backgrounds[id] ?? { lead: `${layout.objects[relation.from].title} → ${layout.objects[relation.to].title}`, detail: problem.definition?.constraints ?? problem.gap.existingLimitations },
      status: sources.length ? "evidence" : "constraint", sourceIds: sources.map(card => card.id),
      evidenceRefIds: sources.flatMap(card => placements[card.id].notes[id].evidenceRefIds.map(ref => evidenceKey(card.id, ref))),
      future: null, experiment: null,
    }];
  }));
  const research: ReadingModel["research"] = [];
  const candidate = problem.reading?.candidate;
  if (candidate && problem.assessment?.status === "needs_validation") {
    const sources = candidate.observations.flatMap(point => point.sources);
    const sourceIds = [...new Set(sources.map(source => source.cardId))];
    // If a source was removed, keep the remaining material visible without the stale inference.
    if (sourceIds.every(id => placements[id])) {
      const evidenceRefIds = [...new Set(sources.flatMap(source =>
        source.refIds.map(ref => evidenceKey(source.cardId, ref))))];
      research.push({ ...candidate, label: candidate.question, sourceIds, evidenceRefIds });
      for (const id of Object.keys(candidate.annotations)) {
        if (relations[id]?.status !== "evidence") continue;
        relations[id].future = candidate.question;
        relations[id].experiment = problem.assessment.validation;
      }
    }
  }
  const model: ReadingModel = {
    ...layout, id: problem.id, question: problem.title, title: problem.shortTitle,
    background: [problem.gap.background], progress: [problem.gap.existingLimitations],
    limits: [problem.assessment?.reason ?? problem.gap.researchOpportunity], assessment: problem.assessment,
    relations, research, placements,
    defaultSource: lifecycleLayouts.find(work => placements[work.cardId])?.cardId ?? Object.keys(placements)[0] ?? "",
    works: cards.map(card => comparison(card, studies[problem.id]?.find(work => work.id === card.id))),
  };
  const errors = validateReadingModel(model, problem);
  if (errors.length) throw new Error(errors.join("\n"));
  return model;
}

export function validateReadingModel(model: ReadingModel, problem: AclGraphProblem): string[] {
  const errors: string[] = [];
  const cards = new Map([...problem.papers, ...problem.prs].map(card => [card.id, card]));
  const availableByCard = new Map([...cards].map(([id, card]) => {
    if (card.evidenceRefs.some(ref => ref.refId.startsWith("card:"))) errors.push(`${id}: reserved evidence prefix card:`);
    const ids = readingEvidence(card).map(ref => evidenceKey(id, ref.refId));
    if (new Set(ids).size !== ids.length) errors.push(`${id}: duplicate reading evidence`);
    return [id, ids] as const;
  }));
  const refs = (sourceIds: readonly string[], evidenceRefIds: readonly string[], path: string) => {
    for (const id of sourceIds) if (!cards.has(id)) errors.push(`${path}: missing card ${id}`);
    const available = new Set(sourceIds.flatMap(id => availableByCard.get(id) ?? []));
    for (const id of evidenceRefIds) if (!available.has(id)) errors.push(`${path}: missing evidence ${id}`);
  };
  for (const [id, relation] of Object.entries(model.relations)) {
    for (const endpoint of [relation.from, relation.to]) if (!model.objects[endpoint]) errors.push(`${id}: missing object ${endpoint}`);
    refs(relation.sourceIds, relation.evidenceRefIds, id);
    const keys = new Set(relation.evidenceRefIds);
    for (const source of relation.sourceIds) {
      const note = model.placements[source]?.notes[id];
      if (!note || note.evidenceRefIds.some(ref => !keys.has(evidenceKey(source, ref)))) {
        errors.push(`${id}: missing evidence for ${source}`);
      }
    }
    if (relation.status === "constraint" && (relation.future || relation.experiment)) errors.push(`${id}: unsupported research claim`);
  }
  for (const [id, placement] of Object.entries(model.placements)) {
    if (!model.relations[placement.primary]) errors.push(`${id}: missing relation ${placement.primary}`);
    for (const [relation, note] of Object.entries(placement.notes)) {
      if (!model.relations[relation]) errors.push(`${id}: missing relation ${relation}`);
      refs([id], note.evidenceRefIds.map(ref => evidenceKey(id, ref)), id);
    }
  }
  for (const thread of model.research) {
    refs(thread.sourceIds, thread.evidenceRefIds, "research");
    for (const id of [thread.entry, ...Object.keys(thread.annotations)]) if (!model.relations[id]) errors.push(`research: missing relation ${id}`);
    const annotated = Object.keys(thread.annotations);
    if (!annotated.includes(thread.entry)) errors.push("research: entry outside path");
    for (const id of annotated) {
      const relation = model.relations[id];
      if (!relation?.evidenceRefIds.some(key => thread.evidenceRefIds.includes(key))) {
        errors.push(`research: unsupported relation ${id}`);
      }
    }
    for (const point of thread.observations) {
      for (const { cardId, refIds } of point.sources) {
        const keys = refIds.map(ref => evidenceKey(cardId, ref));
        refs([cardId], keys, "observation");
        if (!thread.sourceIds.includes(cardId) || keys.some(key => !thread.evidenceRefIds.includes(key))) {
          errors.push(`research: missing observation evidence for ${cardId}`);
        }
      }
      for (const id of point.sourceRefIds) {
        if (!problem.assessment?.sourceRefs?.some(ref => ref.refId === id)) errors.push(`research: missing assessment reference ${id}`);
      }
    }
    if (!thread.sourceIds.length || !thread.evidenceRefIds.length) errors.push("research: missing source evidence");
  }
  for (const work of model.works) {
    if (!cards.has(work.cardId)) errors.push(`work: missing card ${work.cardId}`);
    const objects = new Set(work.objects.map(object => object.id));
    const reading = cards.get(work.cardId)?.reading;
    if (reading && model.placements[work.cardId]) {
      for (const id of objects) if (!reading.nodes[id]) errors.push(`${work.cardId}: missing node text ${id}`);
      for (const id of Object.keys(reading.nodes)) if (!objects.has(id)) errors.push(`${work.cardId}: missing object ${id}`);
    }
    for (const relation of work.relations) for (const id of [relation.from, relation.to]) if (!objects.has(id)) errors.push(`work: missing object ${id}`);
  }
  return errors;
}

export const readingModels: Record<string, ReadingModel> = Object.fromEntries(ACLGRAPH_PROBLEMS.map(problem => [problem.id, createReadingModel(problem)]));
