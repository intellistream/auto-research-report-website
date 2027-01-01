import { describe, expect, it } from "vitest";
import { ACLGRAPH_PROBLEMS } from "./aclgraph-problems";
import { pdProblems } from "./pd-disaggregation-data";
import { publicCardCatalog } from "../features/reader/public-card-evidence";
import { canPinPublicCard, searchPublicCards } from "./workbench-public-card-search";

const catalog = publicCardCatalog({ aclgraph: ACLGRAPH_PROBLEMS, "pd-disaggregation": pdProblems });

describe("public card catalog search", () => {
  it("finds paper cards by title, arXiv id, version and keyword", () => {
    const paper = catalog.cards.find(card => card.sourceKey === "card:aclgraph:p1:paper-freetoken2026")!;
    expect(paper.paperIdentity).toMatchObject({ arxivId: "2608.16157", version: 1 });
    for (const query of ["FreeToken", "freetoken bandwidth", "2608.16157", "2608.16157v1", "arxiv:2608.16157v1"]) {
      expect(searchPublicCards(catalog.cards, query)).toContain(paper);
    }
    expect(searchPublicCards(catalog.cards, "no-such-card-xyz")).toEqual([]);
  });
  it("finds PR cards by repository, PR number and link", () => {
    const pr = catalog.cards.find(card => card.sourceKey === "card:aclgraph:p1:pr-vllm-66523")!;
    expect(pr.paperIdentity).toMatchObject({ arxivId: null, version: null, prKey: "vllm-project/vllm#66523" });
    for (const query of ["vllm-project/vllm#66523", "66523", "vllm-project/vllm", pr.url]) {
      expect(searchPublicCards(catalog.cards, query)).toContain(pr);
    }
  });
  it("blocks arXiv cards without a fixed version but keeps publisher cards pin-able", () => {
    const paper = catalog.cards.find(card => card.sourceKey === "card:aclgraph:p1:paper-freetoken2026")!;
    expect(canPinPublicCard(paper)).toBe(true);
    const pr = catalog.cards.find(card => card.paperIdentity.prKey)!;
    expect(canPinPublicCard(pr)).toBe(true);
    expect(canPinPublicCard({ paperIdentity: { ...paper.paperIdentity, version: null } })).toBe(false);
    expect(canPinPublicCard({ paperIdentity: { arxivId: null, version: null, prKey: null, baseSha: null, headSha: null, checkedAt: null } })).toBe(true);
  });
});
