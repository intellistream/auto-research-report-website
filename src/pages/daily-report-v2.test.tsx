// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cases from "../../docs/contracts/daily-text-cases.json";
import DailyReportReader from "./DailyReportReader";
import { projectDaily, publicEntryRows } from "./public-content-source";
import { validateDailyStructure, validateV2Entry, v2EntryRows } from "./daily-report-v2.mjs";
import type { Report, StructuredReport, V2Entry } from "./report-preview-data";

const root = process.cwd();
const python = process.env.RESEARCH_WORKBENCH_PYTHON || "python3";
const env = { ...process.env, PYTHONPATH: [resolve(root, "server/src"), resolve(root, "scripts")].join(delimiter) };
const imported = ["sample", "empty"].map(name => JSON.parse(readFileSync(resolve(root, `scripts/tests/fixtures/daily-report-v05/${name}.website.json`), "utf8"))) as StructuredReport[];
const [sample, empty] = imported;
const entries = (report: StructuredReport) => report.sections.flatMap(s => s.blocks).filter((b): b is V2Entry => b.kind === "entry");
function pythonProjection(reports: Report[]) {
  return JSON.parse(execFileSync(python, ["-c", `
import json, sys
from research_workbench.public_daily_projection import project_daily
print(json.dumps([list(project_daily(r).items()) for r in json.load(sys.stdin)], ensure_ascii=False))
`], { cwd: root, env, input: JSON.stringify(reports), encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
}
function mount(report: Report) {
  const version = { sha256: report.sha256, counts: report.counts, path: `${report.day}/${report.sha256}/report.json` };
  const view = render(<MemoryRouter><DailyReportReader day={report.day} days={[report.day]} version={version}
    catalog={{ schemaVersion: 1, days: { [report.day]: { current: report.sha256, versions: [version] } } }} result={{ data: report }} /></MemoryRouter>);
  const dom = [...view.container.querySelectorAll<HTMLElement>("[data-report-pointer]")].map(node => [node.dataset.reportPointer, node.textContent]);
  expect(new Set(dom.map(([pointer]) => pointer)).size).toBe(dom.length);
  let expected: [string, string][] | undefined;
  try { expected = [...projectDaily(report)]; } catch { /* malformed reports render only the error state */ }
  if (expected) expect(dom).toEqual(expected);
  return view;
}
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("matches real Python and TypeScript pointers, order and every code point for both shared engine goldens", () => {
  const unicode = structuredClone(sample);
  const entry = entries(unicode)[0];
  entry.structured.method = "😀 e\u0301\u00a0 原文 <边界> [条件] *保留*";
  entry.paragraphs[1] = [{ text: "优化方法：" + entry.structured.method }];
  const whitespaceCases = ["\ufeff保留原文字段"].map(text => {
    const report = structuredClone(sample);
    const row = entries(report)[0];
    row.structured.problem = text;
    row.paragraphs[0] = [{ text: "问题：" + text }];
    return report;
  });
  const reports = [sample, empty, unicode, ...whitespaceCases];
  expect(reports.map(r => [...projectDaily(r)])).toEqual(pythonProjection(reports));
  expect(entries(sample).map(e => v2EntryRows(e).filter(r => r.kind === "labeled").length)).toEqual([3, 3, 3, 3]);
  expect(entries(sample)[2].brief).toBe(true);
  for (const text of ["\u0085", "\u001c"]) {
    const report = structuredClone(sample);
    entries(report)[0].structured.problem = text;
    expect(() => projectDaily(report)).toThrow();
  }
});

it("keeps every legacy archive's original version, literal projection, pointer and reading order", () => {
  const archive = resolve(root, "public/word-reports");
  const catalog = JSON.parse(readFileSync(resolve(archive, "catalog.json"), "utf8"));
  expect(Object.keys(catalog.days)).toHaveLength(61);
  const reports: Report[] = [];
  for (const day of readdirSync(archive).filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n))) {
    for (const version of readdirSync(resolve(archive, day)).filter(n => /^[a-f0-9]{64}$/.test(n))) {
      reports.push(JSON.parse(readFileSync(resolve(archive, day, version, "report.json"), "utf8")));
    }
  }
  expect(reports.length).toBeGreaterThanOrEqual(61);
  expect(reports.every(r => r.schemaVersion === 1)).toBe(true);
  expect(reports.map(r => [...projectDaily(r)])).toEqual(pythonProjection(reports));
}, 30_000);

it("has a DOM pointer for every original paragraph, including all 589 legacy chapter introductions", () => {
  const archive = resolve(root, "public/word-reports");
  let versions = 0, pointers = 0, introductions = 0;
  for (const day of readdirSync(archive).filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n))) {
    for (const version of readdirSync(resolve(archive, day)).filter(n => /^[a-f0-9]{64}$/.test(n))) {
      const report = JSON.parse(readFileSync(resolve(archive, day, version, "report.json"), "utf8")) as Report;
      const { container, unmount } = mount(report);
      const dom = [...container.querySelectorAll<HTMLElement>("[data-report-pointer]")].map(node => [node.dataset.reportPointer, node.textContent]);
      expect(dom, `${day}/${version}`).toEqual([...projectDaily(report)]);
      versions++; pointers += dom.length;
      introductions += report.sections.flatMap(s => s.blocks).filter(b => b.kind === "paragraph" && b.chapterIntro).length;
      unmount();
    }
  }
  expect([versions, pointers, introductions]).toEqual([86, 10807, 589]);
}, 60_000);

it("binds a v2 chapter introduction to its original paragraph pointer without including UI labels", () => {
  const report = structuredClone(sample);
  const section = report.sections[2], intro = "本章关注启动准备的重复开销。";
  section.intro = intro;
  section.blocks.unshift({ kind: "paragraph", parts: [{ text: intro }], chapterIntro: true });
  const { container } = mount(report);
  expect([...container.querySelectorAll<HTMLElement>("[data-report-pointer]")].map(n => [n.dataset.reportPointer, n.textContent])).toEqual([...projectDaily(report)]);
  expect([...projectDaily(report)]).toEqual(pythonProjection([report])[0]);
  expect(container.querySelector('[data-report-pointer="/sections/2/blocks/0/parts"]')?.textContent).toBe(intro);
});

it("shares the exact visible-character, splitlines and heading cases with Python", () => {
  const table = [
    ...cases.invisible.map(text => ({ text, role: true, valid: false })),
    ...cases.headings.map(text => ({ text, role: true, valid: false })),
    ...cases.lineSeparators.map(text => ({ text: `甲${text}乙`, role: true, valid: false })),
    ...cases.valid.map(text => ({ text, role: true, valid: true })),
  ];
  const actual = table.map(row => {
    const entry = structuredClone(entries(sample)[0]);
    entry.structured.problem = row.text;
    entry.paragraphs[0] = [{ text: "问题：" + row.text }];
    try { validateV2Entry(entry); return true; } catch { return false; }
  });
  const python = JSON.parse(execFileSync(process.env.RESEARCH_WORKBENCH_PYTHON || "python3", ["-c", `
import json,sys
from research_workbench.daily_report_contract import single_paragraph
out=[]
for row in json.load(sys.stdin):
 try: single_paragraph(row['text'], 'case', role=row['role']); out.append(True)
 except ValueError: out.append(False)
print(json.dumps(out))
`], { env, input: JSON.stringify(table), encoding: "utf8" }));
  expect(actual).toEqual(table.map(row => row.valid));
  expect(actual).toEqual(python);
});

it("shares native host/port and URL acceptance with Python", () => {
  const table = cases.urls as [string, boolean][];
  const accepted = table.map(([url]) => {
    const entry = structuredClone(entries(sample)[0]);
    entry.source_links[0].url = url; entry.paragraphs.at(-1)![1].url = url;
    try { validateV2Entry(entry); return true; } catch { return false; }
  });
  const python = JSON.parse(execFileSync(process.env.RESEARCH_WORKBENCH_PYTHON || "python3", ["-c", `
import json,sys
from research_workbench.daily_report_contract import validate_source_links
out=[]
for url,_ in json.load(sys.stdin):
 try: validate_source_links([{'label':'来源','url':url}], 'url'); out.append(True)
 except ValueError: out.append(False)
print(json.dumps(out))
`], { env, input: JSON.stringify(table), encoding: "utf8" }));
  expect(accepted).toEqual(table.map(row => row[1])); expect(accepted).toEqual(python);
});

it("renders exactly three colored key-based tags per v2 entry, all six paper supplements, and exact selection text", () => {
  const { container } = mount(sample);
  const cards = container.querySelectorAll(".reader-entry-card");
  expect(cards).toHaveLength(4);
  for (const card of cards) {
    expect([...card.querySelectorAll(".anatomy-tag")].map(node => [node.textContent, node.className])).toEqual([
      ["问题", "anatomy-tag tone-problem"], ["方法", "anatomy-tag tone-method"], ["边界", "anatomy-tag tone-effect"],
    ]);
  }
  for (const supplement of entries(sample)[3].supplements) expect(cards[3].textContent).toContain(supplement.text);
  const projected = [...projectDaily(sample)];
  const dom = [...container.querySelectorAll<HTMLElement>("[data-report-pointer]")].map(node => [node.dataset.reportPointer, node.textContent]);
  expect(dom).toEqual(projected);
  const sources = cards[3].querySelectorAll(".reader-entry-sources a");
  expect([...sources].map(a => a.getAttribute("href"))).toEqual(entries(sample)[3].source_links.map(link => link.url));
});

it("never parses supplemental labels as v2 roles and preserves before/after paragraph indexes", () => {
  const report = structuredClone(sample);
  const entry = entries(report)[0];
  entry.supplements.push({ kind: "experiment_setup", position: "before", text: "问题：此处仅是附加资料" });
  entry.paragraphs.unshift([{ text: entry.supplements[0].text }]);
  const rows = publicEntryRows(entry, 2);
  expect(rows[0]).toEqual({ kind: "plain", parts: entry.paragraphs[0], paragraphIndex: 0 });
  const { container } = mount(report);
  expect(container.querySelectorAll(".anatomy-tag")).toHaveLength(12);
  expect([...projectDaily(report)]).toEqual(pythonProjection([report])[0]);
});

describe("v2 complete sections and one shared introduction source", () => {
  const mutations: [string, (report: StructuredReport) => void][] = [
    ["rename startup to summary", r => r.sections[2].key = "summary"],
    ["duplicate section", r => r.sections.push(structuredClone(r.sections[2]))],
    ["entry in summary", r => r.sections[0].blocks.push(entries(r)[0])],
    ["entry in flow", r => r.sections[1].blocks.push(entries(r)[0])],
    ["wrong order", r => [r.sections[2], r.sections[3]] = [r.sections[3], r.sections[2]]],
    ["unknown section", r => r.sections[2].key = "changed"],
    ["unknown block", r => (r.sections[2].blocks[0] as any).kind = "unknown"],
    ["intro text conflict", r => r.sections[2].blocks.unshift({ kind: "paragraph", chapterIntro: true, parts: [{ text: "乙段原文" }] })],
    ["duplicate intro", r => r.sections[2].blocks.unshift(...[0, 1].map(() => ({ kind: "paragraph" as const, chapterIntro: true, parts: [{ text: "甲段原文" }] })))],
    ["late intro", r => r.sections[2].blocks.push({ kind: "paragraph", chapterIntro: true, parts: [{ text: "甲段原文" }] })],
    ["summary intro", r => { r.sections[0].intro = "甲段原文"; r.sections[0].blocks.unshift({ kind: "paragraph", chapterIntro: true, parts: [{ text: "甲段原文" }] }); }],
    ["summary intro flag only", r => { r.sections[0].intro = ""; r.sections[0].blocks.unshift({ kind: "paragraph", chapterIntro: true, parts: [{ text: "" }] }); }],
    ["flow intro", r => r.sections[1].intro = "甲段原文"],
    ["flow intro flag", r => { r.sections[1].intro = ""; r.sections[1].blocks.unshift({ kind: "paragraph", chapterIntro: true, parts: [{ text: "" }] }); }],
  ];
  it.each(mutations)("rejects %s before rendering or projecting", (_, mutate) => {
    const report = structuredClone(sample);
    if (["intro text conflict", "duplicate intro", "late intro"].includes(_)) report.sections[2].intro = "甲段原文";
    mutate(report);
    expect(() => validateDailyStructure(report)).toThrow();
    expect(() => projectDaily(report)).toThrow();
    const { container } = mount(report);
    expect(container.textContent).toContain("日报结构错误");
    expect(container.querySelectorAll(".reader-entry-card")).toHaveLength(0);
  });
  it("renders every counted engineering/paper card and three tags each with or without a flow section", () => {
    for (const diagram of [true, false]) {
      const report = structuredClone(sample);
      if (!diagram) report.sections = report.sections.filter(s => s.key !== "flow");
      const section = report.sections.find(s => s.key === "startup")!;
      section.intro = "甲段原文";
      section.blocks.unshift({ kind: "paragraph", chapterIntro: true, parts: [{ text: section.intro }] });
      const { container, unmount } = mount(report);
      const count = Object.values(report.counts).reduce((a, b) => a + b, 0);
      expect(container.querySelectorAll(".reader-entry-card")).toHaveLength(count);
      expect(container.querySelectorAll(".anatomy-tag")).toHaveLength(count * 3);
      expect([...container.querySelectorAll<HTMLElement>("[data-report-pointer]")].map(n => [n.dataset.reportPointer, n.textContent])).toEqual([...projectDaily(report)]);
      expect([...projectDaily(report)]).toEqual(pythonProjection([report])[0]);
      unmount();
    }
  });
});

describe("v2 has no legacy text fallback", () => {
  const mutations: [string, (entry: Record<string, any>) => void][] = [
    ["missing structured", e => delete e.structured],
    ...["problem", "method", "effect_and_boundary"].map(key => [`missing ${key}`, (e: Record<string, any>) => delete e.structured[key]] as [string, (e: Record<string, any>) => void]),
    ["empty method", e => e.structured.method = " "],
    ["body double write", e => e.body = "自由正文"],
    ["collapsed paragraphs", e => e.paragraphs = [e.paragraphs.flat()]],
    ["missing supplements", e => delete e.supplements],
    ["drift", e => e.paragraphs[0][0].text = "漂移"],
    ["role prefix", e => e.structured.method = "优化方法：重复标签"],
    ["nested roles", e => e.structured.problem = "问题：甲；优化方法：乙；效果与边界：丙"],
    ["line separator", e => e.structured.problem = "甲\u2029乙"],
    ["unknown supplement", e => e.supplements = [{ kind: "unknown", position: "before", text: "资料" }]],
    ["unsafe source", e => e.source_links[0].url = "javascript:alert(1)"],
  ];
  it.each(mutations)("rejects %s at the gate, evidence projection, and reader", (_, change) => {
    const report = structuredClone(sample);
    change(entries(report)[0]);
    expect(() => validateDailyStructure(report)).toThrow();
    expect(() => projectDaily(report)).toThrow();
    const { container } = mount(report);
    expect(container.textContent).toContain("日报结构错误");
    expect(container.querySelector(".reader-entry-card")).toBeNull();
    expect(container.querySelector(".anatomy-tag")).toBeNull();
  });
  it("rejects a version downgrade and renders an empty period", () => {
    const downgraded = { ...sample, schemaVersion: 1 } as unknown as Report;
    expect(() => projectDaily(downgraded)).toThrow(/伪降/);
    for (const schemaVersion of [null, 0, 3, "2", true]) {
      expect(() => projectDaily({ ...sample, schemaVersion } as unknown as Report)).toThrow(/版本/);
    }
    const { container } = mount(empty);
    expect(container.querySelectorAll(".anatomy-tag")).toHaveLength(0);
    expect(container.textContent).toContain("本期未收录");
  });
});
