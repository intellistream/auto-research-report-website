import type { ModSearch } from "./types";

export function mergeResearchSearch(atlas: typeof import("./research-atlas").researchAtlas, current: ModSearch[], comparisonText: (id: string) => string): ModSearch[] {
 const existing = new Map(current.map(mod => [mod.componentId, mod]));
 return atlas.mods.map(mod => {
  const prior = existing.get(mod.id);
  return {
   ...prior,
   componentId: mod.id,
   displayName: mod.displayName,
   aliases: [mod.id, mod.englishName, mod.classification, mod.subcategory, mod.idea, mod.contribution, comparisonText(mod.id), ...(prior?.aliases ?? [])],
   problemSummary: mod.summary.problem,
   maintainerNames: [mod.people, ...(prior?.maintainerNames ?? [])],
   stageIds: prior?.stageIds ?? [],
   eligibilityLabel: atlas.categories.find(c => c.id === mod.classification)?.name ?? mod.classification,
   href: "/group-mods?researchMod=" + encodeURIComponent(mod.id),
  };
 });
}

export function modSearchText(m: ModSearch) {
  return [m.displayName, m.eligibilityLabel, ...m.aliases, m.problemSummary, ...m.maintainerNames, ...(m.relatedWorks ?? [])].join(" ");
}
