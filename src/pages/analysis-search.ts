import { findAclGraphCardById, type AclGraphProblem } from "./aclgraph-analysis";

export function resolveAclGraphSearch(query: URLSearchParams, problems: readonly AclGraphProblem[]) {
  const view = query.get("view");
  const part = query.get("part");
  const section = view === "analysis" || view === "report" || view === "evidence"
    || (view === null && (query.has("read") || Boolean(part?.startsWith("survey-"))))
    ? "analysis" : "guide";
  const normalizedParams = new URLSearchParams();
  for (const [key, value] of query) {
    if (/^utm_/i.test(key)) normalizedParams.append(key, value);
  }
  let problemId: string | undefined;
  let cardId: string | undefined;
  if (section === "analysis") {
    normalizedParams.set("view", "analysis");
    const rawCard = query.get("card");
    const entry = rawCard ? findAclGraphCardById(rawCard, problems) : undefined;
    const rawProblem = query.get("problem");
    problemId = entry?.problem.id ?? (problems.some(problem => problem.id === rawProblem) ? rawProblem ?? undefined : undefined);
    cardId = entry?.card.id;
    if (problemId) normalizedParams.set("problem", problemId);
    if (cardId) normalizedParams.set("card", cardId);
    if (query.get("panel") === "materials") {
      normalizedParams.set("panel", "materials");
      if (query.get("q")) normalizedParams.set("q", query.get("q")!);
      if (["paper", "pr"].includes(query.get("kind") ?? "")) normalizedParams.set("kind", query.get("kind")!);
    }
  }
  return { section, problemId, cardId, normalizedParams, needsNormalize: normalizedParams.toString() !== query.toString() };
}
