import problems12 from "./aclgraph-data/problems-1-2.json";
import problems34 from "./aclgraph-data/problems-3-4.json";
import problems56 from "./aclgraph-data/problems-5-6.json";
import * as analysis from "./topic-analysis-model";
import type { AclGraphProblem } from "./topic-analysis-model";
export * from "./topic-analysis-model";

export const ACLGRAPH_PROBLEMS = analysis.loadProblems([problems12, problems34, problems56]);
export function getAclGraphProblems(): readonly AclGraphProblem[] { return ACLGRAPH_PROBLEMS; }
export function getAclGraphProblemById(id: string) {
  return ACLGRAPH_PROBLEMS.find(problem => problem.id === id);
}

export function getAclGraphCardEntries(problems: readonly AclGraphProblem[] = ACLGRAPH_PROBLEMS) {
  return analysis.getAclGraphCardEntries(problems);
}

export function findAclGraphCardById(cardId: string, problems: readonly AclGraphProblem[] = ACLGRAPH_PROBLEMS) {
  return analysis.findAclGraphCardById(cardId, problems);
}

export function getAdjacentAclGraphCards(cardId: string, problems: readonly AclGraphProblem[] = ACLGRAPH_PROBLEMS) {
  return analysis.getAdjacentAclGraphCards(cardId, problems);
}

export function getAclGraphAnalysisStats(problems: readonly AclGraphProblem[] = ACLGRAPH_PROBLEMS) {
  return analysis.getAclGraphAnalysisStats(problems);
}
