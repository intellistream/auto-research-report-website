import { normalizeTerms } from "../../navigation-terms";
import stageNames from "../../inference-stages.json";
import type { IndexedPR } from "../../pages/InferenceMap";

const normalized = (s: string) => normalizeTerms(s).replace(/[-_\u2010-\u2015\s]+/g, " ").trim();
export function matchCommandPR(item: IndexedPR, query: string, aliases = [item]) {
  if (!query.trim()) return true;
  const needle = normalized(query);
  const prNum = item.workId.split("#").at(-1) ?? "";
  const repo = item.workId.includes("vllm-ascend") ? "vllm-ascend ascend 昇腾" : "vllm upstream";
  const stage = stageNames[item.stage as keyof typeof stageNames] ?? item.stage;
  const titles = aliases.flatMap(row => [row.title, row.originalTitle, row.searchText]);
  return !!needle && normalized([...titles, prNum, item.day, repo, stage, item.number].join(" ")).includes(needle);
}
