import { ACLGRAPH_PROBLEMS } from "../../pages/aclgraph-problems";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { mergeResearchSearch } from "./full-mod-search";
import { researchComparisons } from "./research-comparisons";
import { comparisonSearchText } from "./research-search";
import { comparisonTypes, countResearchComparisons, filterResearchMods, isResearchAtlasRoute, researchHref } from "./research-directory";
import catalog from "virtual:mod-catalog";
import loaders from "virtual:mod-loaders";
import previewTerms from "virtual:preview-terms";
import { matchTerms } from "../reader/command-terms";
import { preloadMod } from "./ResearchAtlas";
import GroupMods from "../../pages/GroupMods";
import { rsiProblems } from "../../pages/rsi-analysis";
import { sparseKvProblems } from "../../pages/sparse-kv-data";
import screening from "../../../data/group-research/research-screening.v1.json";
import index from "../../../public/group-research/index.json";
import { researchAtlas } from "./research-atlas";
import { modTopicProblems, relatedResearchMods, researchTopicLinks } from "./research-topics";
import TopicPages, { type TopicIndex } from "../../pages/TopicPages";
import RelatedGroupMods from "./RelatedGroupMods";
import { directions } from "../../pages/control-plane-directions";
import parallelProblems from "../../pages/distributed-parallel-data/problems.json";
import { INFERENCE_DIAGNOSIS_PROBLEMS } from "../../pages/inference-diagnosis";
import { KV_EVICTION_PROBLEMS } from "../../pages/kv-eviction-data";
import { kvQuantizationProblems } from "../../pages/kv-quantization-data";
import { pdProblems } from "../../pages/pd-disaggregation-data";
import { PIPELINE_PROBLEMS } from "../../pages/pipeline-reordering";
import { specDecProblems } from "../../pages/specdec-analysis";
import operatorProblems from "../../../topics/operator-optimization/problems.json";
import sloProblems from "../../../topics/slo-inference-execution/problems.json";
import topicIndex from "../../../public/word-reports/topics.json";

function filteredBy(query: URLSearchParams) {
  const term = query.get("search");
  return filterResearchMods(catalog.mods, query, term ? new Set(matchTerms(previewTerms!, term, "directory")) : undefined);
}

const render = (url: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[url]}><GroupMods /></MemoryRouter>);
const renderTopic = (url: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[url]}>
  <Routes><Route path="/topics/:topicId" element={<TopicPages index={topicIndex as unknown as TopicIndex} />} /></Routes>
</MemoryRouter>);

describe("navigation between MODs and research topics", () => {
  it("links the same component to its topic, specific question and comparison", async () => {
    const directory = render("/group-mods?search=BidKV");
    expect(directory).toContain('href="/topics/kv-eviction"');
    await preloadMod("bidkv");
    const detail = render("/group-mods?researchMod=bidkv");
    expect(detail).toContain('href="/topics/kv-eviction?view=analysis&amp;problem=running"');
    expect(detail).toContain("researchMod=bidkv&amp;section=compare");
  });

  it("pairs each directory entry with exactly its own sources, topic problems and reviewed comparison", async () => {
    expect([...loaders.keys()].sort()).toEqual(researchAtlas.mods.map(mod => mod.id).sort());
    for (const mod of researchAtlas.mods) {
      const { default: detail } = await loaders.get(mod.id)!();
      expect(detail.profile.sources).toEqual(mod.sources);
      expect(detail.problems).toEqual(researchTopicLinks(mod.id).problems);
      expect(detail.comparison).toEqual(researchComparisons.get(mod.id));
    }
  });

  it("keeps each link tied to a registered MOD and an existing topic problem or chapter", () => {
    const problemsByTopic: Record<string, readonly { id: string }[]> = {
      aclgraph: ACLGRAPH_PROBLEMS,
      "sparse-kv": sparseKvProblems,
      rsi: rsiProblems,
      "distributed-inference-control-plane": directions.map(([id]) => ({ id })),
      "distributed-parallel-optimization": parallelProblems,
      "inference-diagnosis": INFERENCE_DIAGNOSIS_PROBLEMS,
      "kv-eviction": KV_EVICTION_PROBLEMS,
      "kv-quantization": kvQuantizationProblems,
      "pd-disaggregation": pdProblems,
      "operator-optimization": operatorProblems,
      "pipeline-reordering": PIPELINE_PROBLEMS,
      "slo-inference-execution": sloProblems,
      "speculative-decoding": specDecProblems,
    };
    const modIds = new Set(researchAtlas.mods.map(mod => mod.id));
    const publishedTopics = new Map(topicIndex.topics.map(topic => [topic.id, topic.title]));
    publishedTopics.set("pipeline-reordering", "流水线优化");
    for (const id of Object.keys(modTopicProblems)) {
      expect(modIds.has(id), id).toBe(true);
      const { topics, problems } = researchTopicLinks(id);
      expect(problems.length, id).toBeGreaterThan(0);
      expect(new Set(problems.map(problem => problem.href)).size, id).toBe(problems.length);
      for (const topic of topics) {
        expect(topic.name).toBe(publishedTopics.get(topic.id));
        const relatedMod = relatedResearchMods(topic.id).find(mod => mod.id === id);
        expect(relatedMod?.href).toBe(`/group-mods?researchMod=${id}`);
        expect(relatedMod?.problems).toEqual(problems.filter(problem => problem.topicId === topic.id));
      }
      for (const problem of problems) {
        const query = new URLSearchParams(problem.search);
        const target = query.get("problem") ?? query.get("view");
        expect(problemsByTopic[problem.topicId]?.some(entry => entry.id === target), problem.href).toBe(true);
        expect(problem.question.trim() && problem.basis.trim(), problem.href).toBeTruthy();
      }
    }
  });

  it("keeps every imported topic association on a current problem or chapter", () => {
    const links = [...index.modSearchIndex, ...index.previewTopics];
    expect(new Set(links.map(row => row.componentId)).size).toBe(57);
    for (const row of links) {
      const targets = researchTopicLinks(row.componentId).topics.map(topic => topic.id);
      expect(targets, row.componentId).toEqual(expect.arrayContaining(row.topicIds));
    }
  });

  it.each([...topicIndex.topics.map(topic => topic.id), "pipeline-reordering"])(
    "renders exactly the atlas links in order on the %s reader", id => {
      const html = renderTopic("/topics/" + id);
      const mods = relatedResearchMods(id);
      if (!mods.length) {
        expect(html).not.toContain("topic-related-mods");
        return;
      }
      const expected = renderToStaticMarkup(<MemoryRouter><RelatedGroupMods mods={mods} /></MemoryRouter>);
      expect(html).toContain(expected);
    },
  );

  it("shows related MODs on the current topic without adding the section to pinned versions", () => {
    const topic = renderTopic("/topics/kv-eviction");
    expect(topic).toContain('aria-controls="topic-related-mods"');
    expect(topic).toMatch(/class="kv-guide-links"[\s\S]+id="topic-related-mods"/);
    expect(topic).toMatch(/href="\/group-mods\?researchMod=bidkv"[^>]*>BidKV 缓存抢占策略<\/a>/);
    expect(renderTopic("/topics/rsi")).toContain("researchMod=vllm-hust-extension-manager");
    expect(renderTopic("/topics/rsi?view=analysis&version=fixed")).not.toContain("topic-related-mods");
    expect(renderTopic("/topics/rsi?view=report&version=fixed")).not.toContain("topic-related-mods");
    expect(renderTopic("/topics/aclgraph?view=report&version=fixed")).not.toContain("topic-related-mods");
  });
});

describe("research overview and preserved snapshot routes", () => {
  it("opens the research overview by default and retains explicit historical and community URLs", () => {
    expect(isResearchAtlasRoute("/group-mods", new URLSearchParams())).toBe(true);
    expect(isResearchAtlasRoute("/group-mods/", new URLSearchParams("team=other"))).toBe(true);
    for (const query of ["snapshot=fixed", "view=community", "view=history", "stage=decode", "relation=rel-a", "q=fixture"]) {
      expect(isResearchAtlasRoute("/group-mods", new URLSearchParams(query))).toBe(false);
    }
    expect(isResearchAtlasRoute("/group-mods/bidkv", new URLSearchParams())).toBe(false);
    expect(isResearchAtlasRoute("/group-mods/questions", new URLSearchParams())).toBe(false);
  });

  it("indexes every component once and partitions the directory by team", () => {
    const ids = researchAtlas.mods.map(mod => mod.id).sort();
    expect(new Set(ids).size).toBe(ids.length);
    const global = mergeResearchSearch(researchAtlas, [], comparisonSearchText);
    expect(global.map(mod => mod.componentId).sort()).toEqual(ids);
    expect(global.find(mod => mod.componentId === "superload")?.href).toBe("/group-mods?researchMod=superload");
    expect(filteredBy(new URLSearchParams()).map(mod => mod.id).sort()).toEqual(ids);
    for (const team of ["ours", "other", "unknown"]) {
      const expected = researchAtlas.mods.filter(mod => mod.team === team).map(mod => mod.id);
      const filtered = filteredBy(new URLSearchParams({ team }));
      expect(filtered.map(mod => mod.id).sort()).toEqual(expected.sort());
    }
    expect(researchAtlas.mods.every(mod => researchAtlas.categories.some(category => category.id === mod.classification))).toBe(true);
    expect(researchAtlas.mods.filter(mod => mod.legacyAvailable).map(mod => mod.id).sort())
      .toEqual(index.modSearchIndex.map(mod => mod.componentId).sort());
    expect(screening.mods.map(mod => mod.id)).toEqual(researchAtlas.mods.map(mod => mod.id));
    expect(researchAtlas.mods.map(mod => mod.id)).not.toContain("concur-controller-mod");
  });

  it("respects registry status independently of team membership", () => {
    for (const entry of new Set(catalog.mods.map(mod => mod.registryStatus))) {
      const filtered = filteredBy(new URLSearchParams({ registryStatus: entry }));
      expect(filtered.map(mod => mod.id)).toEqual(researchAtlas.mods.filter(mod => mod.registryStatus === entry).map(mod => mod.id));
    }
  });

  it("links all research cards and applies each requested facet", () => {
    const directory = render("/group-mods");
    expect(directory.match(/<article /g)).toHaveLength(researchAtlas.mods.length);
    for (const mod of researchAtlas.mods) {
      expect(directory).toContain("researchMod=" + mod.id);
      expect(Object.values(mod.summary).every(text => text.trim().length > 0)).toBe(true);
    }
    const filtered = filteredBy(new URLSearchParams({ team: "other", category: "投机解码", registryStatus: "implemented_restricted" }));
    expect(filtered.map(mod => mod.id)).toContain("diffspec");
    expect(filtered.every(mod => mod.team === "other" && mod.registryStatus === "implemented_restricted" && mod.classification === "投机解码")).toBe(true);
    expect(render("/group-mods?search=zz-no-such-mod")).not.toContain("<article");
  });

  it("uses verified HTTPS references and records unavailable local material without device paths", () => {
    const serialized = JSON.stringify(researchAtlas);
    expect(serialized).not.toMatch(/file:\/|[A-Za-z]:[\\/]+Users|peng[\\/]+Documents/);
    for (const mod of researchAtlas.mods) {
      expect(mod.sources.length).toBeGreaterThan(0);
      for (const source of mod.sources) {
        if (!source.url) expect(source.availability).toBe("local-only");
        else {
          const url = new URL(source.url);
          expect(url.protocol).toBe("https:");
          expect(url.username + url.password).toBe("");
        }
      }
    }
  });

  it("combines research direction, team and normalized multiword searches", () => {
    expect(filteredBy(new URLSearchParams({ search: "ＢｉｄＫＶ 抢占" })).map(mod => mod.id)).toEqual(["bidkv"]);
    expect(filteredBy(new URLSearchParams({ search: "BidKV", team: "other" }))).toEqual([]);
    expect(filteredBy(new URLSearchParams({ category: "投机解码", team: "other" })).map(mod => mod.id)).toContain("diffspec");
  });

  it("preserves research filters through detail and return links", () => {
    const query = new URLSearchParams({ team: "ours", category: "请求路由与调度", search: "缓存" });
    const detail = researchHref(query, { researchMod: "bidkv" });
    expect(new URLSearchParams(detail.split("?")[1]).get("category")).toBe("请求路由与调度");
    const back = researchHref(new URLSearchParams(detail.split("?")[1]), { researchMod: null });
    expect(back).toBe("/group-mods?" + query.toString());
  });

  it("preserves the validation source in both detail views", () => {
    for (const section of ["", "&section=compare"]) {
      const detail = render("/group-mods?researchMod=pyramidkv-ascend-migration" + section);
      expect(detail).toContain("pyramidkv-rc2-mmlu-20261201/contract.json");
    }
  });

  it("has a sourced review for every MOD and a recheck for every carried-over reference", () => {
    expect(researchComparisons.size).toBe(researchAtlas.mods.length);
    expect([...researchComparisons.keys()].sort()).toEqual(researchAtlas.mods.map(mod => mod.id).sort());
    const relations = new Map(catalog.relations);
    const all = [...researchComparisons.values()];
    for (const item of all) {
      for (const source of item.sources) {
        if (source.relationId) expect(relations.get(source.relationId)).toBe(item.modId);
      }
    }
    for (const record of all) {
      expect(record.localSources.length).toBeGreaterThan(0);
      expect(record.axis).toBeTruthy();
      expect(record.reason).toBeTruthy();
      expect(record.sources.some(source => source.decisive)).toBe(true);
      expect(new Set(record.sources.map(source => source.url)).size).toBe(record.sources.length);
      expect(record.sources.every(source => source.condition.trim() && new URL(source.url).protocol === "https:")).toBe(true);
    }
    const match = filteredBy(new URLSearchParams({ search: "#66558" }));
    expect(match.map(mod => mod.id)).toEqual([relations.get("rel-kvm-66558")]);
  });

  it("applies the new review counts to every comparison filter and direction", () => {
    const expected = Object.fromEntries(comparisonTypes.map(kind => [
      kind, [...researchComparisons.values()].filter(record => record.kind === kind).length,
    ]));
    expect(countResearchComparisons(catalog.mods)).toEqual(expected);
    for (const kind of comparisonTypes) {
      const filtered = render("/group-mods?view=research-community&comparison=" + kind);
      expect(filtered.match(/<article /g) ?? []).toHaveLength(expected[kind]);
    }
    const query = new URLSearchParams({view: "research-community", team: "other", category: "KV 缓存与推理状态管理"});
    const otherKv = filteredBy(query);
    const relevant = countResearchComparisons(otherKv);
    for (const kind of comparisonTypes) {
      query.set("comparison", kind);
      const results = render("/group-mods?" + query);
      expect(results.match(/<article /g) ?? []).toHaveLength(relevant[kind]);
    }
  });
});

it("treats 投机解码 and 推测解码 as aliases without renaming research projects", () => {
  const ids = (search: string) => filteredBy(new URLSearchParams({ search })).map(mod => mod.id);
  expect(ids("投机解码").length).toBeGreaterThan(0);
  expect(ids("推测解码")).toEqual(ids("投机解码"));
  expect(filteredBy(new URLSearchParams({ category: "投机解码" })).map(m => m.id)).toContain("diffspec");
});
