import { validId, validUsageDay, type ResearchFilters } from "./workbench-api";
export type ResearchFilterDraft = { userId: string; studyId: string; status: string; archive: string; fromDay: string; untilDay: string };
export const emptyResearchFilters: ResearchFilterDraft = { userId: "", studyId: "", status: "", archive: "all", fromDay: "", untilDay: "" };
export function catalogFilters(draft: ResearchFilterDraft, kind: "records" | "reports"): ResearchFilters {
  if (draft.userId && !validId(draft.userId)) throw new Error("请选择有效成员。 ");
  if (draft.studyId && !validId(draft.studyId)) throw new Error("请输入有效的研究编号。");
  if ((draft.fromDay && !validUsageDay(draft.fromDay)) || (draft.untilDay && !validUsageDay(draft.untilDay)) || (draft.fromDay && draft.untilDay && draft.fromDay > draft.untilDay)) throw new Error("请选择有效且先后正确的起止日期。");
  const from = draft.fromDay ? new Date(draft.fromDay + "T00:00:00+08:00").toISOString() : undefined;
  const until = draft.untilDay ? new Date(Date.parse(draft.untilDay + "T00:00:00+08:00") + 86400000).toISOString() : undefined;
  return { userId: draft.userId || undefined, studyId: draft.studyId || undefined, from, until,
    ...(kind === "records" ? { status: draft.status as ResearchFilters["status"] || undefined } : { archive: draft.archive as ResearchFilters["archive"] }) };
}
const failureLabels: Record<string, string> = { generation_failed: "报告生成未完成", configuration_changed: "生成配置已变更", interrupted: "服务重启中断了生成", member_inactive: "成员资格停用，生成已停止", execution_expired: "生成请求已超过受理期限", cancelled: "生成已停止", artifact_unavailable: "执行结果已清理" };
export const generationFailureLabel = (code?: string) =>
  !code ? "失败原因未提供" : Object.hasOwn(failureLabels, code) ? failureLabels[code] : "失败类别未识别";
