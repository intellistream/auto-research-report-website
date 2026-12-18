import type { ModSearch } from "./types";

export const swarmEvolve: ModSearch = {
  componentId: "swarmevolve",
  href: "/group-mods/swarmevolve",
  displayName: "SwarmEvolve",
  aliases: ["潜空间多分支搜索", "自进化搜索", "rollout", "GDN", "KV", "Decode", "循环生成", "运行时 MOD"],
  problemSummary: "让同一模型并行探索多种解题思路，筛选分支后生成候选程序，再用评分结果指导下一轮搜索。",
  maintainerNames: ["Adr1anZheng"],
  stageIds: ["decode"],
  eligibilityLabel: "组内提交",
};
