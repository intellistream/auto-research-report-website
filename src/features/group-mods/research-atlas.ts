import { normalizeTerms } from "../../navigation-terms";
import mapping from "../../../data/group-research/inference-stage-mapping.v1.json";
import document from "../../../data/group-research/research-atlas.v1.json";

export type ResearchTeam = "ours" | "other" | "unknown";
export type ResearchSource = { url?: string; role: string; availability: string };
export type ResearchMod = {
  id: string;
  displayName: string;
  englishName: string;
  classification: string;
  subcategory: string;
  background: string;
  problem: string;
  idea: string;
  effect: string;
  scope: string;
  caveats: string;
  contribution: string;
  people: string;
  team: ResearchTeam;
  reviewDepth: string;
  sourceDifference: string;
  primaryMaterial: boolean;
  registryStatus: string;
  summary: { problem: string; idea: string; result: string; interpretation: string; conditions: string };
  effectHighlight: string;
  legacyAvailable: boolean;
  sources: ResearchSource[];
};
export type ResearchAtlas = {
  schemaVersion: number;
  asOf: string;
  categories: { id: string; name: string; english: string; description: string }[];
  mods: ResearchMod[];
};

export const researchAtlas = document as ResearchAtlas;

const stageMap = new Map<string, readonly string[]>(Object.entries(mapping.mods).map(([id, item]) => [id, item.stages]));
export function mappedStages(id: string) {
  return stageMap.get(id) ?? [];
}

export function researchSearchText(atlas: ResearchAtlas, mod: ResearchMod, comparisonText?: (id: string) => string) {
  return normalizeTerms([mod.id, mod.displayName, mod.englishName, mod.classification, atlas.categories.find(c => c.id === mod.classification)?.name, mod.subcategory, mod.background, mod.problem, mod.idea, mod.people, mod.contribution, mod.effect, ...Object.values(mod.summary), comparisonText?.(mod.id)].join(" "));
}
