// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import sparse from "./__fixtures__/quality-diag-report.json";
import WorkbenchStructuredReport from "./WorkbenchStructuredReport";
import WorkbenchReportPanel from "./WorkbenchReportPanel";
import { WorkbenchApi, type Job } from "./workbench-api";
import { parseStructuredReport } from "./workbench-report-model";
import { reportDisplayTitle } from "./workbench-report-presentation";
import { buildSelectionSelectors, captureDomSelection, decodeReportSelectionAnchor, encodeReportSelectionAnchor } from "./WorkbenchReportSelection";

function report(raw: unknown = sparse) {
  const result = parseStructuredReport(raw, { reportId: "r1" });
  if (!result.ok) throw new Error(result.error);
  return result.report;
}
function select(container: HTMLElement, first: Text, start: number, last: Text, end: number) {
  const range = document.createRange(); range.setStart(first, start); range.setEnd(last, end);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  return captureDomSelection(container)!;
}
function defaultText(container: HTMLElement) {
  const copy = container.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("details").forEach(element => element.remove());
  return copy.textContent!;
}
let api: WorkbenchApi;
let scrollIntoView: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  const bufferModule = "node:buffer";
  const { Blob: FetchBlob } = await import(/* @vite-ignore */ bufferModule);
  vi.stubGlobal("Blob", FetchBlob);
  api = new WorkbenchApi();
  vi.spyOn(api, "report").mockImplementation(async () => new Response(JSON.stringify(sparse)).blob());
  scrollIntoView = vi.fn(function (this: HTMLElement) { const panel = this.closest<HTMLElement>('[role="tabpanel"]'); if (panel) panel.scrollTop = 888; });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
});
afterEach(() => { cleanup(); window.getSelection()?.removeAllRanges(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("P1 reader: synthetic sparse report and retained note coordinates", () => {
  it("uses a public synthetic fixture with consistent source references and sparse boundaries", () => {
    expect(sparse.abstract).toBe(""); expect(sparse.sections).toEqual([]); expect(sparse.papers).toEqual([]);
    expect(sparse.prProgress).toHaveLength(1); expect(sparse.pullRequests).toHaveLength(1); expect(sparse.gaps).toHaveLength(2);
    expect(sparse.pendingPRIds).toEqual([]); expect(sparse.researchQuestions).toEqual([]); expect(sparse.taxonomy).toEqual([]);
    expect(Array.from(sparse.query).length).toBeGreaterThan(36);
    expect(sparse.version).toBe("synthetic-sparse-v1"); expect(sparse.generation.capturedAt).toBe("2000-01-01T00:00:00Z");
    expect(sparse.pullRequests[0].id).toBe("fixture-pr-1");
    expect(sparse.prProgress[0].url).toBe("https://example.org/org/repo/pull/101");
    const sources = sparse.references.map(source => source.id);
    for (const item of [...sparse.prProgress, ...sparse.gaps]) for (const id of item.sourceIds) expect(sources).toContain(id);
    expect(sparse.prProgress[0].relevance).toBe("direct"); expect(sparse.limitations.length).toBeGreaterThan(0);
  });
  it("shows sparse status before PRs/gaps, then methods, limitations and references", () => {
    const { container } = render(<WorkbenchStructuredReport report={report()} canWriteNotes={false} />);
    const pointers = [...container.querySelectorAll("[data-section-pointer]")].map(element => element.getAttribute("data-section-pointer"));
    expect(pointers).toEqual(["/prProgress", "/pullRequests", "/gaps", "/methodology", "/limitations", "/references"]);
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("未提供摘要或完整章节");
    expect(notice.compareDocumentPosition(container.querySelector('[data-section-pointer="/prProgress"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("heading", { name: "局限与不足" })).toBeTruthy();
    expect(container.querySelector('[data-section-pointer="/limitations"]')?.textContent).toContain(sparse.limitations[0]);
  });
  it("keeps conclusions and chapters ahead of materials and does not flag a complete body", () => {
    const { container } = render(<WorkbenchStructuredReport report={report({ ...sparse, abstract: "完整摘要", summary: "结论", sections: [{ title: "正文", paragraphs: ["正文材料"] }] })} canWriteNotes={false} />);
    const pointers = [...container.querySelectorAll("[data-section-pointer]")].map(element => element.getAttribute("data-section-pointer"));
    expect(pointers.slice(0, 4)).toEqual(["/abstract", "/summary", "/sections/0", "/prProgress"]);
    expect(screen.queryByText(/未提供摘要或完整章节/)).toBeNull();
  });
  it("uses Chinese reading labels while preserving original keys in folded details", () => {
    const { container } = render(<WorkbenchStructuredReport report={report()} canWriteNotes={false} />);
    const visible = defaultText(container);
    for (const key of ["effects_and_limits", "optimization:", "problem:", "evidenceLevel", "relevanceReason", "relevance: direct", "observation:", "question:", "validation:", "scope:", "searchDate", "searchStrategy"]) expect(visible).not.toContain(key);
    for (const label of ["效果与边界", "优化方法", "研究问题", "证据依据", "相关原因", "直接相关", "已有观察", "验证方法", "检索策略"]) expect(visible).toContain(label);
    const details = container.querySelector('[data-section-pointer="/prProgress"] details') as HTMLDetailsElement;
    expect(details.open).toBe(false); expect(details.textContent).toContain("effects_and_limits"); expect(details.textContent).toContain("relevanceReason");
  });
  it("shows a deterministic short title and expands the full untouched query", () => {
    const original = JSON.stringify(sparse), short = reportDisplayTitle(sparse.title, sparse.query);
    const { container } = render(<WorkbenchStructuredReport report={report()} canWriteNotes={false} />);
    expect(Array.from(short).length).toBeLessThanOrEqual(36);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(short);
    const details = container.querySelector("header details") as HTMLDetailsElement;
    expect(details.open).toBe(false); fireEvent.click(within(details).getByText("报告信息"));
    expect(details.open).toBe(true); expect(details.textContent).toContain(sparse.query);
    expect(JSON.stringify(sparse)).toBe(original);
    expect(reportDisplayTitle("独立研究短标题", sparse.query)).toBe("独立研究短标题");
    expect(reportDisplayTitle("一份有意写得很长且不同于提问的独立研究报告标题，仍然保留完整标题", "另一条问题")).not.toContain("…");
  });
  it("also localizes nested paper screening labels without rewriting their canonical text", () => {
    const parsed = report({ papers: [{ title: "论文", abstract: "论文摘要", triage: { relevance: "direct", reason: "有直接证据" } }] });
    const { container } = render(<WorkbenchStructuredReport report={parsed} canWriteNotes={false} />);
    expect(defaultText(container)).toContain("筛选结果：相关程度：直接相关; 原因：有直接证据");
    expect(defaultText(container)).not.toContain("relevance: direct");
    expect(parsed.blocksByPointer["/papers/0"].canonicalText).toContain("triage: relevance: direct; reason: 有直接证据");
  });
  it("restores legacy highlights at their original pointer and offsets after localization", () => {
    const parsed = report(), pointer = "/prProgress/0", text = parsed.blocksByPointer[pointer].canonicalText;
    expect(text.startsWith(sparse.prProgress[0].title + "\neffects_and_limits: ")).toBe(true);
    const start = text.indexOf(sparse.prProgress[0].effects_and_limits), exact = "合成测量示例";
    const selectors = buildSelectionSelectors(text, start, start + exact.length), anchor = encodeReportSelectionAnchor(pointer, selectors);
    const { container } = render(<WorkbenchStructuredReport report={parsed} canWriteNotes highlights={[{ id: "old-note", color: "yellow", highlightText: exact, anchor, reportVersion: sparse.version }]} />);
    expect(container.querySelector('[data-report-pointer="/prProgress/0"] mark')?.textContent).toBe(exact);
    const labelStart = text.indexOf("effects_and_limits"), labelSelectors = buildSelectionSelectors(text, labelStart, labelStart + 17);
    cleanup();
    const labelView = render(<WorkbenchStructuredReport report={parsed} canWriteNotes highlights={[{ id: "old-key-note", color: "blue", highlightText: labelSelectors[0].exact, anchor: encodeReportSelectionAnchor(pointer, labelSelectors) }]} />);
    expect(labelView.container.querySelector('mark[data-note-id="old-key-note"]')?.textContent).toContain("效果与边界");
  });
  it("captures selections across translated labels in the unchanged canonical coordinate space", () => {
    const parsed = report(), pointer = "/prProgress/0", canonical = parsed.blocksByPointer[pointer].canonicalText;
    const { container } = render(<WorkbenchStructuredReport report={parsed} canWriteNotes />);
    const block = container.querySelector('[data-report-pointer="/prProgress/0"]')!;
    const label = [...block.querySelectorAll<HTMLElement>("[data-report-canonical-text]")].find(element => element.textContent === "效果与边界：")!;
    const body = label.parentElement!.nextElementSibling!.firstChild as Text;
    const captured = select(container, body, 0, body, 6);
    expect(captured.blockPointer).toBe(pointer); expect(captured.exact).toBe(sparse.prProgress[0].effects_and_limits.slice(0, 6));
    expect(captured.startCodePoint).toBe(Array.from(canonical.slice(0, canonical.indexOf(sparse.prProgress[0].effects_and_limits))).length);
    const spanning = select(container, label.firstChild as Text, 0, body, 6);
    expect(spanning.exact).toBe("effects_and_limits: " + body.data.slice(0, 6));
  });
});

describe("P1 audit regressions: report dictionaries and sparse content", () => {
  it.each(["__proto__", "constructor", "toString", "hasOwnProperty", "unknown_fixture_value"])("renders unknown title and field value %s without dropping text", value => {
    const renderError = vi.spyOn(console, "error");
    const parsed = report({ title: "合成报告", sections: [{ title: value, paragraphs: [value, `problem: ${value}`] }], prProgress: [{ title: "合成条目", problem: value }] });
    const { container } = render(<WorkbenchStructuredReport report={parsed} canWriteNotes={false} />);
    expect(screen.getByRole("heading", { level: 2, name: value }).textContent).toBe(value);
    expect(container.querySelector('[data-report-pointer="/sections/0/paragraphs/0"]')?.textContent).toBe(value);
    expect(container.querySelector('[data-report-pointer="/sections/0/paragraphs/1"]')?.textContent).toBe(`研究问题：${value}`);
    expect(defaultText(container)).toContain(`研究问题：${value}`);
    expect(parsed.blocksByPointer["/sections/0/paragraphs/1"].canonicalText).toBe(`problem: ${value}`);
    expect(renderError).not.toHaveBeenCalled();
  });
  it.each<{ name: string; raw: unknown; materials: string[] }>([
    { name: "empty", raw: {}, materials: [] },
    { name: "summary", raw: { summary: "合成结论" }, materials: ["研究结论"] },
    { name: "papers", raw: { papers: [{ title: "合成论文", abstract: "合成论文摘要" }] }, materials: ["相关论文"] },
    { name: "PRs and gaps", raw: { prProgress: [{ title: "合成 PR", problem: "缓存问题" }], gaps: [{ title: "合成假设", question: "缓存策略是否稳定？" }] }, materials: ["PR 进展", "待验证问题"] },
  ])("describes only the available materials for a sparse $name report", ({ raw, materials }) => {
    render(<WorkbenchStructuredReport report={report(raw)} canWriteNotes={false} />);
    const notice = screen.getByRole("status").textContent!;
    if (!materials.length) expect(notice).toContain("暂无可阅读内容");
    else {
      expect(notice).toContain("未提供摘要或完整章节");
      for (const material of materials) expect(notice).toContain(material);
    }
    for (const absent of ["研究结论", "相关论文", "PR 进展", "待验证问题"].filter(label => !materials.includes(label))) expect(notice).not.toContain(absent);
  });
});

describe("P1 audit regressions: translated selection boundaries", () => {
  const canonical = "prefix\nproblem: body😀alpha", pointer = "/sections/0/paragraphs/0";
  function selectionFixture() {
    const parsed = report({ sections: [{ title: "合成选区", paragraphs: [canonical] }] });
    const { container } = render(<WorkbenchStructuredReport report={parsed} canWriteNotes />);
    const block = container.querySelector(`[data-report-pointer="${pointer}"]`)!;
    const label = block.querySelector<HTMLElement>("[data-report-canonical-text]")!;
    return { container, block, label, prefix: block.firstChild!.firstChild as Text, body: label.parentElement!.nextElementSibling!.firstChild as Text };
  }
  function capture(container: HTMLElement, first: Node, start: number, last: Node, end: number, reverse: boolean) {
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(reverse ? last : first, reverse ? end : start, reverse ? first : last, reverse ? start : end);
    return captureDomSelection(container)!;
  }
  function expectSelection(captured: ReturnType<typeof capture>, exact: string, start: number, end: number) {
    expect(captured).not.toBeNull(); expect(captured.exact).toBe(exact); expect(captured.blockPointer).toBe(pointer);
    expect(captured.startCodePoint).toBe(start); expect(captured.endCodePoint).toBe(end);
    expect(captured.selectors).toEqual(buildSelectionSelectors(canonical, Array.from(canonical).slice(0, start).join("").length, Array.from(canonical).slice(0, end).join("").length));
    expect(captured.anchor.startsWith("wb-sel:v1?")).toBe(true);
    expect(decodeReportSelectionAnchor(captured.anchor)?.blockPointer).toBe(pointer);
  }
  it.each([false, true])("excludes a label when start is exactly at its text end (reverse=%s)", reverse => {
    const { container, label, body } = selectionFixture();
    const captured = capture(container, label.firstChild!, label.textContent!.length, body, 4, reverse);
    expect(window.getSelection()!.toString()).toBe("body");
    expectSelection(captured, "body", 16, 20);
  });
  it.each([false, true])("excludes a label when end is exactly at its text start (reverse=%s)", reverse => {
    const { container, label, prefix } = selectionFixture();
    const captured = capture(container, prefix, 0, label.firstChild!, 0, reverse);
    expect(window.getSelection()!.toString()).toBe("prefix\n");
    expectSelection(captured, "prefix\n", 0, 7);
  });
  it.each([false, true])("retains emoji code point offsets beside a translated label (reverse=%s)", reverse => {
    const { container, body } = selectionFixture();
    expectSelection(capture(container, body, 4, body, 6, reverse), "😀", 20, 21);
  });
  it("expands only a positive overlap with the label to its canonical span", () => {
    const { container, label, body } = selectionFixture();
    expectSelection(capture(container, label.firstChild!, 1, body, 6, false), "problem: body😀", 7, 21);
  });
  it("keeps element child offsets and ignored nodes at translated boundaries", () => {
    const { container, block, label, body } = selectionFixture();
    const ignored = document.createElement("span"); ignored.dataset.selectionIgnore = "true"; ignored.textContent = "忽略控件";
    block.insertBefore(ignored, label.parentElement);
    expectSelection(capture(container, label, label.childNodes.length, body, 4, false), "body", 16, 20);
    expectSelection(capture(container, block, 0, label, 0, false), "prefix\n", 0, 7);
    expectSelection(capture(container, block, 2, body, 4, false), "problem: body", 7, 20);
  });
});

const job = (id = "j1"): Job => ({ id, reportId: id, studyId: "p1", number: 1, query: sparse.query, days: 30, status: "complete", report: { html: "report.html", json: "report.json" }, userReadableUntil: "2099-01-01T00:00:00Z" } as Job);
function panel(selected = job()) { return <WorkbenchReportPanel api={api} available job={selected} jobId={selected.id} jobs={[selected]} onSelect={vi.fn()} context="测试" onClose={vi.fn()} agent={{ enabled: true, defaultStructured: true }} />; }
async function loaded() { await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toBeTruthy()); }
function scroll(panel: HTMLElement, top: number) { panel.scrollTop = top; fireEvent.scroll(panel); }
describe("P1 tab scrolling", () => {
  it("uses the same short title in the header, selector and body", async () => {
    const { container } = render(panel()); await loaded();
    const short = reportDisplayTitle(sparse.title, sparse.query);
    expect(container.querySelector(".wb-report-panel-heading h2")?.textContent).toBe(short);
    expect(screen.getByRole("option").textContent).toBe(`报告 #1 · ${short}`);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(short);
  });
  it("isolates all three scroll positions and starts a different report at the top", async () => {
    const view = render(panel()); await loaded();
    const body = screen.getByRole("tabpanel"); scroll(body, 340);
    expect(body.contains(screen.getByRole("tablist"))).toBe(false);
    fireEvent.click(screen.getByRole("tab", { name: "要点" }));
    const outline = screen.getByRole("tabpanel"); expect(outline.scrollTop).toBe(0); scroll(outline, 220);
    fireEvent.click(screen.getByRole("tab", { name: /笔记/ }));
    const notes = screen.getByRole("tabpanel"); expect(notes.scrollTop).toBe(0); scroll(notes, 120);
    fireEvent.click(screen.getByRole("tab", { name: "正文" })); expect(screen.getByRole("tabpanel").scrollTop).toBe(340);
    fireEvent.click(screen.getByRole("tab", { name: "要点" })); expect(screen.getByRole("tabpanel").scrollTop).toBe(220);
    fireEvent.click(screen.getByRole("tab", { name: /笔记/ })); expect(screen.getByRole("tabpanel").scrollTop).toBe(120);
    view.rerender(panel(job("j2"))); await loaded(); expect(screen.getByRole("tabpanel").scrollTop).toBe(0);
  });
  it("lets an explicit source jump override saved scroll and does not repeat it on a normal tab revisit", async () => {
    const { container } = render(panel()); await loaded(); scroll(screen.getByRole("tabpanel"), 340);
    fireEvent.click(screen.getByRole("tab", { name: "要点" }));
    const entry = [...within(screen.getByRole("region", { name: "目录（TOC）" })).getAllByRole("listitem")].find(element => element.querySelector("code")?.textContent === "/gaps")!;
    fireEvent.click(within(entry).getByRole("button", { name: "定位原文" }));
    expect(screen.getByRole("tab", { name: "正文" }).getAttribute("aria-selected")).toBe("true");
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "start" });
    expect(scrollIntoView.mock.instances.at(-1)).toBe(container.querySelector('[data-section-pointer="/gaps"]'));
    expect(screen.getByRole("tabpanel").scrollTop).toBe(888);
    scrollIntoView.mockClear(); scroll(screen.getByRole("tabpanel"), 950);
    fireEvent.click(screen.getByRole("tab", { name: "要点" })); fireEvent.click(screen.getByRole("tab", { name: "正文" }));
    expect(screen.getByRole("tabpanel").scrollTop).toBe(950); expect(scrollIntoView).not.toHaveBeenCalled();
  });
  it("retains the explicit leaf target when a controlled parent echoes the enclosing section", async () => {
    function Controlled() {
      const [tab, setTab] = useState<"original" | "outline" | "notes">("original");
      const [section, setSection] = useState<string | undefined>(undefined);
      return <WorkbenchReportPanel api={api} available job={job()} context="测试" onClose={vi.fn()} agent={{ enabled: true, defaultStructured: true,
        activeTab: tab, onTabChange: setTab, activeSectionId: section, onSelectSection: reference => setSection(reference.sectionId) }} />;
    }
    const { container } = render(<Controlled />); await loaded();
    fireEvent.click(screen.getByRole("tab", { name: "要点" }));
    const buttons = [...container.querySelectorAll<HTMLElement>('.wb-outline-actions[role="group"]')]
      .filter(group => group.getAttribute("aria-label") === "Research Gaps 操作")
      .flatMap(group => [...group.querySelectorAll<HTMLButtonElement>("button")]).filter(button => button.textContent === "定位原文");
    // The TOC jump targets /gaps; the following derived claim targets /gaps/0.
    expect(buttons.length).toBeGreaterThan(1); fireEvent.click(buttons[1]);
    expect(scrollIntoView.mock.instances.at(-1)).toBe(container.querySelector('[data-report-pointer="/gaps/0"]'));
  });
});
