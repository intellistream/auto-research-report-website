// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DailyReportReader from "./DailyReportReader";
import type { Report, StructuredReport } from "./report-preview-data";

const sample = JSON.parse(readFileSync("scripts/tests/fixtures/daily-report-v05/sample.website.json", "utf8")) as StructuredReport;
const historical = JSON.parse(readFileSync("public/word-reports/2026-12-14/b6db204f22a4e7f0e730fcd0f6d94fb56f6de48534553fe93892242f32e9a5f1/report.json", "utf8")) as Report;

function mount(report: Report) {
  const version = { sha256: report.sha256, counts: report.counts, path: `${report.day}/${report.sha256}/report.json` };
  return render(<MemoryRouter><DailyReportReader day={report.day} days={[report.day]} version={version}
    catalog={{ schemaVersion: 1, days: { [report.day]: { current: report.sha256, versions: [version] } } }}
    result={{ data: report }} /></MemoryRouter>);
}

function withSummary(texts: string[]) {
  const report = structuredClone(sample);
  report.sections[0].blocks = [{ kind: "paragraph", parts: texts.map(text => ({ text })) }];
  return report;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([
  ["本期收录 6 条工程更新：4 条来自 vLLM，主要减少重复计算。另两条更新围绕缓存失效和读写展开，性能结论仅适用于各自负载。"],
  ["本期收录 6 条更新。另两条更新需要结合设备和负载阅读。"],
  ["本期收录 6 条更新。", "其余内容解释优化机制与性能边界。"],
  ["本期收录 6 条工程更新：vLLM 4 条、vLLM Ascend 2 条。\n\n另两条更新有不同的适用范围。"],
])("keeps substantive summary parts %j visible outside count details", (...parts) => {
  const { container } = mount(withSummary(parts));
  const paragraph = container.querySelector('[data-report-pointer="/sections/0/blocks/0/parts"]');
  expect(paragraph?.textContent).toBe(parts.join(""));
  expect(paragraph?.closest("details")).toBeNull();
  expect(container.querySelector(".reader-count-details")).toBeNull();
});

it("reveals the historical substantive summary misclassified by the old expression", () => {
  const { container } = mount(historical);
  const paragraph = container.querySelector('[data-report-pointer="/sections/0/blocks/0/parts"]');
  expect(paragraph?.textContent).toContain("工程部分重点看三类开销。");
  expect(paragraph?.closest("details")).toBeNull();
});

it.each([
  "本期收录 6 条更新。",
  "本期收录 6 条工程更新",
  "本期收录 6 条更新：vLLM 4 条、vLLM Ascend 2 条、论文 0 篇。",
  "本期收录 6 条工程更新：vLLM 4 条、vLLM-Ascend 2 条。",
])("keeps a standalone count sentence collapsible: %s", text => {
  const { container } = mount(withSummary([text]));
  const details = container.querySelector<HTMLDetailsElement>(".reader-count-details");
  expect(details).not.toBeNull();
  expect(details?.open).toBe(false);
  expect(details?.querySelector("p")?.textContent).toBe(text);
});

it("does not collapse later paragraphs or a sentence with narrative after a colon", () => {
  const report = withSummary(["本期收录 6 条工程更新：主要减少重复计算。"]);
  report.sections[0].blocks.push({ kind: "paragraph", parts: [{ text: "本期收录 6 条更新。" }] });
  const { container } = mount(report);
  expect(container.querySelector(".reader-count-details")).toBeNull();
});
