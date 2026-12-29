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
  renderEvidenceTools, renderJudgmentTools, onOriginal, onOpenJudgmentNote,
}: Props) {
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
  const writable = !!complete && !reading && !readError && !loading;
  const unavailable = async () => { throw new Error("Read-only view"); };
  return <>
    <details className="wb-originals" open={view === "cards"}>
      <summary>项目资料 · {currentEvidence.length}{!complete && evidencePaging && "+"}</summary>
    {renderEvidenceTools?.()}
    <WorkbenchProjectEvidencePanel projectId={projectId} items={currentEvidence} kind={kind}
      {...evidenceActions} canWrite={canWrite && !!evidenceActions} onRemove={evidenceActions?.onRemove ?? unavailable}
      hasMore={moreEvidence} onLoadMore={() => evidencePaging?.more(kind)}
      onKindChange={next => {
        setKind(next);
        if (!complete && evidencePaging && evidencePaging.cursors[next] === undefined) evidencePaging.more(next);
      }} />
    </details>
    <h3>项目留下的成果</h3>
    {reports && <details className="wb-history" open={reportFocused}><summary>历史报告与归档</summary><WorkbenchProjectReports {...reports} /></details>}
    <div className="wb-research-actions" role="group" aria-label="可证伪判断">
      <button type="button" aria-expanded={view === "matrix"} disabled={loading} onClick={() => {
        if (view === "cards") {
          if (judgmentActions?.loadProjection) { if (!complete && !reading) void readJudgments(); }
          else onMatrix?.();
        }
        setView(view === "cards" ? "matrix" : "cards");
      }}>对照矩阵</button>
      {renderJudgmentTools?.()}
      {judgmentActions?.loadProjection && <button type="button" disabled={loading || reading} onClick={() => void readJudgments()}>
        {reading ? "正在读取判断关系…" : complete ? "刷新判断关系" : "读取判断关系"}</button>}
    </div>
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
        readOnly={!canWrite || !judgmentActions || !writable}
        onSave={async (input, revision) => {
          if (!writable || !canWrite || !judgmentActions) return unavailable();
          try { return await judgmentActions.onSave(card, input, revision); }
          catch (error) { if (error instanceof AgentApiError && error.status === 409) await readJudgments(); throw error; }
        }}
        onDelete={revision => judgmentActions?.onDelete(card, revision) ?? unavailable()} />)}
      {!complete && onMoreCards && <button type="button" disabled={loading} onClick={onMoreCards}>加载更多判断</button>}
      {view === "cards" && !loading && !judgments.length && <p>暂无当前项目的探新卡。</p>}</div>
    </div>
    </SourceVerification.Provider>
  </>;
}
