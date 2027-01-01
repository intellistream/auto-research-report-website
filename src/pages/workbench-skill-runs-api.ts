import { parseCharges } from "./workbench-skill-charges";
import { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import { WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import { currentCard, eligible, relationIds, judgmentChanged, refsFor, sameRefs } from "./workbench-skill-judgments";
import { abortable, abortError } from "../abort";
import { researchValidator as validator } from "./workbench-research-validator";
import {
  AgentHttpClient, agentPathId, parseAgentApiError,
  readAgentAuthErrorBody, resolveAgentAuth, type AgentClientOptions,
} from "./workbench-agent-http";
import { AgentApiError, isAgentAbortError, type AgentClientAuthProvider } from "./workbench-agent-contracts";
import { noReadableMaterial, isManifestRebuildError } from "./workbench-material-manifest-api";
import type { NatureSkillKey } from "./workbench-agent-skills";
import type { WorkbenchApi } from "./workbench-api";
import type {
  JudgmentRef, CancelSkillRun, CreateSkillRun, ResumeSkillRun, SkillArtifact, SkillRunView, SkillSseEnvelope,
} from "./workbench-research-contracts";

export type ProjectEpochToken = { readonly epoch: number; readonly signal: AbortSignal; isCurrent: () => boolean };
/** One guard per mounted project scope. Advancing also cancels readers and pending HTTP. */
export function createProjectEpochGuard() {
  let epoch = 0, controller = new AbortController();
  return {
    capture(): ProjectEpochToken {
      const captured = epoch, signal = controller.signal;
      return { epoch: captured, signal, isCurrent: () => captured === epoch && !signal.aborted };
    },
    advance(): void { controller.abort(); epoch++; controller = new AbortController(); },
  };
}

export type SkillRunInvalidation = { reason: "authorization_expired" | "not_found" | "source_revoked"; runId?: string };
export type SkillRunRequestOptions = {
  signal?: AbortSignal;
  epoch?: ProjectEpochToken;
  projectId?: string;
  onInvalidated?: (notice: SkillRunInvalidation) => void;
};
export type SkillRunStreamOptions = SkillRunRequestOptions & {
  lastEventId?: string | null;
  // Keep delivery synchronous: a slow artifact GET must never hold up a revocation frame.
  onEvent?: (event: SkillSseEnvelope) => void;
  onSnapshotRequired?: (event: Extract<SkillSseEnvelope, { type: "snapshot_required" }>) => void | Promise<void>;
  onSnapshot?: (snapshot: SkillRunView) => void | Promise<void>;
};
export type SkillRunStreamResult = {
  lastEventId: string | null;
  reason: "closed" | "terminal" | "snapshot_required" | "source_revoked";
};
export type SkillRunErrorKind = "authorization_expired" | "write_forbidden" | "not_found" | "conflict"
  | "validation" | "executor_unavailable" | "network" | "unknown";
export function classifySkillRunError(error: unknown): SkillRunErrorKind {
  if (!(error instanceof AgentApiError)) return "unknown";
  const kinds: Partial<Record<number, SkillRunErrorKind>> = { 0: "network", 401: "authorization_expired", 403: "write_forbidden", 404: "not_found",
    409: "conflict", 422: "validation", 503: "executor_unavailable" };
  return kinds[error.status] ?? "unknown";
}
export function isSkillRunBillingPending(code: string | null | undefined): boolean {
  return code === "billing_unknown" || code === "unknown_pending" || code === "billing_reconciliation_required";
}
export function skillRunErrorMessage(error: unknown): string {
  if (error instanceof AgentApiError && error.code === "draft_not_accepted") {
    return verificationMessages.get("draft_not_accepted")!;
  }
  if (error instanceof AgentApiError && error.code === "judgment_changed") return judgmentChanged;
  if (error instanceof AgentApiError && isSkillRunBillingPending(error.code)) return "费用待核销，已禁止自动重跑。请等待费用核销。";
  if (error instanceof AgentApiError && error.status === 422 && error.code === "no_readable_material") return noReadableMaterial;
  if (error instanceof AgentApiError && error.code === "packet_budget_exhausted") {
    const reason = String(error.details?.reason ?? "");
    if (["packet_query_too_long", "packet_output_too_large", "packet_material_too_large"].includes(reason)) return verificationMessages.get(reason)!;
    return "当前上下文无法容纳最小证据包，请缩短问题、调整输出额度或减少材料后重新确认。";
  }
  if (isManifestRebuildError(error)) return "材料或权限已更新，请重建确认卡。";
  const messages: Record<SkillRunErrorKind, string> = {
    authorization_expired: "登录授权已过期，请重新登录。", write_forbidden: "当前为只读权限，无法恢复或取消运行。",
    not_found: "运行不存在或已无权访问，已清除本地内容。", conflict: "运行版本或请求标识冲突，请重新读取状态后再操作。",
    validation: "提交内容不符合要求，请检查运行版本和请求参数。", executor_unavailable: "科研执行器尚未接入，暂时无法启动或恢复。",
    network: "连接中断，请重新读取持久状态。", unknown: "读取未完成，请稍后重新读取。",
  };
  return messages[classifySkillRunError(error)];
}

const validJudgmentRef = validator<JudgmentRef>("JudgmentRef");
const validRun = validator<SkillRunView>("SkillRunView"), validArtifact = validator<SkillArtifact>("SkillArtifact");
const validEvent = validator<SkillSseEnvelope>("SkillSseEnvelope");
const validCreate = validator<CreateSkillRun>("CreateSkillRun"), validResume = validator<ResumeSkillRun>("ResumeSkillRun");
const validCancel = validator<CancelSkillRun>("CancelSkillRun");
const root = (id: string) => `/api/agent/skill-runs/${agentPathId(id)}`;
const invalidResponse = () => new AgentApiError("Invalid skill run response.", "invalid_response", 200);
function cursor(value: string): number {
  if (!/^[0-9]{1,16}$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new AgentApiError("Invalid event cursor.", "invalid_event_cursor", 422, { dispatched: false });
  }
  return Number(value);
}
function runView(value: unknown, scope: { id?: string; sessionId?: string; projectId?: string; manifestId?: string }): SkillRunView {
  if (!validRun(value) || Object.entries(scope).some(([key, expected]) => expected !== undefined && value[key as keyof SkillRunView] !== expected)) throw invalidResponse();
  return value;
}
// Reuse Pilot-1's cookie/CSRF/error transport, including its no-write-retry rule.
class SkillRunTransport extends AgentHttpClient {
  send<T>(path: string, method: "GET" | "POST", body: unknown, signal: AbortSignal, parse: (value: unknown) => T): Promise<T> {
    const responseType = method === "GET" && path.split("?")[0].endsWith("/verification") ? "nullable-json" : undefined;
    return this.request(path, { method, body, signal, parse, responseType });
  }
}

export interface StageVerificationIssue {
  blockId: string; ordinal: number; code: string; validSpanIds: string[];
  recheckLocations?: Array<{ sourceIndex: number; page?: number | null; label?: string | null; complete: boolean }>;
}
export interface StageVerification {
  attempt: number; stage: string; finish: string; charsInBody: number; charsStored: number;
  elapsedMs: number; groups: number; atoms: number; located: number; supported: number; flagged: number;
  codes: { code: string; count: number }[];
  issues: StageVerificationIssue[];
  missingSubheadings?: string[];
  methodDecision?: "plan" | "existing" | "insufficient";
  experimentBudget?: { status: "within_budget" | "exceeded" | "unknown"; executable: boolean;
    gpuHours?: string | null; maxGpuHours?: string | null; reduceRows?: number[] };
  nextAction: string;
}

export const verificationMessages = new Map(Object.entries({
  judgment_changed: judgmentChanged,
  draft_not_accepted: "原成果已更新或需复核。请重新选择可用的问题卡或原稿后再继续。",
  numbers_pending: "全稿数字待重检", citations_pending: "全部引文待重检", ppt_pending: "已有幻灯片已失效",
  method_decision_missing: "待确认是否需要实验", method_insufficient: "依据不足，请补充材料",
  method_evidence_missing: "关键依据待对照原文", method_budget_conflict: "研究决定与新增预算冲突",
  method_controls_missing: "缺少控制项", method_resources_missing: "缺少资源上限",
  method_stop_missing: "缺少撤回判据", method_rule_missing: "缺少决策规则",
  condition_mismatch: "比较条件不一致", budget_exceeded: "超出实验预算", budget_unknown: "实验预算信息不足",
  interval_insufficient: "区间跨零/证据不足", single_source_scope: "仅基于当前单篇材料",
  review_requires_confirmation: "审稿结论建议人工核认", unverified_absence: "缺失判断待对照原文",
  packet_query_too_long: "问题过长，无法容纳证据。请缩短问题后重新确认。",
  packet_output_too_large: "输出额度过大，请降低输出额度或选择更大上下文窗口。",
  packet_material_too_large: "材料及必要上下文无法装入，请减少材料或选择更大上下文窗口。",
  literal_sid: "引文编号仍是占位符", packet_budget_exhausted: "上下文不足以容纳最小证据包",
  citation_syntax: "引文格式待核对", unknown_alias: "材料编号未识别", page_outside_packet: "页码不在本次摘录中",
  ambiguous_locator: "页码或图表定位不明确", missing_citation: "缺少引文", heading_missing: "章节不完整",
  subheading_missing: "三级标题不完整", ppt_pages_invalid: "PPT 大纲页数或分组不合规",
  ppt_points_invalid: "PPT 单页要点数量不合规",
  thin_section: "章节内容不足", visual_unverified: "视觉内容未核查", empty_output: "模型未返回正文",
  provider_error: "模型请求失败", output_length: "输出达到长度上限", transport_limit: "正文超过安全容量",
  billing_unknown: "费用待核销，禁止重试", source_revoked: "来源已撤销", lease_lost: "执行权限已过期",
  store_failed: "保存失败，请勿重复生成", stage_timeout: "本阶段已超时", stage_execution_failed: "阶段执行失败",
  stage_type_invalid: "返回类型错误", stage_cost_invalid: "费用数据无效", stage_output_invalid: "正文格式无效",
  quota_exceeded: "额度不足", stage_admission_denied: "请求未获准发送",
  research_json_incomplete: "附录 JSON 未闭合", research_json_invalid: "附录 JSON 格式错误",
  research_json_ambiguous: "附录 JSON 结构不明确", research_json_repaired: "附录 JSON 已安全修复",
  reading_grounding_missing: "核心机制或实验结论缺少可定位引文",
}));

// Only render labels from the five-part reading contract, never text from the model.
const readingLabels = new Set(["问题是什么", "为什么重要", "核心想法", "详细设计", "实验设置",
  "主要结果", "消融与敏感性", "适用边界与反证", "核心结论", "启发与局限"]);
export function stageFailureMessage(error: string | null | undefined, check?: StageVerification) {
  if (error?.includes("timeout") || check?.finish === "timeout") return "已停止（超时）";
  if (error === "output_length") return "输出过长";
  if (error === "transport_limit") return "正文超限";
  const codes = check?.codes.map(item => item.code) ?? [];
  const reason = error === "stage_output_invalid" ? [
    "research_json_incomplete", "research_json_invalid", "research_json_ambiguous",
    "heading_missing", "subheading_missing", "reading_grounding_missing", "thin_section",
    "ppt_pages_invalid", "ppt_points_invalid", "missing_citation",
  ].find(code => codes.includes(code)) : undefined;
  if (reason === "subheading_missing" && check?.stage === "causal_chain_reading" && Array.isArray(check.missingSubheadings)) {
    const names = [...new Set(check.missingSubheadings.slice(0, 10).filter(name => readingLabels.has(name)))];
    if (names.length) return "缺少「" + names.slice(0, 2).join("」「") + "」" + (names.length > 2 ? "等 " + names.length + " 个小节" : "小节");
  }
  const fallback = codes.find(code => verificationMessages.has(code));
  return verificationMessages.get(reason ?? error ?? fallback ?? "") ?? "本阶段未完成";
}

export const verificationExplanations = new Map(Object.entries({
  interval_insufficient: "置信区间跨零或统计方向尚未确立，不能直接当作确定收益。",
  single_source_scope: "本次结论仅基于本包提供的单一材料，未做外部全领域查新。",
  review_requires_confirmation: "涉及缺陷定级或反证边界，发出审稿意见前建议对照原文复核。",
}));

const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function diagnosticCode(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const code = value.trim();
  return verificationMessages.has(code.toLowerCase()) ? code.toLowerCase() : code.length <= 80 ? code : "unknown_diagnostic";
}
/** Bound both scanning and output, including malformed historical/private metadata. */
export function normalizeVerification(check: StageVerification): StageVerification {
  const counts = new Map<string, number>();
  const codes = Array.isArray(check.codes) ? check.codes : [];
  for (let i = 0; i < Math.min(codes.length, 256); i++) {
    const item: unknown = codes[i];
    if (!record(item) || !positiveInteger(item.count)) continue;
    const code = diagnosticCode(item.code);
    if (code && (counts.has(code) || counts.size < 64)) counts.set(code, Math.min(Number.MAX_SAFE_INTEGER, (counts.get(code) ?? 0) + item.count));
  }
  const covered = new Set(counts.keys()), issues: StageVerificationIssue[] = [];
  const raw = Array.isArray(check.issues) ? check.issues : [];
  for (let i = 0; i < Math.min(raw.length, 512) && issues.length < 128; i++) {
    const item: unknown = raw[i];
    if (!record(item) || typeof item.blockId !== "string" || !/^b\d{1,12}$/.test(item.blockId)
      || (item.ordinal !== undefined && (!Number.isSafeInteger(item.ordinal) || (item.ordinal as number) < 0))) continue;
    const code = diagnosticCode(item.code);
    if (!code) continue;
    issues.push({ blockId: item.blockId, ordinal: item.ordinal === undefined ? 0 : item.ordinal as number, code,
      validSpanIds: Array.isArray(item.validSpanIds) ? item.validSpanIds.slice(0, 64).filter((id): id is string => typeof id === "string" && id.length <= 128) : [],
      recheckLocations: item.recheckLocations as StageVerificationIssue["recheckLocations"] });
    if (!covered.has(code) && (counts.has(code) || counts.size < 64)) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return { ...check, codes: [...counts].map(([code, count]) => ({ code, count })), issues };
}
/** Only reader-facing coordinates are projected; never render arbitrary metadata as a label. */
export function verificationLocations(issue: StageVerificationIssue): string[] {
  if (!Array.isArray(issue.recheckLocations)) return [];
  const result: string[] = [];
  for (let i = 0; i < Math.min(issue.recheckLocations.length, 96) && result.length < 12; i++) {
    const location = issue.recheckLocations[i];
    if (!location || !positiveInteger(location.sourceIndex) || typeof location.complete !== "boolean") continue;
    const parts = ["来源 " + location.sourceIndex];
    if (positiveInteger(location.page)) parts.push("p." + location.page);
    const label = typeof location.label === "string" ? location.label.trim() : "";
    if (label.length <= 80 && /^(?:(?:table|tab\.?|figure|fig\.?|section|appendix|algorithm|eq\.?)\s*(?:[1-9]\d{0,5}(?:\.\d{1,5})*(?:[a-z]|\([a-z]\))?|[a-z])|[表图节]\s*[1-9]\d{0,5}(?:[a-z]|\([a-z]\))?)$/i.test(label)) parts.push(label);
    if (!location.complete) parts.push("部分定位");
    result.push(parts.join(" · "));
  }
  return result;
}

export function verificationBudget(check: StageVerification) {
  const codes = new Set(normalizeVerification(check).codes.map(item => item.code));
  const budget = check.experimentBudget;
  if (!budget && !codes.has("budget_exceeded") && !codes.has("budget_unknown")) return null;
  const status = codes.has("budget_exceeded") || budget?.status === "exceeded" ? "exceeded"
    : codes.has("budget_unknown") || budget?.status !== "within_budget" ? "unknown" : "within_budget";
  const hours = (value: unknown) => typeof value === "string" && value.length <= 40 && /^\d+(?:\.\d+)?$/.test(value) ? value : null;
  const reduceRows = new Set<number>();
  if (Array.isArray(budget?.reduceRows)) for (let i = 0; i < Math.min(budget.reduceRows.length, 512) && reduceRows.size < 64; i++) {
    if (positiveInteger(budget.reduceRows[i])) reduceRows.add(budget.reduceRows[i]);
  }
  return { status, executable: status === "within_budget" && budget?.executable === true,
    gpuHours: hours(budget?.gpuHours), maxGpuHours: hours(budget?.maxGpuHours),
    reduceRows: [...reduceRows] };
}

export function verificationNotice(check: StageVerification) {
  check = normalizeVerification(check);
  const codes = [...new Set(check.codes.map(item => item.code))];
  const budget = verificationBudget(check);
  if (budget && budget.status !== "within_budget") codes.push(budget.status === "exceeded" ? "budget_exceeded" : "budget_unknown");
  if (check.finish !== "stop") codes.push(check.finish);
  const unique = [...new Set(codes)];
  if (!unique.length) return null;
  const high = ["budget_exceeded", "budget_unknown", "output_length", "heading_missing", "empty_output", "transport_limit",
    "provider_error", "billing_unknown", "source_revoked", "store_failed", "research_json_incomplete",
    "research_json_invalid", "reading_grounding_missing"];
  const primary = high.find(code => unique.includes(code)) ?? unique.find(code => code !== "single_source_scope") ?? unique[0];
  return { tone: high.includes(primary) ? "warning" : primary === "single_source_scope" ? "neutral" : "review",
    label: (verificationMessages.get(primary) ?? "待复核 / 请对照原文") + (unique.length > 1 ? " · 另 " + (unique.length - 1) + " 项" : "") };
}

export function verificationSummary(v: StageVerification) {
  if (v.finish !== "stop") return verificationMessages.get(v.finish) ?? "本阶段未完成";
  const pending = v.atoms - v.located;
  const label = v.stage === "minimal_experiment_plan" || v.stage === "falsification_hypothesis"
    || v.stage === "claim_evidence_audit" || v.stage === "weakness_and_rebuttal_diagnosis" ? "引文定位 " : "引文核验 ";
  return "正文已保存 · " + (v.atoms ? label + v.located + "/" + v.atoms : "无引文")
    + (pending ? " · " + pending + " 处页码待对照原文" : "");
}

export class WorkbenchSkillRunsApi {
  private readonly auth: AgentClientAuthProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly controllers = new Set<AbortController>();
  private generation = 0;
  constructor(auth: WorkbenchApi | AgentClientAuthProvider, private readonly options: AgentClientOptions = {}) {
    this.auth = resolveAgentAuth(auth);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }
  cancelPending(): void { this.generation++; for (const controller of this.controllers) controller.abort(); this.controllers.clear(); }
  clear(): void { this.cancelPending(); }

  private async scoped<T>(options: SkillRunRequestOptions, work: (signal: AbortSignal, check: () => void, csrf: string) => Promise<T>): Promise<T> {
    const controller = new AbortController(), generation = this.generation;
    const authEpoch = this.auth.currentAuthEpoch?.(), csrf = this.auth.getCsrfToken();
    const signals = [options.signal, options.epoch?.signal].filter((signal): signal is AbortSignal => !!signal);
    const abort = () => controller.abort();
    for (const signal of signals) { signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort(); }
    this.controllers.add(controller);
    const check = () => {
      if (controller.signal.aborted || generation !== this.generation || options.epoch?.isCurrent() === false
        || authEpoch !== this.auth.currentAuthEpoch?.() || csrf !== this.auth.getCsrfToken()) { abort(); throw abortError(); }
    };
    try { check(); const result = await abortable(work(controller.signal, check, csrf), controller.signal); check(); return result; }
    finally { controller.abort(); for (const signal of signals) signal.removeEventListener("abort", abort); this.controllers.delete(controller); }
  }
  private invalidate(response: Response, options: SkillRunRequestOptions, check: () => void, runId?: string) {
    check();
    if (response.status === 401 || response.status === 404 || response.status === 410) {
      options.onInvalidated?.({
        reason: response.status === 401 ? "authorization_expired"
          : response.status === 410 ? "source_revoked" : "not_found",
        runId,
      });
    }
  }
  private http<T>(path: string, method: "GET" | "POST", body: unknown, status: number,
    options: SkillRunRequestOptions, parse: (value: unknown) => T, runId?: string, readHeaders?: (headers: Headers) => void): Promise<T> {
    return this.scoped(options, async (signal, check) => {
      const network = new AbortController(), abortNetwork = () => network.abort();
      signal.addEventListener("abort", abortNetwork, { once: true });
      const fetchImpl: typeof fetch = async (input, init) => {
        const response = await this.fetchImpl(input, { ...init, signal: network.signal }); check();
        // Erase before waiting for an optional error body, which can be slow or unclosed.
        this.invalidate(response, options, check, runId);
        if ([401, 404, 410].includes(response.status)) {
          const { body } = await readAgentAuthErrorBody(response, signal, this.options); check();
          throw parseAgentApiError(response, body, { dispatched: true, write: method === "POST" });
        }
        if (response.ok && response.status !== status) throw invalidResponse();
        if (response.ok) readHeaders?.(response.headers);
        return response;
      };
      try { return await new SkillRunTransport(this.auth, { ...this.options, fetchImpl }).send(path, method, body, signal, parse); }
      catch (error) {
        check();
        if (error instanceof AgentApiError && [403, 409].includes(error.status)) {
          // A retired confirmation is scoped to one manifest. Let its caller
          // rebuild or resolve the original key without revoking the whole project.
          const confirmation = path.endsWith("/confirm-and-start") || path.endsWith("/resolve-start");
          if ([error.code, error.details?.reason].some(code => code === "source_revoked" || code === "access_lost"
            || (code === "manifest_revoked" && !confirmation)))
            options.onInvalidated?.({ reason: "source_revoked", runId });
          // Write-only denials and CSRF/origin rejections do not revoke content;
          // keep the panel intact. Other 403s still fail closed.
          else if (error.status === 403
            && !(method === "POST" && ["viewer_read_only", "read_only_account"].includes(error.code))
            && !["csrf_failed", "origin_rejected"].includes(error.code))
            options.onInvalidated?.({ reason: "not_found", runId });
        }
        throw error;
      }
      finally { network.abort(); signal.removeEventListener("abort", abortNetwork); }
    });
  }
  judgmentHistory(project: string, refs: JudgmentRef[], signal: AbortSignal) {
    return this.scoped({ signal }, async (active, check) => {
      const api = new WorkbenchProjectJudgmentsApi(this.auth, this.options);
      return Promise.all(refs.map(async ({ judgmentId, revision }) => {
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await api.list(project, { judgmentId, includeHistory: true, cursor }, active);
          check();
          const match = page.items.find(card => card.revision === revision);
          if (match) return match;
          cursor = page.nextCursor ?? undefined;
          if (cursor && seen.has(cursor)) throw invalidResponse();
          if (cursor) seen.add(cursor);
        } while (cursor);
        throw new AgentApiError("Judgment unavailable", "not_found", 404);
      }));
    });
  }
  focusedJudgments(project: string, refs: JudgmentRef[], signal: AbortSignal) {
    return this.scoped({ signal }, async (active, check) => {
      // Only current revisions can authorize a new turn. History remains readable separately.
      const api = new WorkbenchProjectJudgmentsApi(this.auth, this.options);
      const changed = () => new AgentApiError(judgmentChanged, "judgment_changed", 409);
      const cards = await Promise.all(refs.map(async ({ judgmentId }) => {
        const page = await api.list(project, { judgmentId }, active);
        if (page.items.length !== 1 || page.nextCursor || !currentCard(page.items[0])) throw changed();
        return page.items[0];
      }));
      check();
      if (!sameRefs(refsFor(cards), refs)) throw changed();
      const ids = cards.flatMap(card => [...relationIds(card), ...(card.experiment?.executionEvidenceIds ?? [])]);
      const evidence = await new WorkbenchProjectEvidenceApi(this.auth, this.options).byIds(project, ids, active);
      const pins = new Map(evidence.map(e => [e.id, e]));
      if (cards.some(card => !eligible(card, pins))) throw changed();
      const labels = new Map(evidence.map(e => [e.id, [e.displayName || e.kind,
        /^v\d+$/.test(e.pinnedRevision) && e.pinnedRevision, e.locator.section,
        e.locator.page && "第 " + e.locator.page + " 页"].filter(Boolean).join(" · ")]));
      if (ids.some(id => !labels.has(id))) throw changed();
      return { cards, labels };
    });
  }
  researchTurns(sid: string, cursor: string | null, options: SkillRunRequestOptions) {
    const path = '/api/agent/sessions/' + agentPathId(sid) + '/research-turns' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '');
    return this.http(path, "GET", undefined, 200, options, value => {
      const page = value as import("./workbench-research-turns").HistoryPage;
      if (!Array.isArray(page?.items) || page.items.some(item => item.projectId !== options.projectId || item.sessionId !== sid || !item.runId
          || item.judgmentRefs !== undefined && (!Array.isArray(item.judgmentRefs)
            || !item.judgmentRefs.every(validJudgmentRef) || !sameRefs(item.judgmentRefs, item.judgmentRefs))
          || item.scopeDigest !== undefined && (typeof item.scopeDigest !== "string" || !/^[a-f0-9]{64}$/.test(item.scopeDigest)))
        || !(page.cursor === null || typeof page.cursor === "string")) throw invalidResponse();
      return page;
    });
  }
  submitResearchTurn(sid: string, input: import("./workbench-research-contracts").ResearchTurnInput, options: SkillRunRequestOptions, after?: string) {
    const suffix = after ? "?after=" + agentPathId(after) : "";
    return this.http('/api/agent/sessions/' + agentPathId(sid) + '/research-turns' + suffix, "POST", input, 202, options,
      value => runView(value, { sessionId: sid, projectId: options.projectId }));
  }
  acceptResearchTurn(id: string, input: ResumeSkillRun, options: SkillRunRequestOptions) {
    return this.http('/api/agent/research-turns/' + agentPathId(id) + '/accept', "POST", input, 200, options, value => {
      if ((value as { runId: string })?.runId !== id) throw invalidResponse();
    });
  }
  confirmAndStartSkillRun(sessionId: string, manifestId: string, payload: {
    skillKey: NatureSkillKey; workflowVersion: "v1" | "research-v2"; expectedDigest: string; expectedRevision: number;
    requestKey: string; confirmExplicit: true;
  }, options: SkillRunRequestOptions = {}): Promise<SkillRunView> {
    return this.http(`/api/agent/sessions/${agentPathId(sessionId)}/material-manifests/${agentPathId(manifestId)}/confirm-and-start`,
      "POST", payload, 202, options, value => runView(value, { sessionId, projectId: options.projectId, manifestId }));
  }
  resolveSkillStart(sessionId: string, manifestId: string, payload: Parameters<WorkbenchSkillRunsApi["confirmAndStartSkillRun"]>[2],
    options: SkillRunRequestOptions = {}): Promise<SkillRunView | null> {
    return this.http(`/api/agent/sessions/${agentPathId(sessionId)}/material-manifests/${agentPathId(manifestId)}/resolve-start`,
      "POST", payload, 200, options, value => {
        if (!value || typeof value !== "object" || !("state" in value) || !("run" in value)) throw invalidResponse();
        if (value.state === "not_started" && value.run === null) return null;
        if (value.state !== "started") throw invalidResponse();
        return runView(value.run, { sessionId, projectId: options.projectId, manifestId });
      });
  }
  createSkillRun(sessionId: string, payload: CreateSkillRun, options: SkillRunRequestOptions = {}): Promise<SkillRunView> {
    if (!validCreate(payload)) return Promise.reject(new AgentApiError("Invalid create payload.", "invalid_request", 422, { dispatched: false }));
    return this.http(`/api/agent/sessions/${agentPathId(sessionId)}/skill-runs`, "POST", payload, 202, options,
      value => runView(value, { sessionId, projectId: options.projectId, manifestId: payload.manifestId }));
  }
  getSkillRun(runId: string, options: SkillRunRequestOptions = {}): Promise<SkillRunView> {
    return this.http(root(runId), "GET", undefined, 200, options, value => runView(value, { id: runId, projectId: options.projectId }), runId);
  }
  resumeSkillRun(runId: string, payload: ResumeSkillRun, options: SkillRunRequestOptions = {}): Promise<SkillRunView> {
    if (!validResume(payload)) return Promise.reject(new AgentApiError("Invalid resume payload.", "invalid_request", 422, { dispatched: false }));
    return this.http(`${root(runId)}/resume`, "POST", payload, 202, options, value => runView(value, { id: runId, projectId: options.projectId }), runId);
  }
  cancelSkillRun(runId: string, payload: CancelSkillRun, options: SkillRunRequestOptions = {}): Promise<SkillRunView> {
    if (!validCancel(payload)) return Promise.reject(new AgentApiError("Invalid cancel payload.", "invalid_request", 422, { dispatched: false }));
    return this.http(`${root(runId)}/cancel`, "POST", payload, 200, options, value => runView(value, { id: runId, projectId: options.projectId }), runId);
  }
  getCharges(id: string, options: SkillRunRequestOptions) {
    return this.http(root(id) + "/charges", "GET", undefined, 200, options, value => parseCharges(value, id), id);
  }
  getVerification(runId: string, artifactId: string | null, options: SkillRunRequestOptions) {
    const query = artifactId ? "?artifactId=" + agentPathId(artifactId) : "";
    return this.http(root(runId) + "/verification" + query, "GET", undefined, 200, options, value => {
      if (value === null) return null;
      const v = value as StageVerification;
      if (!v || ![v.attempt, v.atoms, v.located, v.charsStored].every(n => Number.isSafeInteger(n) && n >= 0)
        || v.located > v.atoms) throw invalidResponse();
      return normalizeVerification(v);
    }, runId);
  }
  getStageContent(runId: string, artifactId: string | null, v: StageVerification, options: SkillRunRequestOptions) {
    const query = artifactId ? "artifactId=" + agentPathId(artifactId) : "stage=" + agentPathId(v.stage) + "&attempt=" + v.attempt;
    return this.http(root(runId) + "/stage-content?" + query, "GET", undefined, 200, options, value => {
      const part = value as { markdown: string; readableUntil: number };
      if (!part || typeof part.markdown !== "string" || !Number.isFinite(part.readableUntil)) throw invalidResponse();
      return part;
    }, runId);
  }
  getMethodMarkdown(artifact: SkillArtifact, options: SkillRunRequestOptions) {
    return this.authorizedMarkdown(artifact.runId, artifact.id, artifact.revision, options, { invalidateConflict: true });
  }
  exportReadingMarkdown(runId: string, artifactId: string, revision: number, options: SkillRunRequestOptions) {
    return this.authorizedMarkdown(runId, artifactId, revision, options);
  }
  authorizedMarkdown(runId: string, artifactId: string, revision: number, options: SkillRunRequestOptions, { invalidateConflict = false, requireLengthHeader = false } = {}): Promise<string> {
    const path = `${root(runId)}/artifacts/${agentPathId(artifactId)}/export?revision=${revision}&format=md`;
    return this.scoped(options, async (signal, check) => {
      const response = await abortable(this.fetchImpl(path, { method: "GET", signal, credentials: "include", cache: "no-store", redirect: "error" }), signal);
      check();
      if (response.status === 410) {
        options.onInvalidated?.({ reason: "source_revoked", runId });
        throw invalidResponse();
      }
      this.invalidate(response, options, check, runId);
      if (response.status === 409 && !invalidateConflict) {
        const { body } = await readAgentAuthErrorBody(response, signal, this.options); check();
        const error = parseAgentApiError(response, body);
        if (error.code === "source_revoked" || error.code === "access_lost")
          options.onInvalidated?.({ reason: "source_revoked", runId });
        throw error;
      }
      if ([403, 409].includes(response.status)) {
        options.onInvalidated?.({ reason: "source_revoked", runId });
        throw invalidResponse();
      }
      if (response.status !== 200 || response.headers.get("Content-Type")?.split(";")[0] !== "text/markdown") throw invalidResponse();
      // The server stops streaming on revocation. Never transfer a partial document.
      const expected = Number(response.headers.get("X-Markdown-Bytes") ?? (requireLengthHeader ? null : response.headers.get("Content-Length")));
      const bytes = await abortable(response.arrayBuffer(), signal);
      check();
      if (!expected || bytes.byteLength !== expected) throw invalidResponse();
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    });
  }

  getSkillArtifact(runId: string, artifactId: string, options: SkillRunRequestOptions = {}): Promise<SkillArtifact & { contentLength?: number }> {
    let contentLength: number | undefined;
    return this.http(`${root(runId)}/artifacts/${agentPathId(artifactId)}`, "GET", undefined, 200, options, value => {
      if (!validArtifact(value) || value.runId !== runId || value.id !== artifactId) throw invalidResponse();
      return contentLength === undefined ? value : { ...value, contentLength };
    }, runId, headers => {
      const count = headers.get("X-Artifact-Chars");
      if (count === null) return;
      if (!/^\d{1,6}$/.test(count) || Number(count) > 400_000) throw invalidResponse();
      contentLength = Number(count);
    });
  }

  /** One authenticated connection. Reconnect with the returned cursor; never rerun a stage. */
  streamSkillRunEvents(runId: string, options: SkillRunStreamOptions = {}): Promise<SkillRunStreamResult> {
    const path = `${root(runId)}/events`;
    let lastEventId = options.lastEventId ?? null;
    if (lastEventId !== null) cursor(lastEventId);
    return this.scoped(options, async (signal, check, csrf) => {
      // Stream GETs require the same session token as chat, including on replay.
      if (!csrf) {
        options.onInvalidated?.({ reason: "authorization_expired", runId });
        throw new AgentApiError("Authentication is required.", "unauthenticated", 401, { dispatched: false });
      }
      const headers: Record<string, string> = { Accept: "text/event-stream", "X-CSRF-Token": csrf };
      if (lastEventId !== null) headers["Last-Event-ID"] = lastEventId;
      const response = await abortable(this.fetchImpl(path, {
        method: "GET", headers,
        credentials: "include", cache: "no-store", redirect: "error", signal,
      }), signal);
      check();
      // A denied subscription alone says nothing about the durable run or its sources.
      if (response.status !== 403) this.invalidate(response, options, check, runId);
      if (!response.ok) {
        const { body } = await readAgentAuthErrorBody(response, signal, this.options); check();
        const error = parseAgentApiError(response, body);
        if ([403, 409].includes(response.status) && error.code === "source_revoked") options.onInvalidated?.({ reason: "source_revoked", runId });
        if (error.authLost) { this.auth.onAuthLost?.(error); if (this.options.onAuthLost !== this.auth.onAuthLost) this.options.onAuthLost?.(error); }
        throw error;
      }
      if (response.status !== 200 || !/^text\/event-stream(?:;|$)/i.test(response.headers.get("Content-Type") ?? "") || !response.body) throw invalidResponse();
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = "", frame: string[] = [], frameSize = 0, terminal = false;
      const cancel = () => { void reader.cancel().catch(() => undefined); };
      signal.addEventListener("abort", cancel, { once: true });
      const dispatch = async (): Promise<SkillRunStreamResult["reason"] | undefined> => {
        const lines = frame; frame = []; frameSize = 0;
        let id: string | undefined, name: string | undefined;
        const data: string[] = [];
        for (const line of lines) {
          if (line.startsWith(":")) continue;
          const colon = line.indexOf(":"), field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "data") data.push(value); else if (field === "id") id = value; else if (field === "event") name = value;
        }
        if (!data.length) return;
        let event: unknown;
        try { event = JSON.parse(data.join("\n")); } catch { throw invalidResponse(); }
        if (!validEvent(event) || event.runId !== runId || (name !== undefined && name !== event.type)
          || (id !== undefined && cursor(id) !== event.seq)) throw invalidResponse();
        check();
        // Privacy receipts take priority over replay cursors and buffered later frames.
        if (event.type === "source.revoked") {
          buffer = ""; frame = [];
          options.onInvalidated?.({ reason: "source_revoked", runId });
          return "source_revoked";
        }
        if (event.type === "snapshot_required") {
          if (event.data.snapshotPath !== root(runId)) throw invalidResponse();
          await options.onSnapshotRequired?.(event); check();
          const snapshot = await this.getSkillRun(runId, { ...options, signal }); check();
          await options.onSnapshot?.(snapshot); check();
          lastEventId = String(event.seq);
          return "snapshot_required";
        }
        if (lastEventId !== null && event.seq <= cursor(lastEventId)) return;
        lastEventId = String(event.seq);
        options.onEvent?.(event); check();
        if (event.type === "run.terminal") terminal = true;
      };
      try {
        while (true) {
          const { done, value } = await abortable(reader.read(), signal); check();
          if (done) return { lastEventId, reason: terminal ? "terminal" : "closed" };
          buffer += decoder.decode(value, { stream: true });
          // Bound incomplete lines and frames, rather than the size of a network chunk.
          while (true) {
            const end = buffer.search(/[\r\n]/);
            if (end < 0 || (buffer[end] === "\r" && end === buffer.length - 1)) break;
            const line = buffer.slice(0, end), width = buffer.slice(end, end + 2) === "\r\n" ? 2 : 1;
            buffer = buffer.slice(end + width);
            frameSize += line.length;
            if (frameSize > 1_048_576) throw invalidResponse();
            if (line) frame.push(line);
            else { const reason = await dispatch(); if (reason) return { lastEventId, reason }; }
          }
          if (buffer.length > 1_048_576) throw invalidResponse();
        }
      } catch (error) {
        check();
        if (isAgentAbortError(error) || error instanceof AgentApiError) throw error;
        throw new AgentApiError("Event stream interrupted.", "network_error", 0);
      } finally {
        buffer = ""; frame = []; signal.removeEventListener("abort", cancel);
        await reader.cancel().catch(() => undefined); reader.releaseLock();
      }
    });
  }
}
