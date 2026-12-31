import { BookOpen, Check, ChevronDown, CircleAlert, Clock3, Copy, FileText, History, List, LoaderCircle, Quote } from "lucide-react";
import { AttemptCharges, ResultActions, ResumeAction, useRunCharges, type SavedDraft } from "./WorkbenchResultActions";
import { chargeTotal } from "./workbench-skill-charges";
import { SkillJudgmentHistory } from "./WorkbenchSkillJudgments";
import { sameRefs } from "./workbench-skill-judgments";
import { abortable } from "../abort";
import LoadingSkeleton from "../shell/LoadingSkeleton";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { coverageReason, historyReuseNotice } from "./workbench-library-preview";
import { AgentApiError, isAgentAbortError } from "./workbench-agent-contracts";
import {
  normalizeVerification, stageFailureMessage, verificationMessages, verificationNotice, type StageVerification,
  createProjectEpochGuard, isSkillRunBillingPending, skillRunErrorMessage,
  type SkillRunInvalidation, type WorkbenchSkillRunsApi,
} from "./workbench-skill-runs-api";
import type { SkillArtifactIndex, SkillArtifact, SkillRunView, SkillSseEnvelope } from "./workbench-research-contracts";
import "./workbench-research-artifacts.css";

import { materialNames, readerMarkdown } from "./workbench-skill-reader";
import { getResearchSkillDisplay, summarizeResearchQuestion } from "./workbench-skill-display";
import { renderSafeSkillMarkdown, type CitationContext } from "./WorkbenchResearchMarkdown";
import { ResearchSource } from "./WorkbenchResearchSource";
import { useReaderLayerControls } from "./workbench-reader-state";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";

const workflows = {
  paper_reading: ["ingest_evidence", "causal_chain_reading", "ppt_outline_synthesis"],
  problem_definition: ["boundary_extraction", "limitation_wall_analysis", "route_card_drafting"],
  method_design: ["falsification_hypothesis", "minimal_experiment_plan"],
  review_diagnosis: ["claim_evidence_audit", "weakness_and_rebuttal_diagnosis"],
  deep_research: [],
};
const stages = new Map(Object.entries({
  ingest_evidence: "提取证据", causal_chain_reading: "精读成稿", ppt_outline_synthesis: "组会提纲",
  boundary_extraction: "界定问题", limitation_wall_analysis: "梳理限制", route_card_drafting: "形成探新卡",
  falsification_hypothesis: "提出可证伪假设", minimal_experiment_plan: "确定验证方案",
  claim_evidence_audit: "核对主张与证据", weakness_and_rebuttal_diagnosis: "诊断漏洞与回应",
}));

function Progress({ run }: { run: SkillRunView }) {
  const steps: string[] = workflows[run.skillKey];
  if (!steps.length) return null;
  const current = run.phase;
  return <ol className="wb-steps" aria-label="研究进度">{steps.map((step, i) => {
    const done = run.completedStages.includes(step);
    const active = !done && run.state === "running" && current === step;
    return <li key={step} data-done={done} aria-current={active ? "step" : undefined}>
      <b aria-label={done ? "已完成" : active ? "进行中" : "待执行"}>{done ? "✓" : i + 1}</b>{stages.get(step)}
    </li>;
  })}</ol>;
}

import { WorkbenchVerificationPanel } from "./WorkbenchVerificationPanel";
import { Difference } from "./WorkbenchResearchTurn";
import type { ResearchFeed } from "./workbench-research-turns";
import type { LocalFileAnchor } from "./workbench-local-files-types";

export type WorkbenchSkillRunPanelProps = {
  onDeepResearchDraft?: (parent: import("./workbench-private-research").ProblemResearchParent) => void | Promise<void>;
  feed?: ResearchFeed;
  onOriginal?: (anchor: LocalFileAnchor) => void;
  onCitationEvidenceNeeded?: (ids: readonly string[]) => void;
  onQuote?: () => void;
  projectId: string;
  authzEpoch: string | number;
  revocationEpoch?: string | number;
  evidence?: readonly ProjectEvidenceItem[];
  runIds: readonly string[];
  api: WorkbenchSkillRunsApi;
  canWrite?: boolean;
  renderMarkdown?: (markdown: string) => ReactNode;
  onInvalidated?: (notice: SkillRunInvalidation) => void;
  /** Only the active, authorized panel may put controls in the shared first row. */
  headingTarget?: HTMLElement | null;
};
const skillLabels: Record<SkillRunView["skillKey"], string> = {
  paper_reading: "@精读论文", problem_definition: "@定义问题", method_design: "@设计方法",
  review_diagnosis: "@审稿诊断", deep_research: "@深度研究（运行记录）",
};
const stateLabels: Record<SkillRunView["state"], string> = {
  queued: "排队中", running: "运行中", partial: "部分完成", completed: "已完成", failed: "失败", cancelled: "已取消", revoked: "已撤销",
};
const artifactLabels: Record<SkillArtifact["kind"], string> = {
  reading_note: "精读笔记", ppt_outline: "组会 PPT 大纲", review: "审稿诊断", route_card: "问题路线卡", experiment_plan: "实验设计", research_report: "研究报告",
};
// Revisions and publication state are per artifact kind.
export function groupSkillOutputs(run: SkillRunView) {
  const reading = run.skillKey === "paper_reading";
  const outputs = run.artifacts.filter(item => item.state !== "revoked").sort((a, b) =>
    b.revision - a.revision || a.id.localeCompare(b.id));
  const reports = outputs.filter(item => item.kind !== "ppt_outline");
  const preferred = (versions: SkillArtifactIndex[]) => versions.find(item => item.state === "ready") ?? versions[0];
  const primary = preferred(reading ? reports.filter(item => item.kind === "reading_note") : reports);
  const outline = preferred(outputs.filter(item => item.kind === "ppt_outline"));
  const main = [primary, outline].filter((item): item is SkillArtifactIndex => !!item);
  return { primary, main, history: outputs.filter(item => !main.includes(item)) };
}

// Page-less text has block coverage, not a failed "0 pages read" result.
function receiptCoverage(reason: string, source?: ProjectEvidenceItem): string {
  const label = coverageReason(reason);
  if (source?.kind !== "local_file" || !/\.(txt|md|html?)$/i.test(source.displayName ?? "")
    || /(?:扫描|已读)\s*[1-9]\d*\s*页/.test(label)) return label;
  return "无固定页码 · " + label.split(" · ")
    .filter(part => !/^(程序扫描|模型引用|人工复核) 0 页$/.test(part))
    .map(part => part.replace(/^实际已读 0 页（/, "文字覆盖（")).join(" · ");
}

function ResearchTools({ artifact, text, run, check, feed, onQuote, onOriginal, canWrite, onDeepResearchDraft }: Pick<WorkbenchSkillRunPanelProps, "feed" | "onQuote" | "onOriginal" | "canWrite" | "onDeepResearchDraft"> & { artifact: SkillArtifact; text: string; run: SkillRunView; check?: StageVerification | null }) {
  const item = feed?.items.find(i => i.runId === artifact.runId);
  const [open, setOpen] = useState(false);
  const transferring = useRef(false), [transferError, setTransferError] = useState("");
  const anchors = item?.projectId === run.projectId && item.sessionId === run.sessionId && item.state !== "revoked" ? item.anchors?.[artifact.id] ?? [] : [];
  const complete = run.state === "completed" && artifact.state === "ready"
    && (!item?.intent || item.accepted === artifact.id);
  return <>
    {onDeepResearchDraft && run.skillKey === "problem_definition" && artifact.kind === "route_card" &&
      complete && canWrite && !run.judgmentsNeedReview && artifact.revision === Math.max(...run.artifacts.filter(a => a.kind === "route_card" && a.state !== "revoked").map(a => a.revision)) &&
      <button type="button" onClick={async () => {
        if (transferring.current) return;
        transferring.current = true; setTransferError("");
        try { await onDeepResearchDraft({ runId: run.id, artifactId: artifact.id, revision: artifact.revision,
          projectId: run.projectId, sessionId: run.sessionId, evidenceIds: artifact.evidenceIds }); }
        catch { setTransferError("父稿或来源已变化，请刷新后重新核对。"); }
        finally { transferring.current = false; }
      }}>转深研草稿</button>}
    {transferError && <span role="alert">{transferError}</span>}
    {complete && feed?.writable && canWrite && item?.state === "completed" && (!item.intent || item.accepted === artifact.id) &&
      <details className="wb-quote-menu" onToggle={e => setOpen(e.currentTarget.open)}><summary className="wb-reading-tool" title="引用段落" aria-label="引用段落"><Quote size={16} aria-hidden="true" />引用段落</summary><nav>{open && text.split(/\r?\n/).map((line, i) => line.trim() &&
        <button key={i} type="button" onClick={e => {
          e.currentTarget.closest("details")!.open = false;
          feed.select({ runId: artifact.runId, artifactId: artifact.id, revision: artifact.revision, blockId: "b" + (i+1) });
          onQuote?.();
        }}>{i+1} · {line.slice(0,60)}</button>)}</nav></details>}
    {anchors.some(a => a.location?.kind === "pdf") && <details><summary className="wb-reading-tool" title="原页" aria-label="原页"><BookOpen size={16} aria-hidden="true" />原页</summary><nav>{anchors.filter(a => a.location?.kind === "pdf").map((a,i) =>
      <button key={i} onClick={() => onOriginal?.(a)}>第 {a.location?.kind === "pdf" && a.location.page} 页</button>)}</nav></details>}
  </>;
}

type CitationAnchors = Map<string, { anchor: LocalFileAnchor; label: string; number: number; displayName: string }>;
type CitationMaterials = Map<string, { number: number; displayName: string; noFixedPage: boolean }>;
const aliasMarker = /\[材料[:：](M[1-9]\d*)(?: p\.\d+)?\]/g;

// Only map M-numbers when the artifact proves every material took part in the
// alias table; a partial packet would make a bare M1 ambiguous.
function legacyMaterialAliases(markdown: string, evidenceIds: readonly string[]) {
  const prose = markdown.replace(/```[\s\S]*?```|`[^`\n]*`/g, "");
  const aliases = new Set<number>();
  for (const match of prose.matchAll(aliasMarker)) aliases.add(Number(match[1].slice(1)));
  const sorted = [...new Set(evidenceIds)].sort();
  if (!aliases.size || sorted.some(id => /^M[1-9]\d*$/.test(id)) || Math.max(...aliases) !== sorted.length)
    return new Map<string, string>();
  return new Map(sorted.map((id, index) => ["M" + (index + 1), id]));
}

function citationMarkers(markdown: string, materials: CitationMaterials) {
  return new Map(Array.from(markdown.matchAll(/\[材料[:：]([^\]\n]+?)(?: p\.\d+)?\]/g))
    .filter(match => materials.has(match[1])).map(match => [match[0], true]));
}

function buildCitationContext(
  artifact: { id: string; markdown: string; evidenceIds: readonly string[] },
  names: ReadonlyMap<string, string>, projectId: string, evidence: readonly ProjectEvidenceItem[],
  feedAnchors: readonly LocalFileAnchor[] | undefined, authorized: boolean,
) {
  const anchors: CitationAnchors = new Map(), materials: CitationMaterials = new Map();
  const aliasBySource = new Map(Array.from(legacyMaterialAliases(artifact.markdown, artifact.evidenceIds))
    .map(([alias, id]) => [id, alias]));
  if (authorized) {
    for (const source of evidence) {
      if (source.projectId !== projectId || !artifact.evidenceIds.includes(source.id)) continue;
      const number = 1 + artifact.evidenceIds.indexOf(source.id);
      const sourceAnchors = (feedAnchors ?? []).filter(anchor => source.sourceKey === "local_file:" + anchor.fileId);
      // A pin/version mismatch must not reveal live metadata through a stale marker.
      if (source.sourceKey.startsWith("local_file:") && (!source.pinnedRevision
        || (source.locator.parseVersion && source.locator.parseVersion !== source.pinnedRevision)
        || sourceAnchors.some(anchor => anchor.parseVersion !== source.pinnedRevision))) continue;
      const displayName = names.get(source.id) ?? "材料 " + number;
      const entry = { number, displayName,
        noFixedPage: source.kind === "local_file" && /\.(txt|md|html?)$/i.test(source.displayName ?? "") };
      materials.set(source.id, entry);
      const alias = aliasBySource.get(source.id);
      if (alias && !materials.has(alias)) materials.set(alias, entry);
      if (!source.sourceKey.startsWith("local_file:")) continue;
      const targets = sourceAnchors.filter(anchor => !!anchor.locationId);
      // A bare text marker can only identify a unique source segment.
      // Never choose one of several paragraphs by array order.
      if (targets.length === 1 && targets[0].location?.kind === "text" && entry.noFixedPage) {
        for (const colon of [":", "："]) {
          const value = { anchor: targets[0], number, displayName, label: displayName + " · 原文段落，查看来源" };
          anchors.set("[材料" + colon + source.id + "]", value);
          if (alias) anchors.set("[材料" + colon + alias + "]", value);
        }
      }
      for (const anchor of targets) {
        if (anchor.location?.kind !== "pdf" || !Number.isSafeInteger(anchor.location.page) || anchor.location.page < 1) continue;
        const page = anchor.location.page;
        for (const colon of [":", "："]) {
          const value = { anchor, number, displayName, label: `${displayName} · 第 ${page} 页，查看来源` };
          anchors.set(`[材料${colon}${source.id} p.${page}]`, value);
          if (alias) anchors.set(`[材料${colon}${alias} p.${page}]`, value);
        }
      }
    }
  }
  return { anchors, materials };
}

function methodReady(artifact: SkillArtifact, check?: StageVerification | null) {
  return artifact.state === "ready" && check?.stage === "minimal_experiment_plan" && check.finish === "stop"
    && check.supported > 0 && check.flagged === 0 && (check.methodDecision === "existing" || check.methodDecision === "plan");
}

function methodNotice(artifact: SkillArtifact, check?: StageVerification | null) {
  const reviewed = check && methodReady(artifact, check);
  if (reviewed && check.methodDecision === "existing")
    return "建议沿用已有依据，无需新增实验。请复核适用范围。本次未执行实验。";
  if (reviewed && check.methodDecision === "plan")
    return "实验计划 · 本次未执行实验。请复核基线、控制项和停止条件。";
  return check?.methodDecision === "insufficient"
    ? "依据不足，请补充材料。本次未执行实验。"
    : "方法草稿 · 请核实依据和研究决定。本次未执行实验。";
}

function routeDraftNotice(artifact: SkillArtifact) {
  if (artifact.kind !== "route_card" || artifact.state !== "partial") return "";
  return "问题卡草稿 · " + (artifact.readLimitations.join(" ") || "阶段未完成");
}

function ArtifactReader({ artifact, text, display, tools, navigation, selected, authorize, citations, onCitationEvidenceNeeded, renderMarkdown }: {
  tools?: ReactNode;
  navigation?: ReactNode;
  text: string;
  display: string;
  selected: boolean;
  authorize: (artifact: SkillArtifact, signal: AbortSignal, commit: (markdown?: string) => void) => Promise<void>;
  artifact: SkillArtifact; renderMarkdown?: (markdown: string) => ReactNode;
  citations?: CitationContext;
  onCitationEvidenceNeeded?: (ids: readonly string[]) => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected && !body.current?.closest("[hidden]")) onCitationEvidenceNeeded?.(artifact.evidenceIds);
  }, [selected, onCitationEvidenceNeeded, artifact.evidenceIds]);
  const [sections, setSections] = useState<HTMLElement[]>([]);
  const [message, setMessage] = useState("");
  useLayoutEffect(() => {
    setSections(Array.from(body.current!.querySelectorAll<HTMLElement>("[data-section]")));
    const tables = Array.from(body.current!.querySelectorAll<HTMLElement>(".wb-paper-table"));
    const measure = () => tables.forEach(table => {
      const overflow = table.scrollWidth > table.clientWidth;
      table.classList.toggle("wb-table-overflow", overflow);
      if (overflow) { table.tabIndex = 0; table.setAttribute("aria-label", "表格，可横向滚动"); }
      else { table.removeAttribute("tabindex"); table.removeAttribute("aria-label"); }
    });
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    tables.forEach(table => { observer?.observe(table); if (table.firstElementChild) observer?.observe(table.firstElementChild); });
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [display, renderMarkdown]);
  const transfer = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setMessage("");
    return () => {
      transfer.current?.abort();
      transfer.current = null;
    };
  }, [artifact, selected, text]);

  async function requestTransfer(action: (markdown: string) => void) {
    if (!selected || transfer.current || document.visibilityState === "hidden" || body.current?.closest("[hidden]")) return;
    const request = new AbortController();
    transfer.current = request;
    const cancel = () => request.abort();
    document.addEventListener("visibilitychange", cancel);
    const deadline = setTimeout(cancel, RECHECK_TIMEOUT_MS);
    setMessage("正在核对权限…");
    try {
      await authorize(artifact, request.signal, markdown => {
        setMessage("");
        if (transfer.current !== request || !body.current || body.current.closest("[hidden]")) return;
        action(markdown ?? transferText);
      });
    } catch {
      if (transfer.current === request) setMessage("无法确认权限或版本，操作已取消，请刷新后重试。");
    } finally {
      clearTimeout(deadline);
      document.removeEventListener("visibilitychange", cancel);
      if (transfer.current === request) transfer.current = null;
    }
  }
  const notice = artifact.kind === "experiment_plan" ? methodNotice(artifact) + " 文中结果与预算待核实。" : routeDraftNotice(artifact);
  const transferText = notice ? notice + "\n\n" + text : text;
  async function copy(markdown: string) {
    try {
      await navigator.clipboard.writeText(markdown);
      setMessage("已复制");
    } catch { setMessage("复制失败，请手动复制"); }
  }
  function download(markdown: string) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
    link.download = artifact.kind + "-v" + artifact.revision + ".md";
    try { link.click(); } finally { URL.revokeObjectURL(link.href); }
  }
  return <>
    <div className="wb-artifact-toolbar" data-header-row="reading">
    {navigation}
    <div className="wb-reading-tools">
      {sections.length >= 2 && <details><summary className="wb-reading-tool wb-reading-index" title="章节目录" aria-label="章节目录"><List size={16} aria-hidden="true" />章节目录</summary>
        <nav aria-label="章节目录">{sections.map((section, index) =>
          <button key={index} type="button" data-level={section.dataset.section} onClick={event => {
            event.currentTarget.closest("details")!.open = false;
            section.scrollIntoView({ behavior: "smooth", block: "start" });
          }}>{section.textContent}</button>)}</nav>
      </details>}
      {tools ?? <details className="wb-export-menu"><summary>导出</summary><nav aria-label="导出格式"><button type="button" onClick={() => void requestTransfer(download)}>导出 .md</button></nav></details>}
      <button type="button" className="wb-reading-tool" aria-label="复制 Markdown" title="复制 Markdown" onClick={() => void requestTransfer(copy)}>{message === "已复制" ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}复制</button>
      {message && <span role="status">{message}</span>}
    </div>
    </div>
    <div ref={body} className="wb-research-markdown">{renderMarkdown && renderMarkdown !== renderSafeSkillMarkdown
      ? renderMarkdown(text) : renderSafeSkillMarkdown(display, selected ? citations : undefined)}</div>
  </>;
}

const receiptLabels: Record<SkillRunView["receipts"][number]["status"], string> = {
  consumed: "已消费", not_sent: "未传输、未消费", received: "已接收，尚未确认消费", excluded: "已排除，未消费", failed: "处理失败",
};
function receiptLabel(receipt: SkillRunView["receipts"][number]) {
  if (receipt.reason === "legacy_receipt_unverified") return "旧稿缺少独立纳入记录";
  if (receipt.reason === "delivery_unconfirmed") return "投递情况待核实";
  return receiptLabels[receipt.status];
}
const RECHECK_TIMEOUT_MS = 5_000;
function artifactUnavailable(artifact: SkillArtifact): boolean {
  return artifact.state === "revoked" || !artifact.markdown.trim()
    || (artifact.readableUntil !== null && Date.parse(artifact.readableUntil) <= Date.now());
}
function needsMonitoring(run?: SkillRunView) {
  return run && (run.state === "completed" || run.state === "partial"
    || run.state === "failed" || ((run.state === "cancelled") && run.artifacts.some(item => item.state !== "revoked")));
}
function isRevoked(view: SkillRunView) {
  return view.state === "revoked" || view.sourceRedacted || view.artifacts.some(index => index.state === "revoked");
}
function verificationVersion(run: SkillRunView, artifact: Pick<SkillArtifact, "id" | "revision" | "state">) {
  return JSON.stringify([run.id, run.revision, run.state, artifact.id, artifact.revision, artifact.state]);
}
/** Normal completion and either scope's cancellation release the same timer/listeners. */
export function waitForSkillRunReconnect(...signals: readonly AbortSignal[]): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    for (const signal of signals) signal.addEventListener("abort", finish, { once: true });
    if (signals.some(signal => signal.aborted)) finish();
  });
}

/** Keyed scopes erase even the first rendered frame when owner/project permissions change. */
export function WorkbenchSkillRunPanel(props: WorkbenchSkillRunPanelProps) {
  const key = JSON.stringify([props.projectId, props.authzEpoch, props.revocationEpoch ?? 0]);
  return <SkillRunPanel key={key} {...props} />;
}
function SkillRunPanel({ feed, onOriginal, onCitationEvidenceNeeded, onQuote, onDeepResearchDraft, evidence = [], projectId, runIds, api, canWrite = false, renderMarkdown, onInvalidated, headingTarget }: WorkbenchSkillRunPanelProps) {
  const panel = useRef<HTMLElement>(null);
  useReaderLayerControls(panel, headingTarget);
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState<Record<string, boolean>>({});
  const detailFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const target = detailFocus.current && document.getElementById(detailFocus.current);
    if (!target || target.closest("[hidden]")) return;
    detailFocus.current = null;
    const detail = target.querySelector<HTMLDetailsElement>(".wb-verification");
    if (detail) detail.open = true;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
  }, [detailsOpen]);
  const [guard] = useState(createProjectEpochGuard);
  const [runs, setRuns] = useState<Record<string, SkillRunView>>({});
  const [checks, setChecks] = useState<Record<string, StageVerification>>({});
  type ArtifactCheck = { runId: string; version: string; value: StageVerification | null };
  const [artifactChecks, renderChecks] = useState<Record<string, ArtifactCheck>>({});
  const loadedChecks = useRef(artifactChecks), readSequences = useRef<Record<string, number>>({});
  function setArtifactChecks(update: (previous: typeof artifactChecks) => typeof artifactChecks) {
    loadedChecks.current = update(loadedChecks.current); renderChecks(loadedChecks.current);
  }
  const [drafts, setDrafts] = useState<Record<string, SavedDraft>>({});
  useEffect(() => {
    const deadlines = Object.values(drafts).map(d => d.readableUntil * 1000);
    if (!deadlines.length) return;
    const timer = setTimeout(() => setDrafts(current => Object.fromEntries(Object.entries(current)
      .filter(([, d]) => d.readableUntil * 1000 > Date.now()))), Math.max(0, Math.min(2_000_000_000, Math.min(...deadlines) - Date.now())));
    return () => clearTimeout(timer);
  }, [drafts]);
  const [artifacts, renderArtifacts] = useState<Record<string, SkillArtifact>>({});
  // Stream closure can race the next React commit. Publish the cache synchronously.
  const loadedArtifacts = useRef(artifacts);
  function setArtifacts(update: (previous: typeof artifacts) => typeof artifacts) {
    loadedArtifacts.current = update(loadedArtifacts.current);
    renderArtifacts(loadedArtifacts.current);
  }
  const [readErrors, setReadErrors] = useState<Record<string, number>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [billingBlocked, setBillingBlocked] = useState<Record<string, boolean>>({});
  const [erased, setErased] = useState<SkillRunInvalidation["reason"] | null>(null);
  const [selection, select] = useState<Record<string, string>>({});
  const [chosen, choose] = useState<{ latest: string; id: string }>();
  const latest = runIds.at(-1) ?? "";
  const focused = feed?.focused && runIds.includes(feed.focused) ? feed.focused :
    chosen?.latest === latest && runIds.includes(chosen.id) ? chosen.id : latest;
  const liveFeed = useRef(feed); liveFeed.current = feed;
  const [reload, setReload] = useState(0);
  const charges = useRunCharges(api, runs[focused], reload);
  const focusedRun = useRef(focused); focusedRun.current = focused;
  const busy = useRef(new Set<string>()), currentRuns = useRef<Record<string, SkillRunView>>({});
  const artifactIndexes = useRef<Record<string, { runId: string; revision: number; state: "partial" | "ready" | "revoked" }>>({});
  const invalidatedCallback = useRef(onInvalidated);
  invalidatedCallback.current = onInvalidated;
  const idsKey = JSON.stringify([...new Set(runIds)].sort());
  const citationRun = focused ? runs[focused] : undefined;
  const draftCitationKey = citationRun && citationRun.state === "failed" && !citationRun.sourceRedacted
    ? citationRun.id + "/" + citationRun.revision : "";
  useEffect(() => {
    if (!draftCitationKey || !drafts[draftCitationKey] || !onCitationEvidenceNeeded || !citationRun) return;
    const ids = [...new Set(citationRun.receipts.map(receipt => receipt.evidenceId))];
    if (ids.length) onCitationEvidenceNeeded(ids);
  }, [draftCitationKey, !!drafts[draftCitationKey], onCitationEvidenceNeeded]);

  useLayoutEffect(() => () => { guard.advance(); currentRuns.current = {}; loadedArtifacts.current = {}; busy.current.clear(); }, [guard]);
  function erase(notice: SkillRunInvalidation) {
    guard.advance(); currentRuns.current = {}; loadedArtifacts.current = {}; artifactIndexes.current = {}; busy.current.clear();
    setReadErrors({}); setDrafts({}); setChecks({}); select({}); setRuns({}); setArtifacts(() => ({})); setErrors({}); setPending({}); setBillingBlocked({}); setErased(notice.reason);
    setArtifactChecks(() => ({}));
    invalidatedCallback.current?.(notice);
  }
  // A source can disappear between polls. Check the current index and
  // start the copy or download synchronously after the last scope check.
  async function authorizeTransfer(artifact: SkillArtifact, signal: AbortSignal, commit: (markdown?: string) => void) {
    const { runId, id } = artifact;
    const epoch = guard.capture();
    const initial = currentRuns.current[runId];
    if (!initial || initial.sourceRedacted || initial.projectId !== projectId || !["v1", "research-v2"].includes(initial.workflowVersion)) throw new Error("Run unavailable");
    const options = {
      projectId, epoch, signal, onInvalidated: (notice: SkillRunInvalidation) => {
        if (epoch.isCurrent() && !signal.aborted) erase(notice);
      },
    };
    const reading = initial.skillKey === "paper_reading";
    const method = initial.skillKey === "method_design";
    const problem = initial.skillKey === "problem_definition";
    const review = initial.skillKey === "review_diagnosis";
    if (review !== (artifact.kind === "review") || reading !== (artifact.kind === "reading_note" || artifact.kind === "ppt_outline")
      || method !== (artifact.kind === "experiment_plan") || problem !== (artifact.kind === "route_card"))
      throw new Error("Artifact kind changed");
    const authorized = initial.workflowVersion === "research-v2" && (reading || method || problem || review);
    const markdown = authorized ? await abortable(reading
      ? api.exportReadingMarkdown(runId, id, artifact.revision, options)
      : method ? api.getMethodMarkdown(artifact, options) : api.authorizedMarkdown(runId, id, artifact.revision, options, { requireLengthHeader: review }), signal) : undefined;
    if (!epoch.isCurrent() || signal.aborted) return;
    if (authorized && !markdown?.trim()) throw new Error("Missing Markdown");
    const snapshot = await abortable(api.getSkillRun(runId, options), signal);
    if (!epoch.isCurrent() || signal.aborted) return;
    const index = snapshot.artifacts.find(item => item.id === id);
    if (isRevoked(snapshot) || !index || artifactUnavailable(artifact)) {
      erase({ reason: "source_revoked", runId });
      return;
    }
    const current = currentRuns.current[runId], live = artifactIndexes.current[id];
    if (!current || snapshot.id !== runId || snapshot.projectId !== projectId || snapshot.sessionId !== current.sessionId
      || current.sourceRedacted || current.projectId !== projectId || snapshot.sourceRedacted || snapshot.skillKey !== initial.skillKey || current.skillKey !== initial.skillKey
      || snapshot.workflowVersion !== initial.workflowVersion || current.workflowVersion !== initial.workflowVersion
      || initial.sessionId !== current.sessionId || snapshot.manifestId !== initial.manifestId
      || current.manifestId !== initial.manifestId || snapshot.revision !== initial.revision
      || snapshot.judgmentsNeedReview !== initial.judgmentsNeedReview || current.judgmentsNeedReview !== initial.judgmentsNeedReview
      || !sameRefs(snapshot.judgmentRefs, initial.judgmentRefs) || !sameRefs(current.judgmentRefs, initial.judgmentRefs)
      || snapshot.revision !== current.revision || index.revision !== artifact.revision || index.kind !== artifact.kind
      || index.state !== artifact.state || live?.runId !== runId || live.revision !== artifact.revision
      || live.state !== artifact.state || loadedArtifacts.current[id] !== artifact) {
      throw new Error("Artifact version changed");
    }
    commit(markdown);
  }
  async function downloadDraft(run: SkillRunView, saved: SavedDraft, visible: string) {
    const epoch = guard.capture();
    const options = { projectId, epoch, signal: epoch.signal, onInvalidated: erase };
    const draft = await api.getStageContent(run.id, null, saved.check, options);
    const snapshot = await api.getSkillRun(run.id, options);
    if (!epoch.isCurrent() || focusedRun.current !== run.id || currentRuns.current[run.id] !== run
      || snapshot.id !== run.id || snapshot.projectId !== run.projectId || snapshot.state !== "failed"
      || snapshot.sourceRedacted || snapshot.sessionId !== run.sessionId || snapshot.revision !== run.revision
      || draft.markdown !== saved.markdown || Math.min(draft.readableUntil, saved.readableUntil) * 1000 <= Date.now())
      throw new Error("Draft unavailable");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([visible], { type: "text/markdown;charset=utf-8" }));
    link.download = run.skillKey + "-draft-" + saved.check.attempt + ".md";
    try { link.click(); } finally { URL.revokeObjectURL(link.href); }
  }
  function applySnapshot(view: SkillRunView, onlyChanges = false) {
    if (view.projectId !== projectId) return false;
    if (isRevoked(view)) {
      erase({ reason: "source_revoked", runId: view.id }); return false;
    }
    const previous = currentRuns.current[view.id];
    if (previous && !sameRefs(previous.judgmentRefs, view.judgmentRefs)) {
      erase({ reason: "source_revoked", runId: view.id }); return false;
    }
    if (onlyChanges && !!previous?.judgmentsNeedReview === !!view.judgmentsNeedReview && previous?.revision === view.revision && previous.state === view.state
      && JSON.stringify(previous.artifacts) === JSON.stringify(view.artifacts)) return false;
    if ((previous?.revision ?? 0) > view.revision) return false;
    // A delayed GET must not revive an execution whose terminal event arrived first.
    if (previous?.revision === view.revision && !["queued", "running"].includes(previous.state)
      && ["queued", "running"].includes(view.state)) return false;
    for (const [id, index] of Object.entries(artifactIndexes.current)) {
      if (index.runId === view.id && !view.artifacts.some(artifact => artifact.id === id)) artifactIndexes.current[id] = { ...index, state: "revoked" };
    }
    for (const index of view.artifacts) {
      if ((artifactIndexes.current[index.id]?.revision ?? 0) <= index.revision) artifactIndexes.current[index.id] = { ...index, runId: view.id };
    }
    currentRuns.current = { ...currentRuns.current, [view.id]: view };
    setArtifactChecks(old => Object.fromEntries(Object.entries(old).filter(([id, entry]) => entry.runId !== view.id
      || view.artifacts.some(index => index.id === id && verificationVersion(view, index) === entry.version))));
    setRuns(currentRuns.current);
    // Remove indexes that have been redacted or disappeared from the durable snapshot.
    setArtifacts(previous => Object.fromEntries(Object.entries(previous).filter(([, artifact]) => artifact.runId !== view.id
      || view.artifacts.some(index => index.id === artifact.id && index.state !== "revoked"))));
    return true;
  }

  useEffect(() => {
    if (erased) return;
    const ids = JSON.parse(idsKey) as string[], token = guard.capture(), controller = new AbortController();
    const options = { signal: controller.signal, epoch: token, projectId, onInvalidated: erase };
    const active = () => token.isCurrent() && !controller.signal.aborted;
    const check = () => { if (!active()) throw new DOMException("Aborted", "AbortError"); };
    // Removing a run from the host's list also removes its cached body.
    currentRuns.current = Object.fromEntries(Object.entries(currentRuns.current).filter(([id]) => ids.includes(id)));
    setRuns(currentRuns.current);
    setArtifacts(previous => Object.fromEntries(Object.entries(previous).filter(([, artifact]) => ids.includes(artifact.runId))));
    setArtifactChecks(old => Object.fromEntries(Object.entries(old).filter(([, entry]) => ids.includes(entry.runId))));
    setDrafts({});
    setChecks(previous => Object.fromEntries(Object.entries(previous).filter(([id]) =>
      ids.includes(artifactIndexes.current[id]?.runId))));
    async function loadFailure(view: SkillRunView) {
      const v = await api.getVerification(view.id, null, options); check();
      if (!v || currentRuns.current[view.id]?.revision !== view.revision) return;
      const key = view.id + "/" + view.revision;
      setChecks(old => ({ ...old, [key]: v }));
      if (v.charsStored) {
        const draft = await api.getStageContent(view.id, null, v, options); check();
        if (currentRuns.current[view.id]?.revision === view.revision && draft.readableUntil * 1000 > Date.now()
          && (view.workflowVersion !== "research-v2" || Array.from(draft.markdown).length === v.charsStored))
          setDrafts(old => ({ ...old, [key]: { ...draft, check: v } }));
      }
    }
    const reading = new Set<string>();
    async function loadArtifact(runId: string, id: string) {
      const requested = artifactIndexes.current[id], run = currentRuns.current[runId];
      if (!requested || !run) return;
      const { revision, state } = requested;
      const key = verificationVersion(run, { ...requested, id });
      if (reading.has(key)) return;
      reading.add(key);
      const sequence = readSequences.current[id] = (readSequences.current[id] ?? 0) + 1;
      const current = () => {
        const latest = currentRuns.current[runId], index = artifactIndexes.current[id];
        return active() && readSequences.current[id] === sequence && !!latest && !!index
          && index.runId === runId && verificationVersion(latest, { ...index, id }) === key;
      };
      try {
        let artifact = await api.getSkillArtifact(runId, id, options); check();
        if (!current()) return;
        if (!sameRefs(run.judgmentRefs, artifact.judgmentRefs)
          || (artifact.judgmentRefs?.length && (artifact.judgmentIds.length !== artifact.judgmentRefs.length
            || artifact.judgmentRefs.some((ref, index) => ref.judgmentId !== artifact.judgmentIds[index])))) {
          erase({ reason: "source_revoked", runId }); return;
        }
        if (artifactUnavailable(artifact)) { erase({ reason: "source_revoked", runId }); return; }
        if (artifact.runId !== runId || artifact.id !== id || artifact.revision !== revision || artifact.state !== state) throw new Error("Artifact version mismatch");
        const raw = await api.getVerification(runId, id, options); check();
        if (!current()) return;
        const v = raw === null ? null : normalizeVerification(raw);
        const firstLength = Array.from(artifact.markdown).length;
        // Legacy Nature reports were capped at 20k. A full page needs proof
        // even if both the length header and the verification rows disappeared.
        if (!v && firstLength >= 200_000) throw new Error("Missing artifact verification");
        const expected = artifact.contentLength ?? v?.charsStored ?? firstLength;
        if (v && (v.finish !== "stop" || v.charsStored !== expected)) throw new Error("Artifact size mismatch");
        if (expected > 200_000) {
          if (!v || firstLength !== 200_000) throw new Error("Missing artifact metadata");
          const tail = await api.getStageContent(runId, id, v, options); check();
          if (!current()) return;
          if (tail.readableUntil * 1000 <= Date.now()) { erase({ reason: "source_revoked", runId }); return; }
          artifact = { ...artifact, markdown: artifact.markdown + tail.markdown };
        }
        if (Array.from(artifact.markdown).length !== expected) throw new Error("Incomplete artifact");
        if (!current()) return;
        setArtifactChecks(old => ({ ...old, [id]: { runId, version: key, value: v } }));
        setReadErrors(old => ({ ...old, [id]: 0 }));
        setArtifacts(previous => {
          if ((previous[id]?.revision ?? 0) > artifact.revision) return previous;
          return { ...previous, [id]: artifact };
        });
      } catch (error) {
        if (current() && !isAgentAbortError(error)) {
          // Wait for an explicit read retry or a new snapshot before trying again.
          setArtifacts(old => {
            const remaining = { ...old };
            delete remaining[id];
            return remaining;
          });
          setReadErrors(old => ({ ...old, [id]: revision }));
          setArtifactChecks(old => { const next = { ...old }; delete next[id]; return next; });
        }
      } finally {
        reading.delete(key);
      }
    }
    // Terminal streams can close before another tab deletes a source.
    const monitored = new Set<string>();
    function monitor(view: SkillRunView) {
      const { id } = view;
      if (monitored.has(id) || !needsMonitoring(view)) return;
      monitored.add(id);
      // Each controller identifies one generation, including across hide/show cycles.
      let attempt: { controller: AbortController; deadline: ReturnType<typeof setTimeout> } | undefined;
      function cancelAttempt() {
        if (!attempt) return;
        const { controller, deadline } = attempt;
        attempt = undefined;
        clearTimeout(deadline);
        controller.abort();
      }
      async function recheck() {
        if (!active() || attempt || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
        if (!needsMonitoring(currentRuns.current[id])) return;
        const request = new AbortController();
        const deadline = setTimeout(cancelAttempt, RECHECK_TIMEOUT_MS);
        attempt = { controller: request, deadline };
        try {
          const snapshot = await api.getSkillRun(id, { ...options, signal: request.signal });
          if (active() && attempt?.controller === request) receive(snapshot, true);
        } catch {
          // Authorization loss goes through onInvalidated. Retry transient failures next tick.
        } finally {
          clearTimeout(deadline);
          if (attempt?.controller === request) attempt = undefined;
        }
      }
      function visibilityChanged() {
        cancelAttempt();
        void recheck();
      }
      const timer = setInterval(recheck, 3_000);
      const stop = () => {
        clearInterval(timer);
        cancelAttempt();
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visibilityChanged);
        controller.signal.removeEventListener("abort", stop);
        token.signal.removeEventListener("abort", stop);
      };
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", visibilityChanged);
      controller.signal.addEventListener("abort", stop, { once: true });
      token.signal.addEventListener("abort", stop, { once: true });
    }
    function receive(view: SkillRunView, onlyChanges = false) {
      check(); const accepted = applySnapshot(view, onlyChanges); check();
      if (!accepted) return;
      const prior = liveFeed.current?.items.find(i => i.runId === view.id);
      if (onlyChanges && prior && prior.revision < view.revision) void liveFeed.current?.reload();
      liveFeed.current?.record(view);
      monitor(view);
      if (view.state === "failed") void loadFailure(view).catch(() => undefined);
      // Reads run alongside the stream, so a slow body cannot delay privacy receipts.
      const missing = view.artifacts.filter(index => {
        const loaded = loadedArtifacts.current[index.id];
        return index.state !== "revoked" && (!loaded || loaded.runId !== view.id
          || loaded.revision !== index.revision || loaded.state !== index.state || artifactUnavailable(loaded)
          || loadedChecks.current[index.id]?.version !== verificationVersion(view, index));
      });
      for (const index of missing) void loadArtifact(view.id, index.id);
    }
    async function refresh(id: string) { const view = await api.getSkillRun(id, options); await receive(view); return view; }
    const appliedSeq = new Map<string, number>();
    function event(frame: SkillSseEnvelope) {
      check();
      const previous = currentRuns.current[frame.runId];
      if (!previous) return;
      if ((frame.type === "artifact.updated" || frame.type === "run.terminal") && frame.data.state === "revoked") {
        erase({ reason: "source_revoked", runId: frame.runId }); return;
      }
      if (frame.seq <= (appliedSeq.get(frame.runId) ?? 0)) return;
      appliedSeq.set(frame.runId, frame.seq);
      if (frame.revision < previous.revision) return;
      if (frame.type === "run.phase" || frame.type === "run.heartbeat") {
        if (frame.revision === previous.revision && !["queued", "running"].includes(previous.state)) return;
        const next = { ...previous, revision: frame.revision,
          ...(frame.type === "run.phase" ? { phase: frame.data.phase, state: "running" as const } : { heartbeatAt: frame.data.heartbeatAt }) };
        receive(next);
      } else if (frame.type === "artifact.updated") {
        if ((artifactIndexes.current[frame.data.artifactId]?.revision ?? 0) > frame.data.artifactRevision) return;
        receive({ ...previous, revision: frame.revision, artifacts: previous.artifacts.map(index => index.id === frame.data.artifactId
          ? { ...index, revision: frame.data.artifactRevision, state: frame.data.state } : index) });
      } else if (frame.type === "run.terminal") {
        // Terminal state is already durable. Show it even if the follow-up GET fails.
        const next = { ...previous, ...frame.data, revision: frame.revision };
        receive(next);
        void refresh(frame.runId).catch(report);
      }
      function report(error: unknown) {
        if (active() && !isAgentAbortError(error)) setErrors(previous => ({ ...previous, [frame.runId]: skillRunErrorMessage(error) }));
      }
    }
    async function watch(id: string) {
      try {
        const initial = await refresh(id); check();
        if (initial.workflowVersion === "research-v2" && !["running","queued"].includes(initial.state)) {
          const previous = liveFeed.current?.items.find(i => i.runId === id);
          if (previous?.revision !== initial.revision || previous.summary === "科研分析") void liveFeed.current?.reload();
          return;
        }
        let lastEventId: string | null = null;
        while (active()) {
          let result;
          try {
            result = await api.streamSkillRunEvents(id, { ...options, lastEventId, onEvent: frame => {
              lastEventId = String(frame.seq); event(frame);
            }, onSnapshot: receive });
          } catch (e) {
            if (!active() || initial.workflowVersion !== "research-v2" || !(e instanceof AgentApiError) || e.status !== 0) throw e;
            await waitForSkillRunReconnect(controller.signal, token.signal);
            continue;
          }
          check();
          lastEventId = result.lastEventId;
          if (result.reason === "source_revoked") return;
          const view = await refresh(id); check();
          if (view.state !== "queued" && view.state !== "running") {
            if (view.workflowVersion === "research-v2")
              void liveFeed.current?.reload();
            return;
          }
          // Reconnect reads only; an interrupted stream never resubmits paid work.
          await waitForSkillRunReconnect(controller.signal, token.signal); check();
        }
      } catch (error) {
        if (!active() || isAgentAbortError(error)) return;
        const message = error instanceof AgentApiError && error.status === 403 && !error.authLost
          && ["forbidden", "csrf_failed", "origin_rejected"].includes(error.code)
          ? "实时进度订阅失败。请点击刷新查看原运行的最新状态，无需重新提交。"
          : skillRunErrorMessage(error);
        setErrors(previous => ({ ...previous, [id]: message }));
      }
    }
    for (const view of Object.values(currentRuns.current)) monitor(view);
    for (const id of ids) void watch(id);
    return () => { controller.abort(); };
    // The serialized IDs intentionally avoid restarting streams on array identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, projectId, idsKey, guard, reload, erased, feed?.epoch]);

  useLayoutEffect(() => {
    const values = Object.values(artifacts), unavailable = values.find(artifactUnavailable);
    if (unavailable) { erase({ reason: "source_revoked", runId: unavailable.runId }); return; }
    const deadlines = values.filter(artifact => artifact.readableUntil !== null)
      .map(artifact => Date.parse(artifact.readableUntil!)).filter(Number.isFinite);
    if (!deadlines.length) return;
    const token = guard.capture();
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => { clearTimeout(timer); token.signal.removeEventListener("abort", cleanup); };
    const expire = () => {
      if (!token.isCurrent()) return;
      const expired = values.find(artifactUnavailable);
      if (expired) { erase({ reason: "source_revoked", runId: expired.runId }); return; }
      timer = setTimeout(expire, Math.min(2_147_483_647, Math.max(0, Math.min(...deadlines) - Date.now())));
    };
    token.signal.addEventListener("abort", cleanup, { once: true });
    expire();
    return cleanup;
  }, [artifacts, guard]);

  function billingPending(run: SkillRunView) {
    const item = liveFeed.current?.items.find(item => item.runId === run.id && item.projectId === run.projectId
      && item.sessionId === run.sessionId && item.revision === run.revision);
    return billingBlocked[run.id] || isSkillRunBillingPending(run.errorCode)
      || ["sent_unknown", "pending", "cost_unknown"].includes(run.errorCode ?? "")
      || checks[run.id + "/" + run.revision]?.nextAction === "reconcile"
      || item?.verification?.nextAction === "reconcile";
  }
  async function act(run: SkillRunView, action: "resume" | "cancel") {
    if (!canWrite || busy.current.has(run.id) || (action === "resume" && (billingPending(run) || run.judgmentsNeedReview))) return;
    const token = guard.capture();
    busy.current.add(run.id); setPending(previous => ({ ...previous, [run.id]: true }));
    setErrors(previous => ({ ...previous, [run.id]: "" }));
    try {
      const options = { epoch: token, projectId, onInvalidated: erase };
      const view = action === "resume"
        ? await api.resumeSkillRun(run.id, { expectedRevision: run.revision, requestKey: `resume-${crypto.randomUUID()}` }, options)
        : await api.cancelSkillRun(run.id, { expectedRevision: run.revision }, options);
      if (!token.isCurrent()) return;
      applySnapshot(view);
      // A new explicit action starts a fresh read/watch cycle, with no stage retry loop.
      setReload(value => value + 1);
    } catch (error) {
      if (token.isCurrent() && !isAgentAbortError(error)) {
        setErrors(previous => ({ ...previous, [run.id]: skillRunErrorMessage(error) }));
        if (error instanceof AgentApiError && isSkillRunBillingPending(error.code)) setBillingBlocked(previous => ({ ...previous, [run.id]: true }));
      }
    } finally {
      busy.current.delete(run.id);
      if (token.isCurrent()) setPending(previous => ({ ...previous, [run.id]: false }));
    }
  }
  function openDetail(runId: string, drawerId: string, section: "charges" | "verification") {
    // Reuse the main toggle so that an open citation menu closes as well.
    if (!detailsOpen[runId]) document.getElementById(drawerId + "-toggle")?.click();
    detailFocus.current = drawerId + "-" + section;
    setDetailsOpen(previous => ({ ...previous, [runId]: true }));
  }
  function questionFor(run: SkillRunView) {
    if (run.sourceRedacted || !feed || feed.options.signal.aborted) return "";
    const question = feed.items.find(item => item.runId === run.id && item.projectId === projectId &&
      item.sessionId === run.sessionId && item.state !== "revoked")?.summary;
    return summarizeResearchQuestion(question).preview;
  }
  const refreshButton = <button className="wb-refresh" aria-label="重新读取运行状态" type="button"
    onClick={() => { setErrors({}); setReload(value => value + 1); }}>刷新</button>;
  const runPicker = runIds.length > 1 && <span className="wb-run-switch" title="切换成果">
    <History size={16} aria-hidden="true" /><span aria-hidden="true">切换</span>
    <select aria-label="切换成果" value={focused} onChange={event => { feed?.focus(event.target.value); choose({ latest, id: event.target.value }); }}>
    {runIds.map((id, index) => {
      const run = runs[id], theme = run && questionFor(run);
      return <option key={id} value={id}>{run ? `${index + 1} · ${getResearchSkillDisplay(run.skillKey).label}${theme ? " · " + theme : ""}` : "成果 " + (index + 1)}</option>;
    })}
  </select></span>;
  return <section ref={panel} className="wb-skill-runs" aria-label="科研 Skill 运行控制台">

    {erased ? <p role="status">{erased === "authorization_expired" ? "登录授权已过期，已清除本地内容。" : erased === "not_found"
      ? "运行不存在或已无权访问，已清除本地内容。" : "已撤销：原始来源已过期或删除，已清除产物正文与预览。"}</p> : <>
      {!runIds.length && <p>暂无运行记录。四大科研 Skill 的运行与深度研究记录将在这里显示。</p>}

      {!runs[focused] && (headingTarget ? createPortal(runPicker, headingTarget) : runPicker)}
      {focused && !runs[focused] && <>
        {!errors[focused] && <LoadingSkeleton layout="inline" label="读取运行状态" />}
        {refreshButton}
      </>}
      {Object.entries(errors).filter(([id]) => !runs[id]).map(([id, message]) => <p key={id} role="alert">{message}</p>)}
      {Object.values(runs).map(run => {
        const receipts = run.state === "queued" && !run.completedStages.length
          ? run.receipts.filter(receipt => receipt.status === "not_sent") : run.receipts;
        const failedKey = run.id + "/" + run.revision;
        const blocked = billingPending(run);
        const draft = focused === run.id && run.state === "failed" && !run.sourceRedacted ? drafts[failedKey] : undefined;
        const draftIds = [...new Set(receipts.map(receipt => receipt.evidenceId))];
        const draftNames = draft ? materialNames(projectId, draftIds, evidence) : undefined;
        const draftText = draft && run.workflowVersion === "research-v2" && readerMarkdown(draft.markdown, draftNames!);
        const receipt = run.id === focused ? charges : undefined;
        const sourceTitle = !run.sourceRedacted && receipts.length > 0 && evidence.find(source =>
          source.id === receipts[0].evidenceId && source.projectId === run.projectId)?.displayName;
        const item = feed?.items.find(i => i.runId === run.id);
        const authorized = !run.sourceRedacted && !feed?.options.signal.aborted && item?.projectId === projectId
          && item.sessionId === run.sessionId && item.state !== "revoked";
        const draftCitations = draft && draftNames ? buildCitationContext(
          { id: "", markdown: draft.markdown, evidenceIds: draftIds }, draftNames, projectId, evidence, undefined, authorized) : undefined;
        const draftDisplay = draft && draftNames && draftCitations
          ? readerMarkdown(draft.markdown, draftNames, citationMarkers(draft.markdown, draftCitations.materials)) : "";
        const v2 = run.workflowVersion === "research-v2";
        const retry = v2 ? item?.nextAction !== "continue" : run.state === "failed" || !run.completedStages.length;
        const stale = !!(run.judgmentsNeedReview || item?.judgmentsNeedReview || run.errorCode === "judgment_changed");
        const resumable = !stale && ["partial", "failed"].includes(run.state) && run.skillKey !== "deep_research" && run.errorCode !== "store_failed"
          && (!v2 || (item?.revision === run.revision && ["retry","confirm_cost","continue"].includes(item.nextAction ?? "")));
        const outputs = run.artifacts.filter(index => artifacts[index.id]?.revision === index.revision
          && artifacts[index.id].runId === run.id && artifacts[index.id].state === index.state
          && !readErrors[index.id]).map(index => artifacts[index.id]);
        const { primary, main, history } = groupSkillOutputs({ ...run, artifacts: run.artifacts.map(index => {
          const loaded = artifacts[index.id];
          return loaded && loaded.revision > index.revision ? loaded : index;
        }) });
        const selectedId = run.artifacts.find(item => item.id === selection[run.id])?.id ?? item?.accepted ?? primary?.id ?? main[0]?.id;
        const selectedReady = outputs.some(item => item.id === selectedId);
        const selectedArtifact = outputs.find(item => item.id === selectedId);
        const selectedRecord = selectedArtifact && artifactChecks[selectedArtifact.id];
        const selectedCheck = selectedArtifact && !artifactUnavailable(selectedArtifact) && !isRevoked(run)
          && !feed?.options.signal.aborted && item?.state !== "revoked" && selectedRecord?.version === verificationVersion(run, selectedArtifact)
          ? selectedRecord.value : undefined;
        // A draft promoted in place may be read until its final copy arrives. Never
        // transfer the old bytes or reuse a body across identities, revisions or revocation.
        const prior = selectedId && !selectedReady && !readErrors[selectedId] && !run.sourceRedacted
          && artifacts[selectedId];
        const transitioning = prior && prior.runId === run.id && prior.state === "partial"
          && !artifactUnavailable(prior) && run.artifacts.some(a => a.id === prior.id
            && a.revision === prior.revision && a.kind === prior.kind && a.state === "ready") ? prior : undefined;
        const transitioningNames = transitioning ? materialNames(projectId, transitioning.evidenceIds, evidence) : undefined;
        const transitioningCitations = transitioning && transitioningNames ? buildCitationContext(transitioning,
          transitioningNames, projectId, evidence, item?.anchors?.[transitioning.id], authorized) : undefined;
        const transitioningDisplay = transitioning && transitioningNames && transitioningCitations
          ? readerMarkdown(transitioning.markdown, transitioningNames, citationMarkers(transitioning.markdown, transitioningCitations.materials)) : "";
        const transferable = selectedArtifact && !artifactUnavailable(selectedArtifact) && !run.sourceRedacted ? selectedArtifact : undefined;
        const slides = !!transferable && run.state === "completed" && transferable.state === "ready"
          && (!item?.intent || item.accepted === transferable.id)
          && (transferable.kind !== "experiment_plan" || (!run.judgmentsNeedReview && methodReady(transferable, selectedCheck)));
        const limits = selectedArtifact?.readLimitations ?? [];
        const longScope = v2 && (run.skillKey === "paper_reading" || run.skillKey === "review_diagnosis") && limits.slice(1).join("").length > 320;
        const reviewScope = v2 && run.skillKey === "review_diagnosis" && selectedArtifact
          && !run.sourceRedacted && !artifactUnavailable(selectedArtifact)
          ? limits[0] ?? "审稿意见待复核" : undefined;
        const checkNotice = selectedCheck && verificationNotice(selectedCheck);
        const notice = reviewScope ? { tone: checkNotice?.tone ?? "review", label: reviewScope } : checkNotice;
        const runStages: readonly string[] = workflows[run.skillKey];
        const drawerId = detailsId + "-" + run.id;
        const expanded = detailsOpen[run.id] ?? false;
        const readFailed = run.state === "completed" && selectedId && readErrors[selectedId];
        const preparing = v2 && !selectedId && (run.state === "running" || run.state === "queued");
        const cost = blocked ? undefined : chargeTotal(receipt);
        const question = preparing && questionFor(run);
        const cancel = <button type="button" disabled={!canWrite || pending[run.id]} onClick={() => void act(run, "cancel")}>取消运行</button>;
        const heading = <div className="wb-run-heading">
          {runPicker}
          <button type="button" className="wb-details-toggle" id={drawerId + "-toggle"} aria-label="溯源与详情" aria-describedby={drawerId + "-status"} title={sourceTitle ? "溯源与详情 · " + sourceTitle : "溯源与详情"} aria-expanded={expanded} aria-controls={drawerId}
            onClick={() => setDetailsOpen(previous => ({ ...previous, [run.id]: !expanded }))}>
            {readFailed || blocked || run.state === "failed" ? <CircleAlert size={15} aria-hidden="true" />
              : run.state === "completed" && primary?.state === "ready" ? <Check size={15} aria-hidden="true" />
              : run.state === "running" ? <LoaderCircle className="wb-spin" size={15} aria-hidden="true" />
              : <Clock3 size={15} aria-hidden="true" />}
            <strong id={drawerId + "-status"} className="wb-state" role="status" data-state={readFailed || blocked ? "failed" : run.state}>
            {readFailed ? "读取失败" : run.state === "completed" && primary?.state === "ready" ? primary.kind === "experiment_plan" ? "方法设计" : "完整成稿"
              : run.state === "partial" || (run.state === "completed" && primary?.state === "partial") ? "阶段草稿" : stateLabels[run.state]}
            </strong>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        </div>;
        function switchButton(item: SkillArtifactIndex, historical = false) {
          const finishedNote = item.kind === "reading_note" && run.state === "completed" && item.state === "ready";
          const label = !outputs.some(output => output.id === item.id) ? "正文待读取" : historical ? artifactLabels[item.kind] + (item.state === "partial" ? " · 阶段草稿" : " · 历史版")
            : item.kind === "ppt_outline" ? artifactLabels[item.kind]
            : item.kind === "experiment_plan" ? item.state === "ready" ? "方法设计" : "方法草稿"
            : item.state === "partial" && (run.state === "running" || (v2 && run.state === "failed")) ? "阶段记录"
            : finishedNote ? "精读最终报告" : item.state === "ready" ? "最终报告" : "阶段草稿";
          return <button type="button" key={item.id} aria-label={label + " v" + item.revision} aria-pressed={item.id === selectedId}
            onClick={() => select(previous => ({ ...previous, [run.id]: item.id }))}>{historical ? label + " v" + item.revision
              : item.kind === "ppt_outline" ? "组会大纲" : finishedNote ? "精读报告" : label}</button>;
        }
        const outputSwitch = <div className="wb-output-switch" role="group" aria-label="研究产物">{main.map(item => switchButton(item))}</div>;
        return <article hidden={focused !== run.id} key={run.id} className="wb-skill-run" aria-label={skillLabels[run.skillKey]}>
          {headingTarget ? focused === run.id && createPortal(heading, headingTarget) : <header className="wb-artifacts-header" data-header-row="primary">{heading}</header>}
          {preparing && !expanded && <div className="wb-workflow">
            <div className="wb-workflow-title">
              <FileText size={19} aria-hidden="true" />
              <strong>{sourceTitle || getResearchSkillDisplay(run.skillKey).label}{sourceTitle && receipts.length > 1 && " 等 " + receipts.length + " 份"}</strong>
              {cancel}
            </div>
            {question && <p>{question}</p>}
            <Progress run={run} />
          </div>}
          <div className="wb-run-toolbar" data-state={run.state}>
          {run.state === "running" && (!preparing || expanded) && <span className="wb-stage-name" role="status">
            {stages.get(run.phase ?? "") ?? (run.phase?.includes("_read_") ? "正在补读材料" : "正在准备")}
            {runStages.includes(run.phase ?? "") && <small>第 {runStages.indexOf(run.phase!) + 1} / {runStages.length} 步</small>}
          </span>}
          {run.state === "failed" && <div className="wb-run-interruption">
            <CircleAlert size={17} aria-hidden="true" />
            <strong>{stages.get(run.phase ?? "") ?? "本阶段"}中断</strong>
            <p role="alert" className="wb-stage-failure">
              {stageFailureMessage(run.errorCode, checks[failedKey])}
              {draftText && <span> · 已保存 {Array.from(draftText).length.toLocaleString("zh-CN")} 字</span>}
            </p>
          </div>}
          {run.state !== "failed" && run.errorCode && !blocked && <p role="alert" className="wb-stage-failure">{verificationMessages.get(run.errorCode) ?? "本阶段未完成"}</p>}
          <div className="wb-research-actions">
            {resumable && (v2 ? <ResumeAction key={failedKey} retry={retry} receipt={receipt}
              stage={stages.get(run.nextStage ?? run.phase ?? "")}
              disabled={!canWrite || pending[run.id] || blocked || !!receipt?.attempts.some(a => a.status === "pending")}
              onResume={() => void act(run, "resume")} />
              : <button type="button" disabled={!canWrite || pending[run.id] || blocked} onClick={() => void act(run, "resume")}>
                {retry ? "重试本阶段" : "继续下一阶段"}</button>)}
            {(!preparing || expanded) && (v2 ? ["running", "queued"].includes(run.state) : !["completed", "revoked", "cancelled"].includes(run.state)) && cancel}
          </div>
          </div>
          {focused === run.id && !!run.judgmentRefs?.length && <SkillJudgmentHistory key={run.id + String(stale)}
            api={api} project={projectId} refs={run.judgmentRefs} stale={stale}
            onDenied={() => erase({ reason: "source_revoked", runId: run.id })} />}
          {errors[run.id] && <p role="alert">{errors[run.id]}</p>}
          {blocked && <p role="alert" className="wb-stage-failure" title="系统不会自动重发。"><span>费用待核销，已禁止自动重跑</span> · 实际费用暂未知</p>}
          {!!item?.recheck?.length && <strong className="wb-stage-failure">全稿数字、引文和幻灯片待重检</strong>}
          {!expanded && v2 && run.skillKey === "paper_reading" && selectedArtifact
            && !run.sourceRedacted && !artifactUnavailable(selectedArtifact) && selectedArtifact.readLimitations.length > 1
            && <small className="wb-draft-boundary">{limits[0]}</small>}
          {notice && (reviewScope || (!blocked && !errors[run.id])) && <button type="button" className="wb-verification-notice" data-tone={notice.tone}
            aria-label={notice.label + " · 查看核验提醒"} aria-controls={drawerId + "-verification"} onClick={() => openDetail(run.id, drawerId, "verification")}><span>{notice.label}</span><span>查看核验 ›</span></button>}
          <section className="wb-run-details" id={drawerId} hidden={!expanded} aria-label="溯源与详情">
            <section aria-label="来源与阅读范围"><h4>来源与阅读范围</h4>
              {longScope ? <details key={selectedId}><summary>{limits[0]} · 查看阅读明细</summary>
                <ul className="wb-research-warning" aria-label="阅读局限">{limits.slice(1).map((text, i) => <li key={i}>{text}</li>)}</ul>
              </details> : !!selectedArtifact?.readLimitations.length && <><h5>阅读局限</h5><ul className="wb-research-warning" aria-label="阅读局限">{selectedArtifact.readLimitations.map((text, i) => <li key={i}>{text}</li>)}</ul></>}
              <div className="wb-receipt-materials">{receipts.map((receipt, i) => {
                const source = evidence.find(source => source.id === receipt.evidenceId);
                return <span className="wb-chip" key={receipt.evidenceId} title={source?.displayName || source?.paperIdentity.prKey || (source?.kind === "local_file" ? undefined : source?.sourceKey)}>{source
                  ? <ResearchSource source={source.sourceKey} item={source} number={i + 1} /> : `材料 ${i + 1}`}
                  {receipt.status !== "consumed" && receiptLabel(receipt)}</span>;
              })}</div>
              {!run.sourceRedacted && receipts.map((receipt, i) => receipt.reason?.startsWith("程序扫描") && <p key={receipt.evidenceId}>材料 {i + 1} · {receiptCoverage(receipt.reason, evidence.find(source => source.id === receipt.evidenceId))}</p>)}
            </section>
            <section aria-label="过程与费用"><h4>过程与费用</h4>
              <div className="wb-details-progress"><span>{run.completedStages.filter(step => runStages.includes(step)).length}/{runStages.length} 阶段</span>{refreshButton}</div>
              {expanded && <Progress run={run} />}
              <dl className="wb-skill-status">
                <div><dt>当前阶段</dt><dd>{run.phase ? stages.get(run.phase) ?? run.phase : "尚未开始"}</dd></div>
                <div><dt>最近更新</dt><dd>{run.heartbeatAt ?? "暂无"}</dd></div>
                <div><dt>已完成阶段</dt><dd>{run.completedStages.map(stage => stages.get(stage) ?? stage).join("、") || "暂无"}</dd></div>
                <div><dt>下一阶段</dt><dd>{run.nextStage ? stages.get(run.nextStage) ?? run.nextStage : "无"}</dd></div>
                <div><dt>流程版本</dt><dd>{run.workflowVersion} · 修订 {run.revision}</dd></div>
                {run.errorCode && <div><dt>异常标识</dt><dd>{verificationMessages.get(run.errorCode) ?? "本阶段未完成"}</dd></div>}
              </dl>
              {v2 && <div className="wb-run-charges" id={drawerId + "-charges"} tabIndex={-1}>
                <h5>模型预算</h5><AttemptCharges receipt={receipt} stages={stages} />
              </div>}
              {v2 && !run.sourceRedacted && !["completed", "cancelled", "failed"].includes(run.state) && <p>{historyReuseNotice}</p>}
              <h5>材料使用情况</h5><ul>{receipts.map((receipt, index) => <li key={receipt.evidenceId}>
                <strong>{evidence.find(source => source.id === receipt.evidenceId)?.displayName || "材料 " + (index + 1)}</strong> · {receipt.status === "consumed" ? "已使用" : receiptLabel(receipt)}
                {receipt.reason && !receipt.reason.startsWith("程序扫描") && !["legacy_receipt_unverified","delivery_unconfirmed"].includes(receipt.reason)
                  && <p>{receipt.reason === "engine_materials_unsupported" ? "私有 PDF 未发送到远端，未传输、未消费。" : receiptCoverage(receipt.reason, evidence.find(source => source.id === receipt.evidenceId))}</p>}
                {receipt.consumerStage && <p>使用阶段 · {stages.get(receipt.consumerStage) ?? "补读材料"}</p>}
              </li>)}</ul>{!receipts.length && <p>暂无消费回执；选中材料不表示已读。</p>}
            </section>
            <section aria-label="核验与历史版本" id={drawerId + "-verification"} tabIndex={-1}><h4>核验与历史版本</h4>
              {selectedCheck && <WorkbenchVerificationPanel check={selectedCheck}/>}
              {!!history.length && <div className="wb-output-history" role="group" aria-label="阶段与历史版本">{history.map(item => switchButton(item, true))}</div>}
              {!history.length && !selectedCheck && <p>暂无其他版本或核验记录。</p>}
            </section>
          </section>
          {!v2 && draft && <details>
            <summary className="wb-stage-failure">残稿 · 截至第 {draft.check.charsStored} 字 · 重试可能再次计费</summary>
            <pre>{draft.markdown}</pre>
          </details>}
          {draftText && <details className="wb-saved-draft" open>
            <summary><ChevronDown size={15} aria-hidden="true" />本次草稿</summary>
            <div className="wb-research-markdown">{renderSafeSkillMarkdown(draftDisplay, { ...draftCitations, onOriginal })}</div>
          </details>}
          {!selectedReady && main.length > 0 && <div className="wb-artifact-toolbar" data-header-row="reading">{outputSwitch}</div>}
          {selectedId && !selectedReady && (readErrors[selectedId]
            ? <div role="alert" className="wb-stage-failure">正文或核验信息读取失败，可能缺少分片或核验信息，暂不能复制或导出。
              <button type="button" onClick={() => {
                setReadErrors(old => ({ ...old, [selectedId]: 0 }));
                setReload(value => value + 1);
              }}>仅重试读取正文</button></div>
            : transitioning ? <div aria-busy="true"><p role="status">正在载入定稿，当前显示上次保存的版本。</p>
              <div className="wb-research-markdown">{renderSafeSkillMarkdown(transitioningDisplay, { ...transitioningCitations, onOriginal })}</div></div>
            : !errors[run.id] && <LoadingSkeleton layout="inline" label="正在读取正文…" />)}
          {run.state === "completed" && !selectedId && !run.sourceRedacted && !errors[run.id] &&
            <p role="status">正在同步成果，暂未收到可读正文。{refreshButton}</p>}
          {outputs.map(artifact => {
            const unavailable = artifactUnavailable(artifact);
            const names = materialNames(projectId, artifact.evidenceIds, evidence);
            const text = readerMarkdown(artifact.markdown, names);
            const { anchors, materials } = buildCitationContext(artifact, names, projectId, evidence,
              item?.anchors?.[artifact.id], authorized);
            // Preserve the original marker as the authorization key, including page-less sources.
            // Clipboard/download keep the shared, readable-name projection in `text`.
            const markers = citationMarkers(artifact.markdown, materials);
            const display = readerMarkdown(artifact.markdown, names, markers);
            return <section hidden={artifact.id !== selectedId} key={artifact.id} className="wb-skill-artifact" aria-label={artifactLabels[artifact.kind]}>
              {!unavailable && artifact.kind === "experiment_plan" && artifact.id === selectedId &&
                <p className="wb-draft-boundary" role="status" data-state={artifact.state}>{methodNotice(artifact, run.judgmentsNeedReview ? null : selectedCheck)}</p>}
              {!unavailable && !["queued", "running", "failed"].includes(run.state) && artifact.kind !== "experiment_plan" && artifact.state === "partial" && <p className="wb-draft-boundary" role="status" data-state={artifact.state}>{routeDraftNotice(artifact) || "阶段草稿 · 部分产出，尚非完整成稿"}
                {v2 && artifact.kind === "route_card" && " 问题卡通过核验后可转为深研草稿。"}</p>}
              {unavailable ? <p>正文已撤销或超过保留期，当前无法读取。</p> :
                <ArtifactReader text={text} display={display} navigation={outputSwitch} tools={v2 ? focused === run.id && artifact.id === selectedId && <ResearchTools onDeepResearchDraft={onDeepResearchDraft ? parent => authorizeTransfer(artifact, guard.capture().signal, () => { void onDeepResearchDraft(parent); }) : undefined} check={selectedCheck} text={text} artifact={artifact} run={run} feed={feed} onQuote={onQuote} onOriginal={onOriginal} canWrite={canWrite && !stale}/> : undefined} key={artifact.revision} artifact={artifact} renderMarkdown={renderMarkdown}
                  citations={{ anchors, materials, onOriginal }}
                  onCitationEvidenceNeeded={authorized && (!!item.anchors?.[artifact.id]?.length || /local_file:|\[材料[:：]/.test(artifact.markdown)) ? onCitationEvidenceNeeded : undefined}
                  selected={focused === run.id && artifact.id === selectedId} authorize={authorizeTransfer} />}
            </section>;
          })}
          <Difference diff={item?.diff}/>
          {v2 && focused === run.id && !run.sourceRedacted && <ResultActions key={failedKey} run={run} slides={slides}
            cost={cost} onCosts={() => openDetail(run.id, drawerId, "charges")}
            artifact={transferable} draft={draftText ? draft : undefined} draftExpected={!!checks[failedKey]?.charsStored} waiting={["queued","running","failed","partial"].includes(run.state) || !!transitioning}
            downloadDraft={async () => { if (draft && draftText) await downloadDraft(run, draft, draftText); }} />}
        </article>;
      })}
    </>}
  </section>;
}
