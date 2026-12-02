import data from "./kv-reuse-data.json";
import { loadProblems } from "./aclgraph-analysis";

export const KV_PROBLEMS = loadProblems([data], "KV reuse");
export const KV_PATH = "/topics/kv-reuse";
export const KV_DESCRIPTION = "两个请求读取同一份手册，第二次能从哪里接着算？从单实例的精确前缀出发，讨论检查点、调度、副本路由、外部回载与文档片段修复。";

export const kvAnalysisLink = (problem: string) => KV_PATH + "?view=analysis&problem=" + problem;

export const kvCardLink = (problem: string, card: string) => kvAnalysisLink(problem) + "&card=" + encodeURIComponent(card);
