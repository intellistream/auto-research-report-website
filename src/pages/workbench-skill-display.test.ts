import { expect, it } from "vitest";
import { getResearchSkillDisplay, summarizeResearchQuestion } from "./workbench-skill-display";

it("distinguishes the four research skills with labels and icon identifiers", () => {
  const displays = ["paper_reading", "problem_definition", "method_design", "review_diagnosis"].map(getResearchSkillDisplay);
  expect(displays.map(display => display.label)).toEqual(["精读论文", "定义问题", "设计方法", "审稿诊断"]);
  expect(new Set(displays.map(display => display.icon)).size).toBe(4);
});

it.each(["deep_research", "future_skill", "__proto__", "constructor", "", null, undefined, 42])("uses a neutral fallback for %s", value => {
  expect(getResearchSkillDisplay(value)).toEqual({ label: "研究任务", icon: "file-text" });
});

it("compacts whitespace in a short question without claiming a finding", () => {
  expect(summarizeResearchQuestion("  KV 缓存\n有什么限制？  ")).toEqual({ preview: "KV 缓存 有什么限制？", expandable: false });
  expect(summarizeResearchQuestion(" \n ")).toEqual({ preview: "", expandable: false });
});

it("offers expansion only beyond the preview boundary and preserves Unicode code points", () => {
  expect(summarizeResearchQuestion("问".repeat(64))).toEqual({ preview: "问".repeat(64), expandable: false });
  const question = "🚀".repeat(65);
  expect(summarizeResearchQuestion(question)).toEqual({ preview: "🚀".repeat(64) + "…", expandable: true });
  expect(question).toHaveLength(130);
});
