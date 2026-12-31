import { BookOpen, ChevronDown, Lightbulb, Plus, RefreshCw, Table2 } from "lucide-react";
import { SourceVerification, type VerifySource } from "./WorkbenchJudgmentSourceLink";
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { AgentApiError } from "./workbench-agent-contracts";
import { validateJudgmentProjection, type JudgmentProjection } from "./workbench-judgment-projection";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import type { JudgmentNote } from "./workbench-judgment-notes";
import WorkbenchProjectEvidencePanel, { type ProjectEvidencePanelProps } from "./WorkbenchProjectEvidencePanel";
import { WorkbenchMechanismMatrix } from "./WorkbenchMechanismMatrix";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import WorkbenchProjectReports from "./WorkbenchProjectReports";
import type { JudgmentPage, MatrixPage } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";

export interface ProjectMaterialActions {
  judgmentScopeKey?: string;
  onOriginal?: (anchor: LocalFileAnchor) => void;
  onOpenJudgmentNote?: (id: string) => void;
  reports?: ComponentProps<typeof WorkbenchProjectReports>;
  onMatrix?: () => void;
  onMoreMatrix?: () => void;
  onMoreCards?: () => void;
  evidencePaging?: {
    cursors: Partial<Record<NonNullable<ProjectEvidencePanelProps["kind"]>, string | null>>;
    more: (kind: NonNullable<ProjectEvidencePanelProps["kind"]>) => void;
  };
  evidenceActions?: Pick<ProjectEvidencePanelProps, "onRemove"> & Partial<Pick<ProjectEvidencePanelProps, "onRetry" | "loading" | "error">>;
  judgmentActions?: {
    unavailable?: boolean;
    /** Undefined for a standalone reader, null while the parent has only a partial window. */
    currentProjection?: JudgmentProjection | null;
    loadProjection?: () => Promise<JudgmentProjection>;
    loadNotes?: (requiredId?: string) => Promise<JudgmentNote[]>;
    verifySource?: VerifySource;
    history?: (id: string, cursor?: string) => Promise<JudgmentPage>;
    resolveEvidence?: (ids: readonly string[]) => Promise<ProjectEvidenceItem[]>;
    onSave: (card: FalsifiableJudgmentCard, input: WriteJudgment, expectedRevision: number) => Promise<unknown>;
    onDelete: (card: FalsifiableJudgmentCard, expectedRevision: number) => Promise<unknown>;
  };
  renderEvidenceTools?: () => ReactNode;
  renderEvidenceChoice?: ProjectEvidencePanelProps["renderChoice"];
  onCreateJudgment?: (input: WriteJudgment) => Promise<void>;
  renderJudgmentTools?: () => ReactNode;
}

type Props = ProjectMaterialActions & {
  projectId: string;
  evidence: readonly ProjectEvidenceItem[];
  cards: readonly FalsifiableJudgmentCard[];
  projection?: MatrixPage;
  canWrite: boolean;
  reportFocused?: boolean;
};

export default function WorkbenchProjectMaterials(props: Props) {
  return <ProjectMaterials key={JSON.stringify([props.projectId, props.judgmentScopeKey])} {...props} />;
}
function ProjectMaterials({
  projectId, evidence, cards, projection, canWrite, reportFocused, reports,
  onMatrix, onMoreMatrix, onMoreCards, evidencePaging, evidenceActions, judgmentActions,
  renderEvidenceTools, renderEvidenceChoice, renderJudgmentTools, onCreateJudgment, onOriginal, onOpenJudgmentNote,
}: Props) {
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<"matrix" | "cards">("cards");
  const [kind, setKind] = useState<NonNullable<ProjectEvidencePanelProps["kind"]>>("all");
  const signature = JSON.stringify([cards, evidence, projection]);
  const latest = useRef({ signature, judgmentActions }); latest.current = { signature, judgmentActions };
  const generation = useRef(0), requested = useRef(false);
  const [snapshot, setSnapshot] = useState<{ signature: string; value: JudgmentProjection }>();
  const [reading, setReading] = useState(false), [readError, setReadError] = useState(false);
  async function readJudgments() {
    const source = latest.current, read = source.judgmentActions?.loadProjection;
    if (!read) return;
    const token = ++generation.current;
    requested.current = true; setReading(true); setReadError(false);
    try {
      const value = await read();
      if (token !== generation.current || source.signature !== latest.current.signature) return;
      validateJudgmentProjection(value, projectId);
      if (source.judgmentActions?.currentProjection === undefined) setSnapshot({ signature: source.signature, value });
    } catch {
      if (token === generation.current && source.signature === latest.current.signature) setReadError(true);
    } finally { if (token === generation.current) setReading(false); }
  }
  useEffect(() => {
    if (judgmentActions?.currentProjection) setReadError(false);
    else if (requested.current && !evidenceActions?.error) void readJudgments();
    return () => { generation.current++; };
  }, [signature, judgmentActions?.currentProjection]);
  const complete = judgmentActions?.currentProjection ?? (snapshot?.signature === signature && !evidenceActions?.error ? snapshot.value : undefined);
  const currentCards = complete?.cards ?? cards;
  const currentEvidence = complete?.evidence ?? evidence;
  const judgments = useMemo(() => {
    const current = new Map<string, FalsifiableJudgmentCard>();
    for (const card of currentCards) {
      if (card.projectId === projectId && card.revision > (current.get(card.id)?.revision ?? 0)) current.set(card.id, card);
    }
    return [...current.values()];
  }, [projectId, currentCards]);
  // The server joins the exact revision and pin. The loaded pages of
  // current cards and evidence can cover entirely different windows.
  const matrix = complete?.matrix ?? (projection?.projectId === projectId ? projection : undefined);
  const moreEvidence = !complete && evidencePaging && evidencePaging.cursors[kind] !== null;
  const loading = evidenceActions?.loading;
  const noSources = renderEvidenceChoice && kind === "all" && !currentEvidence.length && !moreEvidence
    && !loading && !evidenceActions?.error;
  const hasRelationships = !noSources || judgments.length > 0 || !!onMoreCards || view === "matrix" || !!readError;
  const writable = !!complete && !reading && !readError && !loading;
  const unavailable = async () => { throw new Error("Read-only view"); };
  return <>
    <section className="wb-originals">
      {noSources ? <h3><BookOpen size={17} aria-hidden="true" />引用资料</h3> : <details open={view === "cards"}>
        <summary><BookOpen size={17} aria-hidden="true" />{renderEvidenceChoice ? "引用资料" : "项目资料"}
          {currentEvidence.length > 0 && <small>{currentEvidence.length}{!complete && evidencePaging && "+"}</small>}
          <ChevronDown size={15} aria-hidden="true" /></summary>
        <WorkbenchProjectEvidencePanel renderChoice={renderEvidenceChoice} projectId={projectId} items={currentEvidence} kind={kind}
          {...evidenceActions} canWrite={canWrite && !!evidenceActions} onRemove={evidenceActions?.onRemove ?? unavailable}
          hasMore={moreEvidence} onLoadMore={() => evidencePaging?.more(kind)}
          onKindChange={next => {
            setKind(next);
            if (!complete && evidencePaging && evidencePaging.cursors[next] === undefined) evidencePaging.more(next);
          }} />
      </details>}
      {noSources && !canWrite && <p className="wb-materials-empty">暂无引用资料</p>}
      {renderEvidenceTools?.()}
    </section>
    {reports && <WorkbenchProjectReports {...reports} reportFocused={!!reportFocused} />}
    <div className="wb-judgment-heading" role="group" aria-label="可证伪判断">
      <h3><Lightbulb size={17} aria-hidden="true" />研究判断</h3>
      {hasRelationships && <button type="button" title="对照矩阵" aria-label="对照矩阵" aria-expanded={view === "matrix"} disabled={loading} onClick={() => {
        if (view === "cards") {
          if (judgmentActions?.loadProjection) { if (!complete && !reading) void readJudgments(); }
          else onMatrix?.();
        }
        setView(view === "cards" ? "matrix" : "cards");
      }}><Table2 size={16} aria-hidden="true" /></button>}
      {renderJudgmentTools?.()}
      {hasRelationships && judgmentActions?.loadProjection && <button type="button" disabled={loading || reading} onClick={() => void readJudgments()}
        title={complete ? "刷新判断关系" : "读取判断关系"} aria-label={reading ? "正在读取判断关系…" : complete ? "刷新判断关系" : "读取判断关系"}>
        <RefreshCw size={15} aria-hidden="true" className={reading ? "wb-spin" : undefined} /></button>}
      {onCreateJudgment && canWrite && !creating && <button type="button" className="wb-add-judgment" aria-label="新建探新卡草稿" disabled={loading}
        onClick={() => setCreating(true)}><Plus size={15} aria-hidden="true" />新建探新卡</button>}
    </div>
    {creating && onCreateJudgment && <NewJudgment disabled={!canWrite || !!loading} save={onCreateJudgment} close={() => setCreating(false)} />}
    {judgmentActions?.unavailable && <p role="status">部分判断或来源已不可用，相关结论待复核。这不代表论文被反驳。</p>}
    {readError && <p role="alert">判断关系读取未完成，暂为只读。请重新读取。</p>}
    <SourceVerification.Provider value={judgmentActions?.verifySource}>
    <div className="wb-comparison">
      {view === "matrix" && <div>
        {loading && !matrix ? <p role="status">正在加载对照矩阵…</p> :
          <WorkbenchMechanismMatrix entries={matrix?.items ?? []} sections={matrix?.evidenceSections}
            evidence={currentEvidence} projectId={projectId} mechanisms={judgments.filter(card => card.lifecycle === "active").map(card => card.mechanismKey)} onOriginal={onOriginal} />}
        {matrix?.nextCursor && <button type="button" disabled={loading} onClick={onMoreMatrix}>加载更多对照</button>}
        {evidenceActions?.error && <button type="button" onClick={evidenceActions.onRetry}>重新读取</button>}
      </div>}
      <div>{judgments.map(card => <WorkbenchFalsifiableCard key={card.id}
        card={card} evidence={currentEvidence} matrix={writable ? matrix : undefined} onOriginal={onOriginal} onOpenNote={onOpenJudgmentNote}
        loadHistory={judgmentActions?.history} resolveEvidence={judgmentActions?.resolveEvidence}
        loadNotes={judgmentActions?.loadNotes}
        prepareEdit={canWrite && judgmentActions?.loadProjection && !complete && !reading && !loading && !readError && !evidenceActions?.error
          ? () => void readJudgments() : undefined}
        readOnly={!canWrite || !judgmentActions || !writable}
        onSave={async (input, revision) => {
          if (!writable || !canWrite || !judgmentActions) return unavailable();
          try { return await judgmentActions.onSave(card, input, revision); }
          catch (error) { if (error instanceof AgentApiError && error.status === 409) await readJudgments(); throw error; }
        }}
        onDelete={revision => judgmentActions?.onDelete(card, revision) ?? unavailable()} />)}
      {!complete && onMoreCards && <button type="button" disabled={loading} onClick={onMoreCards}>加载更多判断</button>}
      {view === "cards" && !creating && !loading && !judgments.length && !evidenceActions?.error && !readError
        && (!canWrite || !onCreateJudgment) && <p className="wb-materials-empty">暂无研究判断</p>}</div>
    </div>
    </SourceVerification.Provider>
  </>;
}

function NewJudgment({ save, close, disabled }: {
  save: (input: WriteJudgment) => Promise<void>; close: () => void; disabled: boolean;
}) {
  const [mechanism, setMechanism] = useState(""), [claim, setClaim] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const valid = !!claim.trim() && !!mechanism.trim() && !/\s/.test(mechanism.trim());
  const posting = useRef(false);
  return <form className="wb-new-judgment" aria-label="新建探新卡" onSubmit={async event => {
    event.preventDefault();
    if (disabled || posting.current || !valid) return;
    posting.current = true; setBusy(true); setError(false);
    try {
      await save({ mechanismKey: mechanism.trim(), claim: claim.trim(), conditions: {}, route: {}, experiment: null,
        epistemicStatus: "hypothesis", lifecycle: "active", readiness: "draft", supportingEvidenceIds: [], counterEvidenceIds: [] });
      close();
    } catch {
      posting.current = false; setBusy(false); setError(true);
    }
  }}>
    <label>机制名称<input autoFocus disabled={disabled || busy} required maxLength={200} placeholder="例如，专家负载均衡"
      value={mechanism} onChange={event => setMechanism(event.target.value)} /></label>
    {/\s/.test(mechanism.trim()) && <small role="alert">机制名称不能含空格。</small>}
    <label>判断内容<textarea rows={3} required disabled={disabled || busy} placeholder="在什么条件下，你预计会观察到什么结果？"
      value={claim} onChange={event => setClaim(event.target.value)} /></label>
    {error && <p role="alert">未能确认保存结果，请先核对项目里的探新卡。</p>}
    <div><button type="button" disabled={busy} onClick={close}>取消</button>
      <button type="submit" disabled={!valid || disabled || busy}>{busy ? "保存中…" : "保存草稿"}</button></div>
  </form>;
}
