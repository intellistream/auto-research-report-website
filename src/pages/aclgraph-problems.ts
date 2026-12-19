import problems12 from "./aclgraph-data/problems-1-2.json";
import problems34 from "./aclgraph-data/problems-3-4.json";
import problems56 from "./aclgraph-data/problems-5-6.json";
import { loadProblems } from "./aclgraph-analysis";

export const ACLGRAPH_PROBLEMS = loadProblems([problems12, problems34, problems56]);
