import { BookOpen, ClipboardCheck, Files, FlaskConical, ScanSearch } from "lucide-react";
import { NATURE_SKILLS, type NatureSkillKey } from "./workbench-agent-skills";
import { useId, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import type { ProjectMaterialActions } from "./WorkbenchProjectMaterials";
import { useReaderIntent } from "./useReaderIntent";
import { deferredPanel } from "./WorkbenchDeferredPanel";
import type { WorkbenchSkillRunPanelProps } from "./WorkbenchSkillRunPanel";
import { createProjectEpochGuard, type ProjectEpochToken, type SkillRunInvalidation, type WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import type { MatrixPage } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem } from "./workbench-research-contracts";
import "./workbench-research-artifacts.css";

const ProjectMaterials = deferredPanel(() => import("./WorkbenchProjectMaterials"), "正在读取项目资料");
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
export type WorkbenchResearchArtifactsPanelProps = ResearchArtifactsScope & ProjectMaterialActions & {
  onChooseSkill?: (skill: NatureSkillKey) => void;
  onDeepResearchDraft?: WorkbenchSkillRunPanelProps["onDeepResearchDraft"];
  data?: ResearchArtifactsData;
  feed?: import("./workbench-research-turns").ResearchFeed;
  onOriginal?: (anchor: import("./workbench-local-files-types").LocalFileAnchor) => void;
  onCitationEvidenceNeeded?: (ids: readonly string[]) => void;
  onQuote?: () => void;
  skillRunsApi: WorkbenchSkillRunsApi;
  canWrite?: boolean;
  renderReportPanel?: (context: ResearchArtifactsSlotContext) => ReactNode;
  renderMarkdown?: (markdown: string) => ReactNode;
  reportFocused?: boolean;
  onShowRun?: () => void;
  citationEvidence?: readonly ProjectEvidenceItem[];
  onInvalidated?: (notice: SkillRunInvalidation) => void;
  activeTab?: ResearchArtifactsTab;
  onTabChange?: (tab: ResearchArtifactsTab) => void;
  projectPicker?: ReactNode;
  headerActions?: ReactNode;
};
const tabs = ["当前成果", "项目资料"] as const;
export type ResearchArtifactsTab = (typeof tabs)[number];
export function WorkbenchResearchArtifactsPanel(props: WorkbenchResearchArtifactsPanelProps) {
  return <ArtifactsPanel key={JSON.stringify([props.projectId, props.authzEpoch, props.revocationEpoch ?? 0])} {...props} />;
}
function ArtifactsPanel({ onChooseSkill, feed, onOriginal, onCitationEvidenceNeeded, onQuote, onDeepResearchDraft, projectId, authzEpoch, revocationEpoch = 0, data, skillRunsApi, canWrite = false,
  renderReportPanel, renderMarkdown, reportFocused, onShowRun, citationEvidence, onInvalidated,
  activeTab, onTabChange, projectPicker, headerActions, ...materials }: WorkbenchResearchArtifactsPanelProps) {
  const [localTab, setLocalTab] = useState<ResearchArtifactsTab>("当前成果");
  const tab = activeTab ?? localTab;
  const setTab = (next: ResearchArtifactsTab) => { setLocalTab(next); onTabChange?.(next); };
  const intent = useReaderIntent(ProjectMaterials.preload);
  const [visited, setVisited] = useState(false);
  const [headingTarget, setHeadingTarget] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => { if (tab === "项目资料") setVisited(true); }, [tab]);
  const [erased, setErased] = useState(false), [guard] = useState(createProjectEpochGuard);
  const id = useId();
  useLayoutEffect(() => () => guard.advance(), [guard]);
  const matches = !erased && data?.projectId === projectId && data.authzEpoch === authzEpoch && (data.revocationEpoch ?? 0) === revocationEpoch;
  const pins = matches ? data.evidence : undefined;
  const evidence = useMemo(() => pins?.filter(pin => pin.projectId === projectId) ?? [], [pins, projectId]);
  const citations = useMemo(() => {
    if (!citationEvidence) return evidence;
    const all = new Map(evidence.map(pin => [pin.id, pin]));
    for (const pin of citationEvidence) if (pin.projectId === projectId) all.set(pin.id, pin);
    return [...all.values()];
  }, [citationEvidence, evidence, projectId]);
  const context: ResearchArtifactsSlotContext = { projectId, authzEpoch, revocationEpoch, epoch: guard.capture() };
  function erase(notice: SkillRunInvalidation) { guard.advance(); setErased(true); onInvalidated?.(notice); }
  const report = matches ? renderReportPanel?.(context) : null;
  const hasRun = matches && data.runIds.length > 0;
  const showRun = hasRun && !(report && reportFocused);
  const showingReport = tab === "当前成果" && !showRun && !!report;
  return <aside className="wb-research-artifacts" aria-label="项目科研产物" data-project-id={projectId}>
    <header className="wb-artifacts-header" data-header-row="primary" data-report-focused={showingReport}>
    <div className="wb-research-tabs" role="tablist" aria-label="科研产物导航">{tabs.map((label, index) => <button
      key={label} {...(index === 1 ? intent : {})} aria-label={label} type="button" role="tab" id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`}
      aria-selected={tab === label} tabIndex={tab === label ? 0 : -1} onClick={() => setTab(label)}
      onKeyDown={event => {
        const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
          : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
        if (next >= 0) { event.preventDefault(); setTab(tabs[next]); document.getElementById(`${id}-tab-${next}`)?.focus(); }
      }}>{label}</button>)}</div>
    <div className="wb-artifacts-run-controls" ref={setHeadingTarget} />
    {!showingReport && headerActions && <div className="wb-artifacts-header-actions">{headerActions}</div>}
    </header>
    {!matches ? <p role="status">{erased ? "访问已撤销，已清除产物正文与草稿预览。" : "正在等待当前项目的授权数据。"}</p> : tabs.map((label, index) => <div key={label}
      className="wb-research-tabpanel" role="tabpanel" data-report-panel={index === 0 && !showRun && !!report} id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} hidden={tab !== label}>
      {index === 0 && <>
        {report && <div className="wb-active-report" hidden={showRun}>{report}</div>}
        {!report && !hasRun && <div className="wb-artifact-guide">
          <Files size={30} strokeWidth={1.35} aria-hidden="true" />
          <strong>暂无研究成果</strong>
          {onChooseSkill && canWrite && <div className="wb-start-skills">
            {([["paper_reading", BookOpen], ["review_diagnosis", ClipboardCheck], ["problem_definition", ScanSearch],
              ["method_design", FlaskConical]] as const).map(([key, Icon]) =>
              <button type="button" key={key} onClick={() => onChooseSkill(key)}>
                <Icon size={16} aria-hidden="true" />{NATURE_SKILLS[key].label}
              </button>)}
          </div>}
          <button type="button" {...intent} onClick={() => setTab("项目资料")}>查看项目资料</button>
        </div>}
        {hasRun && !showRun && <button type="button" onClick={onShowRun}>查看本会话成果</button>}
        {hasRun && <div hidden={!showRun}>
          <WorkbenchSkillRunPanel onDeepResearchDraft={onDeepResearchDraft} feed={feed} onOriginal={onOriginal} onQuote={onQuote} projectId={projectId} authzEpoch={authzEpoch} revocationEpoch={revocationEpoch}
            headingTarget={tab === "当前成果" && showRun ? headingTarget : null}
            onCitationEvidenceNeeded={tab === "当前成果" && showRun ? onCitationEvidenceNeeded : undefined}
            evidence={citations} runIds={data.runIds} api={skillRunsApi} canWrite={canWrite} renderMarkdown={renderMarkdown} onInvalidated={erase} />
        </div>}
      </>}
      {index === 1 && (visited || tab === label) && (!projectId ? projectPicker :
        <ProjectMaterials {...materials} onOriginal={onOriginal} projectId={projectId} reportFocused={reportFocused} canWrite={canWrite}
          evidence={evidence} cards={data.judgments} projection={data.matrix} />)}
    </div>)}
  </aside>;
}
