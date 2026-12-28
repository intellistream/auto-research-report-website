import type { PaperIdentity } from "../../pages/workbench-research-contracts";

/** Mirrors research_contracts.parse_arxiv_id; a bare ID never implies v1. */
export function parseArxivId(value: string): PaperIdentity | null {
  if (typeof value !== "string" || value.length > 500) return null;
  let candidate = value.trim();
  if (/^arxiv:/i.test(candidate)) candidate = candidate.slice(6).trim();
  else if (candidate.includes("://")) {
    try {
      if (/[\\\u0000-\u0020\u007f]/.test(candidate)) return null;
      const url = new URL(candidate);
      const authority = candidate.slice(candidate.indexOf("://") + 3).split(/[/?#]/)[0].toLowerCase();
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port
        || !["arxiv.org", "www.arxiv.org", "export.arxiv.org"].includes(authority)) return null;
      // URL.pathname normalizes dot segments; the Python parser rejects them.
      const rawPath = candidate.slice(candidate.indexOf("/", candidate.indexOf("://") + 3)).split(/[?#]/)[0];
      const path = /^\/(?:abs|pdf|html)\/(.+)$/.exec(rawPath);
      if (!path) return null;
      candidate = path[1].replace(/\.pdf$/, "");
    } catch { return null; }
  }
  const match = /^((?:[0-9]{4}\.[0-9]{4,5}|[a-z][a-z.-]+\/[0-9]{7}))(?:v([1-9][0-9]*))?$/.exec(candidate);
  if (!match || match[0] !== candidate) return null;
  const version = match[2] ? Number(match[2]) : null;
  if (version !== null && (!Number.isInteger(version) || version > 2_147_483_647)) return null;
  return { arxivId: match[1], version, prKey: null, baseSha: null, headSha: null, checkedAt: null };
}

/** All declared identities must agree; never fix a conflict by choosing a URL. */
export function resolvePaperIdentity(values: readonly (string | undefined)[]): PaperIdentity | null {
  const identities = values.filter((value): value is string => !!value).map(parseArxivId);
  if (!identities.length || identities.some(identity => !identity)) return null;
  const declared = identities as PaperIdentity[];
  const ids = new Set(declared.map(identity => identity.arxivId));
  const versions = new Set(declared.flatMap(identity => identity.version === null ? [] : [identity.version]));
  if (ids.size !== 1 || versions.size > 1) return null;
  return { ...declared[0], version: versions.values().next().value ?? null };
}

export function matchesPaperIdentity(query: PaperIdentity, candidate: PaperIdentity): boolean {
  return candidate.arxivId === query.arxivId && (query.version === null || query.version === candidate.version);
}
