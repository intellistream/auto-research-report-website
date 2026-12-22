import { projectCommands } from "../features/reader/command-builder";
import { matchTerms } from "../features/reader/command-terms";
import { computeCommandSearchResults as compute } from "./command-results";

export function computeCommandSearchResults({ aclProblems, mods, ...input }:
  Omit<Parameters<typeof compute>[0], "commands" | "hits"> & {
    aclProblems: Parameters<typeof projectCommands>[0];
    mods: Parameters<typeof projectCommands>[1];
  }) {
  const { catalog, terms } = projectCommands(aclProblems, mods);
  const hits = new Set(input.category === "report" ? [] : matchTerms(terms, input.query, input.category));
  return compute({ ...input, commands: catalog, hits });
}
