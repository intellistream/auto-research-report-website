import { describe, expect, it } from "vitest";
import { ACLGRAPH_PROBLEMS, validateAclGraphProblems } from "./aclgraph-analysis";
import { createReadingModel, readingModels, validateReadingModel } from "./aclgraph-readings";

describe("ACL Graph canonical reading content", () => {
  it("rejects a second copy of the assessment in reading data", () => {
    const problem = structuredClone(ACLGRAPH_PROBLEMS.find(item => item.id === "p4")!);
    const fields = ["inference", "validation", "stopCondition"] as const;
    for (const key of fields) Object.assign(problem.reading!.candidate!, { [key]: "过期副本" });
    const errors = validateAclGraphProblems([problem]).join(" ");
    for (const key of fields) expect(errors).toContain("candidate." + key);
  });

  it.each(ACLGRAPH_PROBLEMS)("uses the calibrated JSON for $id, including every current card", problem => {
    const model = createReadingModel(problem);
    expect(model.question).toBe(problem.title);
    expect(model.background).toEqual([problem.gap.background]);
    expect(model.progress).toEqual([problem.gap.existingLimitations]);
    expect(model.assessment).toEqual(problem.assessment);
    for (const relation of Object.values(model.relations)) {
      expect(relation.experiment).toBe(relation.future ? problem.assessment?.validation : null);
    }
    expect(new Set(model.works.map(work => work.cardId))).toEqual(new Set([...problem.papers, ...problem.prs].map(card => card.id)));
    expect(validateReadingModel(model, problem)).toEqual([]);
    for (const work of model.works) {
      const card = [...problem.papers, ...problem.prs].find(card => card.id === work.cardId)!;
      expect(work.boundary).toBe(card.effectsAndLimits.limitations);
      expect(work.effect[1]).toBe(card.kind === "paper" ? card.effectsAndLimits.performanceSummary : card.effectsAndLimits.resultSummary);
      expect(work.measurement).toBeUndefined();
    }
  });

  it("follows edits, additions and removals without a second scientific content source", () => {
    const problem = structuredClone(ACLGRAPH_PROBLEMS[0]);
    problem.title = "Changed canonical question";
    problem.gap.background = "Changed canonical context";
    problem.papers = problem.papers.slice(0, 1);
    problem.prs = [];
    problem.papers[0].summaryLine = "Changed canonical finding";
    const model = createReadingModel(problem);
    expect(model.question).toBe(problem.title);
    expect(model.background).toEqual([problem.gap.background]);
    expect(model.works).toHaveLength(problem.papers.length);
    expect(model.works[0].intervention.action).toBe(problem.papers[0].summaryLine);
    expect(validateReadingModel(model, problem)).toEqual([]);
  });

  it("keeps no-candidate P6 and unsupported drain out of research claims", () => {
    expect(readingModels.p6.research).toEqual([]);
    expect(readingModels.p5.relations.drain).toMatchObject({ status: "constraint", future: null, experiment: null, sourceIds: [], evidenceRefIds: [] });
  });

  it("supports new unmapped material and an empty evidence set without inventing an arrow", () => {
    const problem = structuredClone(ACLGRAPH_PROBLEMS[0]);
    const extra = structuredClone(problem.papers[0]);
    extra.id = "new-unmapped-card";
    problem.papers.push(extra);
    expect(createReadingModel(problem).works.at(-problem.prs.length - 1)?.cardId).toBe(extra.id);
    expect(createReadingModel(problem).placements[extra.id]).toBeUndefined();
    problem.papers = [];
    problem.prs = [];
    const empty = createReadingModel(problem);
    expect(empty.works).toEqual([]);
    expect(empty.research).toEqual([]);
    expect(Object.values(empty.relations).every(relation => relation.status === "constraint")).toBe(true);
  });

  it("rejects nonexistent sources, evidence, relation endpoints and research annotations", () => {
    const problem = ACLGRAPH_PROBLEMS.find(problem => problem.assessment?.status === "needs_validation")!;
    const model = structuredClone(readingModels[problem.id]);
    model.research[0].sourceIds.push("missing-card");
    model.research[0].evidenceRefIds.push("missing-ref");
    model.research[0].annotations["missing-relation"] = "invalid";
    model.relations[model.research[0].entry].to = "missing-object";
    const errors = validateReadingModel(model, problem).join("\n");
    for (const invalid of ["missing-card", "missing-ref", "missing-relation", "missing-object"]) expect(errors).toContain(invalid);
  });

  it.each(ACLGRAPH_PROBLEMS)("keeps every $id relation and comparison specific to its sources", problem => {
    const model = readingModels[problem.id];
    const relations = Object.values(model.relations);
    expect(new Set(relations.map(edge => edge.background.detail)).size).toBe(relations.length);
    expect(model.research).toHaveLength(problem.assessment?.status === "needs_validation" ? 1 : 0);
    for (const work of model.works) {
      const notes = Object.values(model.placements[work.cardId].notes);
      expect(new Set(notes.map(note => note.finding)).size).toBe(notes.length);
      expect(work.states[0]).not.toBe(work.states[1]);
      expect(work.takeaway).toBeTruthy();
      expect(work.shortBoundary).toBeTruthy();
      expect(work.objects.some(o => typeof o.detail !== "string" && o.detail[0] !== o.detail[1])).toBe(true);
      for (const object of work.objects) expect([object.detail].flat()).not.toContain(work.question);
    }
    for (const [id, relation] of Object.entries(model.relations)) {
      if (relation.status === "constraint") expect(relation.sourceIds).toEqual([]);
      expect(Boolean(relation.future)).toBe(model.research.some(thread => Boolean(thread.annotations[id])));
    }
  });

  it("keeps the two local ev-1 and ev-2 pairs separate and rejects cross-card substitution", () => {
    const model = structuredClone(readingModels.p2);
    const range = model.relations.range;
    expect(range.sourceIds).toHaveLength(2);
    expect(new Set(range.evidenceRefIds).size).toBe(5);
    range.evidenceRefIds.pop();
    const thread = model.research[0];
    thread.observations[0].sources[1].refIds.push("ev-3");
    thread.observations[0].sourceRefIds.push("unknown-code");
    thread.annotations.consume = "no source";
    const errors = validateReadingModel(model, ACLGRAPH_PROBLEMS[1]).join("\n");
    expect(errors).toContain("range: missing evidence");
    expect(errors).toContain("observation: missing evidence");
    expect(errors).toContain("unknown-code");
    expect(errors).toContain("unsupported relation consume");
  });

  it("does not infer a candidate from another edge after removal or reassessment", () => {
    const problem = structuredClone(ACLGRAPH_PROBLEMS[2]);
    expect(readingModels.p3.research[0].sourceIds).toEqual(expect.arrayContaining(problem.prs.map(card => card.id)));
    problem.assessment!.status = "existing_solution";
    expect(createReadingModel(problem).research).toEqual([]);
    problem.assessment!.status = "needs_validation";
    problem.prs.pop();
    expect(createReadingModel(problem).research).toEqual([]);
  });
});
