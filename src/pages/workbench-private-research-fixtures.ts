import type { PrivateResearchAttempt, PrivateResearchCard } from "./workbench-private-research";

/** Synthetic identifiers and digests only. No private excerpt prose. */
export const privateResearchCardFixture: PrivateResearchCard = {
  type: "private_research", callId: "private-card-1", actionId: "private-action-1", sessionId: "s1", projectId: "p1",
  manifestId: "m-private", revision: 1, digest: "a".repeat(64), query: "公开研究题目", days: 7,
  purpose: "public_research_and_one_private_comparison_v1", provider: "synthetic-provider", model: "synthetic-model",
  maxCostNusd: 1000000, expiresAt: 4102444800, challenge: "b".repeat(32), confirmationHash: "c".repeat(64), runId: null, attemptId: null,
  materials: [{ evidenceId: "e1", kind: "file", sourceKey: "local_file:f1", pinnedRevision: "parse-v1",
    locator: { page: 2, locationId: "paragraph-2", section: null, parseVersion: "parse-v1" }, selected: true,
    expectedUse: "private_context", contentDigest: "d".repeat(64), textDigest: "e".repeat(64), textBytes: 24, exclusionReason: null },
  { evidenceId: "e2", kind: "file", sourceKey: "local_file:f2", pinnedRevision: "parse-v2",
    locator: { page: 3, locationId: null, section: null, parseVersion: "parse-v2" }, selected: false,
    expectedUse: "private_context", contentDigest: "f".repeat(64), textDigest: null, textBytes: null, exclusionReason: "user_excluded" }],
  receipts: [{ evidenceId: "e1", status: "not_sent", reason: "engine_materials_unsupported", consumedDigest: null, consumerStage: null },
    { evidenceId: "e2", status: "not_sent", reason: "user_excluded", consumedDigest: null, consumerStage: null }],
};
export function privateAttemptFixture(card = privateResearchCardFixture): PrivateResearchAttempt & {
  callId: string; sessionId: string; projectId: string; manifestId: string; revision: number; digest: string;
} {
  return { callId: card.callId, sessionId: card.sessionId, projectId: card.projectId, manifestId: card.manifestId, revision: card.revision,
    digest: card.digest, runId: card.runId ?? "private-run-1", attemptId: card.attemptId ?? "private-attempt-1", status: "sealed", feeStatus: "settled", costNusd: 60000,
    receipts: [{ evidenceId: "e1", status: "consumed", consumedDigest: card.materials[0].textDigest ?? null, consumerStage: "private_synthesis", reason: null }, card.receipts[1]],
    findings: [{ evidenceId: "e1", analysis: "受控摘录支持这一有条件的比较。", sourceIds: ["source-1"] }],
    sources: [{ id: "source-1", title: "公开来源", url: "https://example.org/paper" }] };
}
