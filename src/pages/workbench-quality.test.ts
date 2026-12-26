import { describe, expect, it } from "vitest";
import { parseReportInfo, qualityLabels } from "./workbench-quality";
describe("factual report quality and historical scope", () => {
  it("allows a clean result only after both review and synthesis succeed", () => {
    const seen = new Set<string>();
    for (const reviewOutcome of ["approved", "needs_revision", "needs_review", "insufficient_evidence", "unavailable", "constructor", undefined]) {
      const labels = qualityLabels({ reviewOutcome, synthesisOutcome: "generated" });
      if (reviewOutcome === "approved") expect(labels).toEqual([]);
      else {
        expect(labels).toHaveLength(1);
        expect(typeof labels[0]).toBe("string");
        seen.add(labels[0]);
      }
    }
    expect(seen.size).toBe(6);
    for (const synthesisOutcome of ["unavailable", "insufficient_evidence", "constructor", undefined]) {
      expect(qualityLabels({ reviewOutcome: "approved", synthesisOutcome })).toHaveLength(1);
    }
    expect(qualityLabels({})).toHaveLength(1);
  });
  it("prefers producer outcomes and only deduplicates the same issue", () => {
    const revision = { reviewOutcome: "needs_revision", synthesisOutcome: "generated" };
    const legacy = { reviewStatus: "needs_review", synthesisStatus: "generated" };
    const issue = { reviewOutcome: "insufficient_evidence", synthesisOutcome: "insufficient_evidence" };
    expect(qualityLabels({ ...revision, ...legacy })).toEqual(qualityLabels(revision));
    expect(qualityLabels({ ...issue, quality: revision })).toEqual(qualityLabels(revision));
    expect(qualityLabels(issue)).toHaveLength(1);
    expect(qualityLabels({ ...issue, reviewOutcome: revision.reviewOutcome })).toHaveLength(2);
  });
  it("uses stored dates and final review issues, excluding resolved earlier checks", () => {
    const info = parseReportInfo({ coverage: { startDate: "2020-01-02", endDate: "2020-02-01" }, review: { issues: [], checks: [{ issues: [{ reason: "已解决的旧问题" }] }] } });
    expect(info.range).toEqual({ start: "2020-01-02", end: "2020-02-01" }); expect(info.issues).toEqual([]);
    expect(parseReportInfo({ review: { checks: [{ issues: [{ reason: "旧问题" }] }, { issues: [{ reason: "最终记录的原因", sourceIds: ["A"] }] }] } }).issues).toEqual([{ reason: "最终记录的原因", claim: undefined, sourceIds: ["A"] }]);
  });
  it("does not reconstruct absent or invalid scope or fabricate an issue", () => {
    for (const coverage of [undefined, { startDate: "2020-02-30", endDate: "2020-03-01" }, { startDate: "2020-03-01", endDate: "2020-02-01" }]) expect(parseReportInfo({ coverage }).range).toBeUndefined();
    expect(parseReportInfo({ review: { status: "needs_revision", issues: [{ claim: "没有原因的表述" }] } }).issues).toEqual([]);
  });
});


it("preserves plain-text producer issue lists as well as structured reasons without inventing missing evidence", () => {
  const info = parseReportInfo({ review: { status: "needs_revision", issues: ["Controlled evidence limitation", "  ", null, 4, { claim: "没有原因" }, { reason: "原结构化原因", sourceIds: ["S1"] }], checks: [{ issues: ["已被最终审查替代的原因"] }] } });
  expect(info.issues).toEqual([{ reason: "Controlled evidence limitation", sourceIds: [] }, { reason: "原结构化原因", claim: undefined, sourceIds: ["S1"] }]);
  expect(parseReportInfo({ review: { checks: [{ issues: ["末次审查的文字原因"] }] } }).issues).toEqual([{ reason: "末次审查的文字原因", sourceIds: [] }]);
});
