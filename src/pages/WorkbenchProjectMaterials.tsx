import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import WorkbenchProjectEvidencePanel, { type ProjectEvidencePanelProps } from "./WorkbenchProjectEvidencePanel";
import { WorkbenchMechanismMatrix } from "./WorkbenchMechanismMatrix";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import WorkbenchProjectReports from "./WorkbenchProjectReports";
import type { JudgmentPage, MatrixPage } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";

export interface ProjectMaterialActions {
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

export default function WorkbenchProjectMaterials({
  projectId, evidence, cards, projection, canWrite, reportFocused, reports,
  onMatrix, onMoreMatrix, onMoreCards, evidencePaging, evidenceActions, judgmentActions,
  renderEvidenceTools, renderJudgmentTools,
}: Props) {
  const [view, setView] = useState<"matrix" | "cards">("cards");
  const [kind, setKind] = useState<NonNullable<ProjectEvidencePanelProps["kind"]>>("all");
  const judgments = useMemo(() => {
    const current = new Map<string, FalsifiableJudgmentCard>();
    for (const card of cards) {
      if (card.projectId === projectId && card.revision > (current.get(card.id)?.revision ?? 0)) current.set(card.id, card);
    }
    return [...current.values()];
  }, [projectId, cards]);
  // The server joins the exact revision and pin. The loaded pages of
  // current cards and evidence can cover entirely different windows.
  const matrix = projection?.projectId === projectId ? projection : undefined;
  const moreEvidence = evidencePaging && evidencePaging.cursors[kind] !== null;
  const loading = evidenceActions?.loading;
  const unavailable = async () => { throw new Error("Read-only view"); };
  return <>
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
    {reports && <details className="wb-history" open={reportFocused}><summary>历史报告与归档</summary><WorkbenchProjectReports {...reports} /></details>}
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
  </>;
}
