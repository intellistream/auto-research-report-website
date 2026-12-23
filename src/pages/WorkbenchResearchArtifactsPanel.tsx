import { Files } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import WorkbenchProjectEvidencePanel, { type ProjectEvidencePanelProps } from "./WorkbenchProjectEvidencePanel";
import { WorkbenchMechanismMatrix } from "./WorkbenchMechanismMatrix";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import { deferredPanel } from "./WorkbenchDeferredPanel";
import type { WorkbenchSkillRunPanelProps } from "./WorkbenchSkillRunPanel";
import { createProjectEpochGuard, type ProjectEpochToken, type SkillRunInvalidation, type WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import type { MatrixPage, JudgmentPage } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";
import "./workbench-research-artifacts.css";

const WorkbenchSkillRunPanel = deferredPanel<WorkbenchSkillRunPanelProps>(
  () => import("./WorkbenchSkillRunPanel").then(module => ({ default: module.WorkbenchSkillRunPanel })),
  "正在读取科研成果",
);

export type ResearchArtifactsScope = { projectId: string; authzEpoch: string | number; revocationEpoch?: string | number };
/** The host must stamp async data with the scope that originally requested it. */
export type ResearchArtifactsData = ResearchArtifactsScope & {
  evidence: readonly ProjectEvidenceItem[];
  judgments: readonly FalsifiableJudgmentCard[];
  matrix?: MatrixPage;
  runIds: readonly string[];
};
export type ResearchArtifactsSlotContext = ResearchArtifactsScope & { epoch: ProjectEpochToken };
export type WorkbenchResearchArtifactsPanelProps = ResearchArtifactsScope & {
  data?: ResearchArtifactsData;
  feed?: import("./workbench-research-turns").ResearchFeed;
  onOriginal?: (anchor: import("./workbench-local-files-types").LocalFileAnchor) => void;
  onCitationEvidenceNeeded?: (ids: readonly string[]) => void;
  onQuote?: () => void;
  skillRunsApi: WorkbenchSkillRunsApi;
  canWrite?: boolean;
  renderReportPanel?: (context: ResearchArtifactsSlotContext) => ReactNode;
  renderMarkdown?: (markdown: string) => ReactNode;
  renderProjectReports?: () => ReactNode;
  reportFocused?: boolean;
  onShowRun?: () => void;
  onMatrix?: () => void;
  onMoreMatrix?: () => void;
  onMoreCards?: () => void;
  citationEvidence?: readonly ProjectEvidenceItem[];
  evidencePaging?: {
    cursors: Partial<Record<NonNullable<ProjectEvidencePanelProps["kind"]>, string | null>>;
    more: (kind: NonNullable<ProjectEvidencePanelProps["kind"]>) => void;
  };
  evidenceActions?: Pick<ProjectEvidencePanelProps, "onRemove"> & Partial<Pick<ProjectEvidencePanelProps, "onRetry" | "loading" | "error">>;
  judgmentActions?: {
    history?: (id: string, cursor?: string) => Promise<JudgmentPage>;
    resolveEvidence?: (ids: readonly string[]) => Promise<ProjectEvidenceItem[]>;
    onSave: (card: FalsifiableJudgmentCard, input: WriteJudgment, expectedRevision: number) => Promise<unknown>;
    onDelete: (card: FalsifiableJudgmentCard, expectedRevision: number) => Promise<unknown>;
  };
  onInvalidated?: (notice: SkillRunInvalidation) => void;
  activeTab?: ResearchArtifactsTab;
  onTabChange?: (tab: ResearchArtifactsTab) => void;
  renderEvidenceTools?: () => ReactNode;
  renderJudgmentTools?: () => ReactNode;
  status?: ReactNode;
};
const tabs = ["当前成果", "项目资料"] as const;
export type ResearchArtifactsTab = (typeof tabs)[number];
export function WorkbenchResearchArtifactsPanel(props: WorkbenchResearchArtifactsPanelProps) {
  return <ArtifactsPanel key={JSON.stringify([props.projectId, props.authzEpoch, props.revocationEpoch ?? 0])} {...props} />;
}
function ArtifactsPanel({ feed, onOriginal, onCitationEvidenceNeeded, onQuote, projectId, authzEpoch, revocationEpoch = 0, data, skillRunsApi, canWrite = false,
  renderReportPanel, renderMarkdown, renderProjectReports, reportFocused, onShowRun, onMatrix, onMoreMatrix, onMoreCards, citationEvidence, evidencePaging, evidenceActions, judgmentActions, onInvalidated,
  activeTab, onTabChange, renderEvidenceTools, renderJudgmentTools, status }: WorkbenchResearchArtifactsPanelProps) {
  const [localTab, setLocalTab] = useState<ResearchArtifactsTab>("当前成果");
  const tab = activeTab ?? localTab;
  const setTab = (next: ResearchArtifactsTab) => { setLocalTab(next); onTabChange?.(next); };
  const [view, setView] = useState<"matrix" | "cards">("cards");
  const [kind, setKind] = useState<NonNullable<ProjectEvidencePanelProps["kind"]>>("all");
  const [visited, setVisited] = useState(false);
  useLayoutEffect(() => { if (tab === "项目资料") setVisited(true); }, [tab]);
  const [erased, setErased] = useState(false), [guard] = useState(createProjectEpochGuard);
  const id = useId();
  useLayoutEffect(() => () => guard.advance(), [guard]);
  const matches = !erased && data?.projectId === projectId && data.authzEpoch === authzEpoch && (data.revocationEpoch ?? 0) === revocationEpoch;
  const pins = matches ? data.evidence : undefined, cards = matches ? data.judgments : undefined;
  const evidence = useMemo(() => pins?.filter(pin => pin.projectId === projectId) ?? [], [pins, projectId]);
  const citations = useMemo(() => {
    if (!citationEvidence) return evidence;
    const all = new Map(evidence.map(pin => [pin.id, pin]));
    for (const pin of citationEvidence) if (pin.projectId === projectId) all.set(pin.id, pin);
    return [...all.values()];
  }, [citationEvidence, evidence, projectId]);
  const judgments = useMemo(() => {
    const current = new Map<string, FalsifiableJudgmentCard>();
    for (const card of cards ?? []) {
      if (card.projectId === projectId && card.revision > (current.get(card.id)?.revision ?? 0)) current.set(card.id, card);
    }
    return [...current.values()];
  }, [projectId, cards]);
  // The server joins the exact revision and pin. The loaded pages of
  // current cards and evidence can cover entirely different windows.
  const matrix = matches && data.matrix?.projectId === projectId ? data.matrix : undefined;
  const moreEvidence = evidencePaging && evidencePaging.cursors[kind] !== null;
  const loading = evidenceActions?.loading;
  const context: ResearchArtifactsSlotContext = { projectId, authzEpoch, revocationEpoch, epoch: guard.capture() };
  function erase(notice: SkillRunInvalidation) { guard.advance(); setErased(true); onInvalidated?.(notice); }
  const unavailable = async () => { throw new Error("Read-only view"); };
  const report = matches ? renderReportPanel?.(context) : null;
  const hasRun = matches && data.runIds.length > 0;
  const showRun = hasRun && !(report && reportFocused);
  return <aside className="wb-research-artifacts" aria-label="项目科研产物" data-project-id={projectId}>
    <div className="wb-research-tabs" role="tablist" aria-label="科研产物导航">{tabs.map((label, index) => <button
      key={label} aria-label={label} type="button" role="tab" id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`}
      aria-selected={tab === label} tabIndex={tab === label ? 0 : -1} onClick={() => setTab(label)}
      onKeyDown={event => {
        const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
          : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
        if (next >= 0) { event.preventDefault(); setTab(tabs[next]); document.getElementById(`${id}-tab-${next}`)?.focus(); }
      }}>{label}</button>)}</div>
    {status}
    {!matches ? <p role="status">{erased ? "访问已撤销，已清除产物正文与草稿预览。" : "正在等待当前项目的授权数据。"}</p> : tabs.map((label, index) => <div key={label}
      className="wb-research-tabpanel" role="tabpanel" data-report-panel={index === 0 && !showRun && !!report} id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} hidden={tab !== label}>
      {index === 0 && <>
        {report && <div className="wb-active-report" hidden={showRun}>{report}</div>}
        {!report && !hasRun && <div className="wb-artifact-guide">
          <Files size={30} strokeWidth={1.35} aria-hidden="true" />
          <span>暂无研究成果</span>
          <button type="button" onClick={() => setTab("项目资料")}>查看项目资料</button>
        </div>}
        {hasRun && !showRun && <button type="button" onClick={onShowRun}>查看本会话成果</button>}
        {hasRun && <div hidden={!showRun}>
          <WorkbenchSkillRunPanel feed={feed} onOriginal={onOriginal} onQuote={onQuote} projectId={projectId} authzEpoch={authzEpoch} revocationEpoch={revocationEpoch}
            onCitationEvidenceNeeded={tab === "当前成果" && showRun ? onCitationEvidenceNeeded : undefined}
            evidence={citations} runIds={data.runIds} api={skillRunsApi} canWrite={canWrite} renderMarkdown={renderMarkdown} onInvalidated={erase} />
        </div>}
      </>}
      {index === 1 && (visited || tab === label) && <>
        <details className="wb-originals" open={view === "cards"}>
          <summary>我带来的原文 · {evidence.length}{evidencePaging && "+"}</summary>
        {renderEvidenceTools?.()}
        <WorkbenchProjectEvidencePanel projectId={projectId} items={evidence} kind={kind}
          {...evidenceActions} canWrite={canWrite && !!evidenceActions} onRemove={evidenceActions?.onRemove ?? unavailable}
          hasMore={moreEvidence} onLoadMore={() => evidencePaging?.more(kind)}
          onKindChange={next => {
            setKind(next);
            if (evidencePaging && evidencePaging.cursors[next] === undefined) evidencePaging.more(next);
          }} />
        </details>
        <h3>项目留下的成果</h3>
        {renderProjectReports && <details className="wb-history" open={reportFocused}><summary>历史报告与归档</summary>{renderProjectReports()}</details>}
        <div className="wb-research-actions" role="group" aria-label="可证伪判断">
          <button type="button" aria-expanded={view === "matrix"} disabled={loading} onClick={() => {
            if (view === "cards") onMatrix?.();
            setView(view === "cards" ? "matrix" : "cards");
          }}>对照矩阵</button>
          {renderJudgmentTools?.()}
        </div>
        <div className="wb-comparison">
          {view === "matrix" && <div>
            {loading && !matrix ? <p role="status">正在加载对照矩阵…</p> :
              <WorkbenchMechanismMatrix entries={matrix?.items ?? []} sections={matrix?.evidenceSections} />}
            {matrix?.nextCursor && <button type="button" disabled={loading} onClick={onMoreMatrix}>加载更多对照</button>}
            {evidenceActions?.error && <button type="button" onClick={evidenceActions.onRetry}>重新读取</button>}
          </div>}
          <div>{judgments.map(card => <WorkbenchFalsifiableCard key={`${card.id}:${card.revision}`}
            card={card} evidence={evidence} loadHistory={judgmentActions?.history} resolveEvidence={judgmentActions?.resolveEvidence}
            readOnly={!canWrite || !judgmentActions || loading}
            onSave={(input, revision) => judgmentActions?.onSave(card, input, revision) ?? unavailable()}
            onDelete={revision => judgmentActions?.onDelete(card, revision) ?? unavailable()} />)}
          {onMoreCards && <button type="button" disabled={loading} onClick={onMoreCards}>加载更多判断</button>}
          {view === "cards" && !loading && !judgments.length && <p>暂无当前项目的探新卡。</p>}</div>
        </div>
      </>}
    </div>)}
  </aside>;
}
