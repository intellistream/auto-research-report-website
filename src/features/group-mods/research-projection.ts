// Publication-only projections. A directory entry has enough data for all
// facets and its summary. Each evidence file is addressed independently.
import { mappedStages, researchAtlas, type ResearchMod } from "./research-atlas";
import { comparisonEntries, comparisonReviewedOn, researchComparisons } from "./research-comparisons";
import { researchTopicLinks } from "./research-topics";

function directoryMod(mod: ResearchMod) {
  const { id, displayName, subcategory, classification, people, team, registryStatus, summary } = mod;
  const record = researchComparisons.get(id);
  const comparison = record && {
    kind: record.kind,
    title: record.sources.find(source => source.decisive)?.label,
  };
  return {
    id, displayName, classification, subcategory, people, team, registryStatus, summary, comparison,
    topics: researchTopicLinks(id).topics,
    stages: mappedStages(id),
  };
}
export type DirectoryMod = ReturnType<typeof directoryMod>;

export function modDirectory() {
  const { asOf, categories, mods } = researchAtlas;
  const relations = new Map<string, string>();
  for (const { modId, sources } of researchComparisons.values()) {
    for (const { relationId } of sources) {
      if (!relationId) continue;
      if (relations.has(relationId) && relations.get(relationId) !== modId) {
        throw Error("Ambiguous MOD relation " + relationId);
      }
      relations.set(relationId, modId);
    }
  }
  return { asOf, categories, mods: mods.map(directoryMod), comparisonReviewedOn, relations: [...relations] };
}

export function modQuestions() {
  return comparisonEntries.map(({ modId, next, previousQuestion }) => ({ modId, next, previousQuestion }));
}

export function modDetail(mod: ResearchMod) {
  const { background, problem, idea, effect, scope, caveats, contribution, reviewDepth, sources, sourceDifference } = mod;
  return {
    profile: { background, problem, idea, effect, scope, caveats, contribution, reviewDepth, sources, sourceDifference },
    comparison: researchComparisons.get(mod.id),
    problems: researchTopicLinks(mod.id).problems,
  };
}
export type ModDetail = ReturnType<typeof modDetail>;
export type ModProfile = DirectoryMod & ModDetail["profile"];
