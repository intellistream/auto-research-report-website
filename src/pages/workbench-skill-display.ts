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

// Linear fallback for common extended graphemes. Buffer each cluster, then join
// once so a long combining-mark or ZWJ chain never causes quadratic copying.
function fallbackGraphemes(text: string) {
  const clusters: string[] = [];
  let cluster: string[] = [];
  let regionalCount = 0;
  let joinNext = false;
  for (const character of text) {
    const point = character.codePointAt(0)!;
    const regional = point >= 0x1f1e6 && point <= 0x1f1ff;
    const zwj = point === 0x200d;
    const extension = /\p{M}/u.test(character) || point === 0xfe0e || point === 0xfe0f
      || (point >= 0x1f3fb && point <= 0x1f3ff) || (point >= 0xe0100 && point <= 0xe01ef)
      || (point >= 0xe0020 && point <= 0xe007f);
    if (cluster.length && !extension && !zwj && !joinNext && !(regional && regionalCount % 2 === 1)) {
      clusters.push(cluster.join("")); cluster = []; regionalCount = 0;
    }
    cluster.push(character);
    if (zwj) joinNext = true;
    else if (!extension) joinNext = false;
    if (regional) regionalCount++;
    else if (!extension && !zwj) regionalCount = 0;
  }
  if (cluster.length) clusters.push(cluster.join(""));
  return clusters;
}

// This is a preview of the user's question, never a generated finding.
export function summarizeResearchQuestion(question: unknown) {
  const excerpt = typeof question === "string" ? question : "";
  const text = excerpt.replace(/\s+/gu, " ").trim();
  const characters = typeof Intl.Segmenter === "function"
    ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), part => part.segment)
    : fallbackGraphemes(text);
  const expandable = characters.length > 64;
  // Ordinary history returns at most 120 code points, not necessarily the full query.
  return { preview: expandable ? characters.slice(0, 64).join("").trimEnd() + "…" : text, expandable,
    excerpt, missing: !text, possiblyTruncated: Array.from(excerpt).length >= 120 };
}
