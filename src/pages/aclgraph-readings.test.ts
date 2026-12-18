import { describe, expect, it } from "vitest";
import { ACLGRAPH_PROBLEMS } from "./aclgraph-problems";
import { validateAclGraphProblems } from "./aclgraph-analysis";
import { createReadingModel, readingModels, validateReadingModel } from "./aclgraph-readings";
import { selectReadingEvidence } from "./aclgraph-readings/evidence";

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
    const problem = structuredClone(ACLGRAPH_PROBLEMS.find(item => item.id === "p2")!);
    const paper = problem.papers.find(card => card.id === "paper-yang2026polygraph")!;
    paper.reading!.evidenceRefIds = ["card:method", "ev-1", "ev-2"];
    const model = createReadingModel(problem);
    const range = model.relations.range;
    expect(range.sourceIds).toHaveLength(2);
    expect(range.evidenceRefIds).toEqual(expect.arrayContaining(range.sourceIds.flatMap(id =>
      ["ev-1", "ev-2"].map(ref => JSON.stringify([id, ref])))));
    range.evidenceRefIds.pop();
    const thread = model.research[0];
    thread.observations[0].sources[1].refIds.push("ev-3");
    thread.observations[0].sourceRefIds.push("unknown-code");
    thread.annotations.consume = "no source";
    const errors = validateReadingModel(model, problem).join("\n");
    expect(errors).toContain("range: missing evidence");
    expect(errors).toContain("observation: missing evidence");
    expect(errors).toContain("unknown-code");
    expect(errors).toContain("unsupported relation consume");
  });

  it("follows design edits, rejects stale titles and reserves card: for summaries", () => {
    const problem = structuredClone(ACLGRAPH_PROBLEMS.find(item => item.id === "p4")!);
    const card = problem.papers.find(item => item.id === "paper-hong2026flashoverlap")!;
    const point = card.method.designPoints[0];
    const ref = "card:design:" + point.title;
    point.mechanism = "修订后的分组通知条件";
    expect(selectReadingEvidence(card, [ref])[0].quoteExcerpt).toBe(point.mechanism);
    card.evidenceRefs[0].refId = "card:unknown";
    expect(validateReadingModel(readingModels.p4, problem).join(" ")).toContain("reserved evidence prefix");
    point.title = "重新命名";
    expect(() => selectReadingEvidence(card, [ref])).toThrow("missing evidence");
    expect(validateReadingModel(readingModels.p4, problem).join(" ")).toContain(ref);
  });

  it("separates request dimensions, vector contention, graph fallback and engine restrictions", () => {
    const cards = ACLGRAPH_PROBLEMS.flatMap(problem => [...problem.papers, ...problem.prs]);
    const reading = (id: string) => cards.find(card => card.id === id)!.reading!;
    const padded = reading("pr-vllm-ascend-22156");
    expect(padded.after).toMatch(/KV 长度.*块表.*填充请求数.*维度/);
    expect(padded.boundary).toMatch(/FIA.*设备长度.*DFlash2/);
    expect(padded.before + padded.after).not.toMatch(/上轮|残留/);
    const packing = reading("pr-vllm-ascend-19909");
    expect(packing.after).toMatch(/FlashMLA.*向量/);
    expect(packing.boundary).toMatch(/950DT.*8 词元.*合成.*不能代表/);
    expect(reading("pr-vllm-63483").after).toMatch(/两个微批.*切分步.*无图.*未切分步.*原图和融合/);
    expect(reading("pr-vllm-66799").boundary).toMatch(/掩码.*ROCm.*显式/);
    const cleanup = reading("pr-vllm-67279");
    for (const text of [cleanup.boundary, ...Object.values(cleanup.notes!).map(note => note.limit)]) {
      expect(text).toMatch(/不支持.*同设备.*活跃引擎/);
    }
    expect(reading("paper-wisp2026").boundary).toMatch(/eager.*不支持 CUDA Graph/);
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
