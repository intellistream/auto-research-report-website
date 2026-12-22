// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import actualIndex from "../../public/word-reports/topics.json";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import TopicResearchReport from "./TopicResearchReport";
import TopicPages, { type Entry, type Topic } from "./TopicPages";
import { evidenceTimeline, loadFrozenVersion, reportOverview, revealTopicPart, safeTopicSource, sectionLead, topicArtifactHref, type ResearchReport } from "./topic-report";

const archiveBase = import.meta.env.BASE_URL + "word-reports/";
const version = "a".repeat(64);
const entry: Entry = {
  workId: "github:vllm-project/vllm-ascend#1", title: "设备边界复用", repository: "vllm-ascend",
  url: "https://github.com/vllm-project/vllm-ascend/pull/1", day: "2026-11-12", version: "daily-version",
  number: "A1", label: "metadata", reason: "执行元数据", method: "manual", summary: "避免重复传输",
};
const report: ResearchReport = {
  title: "ACLGraph：图执行与动态状态综述", abstract: "核心问题是静态执行计划与动态请求状态之间的一致性。",
  researchQuestions: ["图执行减少了哪些主机开销？"],
  methodology: { type: "叙述性综述", searchDate: "2026-11-14", scope: "Ascend 图执行", searchStrategy: "原文核查",
    inclusionCriteria: ["可追溯来源"], exclusionCriteria: ["无配对基线"], synthesis: "按问题综合" },
  sections: [{ id: "execution", title: "捕获与状态边界", paragraphs: ["减少提交工作，不必然消除搬运。"], sourceIds: ["E1", "D1"] }],
  taxonomy: [{ problem: "动态元数据", approach: "设备侧复用", tradeoff: "需要检查依赖顺序", sourceIds: ["E1"] }],
  gaps: [{ id: "gap", title: "长期动态负载", observation: "仅有局部测量", question: "动态批次是否稳定？", validation: "同版本配对实验", sourceIds: ["E1"], status: "hypothesis" }],
  references: [
    { id: "D1", kind: "documentation", title: "CANN 官方接口", url: "https://www.hiascend.com/document", evidenceLevel: "一手官方接口语义" },
    { id: "P1", kind: "paper", title: "原始系统论文", url: "https://www.usenix.org/paper", evidenceLevel: "原始同行评审论文", year: 2022 },
    { id: "E1", kind: "pr", title: "Ascend PR", url: entry.url, evidenceLevel: "日报历史证据＋一手PR抽查", note: "配对基线范围有限", workId: entry.workId },
    { id: "M1", kind: "methodology", title: "持续综述规范", url: "https://www.prisma-statement.org/lsr", evidenceLevel: "官方持续综述报告规范" },
  ],
  limitations: ["尚未完成跨硬件复现"], changelog: [{ date: "2026-11-14", summary: "首次综合" }],
  version, revision: 1, asOf: "2026-11-14", status: "research-draft", synthesizedWorkIds: [entry.workId],
  pendingEvidence: [], sourceDelta: { added: [entry.workId], removed: [], changed: [] },
  pdfPath: `topic-reports/aclgraph/${version}/report.pdf`, markdownPath: `topic-reports/aclgraph/${version}/report.md`,
};
const topic: Topic = {
  id: "aclgraph", title: "ACLGraph", description: "研究图执行开销与状态约束。", labels: { metadata: "动态元数据" },
  coverage: { firstDay: "2026-11-12", lastDay: "2026-11-12", days: 1, prs: 1 },
  counts: { total: 1, byRepository: { "vllm-ascend": 1 } }, entries: [entry], report,
};
function renderTopic(path: string, data = topic, schemaVersion: 1 | 2 = 2) {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}><Routes><Route path="/topics/:topicId?" element={<TopicPages index={{ schemaVersion, topics: [data] }} />} /></Routes></MemoryRouter>);
}

function render(path: string, data = topic, embedded = false) {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>
    <TopicResearchReport topic={data} report={data.report!} embedded={embedded} />
  </MemoryRouter>);
}

const page = (markup: string) => new DOMParser().parseFromString(markup, "text/html");
const destinations = (root: ParentNode) => Array.from(root.querySelectorAll("a[href]"),
  link => new URL(link.getAttribute("href")!, "https://reader.example"));
const entryLinks = (html: string, entries: Entry[]) => {
  const links = destinations(page(html));
  const expected = new Set(entries.map(item => item.url));
  return links.map(link => link.href).filter(url => expected.has(url)).sort();
};

describe("living topic report", () => {
  it("uses shareable router destinations and provides a route back from each cited source", () => {
    const html = render("/topics/aclgraph?read=brief&repo=vllm-ascend");
    expect(html).toContain('part=survey-ref-E1');
    expect(html).toContain('read=brief&amp;repo=vllm-ascend&amp;part=survey-ref-E1');
    expect(html).toContain('id="survey-ref-E1"');
    expect(html).toContain('part=survey-section-0');
    expect(html).toContain('part=survey-gap-gap');
    const cited = page(html).getElementById("survey-ref-E1")!;
    const parts = destinations(cited).map(link => link.searchParams.get("part"));
    expect(parts).toEqual(expect.arrayContaining(["survey-section-0", "survey-gap-gap"]));
    expect(html).toContain('section=A1');
    expect(html).toContain('version=daily-version');
  });
  it("offers an overview with analyses collapsed and clearly disables an absent PDF", () => {
    const html = render("/topics/aclgraph?read=brief", { ...topic, report: { ...report, pdfPath: undefined } });
    const doc = page(html);
    expect(doc.querySelector<HTMLDetailsElement>("details#survey-section-0")?.open).toBe(false);
    expect(destinations(doc).some(url => url.pathname.endsWith("/report.pdf"))).toBe(false);
    expect(doc.getElementById("survey-gap-gap")?.textContent).toContain(report.gaps[0].question);
  });
  it("keeps the ACL guide accessible when its archived report is unavailable", () => {
    const html = renderTopic("/topics/aclgraph", { ...topic, report: undefined }, 1);
    const links = destinations(page(html));
    expect(links.some(link => link.searchParams.get("view") === "analysis")).toBe(true);
    expect(links.some(link => link.pathname.endsWith("/report.pdf"))).toBe(false);
  });
  it("includes PR trends in the report for current and legacy links", () => {
    for (const path of ["/topics/aclgraph?view=report&legacy=1", "/topics/aclgraph?view=evidence", "/topics/aclgraph?view=report&part=survey-appendix"]) {
      const html = render(path);
      const appendix = page(html).getElementById("survey-appendix")!;
      const links = destinations(appendix);
      expect(links.some(url => url.href === entry.url)).toBe(true);
      expect(links.some(url => url.pathname === "/reports/" + entry.day
        && url.searchParams.get("section") === entry.number && url.searchParams.get("version") === entry.version)).toBe(true);
      expect(html).toContain(report.abstract);
    }
    const filtered = render("/topics/aclgraph?view=evidence&repo=vllm");
    const appendix = page(filtered).getElementById("survey-appendix")!;
    expect(destinations(appendix).some(url => url.href === entry.url)).toBe(false);
    expect(filtered).toContain('id="survey-ref-E1"');
  });
  it("deduplicates PRs in progress counts and distinguishes cited work from pending evidence", () => {
    expect(evidenceTimeline({ ...topic, entries: [entry, entry, { ...entry, workId: "github:vllm-project/vllm-ascend#2", day: "2026-11-13" }] }, report)).toEqual([
      { day: "2026-11-12", synthesized: 1, pending: 0 }, { day: "2026-11-13", synthesized: 0, pending: 1 },
    ]);
  });
  it("rejects external, crossed-version and traversal artifact paths plus unsafe source URLs", () => {
    for (const pdfPath of ["https://example.com/report.pdf", "../report.pdf", `topic-reports/other/${version}/report.pdf`, `topic-reports/aclgraph/${"b".repeat(64)}/report.pdf`, `topic-reports/aclgraph/${version}/%2e%2e/report.pdf`]) {
      expect(topicArtifactHref("aclgraph", { ...report, pdfPath }, "pdf")).toBeUndefined();
    }
    for (const url of ["javascript:alert(1)", "data:text/html,test", "https://name:secret@example.com", "//example.com"]) expect(safeTopicSource(url)).toBeUndefined();
    const html = render("/topics/aclgraph?view=report&legacy=1", { ...topic, report: { ...report, references: [{ ...report.references[0], url: "javascript:alert(1)", title: "<script>alert(1)</script>" }] } });
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

// Preserve regression coverage for the archived engineering-report branch after
// the same topic starts preferring an academicPaper at its current entry point.
const actual = { ...actualIndex.topics.find((item) => item.id === "aclgraph"), academicPaper: undefined } as unknown as Topic;
const frozenReports = import.meta.glob<ResearchReport>("../../public/word-reports/topic-reports/aclgraph/*/report.json", { eager: true, import: "default" });

describe("frozen ACLGraph contract", () => {
  const frozen = frozenReports[`../../public/word-reports/topic-reports/aclgraph/${actual.report!.version}/report.json`];
  function mockRequest(data: ResearchReport = frozen, contentType = "application/pdf", status = 200) {
    return vi.fn<typeof fetch>().mockImplementation(async (input, init) => init?.method === "HEAD"
      ? new Response(null, { status, headers: { "content-type": String(input).endsWith(".md") ? "text/markdown" : String(input).endsWith(".html") ? "text/html" : contentType } })
      : Response.json(data));
  }
  it("checks real current/previous files, exact report equality and all citation targets", () => {
    expect(frozen).toEqual(actual.report);
    const previous = frozenReports[`../../public/word-reports/topic-reports/aclgraph/${frozen.previousVersion}/report.json`];
    expect(previous.version).toBe(frozen.previousVersion);
    expect(previous.revision).toBeLessThan(frozen.revision);
    const html = render("/topics/aclgraph?read=brief", actual, true);
    const doc = page(html);
    const targets = destinations(doc).flatMap(url => url.searchParams.getAll("part")).filter(id => id.startsWith("survey-"));
    expect(targets.some(id => id.startsWith("survey-ref-"))).toBe(true);
    for (const id of new Set(targets)) expect(doc.getElementById(id), id).not.toBeNull();
    const refs = new Set(frozen.references.map((ref) => ref.id));
    for (const part of [...frozen.sections, ...frozen.taxonomy, ...frozen.gaps, ...frozen.evidenceDetails ?? []]) for (const id of part.sourceIds) expect(refs.has(id)).toBe(true);
    const overview = reportOverview(frozen);
    expect(overview.boundary).toBeTruthy();
    expect(frozen.abstract).toContain(overview.boundary);
    for (const id of refs) expect(doc.getElementById("survey-ref-" + id), id).not.toBeNull();
    // This legacy fixture omits the manuscript, so its curated guide has an
    // incomplete version binding and the overview must use the frozen report.
    expect(html).toContain(frozen.changelog.at(-1)!.summary);
    expect(html).not.toContain(actual.survey!.update.summary);
    expect(doc.getElementById("survey-evolution")?.hasAttribute("tabindex")).toBe(true);
  });
  it("preserves engineering fallback filters and the specialized topic routes", () => {
    for (const id of ["engineering-fixture"]) {
      const topic = { ...actualIndex.topics.find((item) => item.id === "distributed-inference-control-plane"), id } as unknown as Topic;
      expect(topic.report).toBeUndefined();
      const html = renderTopic(`/topics/${id}`, topic);
      expect(page(html).querySelector("iframe")).toBeNull();
      expect(entryLinks(html, topic.entries)).toEqual(topic.entries.map(item => item.url).sort());
      const selected = topic.entries[0];
      const filtered = renderTopic(`/topics/${id}?repo=${selected.repository}&label=${selected.label}`, topic);
      const expected = topic.entries.filter((entry) => entry.repository === selected.repository && entry.label === selected.label);
      expect(entryLinks(filtered, topic.entries)).toEqual(expected.map(item => item.url).sort());
      expect(filtered).toContain(`section=${selected.number}`);
      expect(filtered).toContain(`version=${selected.version}`);
      expect(filtered).toContain(renderToStaticMarkup(<>{selected.title}</>));
    }
    const spec = actualIndex.topics.find((item) => item.id === "speculative-decoding") as unknown as Topic;
    expect(spec.report).toBeUndefined();
    const specHtml = renderTopic("/topics/speculative-decoding", spec);
    expect(specHtml).toContain("view=evidence");
    const directory = renderTopic("/topics", { ...topic, report: undefined });
    expect(destinations(page(directory)).some(link => link.pathname === "/topics/aclgraph")).toBe(true);
  });
  it("unlocks only artifact paths checked for the same frozen metadata", async () => {
    const request = mockRequest();
    const result = await loadFrozenVersion("aclgraph", frozen.version, new AbortController().signal, actual.report, request);
    expect(result.hrefs.pdf).toBe(`${archiveBase}${frozen.pdfPath}`);
    expect(result.hrefs.html).toBe(`${archiveBase}${frozen.htmlPath}`);
    expect(request).toHaveBeenCalledTimes(4);
  });
  it("rejects a stale index even when its version hash is unchanged", async () => {
    await expect(loadFrozenVersion("aclgraph", frozen.version, new AbortController().signal, { ...frozen, abstract: "stale" }, mockRequest())).rejects.toThrow("网页内容与冻结稿不一致");
    await expect(loadFrozenVersion("aclgraph", frozen.version, new AbortController().signal, undefined, mockRequest({ ...frozen, version: "b".repeat(64) }))).rejects.toThrow("冻结元数据与版本不符");
  });
  it("does not offer a missing PDF or an HTML fallback as PDF", async () => {
    for (const request of [mockRequest(frozen, "text/html"), mockRequest(frozen, "application/pdf", 404)]) {
      const result = await loadFrozenVersion("aclgraph", frozen.version, new AbortController().signal, frozen, request);
      expect(result.hrefs.pdf).toBeUndefined();
    }
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
    await expect(loadFrozenVersion("aclgraph", frozen.version, new AbortController().signal, undefined, request)).rejects.toThrow();
  });
  it("reveals a target and collapsed ancestors before focusing, with reduced motion honored", () => {
    const ancestor = { tagName: "DETAILS", open: false, parentElement: null };
    const target = { tagName: "LI", parentElement: ancestor, scrollIntoView: vi.fn(), focus: vi.fn() };
    const doc = { getElementById: vi.fn().mockReturnValue(target) } as unknown as Document;
    expect(revealTopicPart(doc, "survey-ref-E1", true)).toBe(true);
    expect(ancestor.open).toBe(true);
    expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: "instant", block: "start" });
    expect(target.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(sectionLead("第一句。第二句。")).toBe("第一句。");
    expect(revealTopicPart({ getElementById: () => null } as unknown as Document, "missing")).toBe(false);
  });
});

it("opens the control-plane topic from the directory and resolves each evidence view", () => {
  const item = actualIndex.topics.find(row => row.id === "distributed-inference-control-plane") as unknown as Topic;
  const path = "/topics/" + item.id;
  expect(renderTopic("/topics", item)).toContain(path);
  const overview = renderTopic(path, item);
  for (const file of ["kv-reload.json", "kv-fetch-vs-recompute.json", "ascend-scaling.json"]) {
    expect(overview).toContain(`href="${import.meta.env.BASE_URL}evidence/control-plane/${file}"`);
  }
  const sources = (html: string) => new Set(destinations(page(html)).filter(link => link.origin !== "https://reader.example").map(url => url.href));
  const full = sources(overview);
  const sections = ["scheduling", "kv", "instances"].map(id => sources(renderTopic(path + "?view=" + id, item)));
  for (const section of sections) {
    expect(section.size).toBeGreaterThan(0);
    expect([...section].every(link => full.has(link))).toBe(true);
  }
  expect(new Set(sections.map(set => [...set].sort().join("\n"))).size).toBe(sections.length);
  const kv = renderTopic(path + "?view=kv", item);
  const systems = renderTopic(path + "?view=systems", item);
  for (const html of [overview, kv, systems]) {
    expect(html).toContain('href="https://arxiv.org/pdf/2601.10729v2"');
    expect(html).not.toContain('href="https://arxiv.org/pdf/2601.10729"');
  }
  expect(systems).toContain("Llumnix");
  const evidence = renderTopic(path + "?view=evidence", item);
  expect(evidence).toContain("controller-35b-two-devbox-20261125");
  expect(evidence).toContain("713.45");
  for (const entry of item.entries) expect(evidence).toContain(entry.url);
});
