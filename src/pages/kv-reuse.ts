import data from "./kv-reuse-data.json";
import { loadProblems } from "./aclgraph-analysis";

export const KV_PROBLEMS = loadProblems([data]);
export const KV_PATH = "/topics/kv-reuse";
export const KV_DESCRIPTION = "两个请求读取同一份手册，第二次能省下哪些计算？沿四类研究问题，理解共享边界、取回成本与多副本调度。";

export const kvAnalysisLink = (problem: string) => KV_PATH + "?view=analysis&problem=" + problem;

export const kvCardLink = (problem: string, card: string) => kvAnalysisLink(problem) + "&card=" + encodeURIComponent(card);
