/** Display-only projections. Canonical text and JSON Pointers remain untouched. */
const LABELS: Record<string, string> = {
  Abstract: "摘要", "Research Questions": "研究问题", Intro: "引言", Summary: "研究结论", TLDR: "核心结论",
  "Scope Summary": "研究范围", Methodology: "研究方法", Limitations: "局限与不足", "Coverage Notice": "覆盖说明",
  Taxonomy: "问题与方法分类", "Research Gaps": "待验证问题", "PR Progress": "PR 进展", Papers: "相关论文",
  "Pull Requests": "相关 PR", References: "参考文献", "Evidence Details": "证据详情", "Pending Evidence": "待补证据",
  problem: "研究问题", optimization: "优化方法", effects_and_limits: "效果与边界", evidenceLevel: "证据依据",
  relevanceReason: "相关原因", relevance: "相关程度", observation: "已有观察", question: "待验证问题", validation: "验证方法",
  scope: "研究范围", searchDate: "检索日期", searchStrategy: "检索策略", synthesis: "综合方法",
  inclusionCriteria: "纳入标准", exclusionCriteria: "排除标准", approach: "方法", tradeoff: "权衡",
  description: "说明", abstract: "摘要", summary: "摘要", body: "内容", authors: "作者", venue: "发表平台",
  year: "年份", triage: "筛选结果", "triage.relevance": "相关程度", "triage.reason": "原因", reason: "原因", status: "状态", state: "状态", event: "进展类型",
  eventAt: "进展时间", evidence: "证据", findings: "发现", conclusion: "结论", results: "结果",
};
const ENUMS: Record<string, string> = {
  direct: "直接相关", related: "相关背景", excluded: "不相关", pending: "待核查", hypothesis: "待验证假设",
  reviewed: "已审阅", open: "进行中", closed: "已关闭", merged: "已合并", updated: "最近更新", pr: "PR",
};
export function reportLabel(value: string): string { return Object.hasOwn(LABELS, value) ? LABELS[value] : value; }
export function reportValue(value: string): string { return Object.hasOwn(ENUMS, value) ? ENUMS[value] : value; }

export function reportDisplayTitle(title: string | undefined, query?: string): string {
  const clean = (title ?? "研究报告").replace(/\s*·\s*研究调研报告\s*$/u, "").trim();
  if (Array.from(clean).length <= 36 || (query && clean !== query.trim())) return clean || "研究报告";
  // Use a deterministic excerpt of the question; never invent a generated conclusion.
  return Array.from(clean).slice(0, 32).join("").replace(/[，,。；;：:\s]+$/u, "") + "…";
}

export type ReportDisplayReplacement = { start: number; end: number; text: string };
export function reportDisplayReplacements(text: string): ReportDisplayReplacement[] {
  const replacements: ReportDisplayReplacement[] = [];
  for (const match of text.matchAll(/([A-Za-z_][\w.]*): /g)) {
    const start = match.index!;
    if (start > 0 && text[start - 1] !== "\n" && !["; ", ": "].includes(text.slice(start - 2, start))) continue;
    const label = reportLabel(match[1]);
    if (label !== match[1]) replacements.push({ start, end: start + match[1].length + 2, text: `${label}：` });
    const valueStart = start + match[0].length;
    const rawValue = text.slice(valueStart).split(/\n|; /, 1)[0];
    const value = reportValue(rawValue);
    if (value !== rawValue) replacements.push({ start: valueStart, end: valueStart + rawValue.length, text: value });
  }
  if (!replacements.length && reportValue(text) !== text) replacements.push({ start: 0, end: text.length, text: reportValue(text) });
  return replacements;
}
