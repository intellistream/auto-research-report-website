import inferenceStageNames from "../../inference-stages.json";
import type { ResearchTeam } from "./research-atlas";
import type { DirectoryMod } from "./research-projection";

export const comparisonLabels = {
  direct: "直接机制对照",
  provenance: "上游来源或迁移",
  context: "局部参照",
  no: "暂未建立对照",
} as const;

export type ComparisonStatus = keyof typeof comparisonLabels;
export const comparisonDescriptions: Record<ComparisonStatus, string> = {
  direct: "双方材料能定位到同一决策点或实现边界，可以核对触发条件、操作对象和动作。",
  provenance: "可以追溯采用的算法或上游实现，并说明继承内容、适配增量和已有验证。",
  context: "材料可用于理解相邻阶段、接口或同类瓶颈，可比范围以本条说明为准。",
  no: "现有材料还无法确认关键规则或实际实现，可查看已核对的来源和缺项。",
};
export const comparisonTypes = Object.keys(comparisonLabels) as ComparisonStatus[];

export function countResearchComparisons(mods: readonly DirectoryMod[]) {
  const counts: Record<ComparisonStatus, number> = { direct: 0, provenance: 0, context: 0, no: 0 };
  for (const { comparison } of mods) {
    if (comparison) counts[comparison.kind]++;
  }
  return counts;
}

export function researchStage(query: URLSearchParams) {
  const key = query.get("stage") ?? "";
  return Object.hasOwn(inferenceStageNames, key) ? key as keyof typeof inferenceStageNames : null;
}

export const researchTeamLabels: Record<ResearchTeam, string> = {
  ours: "张书豪组",
  other: "其他老师组",
  unknown: "归属未确认",
};

export const researchStatusLabels: Record<string, string> = {
  repository_claimed: "仅仓库声明",
  implemented: "已实现并登记", implemented_restricted: "已实现，条件受限", supported: "已支持",
  qualification_pending: "待验证", pending: "待接入", experimental: "实验性",
  research: "研究中", incubating: "孵化中", external: "外部系统", retired: "已退役",
};

export function isResearchAtlasRoute(pathname: string, query: URLSearchParams) {
  if (!/^\/group-mods\/?$/.test(pathname)) return false;
  if (["research", "research-community"].includes(query.get("view") ?? "")) return true;
  return !["snapshot", "view", "question", "stage", "kind", "relationStatus", "q", "mod", "review", "status"].some(key => query.has(key))
    && (!query.has("relation") || query.has("researchMod"));
}

export function filterResearchMods(
  mods: readonly DirectoryMod[], query: URLSearchParams, matches?: ReadonlySet<string>,
) {
  const stage = researchStage(query);
  const team = query.get("team");
  const status = query.get("registryStatus");
  const category = query.get("category");
  return mods.filter(mod =>
    (!stage || mod.stages.includes(stage))
    && (!team || mod.team === team)
    && (!category || mod.classification === category)
    && (!status || mod.registryStatus === status)
    && (!matches || matches.has(mod.id))
  );
}

export function researchHref(query: URLSearchParams, updates: Record<string, string | null>) {
  const next = new URLSearchParams(query);
  for (const [key, value] of Object.entries(updates)) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return "/group-mods" + (next.size ? "?" + next.toString() : "");
}

export function researchDirectoryQuery(query: URLSearchParams) {
  const directory = query.get("directory");
  if (directory === null) return new URLSearchParams({ view: "research-community" });
  const state = new URLSearchParams(directory);
  for (const key of [...state.keys()]) {
    if (!["view", "stage", "category", "team", "search", "registryStatus", "comparison", "page"].includes(key)) state.delete(key);
  }
  if (!researchStage(state)) state.delete("stage");
  if (!["research", "research-community"].includes(state.get("view") ?? "")) state.delete("view");
  return state;
}
