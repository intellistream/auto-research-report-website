const stages = {
  processing: "处理", planning: "制定研究计划", analyzing: "阅读与分析证据", supplementing: "补充检索",
  summarizing: "整理证据", verifying: "核查报告", archiving: "保存研究产物", searching: "检索资料",
  supplementing_1: "补充检索", supplementing_2: "再次补充检索", synthesizing: "综合分析",
  reviewing: "审查报告", revising: "修订报告", rendering: "生成文件",
};

export type ResearchStage = keyof typeof stages;
export const isResearchStage = (value: unknown): value is ResearchStage =>
  typeof value === "string" && Object.hasOwn(stages, value);
export const stageLabel = (value?: string) => isResearchStage(value) ? stages[value] : undefined;
