// Executed by Vite. Split small, navigable labels from large search-only
// evidence. All terms and destinations come from one version of each source.
import { formatRepositoryLabel, getAclGraphAnalysisStats, getAclGraphCardEntries, type AclGraphProblem } from "../../pages/aclgraph-analysis";
import { ACLGRAPH_PROBLEMS } from "../../pages/aclgraph-problems";
import { pdProblems } from "../../pages/pd-disaggregation-data";
import { topicPaperRecords } from "./paper-lookup";
import { rsiAnalysisPath, rsiProblems } from "../../pages/rsi-analysis";
import { DISTRIBUTED_PARALLEL_PATH, DISTRIBUTED_PARALLEL_PROBLEMS } from "../../pages/distributed-parallel";
import { KV_DESCRIPTION, KV_PATH, KV_PROBLEMS, kvAnalysisLink, kvReadingPath } from "../../pages/kv-reuse";
import { researchCategories, researchOrder } from "../../pages/kv-research-reading";
import { normalizeTerms, sources } from "../../navigation-terms";
import { mergeResearchSearch, modSearchText } from "../group-mods/full-mod-search";
import { researchAtlas, researchSearchText } from "../group-mods/research-atlas";
import { comparisonSearchText } from "../group-mods/research-search";
import type { ModSearch } from "../group-mods/types";
import type { CommandTerms } from "./command-terms";

// Keep evidence locations and numeric identifiers searchable. JSON keys,
// escapes and delimiters are serialization details, not research evidence.
function evidenceText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  return value && typeof value === "object" ? Object.values(value).map(evidenceText).join("\n") : "";
}

export function compileCommands(legacy: ModSearch[]) {
  return projectCommands(ACLGRAPH_PROBLEMS, mergeResearchSearch(researchAtlas, legacy, comparisonSearchText));
}

export function projectCommands(problems: readonly AclGraphProblem[], mods: ModSearch[]) {
  const terms: CommandTerms = { topic: {}, pr: {}, mod: {}, directory: {} };
  const acl = problems.map(({ id, index, title, shortTitle, gap, papers, prs }) => {
    terms.topic["acl:" + id] = normalizeTerms([id, title, shortTitle, ...Object.values(gap),
      ...papers.flatMap(card => [card.title, card.summaryLine]),
      ...prs.flatMap(card => [card.title, card.displayTitle, card.summaryLine, String(card.number), "#" + card.number]),
    ].join(" "));
    return { id, index, title, shortTitle };
  });
  const { problems: count, papers, prs } = getAclGraphAnalysisStats(problems);
  const rsi = getAclGraphCardEntries(rsiProblems).flatMap(({ problem, card }) => {
    if (card.kind !== "paper") return [];
    terms.topic["rsi:" + card.id] = normalizeTerms([card.title, card.id, card.arxivId, card.url, card.summaryLine].join("\n"));
    return [{ id: card.id, title: card.title, subtitle: card.summaryLine, to: rsiAnalysisPath(problem.id, card.id) }];
  });
  const kv = KV_PROBLEMS.map(problem => {
    terms.topic["kv:" + problem.id] = normalizeTerms([problem.title, problem.shortTitle, problem.id,
      ...problem.papers.map(p => p.title), ...problem.prs.flatMap(pr => [String(pr.number), pr.displayTitle]),
    ].join(" "));
    return { id: problem.id, title: problem.shortTitle, subtitle: problem.title, to: kvAnalysisLink(problem.id) };
  });
  const parallel = DISTRIBUTED_PARALLEL_PROBLEMS.map(({ id, title, shortTitle, papers, prs, ...description }) => {
    // Index evidence text once. The parent matches any of its children.
    terms.topic["parallel:" + id] = normalizeTerms(evidenceText({ id, title, shortTitle, ...description }));
    const cards = [...papers, ...prs].map(card => {
      const key = "card:" + id + "/" + card.id;
      const params = new URLSearchParams({ view: "analysis", problem: id, card: card.id });
      terms[card.kind === "paper" ? "topic" : "pr"][key] = normalizeTerms(evidenceText(card));
      const common = { key, id: card.id, summaryLine: card.summaryLine, to: DISTRIBUTED_PARALLEL_PATH + "?" + params };
      if (card.kind === "paper") return { ...common, kind: card.kind, title: card.title } as const;
      const tone = card.repository.endsWith("/vllm-ascend") ? "ascend" : card.repository === "vllm-project/vllm" ? "vllm" : "topic";
      const repository = tone === "ascend" ? sources.ascend.name : tone === "vllm" ? "vLLM" : formatRepositoryLabel(card.repository);
      return { ...common, kind: card.kind, prId: card.prId, displayTitle: card.displayTitle,
        title: card.repository + " #" + card.number + " · " + card.displayTitle, badge: repository + " #" + card.number, tone } as const;
    });
    return { id, title, shortTitle, cards };
  });
  for (const mod of researchAtlas.mods) {
    terms.directory[mod.id] = researchSearchText(researchAtlas, mod, comparisonSearchText);
  }
  const suggestions = mods.map(mod => {
    terms.mod["mod:" + mod.componentId] = normalizeTerms(modSearchText(mod));
    const { componentId, displayName, problemSummary, eligibilityLabel, href } = mod;
    return { componentId, displayName, problemSummary, eligibilityLabel, href };
  });
  const catalog = {
    papers: [
      ...topicPaperRecords(problems, "/topics/aclgraph", "ACL Graph"),
      ...topicPaperRecords(pdProblems, "/topics/pd-disaggregation", "PD 分离"),
    ],
    acl, stats: { problems: count, papers, prs }, rsi, kv, kvDescription: KV_DESCRIPTION, kvPath: KV_PATH,
    readings: Object.fromEntries(researchOrder.flatMap(key =>
      researchCategories[key].papers.map(([name]) => [name, kvReadingPath(name)]))),
    parallel, parallelPath: DISTRIBUTED_PARALLEL_PATH, mods: suggestions,
  };
  return { catalog, terms };
}

export type CommandCatalog = ReturnType<typeof projectCommands>["catalog"];
