import { Check, Circle, Clock3, ChevronDown, LoaderCircle, TriangleAlert } from "lucide-react";
import type { Job } from "./workbench-api";
import { stageLabel } from "./workbench-job-stages";
import "./workbench-job-progress.css";

const statusText = {
  queued: "任务已提交，正在排队。",
  running: "正在生成调研报告…",
  processing: "正在处理，等待阶段信息…",
  planning: "正在制定研究计划…",
  analyzing: "正在阅读与分析证据…",
  supplementing: "正在补充检索…",
  summarizing: "正在整理证据…",
  verifying: "正在核查报告…",
  archiving: "正在保存研究产物…",
  searching: "正在检索论文和 PR…",
  supplementing_1: "Agent 正在定向补查资料（第 1 轮）…",
  supplementing_2: "Agent 正在定向补查资料（第 2 轮）…",
  synthesizing: "正在整理进展和研究缺口…",
  reviewing: "正在审查报告结论和证据…",
  revising: "正在根据审查结果修订报告…",
  rendering: "正在生成报告文件…",
};

type Progress = Pick<Job, "status" | "stage" | "stageHistory">;

export function ResearchProgress({ job, interrupted = false }: { job: Progress; interrupted?: boolean }) {
  const history = job.stageHistory ?? [];
  const records = job.stage && history.at(-1) !== job.stage ? [...history, job.stage] : history;
  if (job.status === "complete") {
    return records.length ? <details className="wb-report-stages">
      <summary>执行阶段记录</summary>
      <ol>{records.map((stage, index) => <li key={index}>{stageLabel(stage)}</li>)}</ol>
    </details> : null;
  }
  const failed = job.status === "failed", queued = job.status === "queued";
  const state = interrupted ? "unknown" : failed ? "failed" : "current";
  const message = interrupted ? "任务状态更新中断" : failed ? "调研未完成"
    : queued ? statusText.queued : statusText[job.stage ?? "running"];
  const StatusIcon = interrupted || failed ? TriangleAlert : queued ? Clock3 : LoaderCircle;
  const last = records.at(-1);

  return <section className="research-query-progress" data-state={state} aria-label="调研进度">
    <div className="research-query-current">
      <span className="research-query-status-icon" aria-hidden="true">
        <StatusIcon size={21} className={StatusIcon === LoaderCircle ? "research-query-spinning" : undefined} />
      </span>
      <div role="status" aria-atomic="true">
        <p className="research-query-status">{message}</p>
        {(failed || interrupted) && last && <p className="research-query-status-note">最后记录的阶段为{stageLabel(last)}</p>}
      </div>
    </div>
    {records.length > 0 && <details className="research-query-history">
      <summary>执行记录 <ChevronDown size={14} aria-hidden="true" /></summary>
      <ol aria-label="阶段记录">
        {records.map((stage, index) => {
          const active = index === records.length - 1;
          const recordState = !active ? "complete" : !job.stage ? "unknown" : state;
          const label = { complete: "已完成", unknown: "状态待确认", failed: "失败", current: "进行中" }[recordState];
          const RecordIcon = active ? Circle : Check;
          return <li key={index} data-state={recordState} aria-current={active ? "step" : undefined}>
            <RecordIcon size={14} aria-hidden="true" />
            <span>{stageLabel(stage)}</span>
            <small className={!active ? "research-query-sr-only" : undefined}>{label}</small>
          </li>;
        })}
      </ol>
    </details>}
  </section>;
}
