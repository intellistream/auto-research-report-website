import { Download, FileText, Presentation, ReceiptText, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { SkillArtifact, SkillRunView } from "./workbench-research-contracts";
import type { StageVerification, WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { budgetText, chargeTotal, usd, type RunCharges } from "./workbench-skill-charges";

export function useRunCharges(api: WorkbenchSkillRunsApi, run: SkillRunView | undefined, reload: number) {
  const [receipt, update] = useState<RunCharges>();
  const id = run?.workflowVersion === "research-v2" && !run.sourceRedacted ? run.id : undefined;
  const revision = run?.revision, state = run?.state, projectId = run?.projectId;
  useEffect(() => {
    update(undefined);
    if (!id || !api.getCharges) return;
    const controller = new AbortController();
    void api.getCharges(id, { projectId, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted && result.revision === revision) update(result);
    }).catch(() => { /* An unavailable receipt must never imply a free call. */ });
    return () => controller.abort();
  }, [api, id, projectId, revision, state, reload]);
  return receipt && receipt.runId === id && receipt.revision === revision ? receipt : undefined;
}

export function AttemptCharges({ receipt, stages }: { receipt?: RunCharges; stages: Map<string, string> }) {
  if (!receipt) return <p>暂未取得模型费用回执</p>;
  return <>
    <ul className="wb-stage-charges">{receipt.attempts.map(row =>
      <li key={row.stage + "/" + row.attempt}>
        <span>{stages.get(row.stage) ?? "材料补读"} · 第 {row.attempt} 次</span>
        <strong>{row.status === "pending" ? "待核对" : row.status === "not_charged" ? "未扣费" : usd(row.amountNusd!)}</strong>
      </li>)}
    </ul>
    <p>{chargeTotal(receipt) || "暂无调用记录"}{receipt.budget?.remainingNusd != null && " · 今日可用 " + usd(receipt.budget.remainingNusd)}</p>
  </>;
}

export function ResumeAction({ retry, receipt, onResume, disabled, stage }: {
  retry: boolean; receipt?: RunCharges; onResume: () => void; disabled: boolean; stage?: string;
}) {
  const [confirming, ask] = useState(false);
  if (!confirming) return <button type="button" aria-label={retry ? "重试本阶段" : "继续下一阶段"}
    disabled={disabled} onClick={() => ask(true)}>{retry && <RotateCw size={14} aria-hidden="true" />}{retry ? "重试" : "继续"}</button>;
  return <div className="wb-resume-confirm" role="group" aria-label="确认模型用量">
    <strong>{retry ? "重试" : "继续"}{stage ?? "当前阶段"}</strong>
    <p>{chargeTotal(receipt) || "此前费用暂不可用"}。下一次调用{budgetText(receipt?.budget)}。按实际调用结算，失败也可能扣费。</p>
    <button type="button" onClick={() => ask(false)}>取消</button>
    <button type="button" disabled={disabled} onClick={() => { ask(false); onResume(); }}>确认{retry ? "重试" : "继续"}</button>
  </div>;
}

export type SavedDraft = { markdown: string; readableUntil: number; check: StageVerification };
export function ResultActions({ run, artifact, slides, draft, draftExpected, downloadDraft, waiting, cost, onCosts }: {
  run: SkillRunView; artifact?: SkillArtifact; slides: boolean; draft?: SavedDraft; draftExpected: boolean;
  downloadDraft: () => Promise<void>; waiting: boolean; cost?: string; onCosts: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, report] = useState(false);
  // A failed attempt and the last successful stage are different documents.
  const failed = run.state === "failed";
  const missing = failed && draftExpected && !draft;
  const path = !missing && artifact && "/api/agent/skill-runs/" + encodeURIComponent(run.id)
    + "/artifacts/" + encodeURIComponent(artifact.id) + "/export?revision=" + artifact.revision;
  if (!path && !draft && !waiting) return null;
  const reason = run.state === "completed" ? "当前版本未通过成稿核验" :
    run.state === "running" || run.state === "queued" ? "成稿后可导出 PPTX" :
    run.skillKey === "paper_reading" ? "报告和组会提纲完成后可导出 PPTX" : "需完整成稿才能导出 PPTX";
  return <footer className="wb-result-actions" aria-label="导出格式">
    {error && <small role="alert">草稿已更新或不可用，请刷新后重试。</small>}
    {!slides && <small>{missing && "本次草稿暂不可用。"}{reason}</small>}
    {cost && <button className="wb-cost-detail" type="button" title={cost + " · 查看费用明细"}
      aria-label={cost + " · 查看费用明细"} onClick={onCosts}>
      <ReceiptText size={15} aria-hidden="true" />
      <span>{cost.startsWith("已扣 ") ? <><span className="wb-charge-label">已扣 </span>{cost.slice(3)}</> : cost}</span>
    </button>}
    {draft ? <button type="button" disabled={busy} onClick={async () => {
      report(false); setBusy(true);
      try { await downloadDraft(); } catch { report(true); } finally { setBusy(false); }
    }}><Download size={15} aria-hidden="true" />下载草稿 .md</button>
      : path ? <a download href={path + "&format=md"} title="已下载的文件无法远程收回">
        <FileText size={15} aria-hidden="true" />{failed ? "阶段记录 .md" : "Markdown"}</a>
      : <button disabled type="button">Markdown</button>}
    {slides && path ? <a download href={path + "&format=pptx"} aria-label="PPTX" className="wb-slide-export" title="已下载的文件无法远程收回">
      <Presentation size={16} aria-hidden="true" />导出 PPTX</a>
      : <button type="button" disabled aria-label="PPTX（需完整成稿）"><Presentation size={16} aria-hidden="true" />PPTX</button>}
  </footer>;
}
