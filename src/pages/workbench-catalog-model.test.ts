import { describe, expect, it } from "vitest";
import { catalogFilters, emptyResearchFilters, generationFailureLabel } from "./workbench-catalog-model";
import { auditResult, systemEvent } from "./workbench-admin-model";
import { qualityLabels, reviewLabel, synthesisLabel } from "./workbench-quality";
describe("catalog filter and audit meaning",()=>{
  it("converts Beijing selected dates to inclusive UTC start and exclusive next-day end",()=>{
    expect(catalogFilters({...emptyResearchFilters,fromDay:"2026-11-28",untilDay:"2026-11-28",status:"failed",archive:"archived"},"records")).toMatchObject({from:"2026-11-27T16:00:00.000Z",until:"2026-11-28T16:00:00.000Z",status:"failed"});
    const reports=catalogFilters({...emptyResearchFilters,status:"failed",archive:"archived"},"reports");expect(reports.archive).toBe("archived");expect(reports).not.toHaveProperty("status");
    expect(()=>catalogFilters({...emptyResearchFilters,fromDay:"2026-11-29",untilDay:"2026-11-28"},"reports")).toThrow();expect(()=>catalogFilters({...emptyResearchFilters,studyId:"../other"},"records")).toThrow();
  });
  it.each(["constructor", "__proto__", "toString", "untrusted-detail"])("handles unknown result %s as plain data", code => {
    for (const label of [generationFailureLabel, reviewLabel, synthesisLabel]) {
      expect(label(code)).toBe(label("unknown_code"));
      expect(label(code)).not.toContain(code);
    }
    expect(qualityLabels({ reviewOutcome: code, synthesisOutcome: code }))
      .toEqual(qualityLabels({ reviewOutcome: "unknown", synthesisOutcome: "unknown" }));
  });
  it("keeps missing and unknown failures distinct without echoing server details", () => {
    const unknown = generationFailureLabel("untrusted-detail");
    expect(unknown).not.toContain("untrusted-detail");
    expect(generationFailureLabel("unknown_failure")).toBe(unknown);
    expect(new Set([unknown, generationFailureLabel(), generationFailureLabel("interrupted")]).size).toBe(3);
  });
  it("distinguishes deletion confirmation, purge, failure and authorized reads", () => {
    const outcomes = ["report.admin_read", "report.delete", "report.purge"]
      .map(action => auditResult({ action, result: "ok" }));
    outcomes.push(auditResult({ action: "report.purge", result: "failed" }));
    expect(new Set(outcomes).size).toBe(outcomes.length);
    expect(systemEvent({ action: "report.archive", actorType: "system" })).toBe(true);
  });
});
