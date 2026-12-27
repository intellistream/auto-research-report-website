import { NATURE_SKILLS, isNatureSkill } from "./workbench-agent-skills";

// Icon names keep this module usable by any frontend view without React or DOM.
const skillIcons = {
  paper_reading: "book-open",
  problem_definition: "scan-search",
  method_design: "flask-conical",
  review_diagnosis: "clipboard-check",
} as const;

export function getResearchSkillDisplay(skillKey: unknown) {
  return isNatureSkill(skillKey)
    ? { label: NATURE_SKILLS[skillKey].label, icon: skillIcons[skillKey] }
    : { label: "研究任务", icon: "file-text" as const };
}

// This is a preview of the user's question, never a generated finding.
export function summarizeResearchQuestion(question: string) {
  const text = question.replace(/\s+/gu, " ").trim();
  const characters = Array.from(text);
  const expandable = characters.length > 64;
  return { preview: expandable ? characters.slice(0, 64).join("").trimEnd() + "…" : text, expandable };
}
