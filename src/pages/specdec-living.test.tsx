import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import actualIndex from "../../public/word-reports/topics.json";
import TopicPages, { type Topic, type TopicIndex } from "./TopicPages";
import TopicResearchReport from "./TopicResearchReport";
import { specDecProblems, specDecBaselineSources, specDecRelevance } from "./specdec-analysis";
import { specDecEvidence } from "./specdec-evidence";
import { filterSpecDecProblems, findSpecDecEntry } from "./SpecDecAnalysis";

const index = actualIndex as unknown as TopicIndex;
const spec = index.topics.find(item => item.id === "speculative-decoding") as Topic;
function render(path: string): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/topics/:topicId" element={<TopicPages index={index} />} /></Routes>
  </MemoryRouter>);
}

describe("SpecDec novice-to-research reading contract", () => {
  it("does not publish retired manuscript or report metadata", () => {
    expect(spec.academicPaper).toBeUndefined();
    expect(spec.report).toBeUndefined();
    expect(spec.survey).toBeUndefined();
    expect(spec.candidateBaseline?.length).toBeGreaterThan(0);
    expect(spec.archivedSurvey?.reportVersion).toMatch(/^[a-f0-9]{64}$/);
    const historical = render("/topics/speculative-decoding?view=report&version=" + spec.archivedSurvey!.reportVersion);
    expect(historical).not.toContain('id="specdec-start"');
  });

  it("resolves deep links from live evidence, including escaped identifiers", () => {
    const guide = render("/topics/speculative-decoding");
    for (const { id } of specDecProblems) expect(guide).toContain("view=analysis&amp;problem=" + id);
    expect(guide).not.toMatch(/view=(paper|report)/);
    const analysis = render("/topics/speculative-decoding?view=analysis");
    expect(analysis).toContain("view=evidence");
    expect(analysis).not.toMatch(/view=(paper|report)/);
    const cards = specDecProblems.flatMap(problem => problem.evidence.map(card => ({ problem, card })));
    for (const kind of ["pr", "paper"] as const) {
      const { problem, card } = cards.find(row => row.card.kind === kind && row.card.id)!;
      const params = new URLSearchParams({ view: "analysis", problem: problem.id, card: card.id! });
      const detail = render("/topics/speculative-decoding?" + params);
      expect(detail).toContain("<dialog");
      expect(detail).toContain(card.href);
      expect(render("/topics/speculative-decoding?" + new URLSearchParams({ card: card.id! }))).toContain("<dialog");
      expect(findSpecDecEntry("invalid", card.id!)?.card.id).toBe(card.id);
      const results = filterSpecDecProblems(kind, card.id!).flatMap(row => row.evidence);
      expect(results.some(item => item.id === card.id)).toBe(true);
      expect(results.every(item => item.kind === kind)).toBe(true);
    }
    expect(new Set(filterSpecDecProblems("all", "＃７０１９１").flatMap(row => row.evidence.map(card => card.id)))).toEqual(new Set(["vllm#70191"]));
    expect(findSpecDecEntry(null, "missing")).toBeUndefined();
    expect(filterSpecDecProblems("all", "nonexistent-xyz987")).toHaveLength(0);
  });

  it("keeps canonical IDs, evidence links and source boundaries consistent", () => {
    const all = specDecProblems.flatMap(problem => problem.evidence);
    const ids = new Set(all.map(card => card.id));
    expect(ids.size).toBe(Object.keys(specDecEvidence).length);
    for (const problem of specDecProblems) {
      expect(new Set(problem.evidence.map(card => card.id)).size).toBe(problem.evidence.length);
      expect(specDecBaselineSources[problem.id]?.length).toBeGreaterThan(0);
      const resources = [...problem.evidence, ...specDecBaselineSources[problem.id]];
      for (const source of resources) expect(source.href).not.toMatch(/github\.com\/(?:intellistream|vllm-hust)\//i);
    }
    for (const card of all) {
      expect(card.id).toBeTruthy();
      expect(card.href).toMatch(/^https:\/\//);
      expect(card.problem && card.method && card.outcome && card.locator).toBeTruthy();
    }
    for (const problem of specDecProblems) {
      for (const card of problem.evidence) {
        expect(findSpecDecEntry(problem.id, card.id!)?.problem.id).toBe(problem.id);
      }
    }
  });

  it("retires SpecDec report routes while preserving ACLGraph historical reader", () => {
    for (const search of ["view=report", "view=report&edition=2026-11-18", "view=report&tab=archive", "view=report&read=full", "part=survey-section-0"]) {
      const html = render("/topics/speculative-decoding?" + search);
      expect(html).not.toContain('id="survey-analysis"');
    }
    const acl = index.topics.find(item => item.id === "aclgraph")!;
    const brief = renderToStaticMarkup(<MemoryRouter initialEntries={["/topics/aclgraph?read=brief"]}><TopicResearchReport topic={acl} report={acl.report!} embedded /></MemoryRouter>);
    const full = renderToStaticMarkup(<MemoryRouter initialEntries={["/topics/aclgraph?read=full"]}><TopicResearchReport topic={acl} report={acl.report!} embedded /></MemoryRouter>);
    const outer = (html: string) => html.match(/<details[^>]*id="survey-analysis"[^>]*>/)?.[0];
    const chapters = (html: string) => [...html.matchAll(/<details[^>]*class="survey-body-section"[^>]*>/g)].map(match => match[0]);
    expect(outer(brief)).toBeDefined();
    expect(outer(brief)).not.toContain('open=""');
    expect(chapters(brief).length).toBeGreaterThan(0);
    expect(chapters(brief).every(tag => !tag.includes('open=""'))).toBe(true);
    expect(outer(full)).toContain('open=""');
    expect(chapters(full)).toHaveLength(chapters(brief).length);
    expect(chapters(full).every(tag => tag.includes('open=""'))).toBe(true);
  });

  it("keeps live candidates in the PR library even through retired report URLs", () => {
    const incoming = { ...spec.entries[0], workId: "github:vllm-project/vllm#999999",
      title: "New PR: dynamic speculative verification", url: "https://github.com/vllm-project/vllm/pull/999999", day: "2026-11-19" };
    const next = { ...spec, entries: [...spec.entries, incoming] };
    const nextIndex = { ...index, topics: index.topics.map(item => item.id === spec.id ? next : item) };
    const renderNext = (search: string) => renderToStaticMarkup(<MemoryRouter initialEntries={["/topics/speculative-decoding?"+search]}>
      <Routes><Route path="/topics/:topicId" element={<TopicPages index={nextIndex} />} /></Routes>
    </MemoryRouter>);
    expect(renderNext("view=report")).toContain(incoming.title);
    expect(renderNext("view=evidence&q=999999")).toContain(incoming.title);
    expect(renderNext("view=evidence&week=2026-11-22&q=999999")).toContain(incoming.title);
  });

  it("preserves canonical cards and presents guideline-required metadata", () => {
    const all = specDecProblems.flatMap(problem => problem.evidence);
    const unique = new Map(all.map(card => [card.id, card]));
    expect(specDecProblems.length).toBeGreaterThan(0);
    expect(unique.size).toBe(Object.keys(specDecEvidence).length);
    expect(new Set(specDecProblems.map(problem => problem.id)).size).toBe(specDecProblems.length);
    for (const problem of specDecProblems) {
      expect(new Set(problem.evidence.map(card => card.id)).size).toBe(problem.evidence.length);
    }
    for (const card of unique.values()) {
      expect(card.fullTitle).toBeTruthy();
      expect(card.review?.result).toBeTruthy();
      expect(card.review?.conditions).toBeTruthy();
      expect(card.review?.limits).toBeTruthy();
      expect(card.evidenceRefs?.length).toBeGreaterThan(0);
      for (const ref of card.evidenceRefs ?? []) {
        expect(ref.section).toBeTruthy();
        expect(ref.excerpt).toBeTruthy();
        expect(ref.sourceUrl).toMatch(/^https:\/\//);
        const originalHost = new URL(card.href).hostname;
        const sourceHost = new URL(ref.sourceUrl).hostname;
        if (ref.kind === "原文摘要镜像") {
          const originalId = card.href.match(/\/abs\/([^/]+)$/)?.[1];
          expect(originalId).toBeTruthy();
          expect(new URL(ref.sourceUrl).pathname).toBe("/abs/" + originalId);
          expect(["searcharxiv.org", "arxiv.cnoctave.top"]).toContain(sourceHost);
        } else if (card.kind === "paper" && sourceHost === "arxiv.org" && originalHost !== sourceHost) {
          const preprints: Record<string, string> = {
            "paper:AdaServe": "2501.12162",
            "paper:EAGLE-3": "2503.01840v1",
            "paper:MagicDec": "2408.11049v3",
            "paper:LongSpec": "2502.17421v1",
            "paper:BanditSpec": "2505.15141v1",
            "paper:CAST": "2510.26577v1",
            "paper:DistillSpec": "2310.08461",
            "paper:NanoSpec": "2605.26444v2",
            "paper:SPEED-Bench": "2604.09557v2",
            "paper:ECHO": "2604.09603v1",
            "paper:MineDraft": "2603.18016v1",
            "paper:Saguaro": "2603.03251v1",
          };
          const id = preprints[card.id!];
          expect(id).toBeTruthy();
          expect(["/abs/" + id, "/html/" + id]).toContain(new URL(ref.sourceUrl).pathname);
        } else {
          expect(sourceHost).toBe(originalHost);
        }
      }
      if (card.kind === "paper") {
        expect(card.readDepth).toBeTruthy();
        expect(card.sourceReview?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(card.sourceReview?.level).toBeTruthy();
        expect(card.authors?.length).toBeGreaterThan(0);
        expect(card.venue).toBeTruthy();
        expect(card.paperDetail?.scenario).toBeTruthy();
        expect(card.paperDetail?.impact).toBeTruthy();
        expect(card.paperDetail?.engineering).toBeTruthy();
        expect(card.paperDetail?.designs.length).toBeGreaterThan(0);
        for (const design of card.paperDetail?.designs ?? []) {
          expect(design.title).toBeTruthy();
          expect(design.mechanism).toBeTruthy();
        }
      } else {
        expect(card.repository).toBeTruthy();
        expect(card.evidenceRefs?.some(ref => ref.kind === "原文数据摘要")).toBe(true);
        expect(card.number).toBeGreaterThan(0);
        expect(card.status).toBeTruthy();
        expect(card.platform?.label).toBeTruthy();
        expect(card.platform?.basis).toBeTruthy();
        expect(card.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
    const shared = new Set(all.filter((card, i) => all.findIndex(other => other.id === card.id) !== i).map(card => card.id));
    for (const problem of specDecProblems) {
      for (const card of problem.evidence) {
        if (shared.has(card.id)) expect(specDecRelevance[problem.id]?.[card.id!]).toBeTruthy();
      }
    }
  });
});
