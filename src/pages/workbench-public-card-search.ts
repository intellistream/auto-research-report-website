import { normalizeTerms } from "../navigation-terms";
import type { PublicCardEvidence } from "../features/reader/public-card-evidence";
import { loadCardEvidence } from "./public-project-evidence";

export type PublicCardCatalog = { version: string; cards: PublicCardEvidence[] };
const hashPattern = /^[a-f0-9]{64}$/;
/** Read the sealed public card catalog only when the basket picker opens. */
export async function loadPublicCardCatalog(signal: AbortSignal): Promise<PublicCardCatalog> {
  const response = await fetch(`${import.meta.env.BASE_URL}card-evidence/index.json`, { signal, credentials: "omit", cache: "no-store", redirect: "error" });
  if (!response.ok) throw Error("公开论文目录暂不可用");
  let index: { version?: unknown; sourceKeys?: unknown };
  try { index = await response.json(); } catch { throw Error("公开论文目录不可用"); }
  if (!index || typeof index !== "object" || typeof index.version !== "string" || !hashPattern.test(index.version)
    || !Array.isArray(index.sourceKeys)) throw Error("公开论文目录不可用");
  const active = new Set(index.sourceKeys.filter((key: unknown): key is string => typeof key === "string"));
  const cards = await loadCardEvidence(index.version, signal);
  return { version: index.version, cards: cards.filter(card => active.has(card.sourceKey)) };
}
/** The backend rejects an arXiv card without an explicit version; publisher cards keep an unknown version. */
export function canPinPublicCard(card: Pick<PublicCardEvidence, "paperIdentity">) {
  return !(card.paperIdentity.arxivId && card.paperIdentity.version === null);
}
export function searchPublicCards<T extends Pick<PublicCardEvidence, "title" | "sourceKey" | "url" | "paperIdentity" | "content">>(
  cards: readonly T[], raw: string,
): T[] {
  const terms = normalizeTerms(raw.normalize("NFKC")).split(/\s+/).filter(Boolean);
  if (!terms.length) return [...cards];
  return cards.filter(card => {
    const { arxivId, version, prKey } = card.paperIdentity;
    const text = normalizeTerms([
      card.title, card.sourceKey, card.url, card.paperIdentity.arxivId ?? "", prKey ?? "",
      ...(arxivId ? [`arxiv:${arxivId}`, version === null ? "" : `arxiv:${arxivId}v${version}`, version === null ? "" : `${arxivId}v${version}`] : []),
      ...(card.content?.paragraphs ?? []),
    ].join(" "));
    return terms.every(term => text.includes(term));
  });
}
