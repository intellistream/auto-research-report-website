import { normalizeTerms } from "../../navigation-terms";

export type SearchCategory = "all" | "pr" | "report" | "topic" | "mod";
export type CommandScope = Exclude<SearchCategory, "report"> | "directory";
export type CommandTerms = Record<"topic" | "pr" | "mod" | "directory", Record<string, string>>;

// Used only for a local preview or the static mirror. The main site queries
// the sealed server index and receives matching IDs, never the term tables.
export function termGroups(scope: CommandScope): (keyof CommandTerms)[] {
  if (scope === "all") return ["topic", "pr", "mod"];
  if (scope === "topic") return ["topic", "pr"];
  return [scope];
}

export function matchTerms(terms: Partial<CommandTerms>, raw: string, scope: CommandScope) {
  const full = normalizeTerms(raw.trim());
  if (!full) return [];
  const needle = full.replace(/^#\s*/, "");
  const keys: string[] = [];
  if (scope === "directory") {
    const words = full.split(/\s+/);
    for (const [id, text] of Object.entries(terms.directory ?? {})) {
      if (words.every(word => text.includes(word))) keys.push(id);
    }
    return keys;
  }
  for (const group of termGroups(scope)) {
    const token = group === "mod" ? full : needle;
    if (token) for (const [id, text] of Object.entries(terms[group] ?? {})) {
      if (text.includes(token)) keys.push(id);
    }
  }
  return keys;
}
