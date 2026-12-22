import { Activity, BookOpen, Box, Columns2, Compass, Database, Layers, LayoutDashboard, SlidersHorizontal, TrendingUp } from "lucide-react";
import { usesPaths } from "../reader/links";

export const sections = [
  { key: "home", title: "负载概览", icon: LayoutDashboard },
  { key: "instances", title: "负载库", icon: Layers, group: "探索" },
  { key: "library", title: "数据集", icon: Database },
  { key: "catalog", title: "优化方向", icon: Compass },
  { key: "factors", title: "负载因素", icon: SlidersHorizontal },
  { key: "growth", title: "负载演进", icon: TrendingUp },
  { key: "recipe", title: "构造负载", icon: Box, group: "实验" },
  { key: "report", title: "分析流量", icon: Activity },
  { key: "runs", title: "实验记录", icon: Columns2 },
  { key: "guide", title: "安装与 MCP", icon: BookOpen },
];

export function workspacePath(route = "") {
  // A package ID can itself contain slashes. Use a reversible path segment
  // on the server, where encoded path separators are intentionally blocked.
  const path = usesPaths() ? route.replaceAll("~", "~~").replaceAll("%", "~") : route;
  return !route || route === "home" ? "/workloads" : "/workloads/" + path;
}

export function workspaceRoute(path: string) {
  const route = path.replace(/^\/workloads\/?/, "").replace(/\/$/, "") || "home";
  return usesPaths() ? route.replace(/~~|~(?=[a-f0-9]{2})/gi, token => token === "~~" ? "~" : "%") : route;
}

export function activeSection(key: string) {
  if (["profiles", "papers", "media"].includes(key)) return "library";
  if (["history", "quantity"].includes(key)) return "catalog";
  if (key === "analysis") return "report";
  if (key === "preview") return "recipe";
  return sections.some(s => s.key === key) ? key : "instances";
}

export const pools = ["GSM8K", "LOCOMO", "LONGALPACA", "LONGBENCH", "NATURALQUESTIONS", "XLSUM", "HUMANEVAL", "MBPP", "BIGCODEBENCH", "DS1000", "REPOBENCH", "XSUM"];
const names: Record<string, string> = {
  LONGBENCH: "LongBench", LOCOMO: "LoCoMo", LONGALPACA: "LongAlpaca", HUMANEVAL: "HumanEval",
  MMLU_PRO: "MMLU-Pro", HLE_VERIFIED: "HLE-Verified", SWE_BENCH_PRO: "SWE-bench Pro",
  TERMINAL_BENCH_2_1: "Terminal-Bench 2.1",
  XSUM: "XSum", NATURALQUESTIONS: "Natural Questions", DOCVQA: "DocVQA", FRONTIERSCIENCE: "FrontierScience",
};
export const sourceName = (source: string) => names[source] ?? source;
