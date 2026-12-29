import type { MaterialReceipt, MaterialSelection } from "./workbench-research-contracts";
import { AgentApiError, type ResearchDays } from "./workbench-agent-contracts";

export interface ProblemResearchParent {
  runId: string; artifactId: string; revision: number; projectId: string; sessionId: string;
  evidenceIds: string[];
}
export async function revalidateProblemResearchParent(api: Pick<import("./workbench-skill-runs-api").WorkbenchSkillRunsApi, "getSkillRun" | "getSkillArtifact">,
  parent: ProblemResearchParent, projectId: string, sessionId: string, signal: AbortSignal) {
  if (parent.projectId !== projectId || parent.sessionId !== sessionId) throw invalid();
  const run = await api.getSkillRun(parent.runId, { projectId, signal });
  const artifact = await api.getSkillArtifact(parent.runId, parent.artifactId, { projectId, signal });
  const latest = Math.max(...run.artifacts.filter(a => a.kind === "route_card" && a.state !== "revoked").map(a => a.revision));
  if (signal.aborted || run.id !== parent.runId || run.projectId !== projectId || run.sessionId !== sessionId || run.skillKey !== "problem_definition"
    || run.state !== "completed" || run.sourceRedacted || run.judgmentsNeedReview || artifact.id !== parent.artifactId || artifact.runId !== run.id
    || artifact.kind !== "route_card" || artifact.state !== "ready" || artifact.revision !== parent.revision || latest !== parent.revision
    || artifact.readableUntil != null && Date.parse(artifact.readableUntil) <= Date.now()
    || !run.artifacts.some(a => a.id === artifact.id && a.state === "ready" && a.revision === artifact.revision)) throw invalid();
  // Only current evidence identifiers are returned; no local_skill judgment or
  // artifact prose may become an engine private material or public query.
  return artifact.evidenceIds;
}
/** A private card can never enter the public ResearchCard reducer or its actions. */
export interface PrivateResearchCard {
  type: "private_research";
  callId: string; actionId: string; sessionId: string; projectId: string;
  manifestId: string; revision: number; digest: string; query: string; days: ResearchDays;
  purpose: "public_research_and_one_private_comparison_v1";
  provider: string; model: string; maxCostNusd: number; expiresAt: number;
  challenge: string; confirmationHash: string; runId: string | null; attemptId: string | null;
  materials: MaterialSelection[]; receipts: MaterialReceipt[];
}
export interface PrivateResearchAttempt {
  runId: string; attemptId: string;
  status: "approved" | "running" | "sealed" | "failed" | "cancelled" | "revoked";
  feeStatus: "settled" | "refunded" | "pending_verification";
  costNusd?: number; receipts: MaterialReceipt[];
  findings: { evidenceId: string; analysis: string; sourceIds: string[] }[];
  sources: { id: string; title: string; url: string }[];
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,199}$/.test(v);
const credential = /(?:bearer\s+\S+|\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]+|github_pat_\S+)|(?:api[_-]?key|password|secret|access[_-]?token)\s*[:=]\s*\S+)/i;
const text = (v: unknown, max = 4000): v is string => typeof v === "string" && v.length <= max && !credential.test(v) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v);
const invalid = () => new AgentApiError("私有研究数据无法核实，请重新读取。", "private_research_unavailable", 409);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
export const privateReceiptReasons: Readonly<Record<string, string>> = {
  credential_detected: "检测到凭据，已排除", user_excluded: "用户排除", response_invalid: "结论未通过核验，未采纳",
  engine_materials_unsupported: "当前研究引擎不支持私有材料", public_lookup_pending: "仅用于公开检索",
  not_sent: "未发送", cancelled: "已取消", source_unavailable: "来源不可用", delivery_unconfirmed: "发送情况待核",
  private_context_pending: "等待私有比较", local_consumption_pending: "等待授权分析",
  model_unavailable: "模型不可用，未发送", request_not_sent: "请求未发送", not_sent_context_limit: "范围超限，未发送",
  not_sent_context_unavailable: "材料不可用，未发送", deadline: "发送前已超时", delivery_unknown: "发送情况未知，费用待核",
  provider_rejected: "提供方拒绝，未采纳", usage_unknown: "用量未知，费用待核", deadline_after_response: "响应后超时，未采纳",
};
function receipts(value: unknown): MaterialReceipt[] {
  if (!Array.isArray(value) || value.length > 200) throw invalid();
  return value.map(v => {
    if (!object(v) || !id(v.evidenceId) || !["not_sent", "received", "consumed", "excluded", "failed"].includes(String(v.status))
      || !(v.consumedDigest == null || digest(v.consumedDigest)) || !(v.consumerStage == null || typeof v.consumerStage === "string")) throw invalid();
    return { evidenceId: v.evidenceId, status: v.status as MaterialReceipt["status"],
      reason: typeof v.reason === "string" && Object.hasOwn(privateReceiptReasons, v.reason) ? v.reason : null,
      consumedDigest: v.consumedDigest as string | null ?? null, consumerStage: v.consumerStage === "private_synthesis" ? "private_synthesis" : null };
  });
}
export function parsePrivateResearchCard(value: unknown): PrivateResearchCard {
  const v = value;
  if (!object(v) || v.type !== "private_research" || ![v.callId, v.actionId, v.sessionId, v.projectId, v.manifestId].every(id)
    || !integer(v.revision) || v.revision < 1 || !digest(v.digest) || !text(v.query, 120) || ![7, 30, 90, 180, 365].includes(Number(v.days))
    || v.purpose !== "public_research_and_one_private_comparison_v1" || !text(v.provider, 200) || !text(v.model, 200)
    || !integer(v.maxCostNusd) || !Number.isFinite(v.expiresAt) || !text(v.challenge, 128) || v.challenge.length < 32
    || !digest(v.confirmationHash) || !(v.runId === null && v.attemptId === null || id(v.runId) && id(v.attemptId))
    || !Array.isArray(v.materials) || v.materials.length > 200) throw invalid();
  const materials = v.materials.map(m => {
    if (!object(m) || !id(m.evidenceId) || !text(m.sourceKey, 512) || !text(m.pinnedRevision, 256) || !object(m.locator)
      || !digest(m.contentDigest) || typeof m.selected !== "boolean" || !["public_lookup", "private_context"].includes(String(m.expectedUse))
      || !(m.kind == null || ["file", "project_note", "author_fact"].includes(String(m.kind)))
      || !(m.textDigest == null || digest(m.textDigest)) || !(m.textBytes == null || integer(m.textBytes))
      || !(m.locator.page == null || integer(m.locator.page) && m.locator.page > 0)
      || ![m.locator.parseVersion, m.locator.locationId, m.locator.section].every(v => v == null || text(v, 256))) throw invalid();
    return { kind: m.kind, evidenceId: m.evidenceId, sourceKey: m.sourceKey, pinnedRevision: m.pinnedRevision,
      locator: { page: m.locator.page ?? null, locationId: m.locator.locationId ?? null, section: m.locator.section ?? null, parseVersion: m.locator.parseVersion ?? null },
      contentDigest: m.contentDigest, selected: m.selected, expectedUse: m.expectedUse, textDigest: m.textDigest ?? null, textBytes: m.textBytes ?? null,
      exclusionReason: typeof m.exclusionReason === "string" && Object.hasOwn(privateReceiptReasons, m.exclusionReason) ? m.exclusionReason : null } as MaterialSelection;
  });
  if (new Set(materials.map(m => m.evidenceId)).size !== materials.length) throw invalid();
  // Explicit allowlist: no body, trace, raw packet, grant or runtime binding survives.
  return { type: "private_research", callId: v.callId as string, actionId: v.actionId as string, sessionId: v.sessionId as string,
    projectId: v.projectId as string, manifestId: v.manifestId as string, revision: v.revision, digest: v.digest, query: v.query,
    days: v.days as ResearchDays, purpose: v.purpose, provider: v.provider, model: v.model, maxCostNusd: v.maxCostNusd,
    expiresAt: v.expiresAt as number, challenge: v.challenge, confirmationHash: v.confirmationHash,
    runId: v.runId as string | null, attemptId: v.attemptId as string | null, materials, receipts: receipts(v.receipts) };
}
export function parsePrivateAttempt(value: unknown, runId: string, attemptId: string, card?: PrivateResearchCard): PrivateResearchAttempt {
  const v = value;
  if (!object(v) || v.runId !== runId || v.attemptId !== attemptId
    || !["approved", "running", "sealed", "failed", "cancelled", "revoked"].includes(String(v.status))
    || !["settled", "refunded", "pending_verification"].includes(String(v.feeStatus))
    || !(v.costNusd === undefined || integer(v.costNusd))) throw invalid();
  if (v.feeStatus === "settled" && !integer(v.costNusd) || v.feeStatus === "refunded" && v.status !== "cancelled") throw invalid();
  if (v.status === "sealed" && (!card || v.callId !== card.callId || v.sessionId !== card.sessionId || v.projectId !== card.projectId
    || v.manifestId !== card.manifestId || v.revision !== card.revision || v.digest !== card.digest)) throw invalid();
  const rows = receipts(v.receipts ?? []);
  if (new Set(rows.map(r => r.evidenceId)).size !== rows.length || v.status === "sealed" && card
    && (rows.length !== card.materials.length || rows.some((r, i) => r.evidenceId !== card.materials[i].evidenceId))) throw invalid();
  const sources: PrivateResearchAttempt["sources"] = [], findings: PrivateResearchAttempt["findings"] = [];
  if (!Array.isArray(v.sources ?? []) || !Array.isArray(v.findings ?? [])) throw invalid();
  if (v.status === "sealed") {
    for (const s of (v.sources as unknown[] ?? []).slice(0, 200)) {
      if (!object(s) || !id(s.id) || !text(s.title, 500) || !text(s.url, 2048)) continue;
      try { const url = new URL(s.url); if (url.protocol !== "https:" || !url.hostname || url.username || url.password) continue; }
      catch { continue; }
      sources.push({ id: s.id, title: s.title, url: s.url });
    }
    for (const f of (v.findings as unknown[] ?? []).slice(0, 16)) {
      if (!object(f) || !id(f.evidenceId) || !text(f.analysis) || !Array.isArray(f.sourceIds) || !f.sourceIds.every(id)) continue;
      const material = card?.materials.find(m => m.evidenceId === f.evidenceId);
      const receipt = rows.find(r => r.evidenceId === f.evidenceId);
      if (!material?.selected || !material.textDigest || receipt?.status !== "consumed" || receipt.consumedDigest !== material.textDigest || receipt.consumerStage !== "private_synthesis") continue;
      findings.push({ evidenceId: f.evidenceId, analysis: f.analysis, sourceIds: f.sourceIds.filter(id => sources.some(s => s.id === id)) });
    }
  }
  return { runId, attemptId, status: v.status as PrivateResearchAttempt["status"], feeStatus: v.feeStatus as PrivateResearchAttempt["feeStatus"],
    ...(v.costNusd === undefined ? {} : { costNusd: v.costNusd }), receipts: rows, findings, sources };
}
export function privateResearchError(error: unknown) {
  if (error instanceof AgentApiError && (error.code === "private_research_disabled" || error.status === 503))
    return "私有研究尚未启用，材料未送。可保留本卡；切回公开研究须重新生成材料清单。";
  if (error instanceof AgentApiError && [403, 404, 409, 410, 422].includes(error.status))
    return "权限、父稿、材料版本、编码、范围或有效期未通过核对。请调整材料并重建确认，材料不会自动转公开发送。";
  return "暂时无法核实私有研究状态。请刷新本卡核对；系统不会自动重发或再次扣费。";
}
