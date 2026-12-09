import type { AgentSkillName } from "./workbench-agent-contracts";

export const AGENT_SKILL_LABELS: Record<AgentSkillName, string> = {
  auto_retrieval: "自动检索", feedback_lookup: "查询我的反馈",
  kb_decision_search: "检索知识库", report_section_reader: "阅读报告章节", public_daily_search: "检索公开日报",
  research_query: "深度研究", decompose_report: "拆解报告", compare_reports: "跨报告对比", note_lookup: "检索笔记",
};

export function normalizeRequestedSkill(value: unknown): AgentSkillName | null {
  return typeof value === "string" && Object.hasOwn(AGENT_SKILL_LABELS, value) ? value as AgentSkillName : null;
}
