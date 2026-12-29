import { describe, expect, it } from "vitest";
import corpus from "../../../server/tests/fixtures/research_contracts_v1.json";
import { makeAclGraphProblems } from "../../pages/aclgraph-analysis.fixtures";
import { ACLGRAPH_PROBLEMS } from "../../pages/aclgraph-problems";
import { filterAclGraphProblems } from "../../pages/AclGraphAnalysis";
import { resolveAclGraphSearch } from "../../pages/analysis-search";
import type { Report } from "../../pages/report-preview-data";
import { computeCommandSearchResults } from "../../shell/command-results";
import { projectCommands } from "./command-builder";
import { parseArxivId, resolvePaperIdentity } from "./paper-identity";
import { dailyPaperRecords, lookupPapers, topicPaperRecord, topicPaperRecords } from "./paper-lookup";

const ids = ["2608.16157", "2609.12978", "2608.15383"];
const names = ["FreeToken", "SeqMoE", "ExactMoE"];
const problems = makeAclGraphProblems().slice(0, 3).map((problem, index) => {
  const card = problem.papers[0], id = ids[index];
  return { ...problem, prs: [], papers: [{ ...card, title: names[index], arxivId: id + "v1", url: `https://arxiv.org/abs/${id}v1`,
    evidenceRefs: [{ ...card.evidenceRefs[0], sourceUrl: `https://arxiv.org/html/${id}v1#S3.SS3`, sourceRevision: id + "v1" }] }] };
});
const variants = (id: string) => [id, `arXiv:${id}`, id + "v1", `arXiv:${id}v1`,
  `https://arxiv.org/abs/${id}v1`, `https://arxiv.org/pdf/${id}v1.pdf?download=1`, `https://arxiv.org/html/${id}v1#S4.SS1`];

describe("shared arXiv evidence identity corpus", () => {
  it.each(corpus.arxivCases)("parses $input without inferring a version", test => {
    const result = parseArxivId(test.input);
    if ("error" in test) expect(result).toBeNull();
    else expect(result).toMatchObject({ arxivId: test.id, version: test.version });
  });
  it("rejects conflicting versions and identities", () => {
    expect(resolvePaperIdentity(["2608.16157v1", "https://arxiv.org/html/2608.16157v2"])).toBeNull();
    expect(resolvePaperIdentity(["2608.16157v1", "2608.15383v1"])).toBeNull();
  });
});

describe("global, ACL and PD paper discovery", () => {
  const records = [...topicPaperRecords(problems, "/topics/aclgraph", "ACL Graph"),
    ...topicPaperRecords(problems, "/topics/pd-disaggregation", "PD 分离")];
  const commands = { ...projectCommands(problems, []).catalog, papers: records };
  const search = (query: string) => computeCommandSearchResults({ query, category: "all", commands, days: [], deduplicatedPRs: [], hits: new Set() });

  it.each(ids)("resolves all aliases of %s to the same fixed card in both topics", id => {
    const expected = records.filter(record => record.paperIdentity.arxivId === id).map(record => record.to);
    for (const query of variants(id)) {
      expect(lookupPapers(records, query).map(record => record.to)).toEqual(expected);
      expect(search(query).filter(item => item.kind === "paper").map(item => item.to)).toEqual(expected);
      for (const materialOnly of [true, false]) {
        const filtered = filterAclGraphProblems(problems, "all", query, materialOnly);
        expect(filtered.flatMap(row => row.papers).map(card => card.arxivId)).toEqual([id + "v1"]);
        expect(filtered.flatMap(row => row.prs)).toEqual([]);
      }
    }
  });

  it("separates same-title versions and never invents an absent version or paper", () => {
    const one = records[0];
    const two = { ...one, key: "second", paperIdentity: { ...one.paperIdentity, version: 2 }, to: one.to + "&fixture=v2" };
    expect(lookupPapers([one, two], "2608.16157")).toHaveLength(2);
    expect(lookupPapers([one, two], "arXiv:2608.16157v2")).toEqual([two]);
    for (const query of ["2608.16157v3", "2608.99999", "https://arxiv.org/html/2608.16157v0", "arXiv:2608.16157v99999999999999"]) {
      expect(search(query).filter(item => item.kind === "paper")).toEqual([]);
    }
    const unknown = { ...one, paperIdentity: { ...one.paperIdentity, version: null } };
    expect(lookupPapers([unknown], "2608.16157")).toEqual([unknown]);
    expect(lookupPapers([unknown], "2608.16157v1")).toEqual([]);
  });

  it("refuses a conflicted card rather than selecting one of its versions", () => {
    const card = problems[0].papers[0];
    expect(topicPaperRecord({ ...card, url: "https://arxiv.org/abs/2608.16157v2" }, "p1", "", "")).toBeNull();
    expect(topicPaperRecord({ ...card, evidenceRefs: [{ ...card.evidenceRefs[0], sourceRevision: "2608.16157v2" }] }, "p1", "", "")).toBeNull();
    expect(topicPaperRecord({ ...card, evidenceRefs: [{ ...card.evidenceRefs[0], sourceRevision: "v2" }] }, "p1", "", "")).toBeNull();
  });

  it("keeps publisher-only papers discoverable without inventing an arXiv identity", () => {
    const card = { ...problems[0].papers[0], arxivId: undefined, url: "https://www.usenix.org/fixture", evidenceRefs: [] };
    const record = topicPaperRecord(card, "p1", "/topics/pd-disaggregation", "PD 分离")!;
    expect(record.paperIdentity).toMatchObject({ arxivId: null, version: null });
    expect(lookupPapers([record], card.title)).toEqual([record]);
    expect(lookupPapers([record], "2608.16157")).toEqual([]);
  });

  it("preserves real FreeToken reading depth, section locators and platform boundaries", () => {
    const before = JSON.stringify(ACLGRAPH_PROBLEMS);
    const record = lookupPapers(topicPaperRecords(ACLGRAPH_PROBLEMS, "/topics/aclgraph", "ACL Graph"), "2608.16157v1")[0];
    expect(record).toMatchObject({ paperIdentity: { arxivId: "2608.16157", version: 1 }, readDepth: "sections", evidenceLevel: null });
    expect(record.experimentalConditions).toContain("§3.3 与 §4.1");
    expect(record.limitations.join(" ")).toContain("CUDA 图兼容机制不代表 CANN 已支持");
    expect(record.references[0]).toMatchObject({ evidenceLevel: "A", sourceRevision: "2608.16157v1", checkedAt: "2026-12-09",
      locator: { section: "§3.3、§4.1（中文核验摘要）" }, sourceUrl: "https://arxiv.org/html/2608.16157v1" });
    const target = new URL(record.to, "https://fixture.invalid");
    const resolved = resolveAclGraphSearch(target.searchParams, ACLGRAPH_PROBLEMS);
    expect(resolved.cardId).toBe("paper-freetoken2026");
    expect(resolved.needsNormalize).toBe(false);
    expect(JSON.stringify(ACLGRAPH_PROBLEMS)).toBe(before);
  });
});

describe("daily paper discovery", () => {
  const report = { day: "2026-12-29", sha256: "a".repeat(64), sections: [{ key: "papers", blocks: [{ kind: "entry", number: "P1", title: "FreeToken 夹具",
    workId: "paper:2608.16157v1", paragraphs: [[{ text: "fixture", url: "https://arxiv.org/abs/2608.16157v1" }]],
    supplements: [{ kind: "paper_title", text: "FreeToken", position: "before" }, { kind: "experiment_setup", text: "CUDA fixture only", position: "after" }],
    structured: { problem: "fixture", method: "fixture", effect_and_boundary: "未验证 CANN" },
  }] }] } as Report;
  it("preserves the report hash and section, without upgrading a daily excerpt to full text", () => {
    const records = dailyPaperRecords(report), record = records[0];
    for (const query of variants(ids[0])) expect(lookupPapers(records, query)).toEqual([record]);
    expect(record).toMatchObject({ readDepth: "metadata", evidenceLevel: null, pinnedRevision: report.sha256,
      locator: { section: "P1" }, experimentalConditions: "CUDA fixture only" });
    expect(record.limitations).toContain("未验证 CANN");
    expect(record.to).toBe(`/reports/2026-12-29?section=P1&version=${report.sha256}`);
    const commands = projectCommands([], []).catalog;
    const results = computeCommandSearchResults({ query: "arXiv:2608.16157v1", category: "all", commands, days: [], deduplicatedPRs: [], hits: new Set(), dailyPapers: records });
    expect(results.find(item => item.kind === "paper")?.evidence).toEqual(record);
  });
  it("does not infer v1 or accept work ID / source URL conflicts", () => {
    const raw = structuredClone(report), entry = raw.sections[0].blocks[0];
    if (entry.kind !== "entry") throw Error("fixture");
    entry.workId = "paper:2608.16157v2";
    expect(dailyPaperRecords(raw)).toEqual([]);
    entry.workId = "paper:2608.16157";
    entry.paragraphs[0][0].url = "https://arxiv.org/abs/2608.16157";
    expect(dailyPaperRecords(raw)[0].paperIdentity.version).toBeNull();
  });
  it("uses the same projection and version filtering in the service and static reader", async () => {
    const childModule = "node:child_process", processModule = "node:process";
    const [{ execFileSync }, { default: process }] = await Promise.all([import(childModule), import(processModule)]);
    const python = process.env.RESEARCH_WORKBENCH_PYTHON || "python3";
    const script = "import sys,json; sys.path.insert(0,'server/src'); from research_workbench.paper_lookup import daily_paper_records,lookup_papers; records=daily_paper_records(json.load(sys.stdin)); print(json.dumps([records,[lookup_papers(records,q) for q in sys.argv[1:]]]))";
    const queries = [...variants(ids[0]), "FreeToken", "2608.16157v2", "2608.99999"];
    const [records, results] = JSON.parse(execFileSync(python, ["-c", script, ...queries], { input: JSON.stringify(report), encoding: "utf8" }));
    expect(records).toEqual(dailyPaperRecords(report));
    expect(results).toEqual(queries.map(query => lookupPapers(dailyPaperRecords(report), query)));
  });
});
