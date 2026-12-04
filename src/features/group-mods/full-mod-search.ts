import { useEffect, useState } from "react";
import { useModSearchIndex } from "./search";
import type { ModSearch } from "./types";

export function mergeResearchSearch(atlas: typeof import("./research-atlas").researchAtlas, current: ModSearch[]): ModSearch[] {
 const existing = new Map(current.map(mod => [mod.componentId, mod]));
 return atlas.mods.map(mod => {
  const prior = existing.get(mod.id);
  return {
   ...prior,
   componentId: mod.id,
   displayName: mod.displayName,
   aliases: [mod.id, mod.englishName, mod.classification, mod.subcategory, mod.idea, mod.contribution, ...(prior?.aliases ?? [])],
   problemSummary: mod.summary.problem,
   maintainerNames: [mod.people, ...(prior?.maintainerNames ?? [])],
   stageIds: prior?.stageIds ?? [],
   eligibilityLabel: atlas.categories.find(c => c.id === mod.classification)?.name ?? mod.classification,
   href: "/group-mods?researchMod=" + encodeURIComponent(mod.id),
  };
 });
}
export function useFullModSearchIndex(enabled: boolean) {
 const legacy = useModSearchIndex(enabled);
 const [atlas, setAtlas] = useState<typeof import("./research-atlas").researchAtlas>();
 const [error, setError] = useState<string>();
 useEffect(() => {
  if (!enabled) return;
  let active = true;
  import("./research-atlas")
   .then(module => { if (active) setAtlas(module.researchAtlas); })
   .catch(reason => { if (active) setError(String(reason.message)); });
  return () => { active = false; };
 }, [enabled]);
 return {
  data: atlas ? { modSearchIndex: mergeResearchSearch(atlas, legacy.data?.modSearchIndex ?? []) } : undefined,
  error,
 };
}
