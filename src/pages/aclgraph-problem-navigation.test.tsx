// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Link, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AclGraphTopic from "./AclGraphTopic";
import AclGraphAnalysis from "./AclGraphAnalysis";
import { renderAclGraphReading } from "./AclGraphReading";
import { kvQuantizationProblems } from "./kv-quantization-data";
import { ACLGRAPH_PROBLEMS } from "./aclgraph-analysis";
import { graphSections, projectAnalysis } from "./analysis-text";
import { capturePublicSelection, publicSelectionPath } from "./public-content-source";
import { findPublicSelectionRange } from "./public-selection-range";
import versions from "./analysis-text-versions";
import { readingModels } from "./aclgraph-readings";
import { selectReadingEvidence } from "./aclgraph-readings/evidence";

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output aria-label="query">{location.search}</output><button onClick={() => navigate(-1)}>Back</button><button onClick={() => navigate(1)}>Forward</button></>;
}
function show(search: string, previous?: string) {
  const entries = [...(previous ? ["/topics/aclgraph" + previous] : []), "/topics/aclgraph" + search];
  return render(<MemoryRouter initialEntries={entries}><AclGraphTopic /><LocationProbe /></MemoryRouter>);
}
beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("single problem reading and public notes", () => {
  it("reveals a deep-linked KV problem hidden by an earlier inline search", () => {
    const { container } = render(<MemoryRouter initialEntries={["/?view=analysis&problem=serving-benefit"]}>
      <AclGraphAnalysis problems={kvQuantizationProblems} />
      <Link to="?view=analysis&problem=paged-layout">打开分页问题</Link>
    </MemoryRouter>);
    const search = screen.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "GSM8K" } });
    expect(container.querySelector("#problem-paged-layout")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "打开分页问题" }));
    expect(container.querySelector("#problem-paged-layout")).toBeTruthy();
    expect(search.value).toBe("");
  });

  it.each(ACLGRAPH_PROBLEMS)("opens every current material and its schematic in $id with local evidence boundaries", problem => {
    const { container } = show("?view=analysis&problem=" + problem.id);
    const model = readingModels[problem.id];
    const cards = [...problem.papers, ...problem.prs];
    const shelf = screen.getByRole("region", { name: "本题证据" });
    expect(within(shelf).getAllByRole("button")).toHaveLength(cards.length);
    const picker = screen.getByRole("combobox", { name: "按材料定位" });
    fireEvent.click(screen.getByRole("button", { name: "单项工作对照" }));
    for (const card of cards) {
      const tile = container.querySelector<HTMLButtonElement>(`[data-card-id="${card.id}"]`)!;
      fireEvent.click(tile);
      expect(screen.getByRole("dialog").textContent).toContain(card.title);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(document.activeElement).toBe(tile);
      fireEvent.change(picker, { target: { value: card.id } });
      const map = model.works.find(work => work.cardId === card.id)!;
      expect(container.querySelectorAll(".acl-object-board [data-object-id]")).toHaveLength(map.objects.length);
      const switches = within(screen.getByRole("group", { name: "对照运行状态" }));
      expect(switches.getByRole("button", { name: map.states[0] }).getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector(".acl-object-effect")?.textContent).toContain(map.effect[0]);
      fireEvent.click(switches.getByRole("button", { name: map.states[1] }));
      expect(container.querySelector(".acl-object-effect")?.textContent).toContain(map.takeaway);
      expect(container.querySelector(".acl-figure-boundary")?.textContent).toContain(map.shortBoundary);
      const details = container.querySelector(".acl-object-comparison details")!;
      fireEvent.click(details.querySelector("summary")!);
      expect(details.textContent).toContain(map.effect[1]);
      expect(details.textContent).toContain(card.effectsAndLimits.experimentalConditions);
      expect(details.textContent).toContain(card.effectsAndLimits.limitations);
    }
  });

  it("opens a directory and preserves history, canonical body pointers and variable card totals", () => {
    const { container } = show("?view=analysis&utm_source=test");
    const nav = within(screen.getByRole("navigation", { name: "核心问题导航" }));
    expect(nav.getAllByRole("link")).toHaveLength(ACLGRAPH_PROBLEMS.length);
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(0);
    fireEvent.click(nav.getByRole("link", { name: new RegExp(ACLGRAPH_PROBLEMS[0].shortTitle) }));
    const p1 = ACLGRAPH_PROBLEMS[0];
    expect(container.querySelectorAll(".acl-problem-section")).toHaveLength(1);
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(p1.papers.length + p1.prs.length);
    expect(screen.getByText(p1.gap.background).getAttribute("data-report-pointer")).toBe("/analysis/0/0/0");
    expect(container.querySelector(".public-content-selection")).toBeTruthy();
    expect(screen.getByText("机制示意（非同条件实验快照）")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: /下一题/ }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(container.querySelector(".acl-problem-section")?.id).toBe("problem-p1");
    expect(screen.getByLabelText("query").textContent).toContain("utm_source=test");
  });

  it("closes a direct card deep link into the correct problem and returns focus", () => {
    const p = ACLGRAPH_PROBLEMS[0], card = p.prs.at(-1)!;
    const { container } = show(`?view=evidence&problem=p6&card=${card.id}&utm_campaign=deep`);
    expect(screen.getByRole("dialog").textContent).toContain(card.title);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement?.id).toBe("acl-problem-heading-p1");
    const tile = container.querySelector<HTMLButtonElement>(`[data-card-id="${card.id}"]`)!;
    fireEvent.click(tile);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(tile);
  });

  it.each(["p2", "p3", "p4", "p5"])("projects one edited assessment into all %s reading surfaces", id => {
    const problem = structuredClone(ACLGRAPH_PROBLEMS.find(item => item.id === id)!);
    const assessment = problem.assessment!;
    assessment.inference = "复核后的推理";
    assessment.validation = "修订后的验证条件";
    assessment.stopCondition = "修订后的停止条件";
    const { container } = render(<MemoryRouter initialEntries={["/?view=analysis&problem=" + id]}>
      <AclGraphAnalysis problems={[problem]} paginateProblems renderProblemReading={renderAclGraphReading} />
    </MemoryRouter>);
    const expected = [assessment.inference, assessment.validation, assessment.stopCondition];
    const boundaries = container.querySelector<HTMLElement>(".acl-problem-boundaries")!;
    fireEvent.click(boundaries.querySelector("summary")!);
    for (const text of expected) expect(within(boundaries).getByText(text)).toBeTruthy();
    expect([...container.querySelectorAll(".acl-hypothesis p")].map(p => p.textContent)).toEqual(expected);
    fireEvent.click(container.querySelector(".acl-discussion-grid .acl-locate-path")!);
    fireEvent.click(container.querySelector(".acl-story-future summary")!);
    expect(container.querySelector(".acl-story-future details p")?.textContent).toBe(assessment.validation);
  });

  it.each(["p2", "p3", "p4", "p5"])("locates the entire %s path from a comparison and returns focus from evidence", id => {
    const { container } = show("?view=analysis&problem=" + id);
    const thread = readingModels[id].research[0];
    const discussion = container.querySelector(".acl-research-discussion")!;
    const material = discussion.querySelector<HTMLButtonElement>(".acl-observation-links button")!;
    fireEvent.click(material);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(material);
    fireEvent.click(screen.getByRole("button", { name: "单项工作对照" }));
    const locate = discussion.querySelector(".acl-locate-path")!;
    const original = container.querySelector(".acl-object-comparison-header")!.textContent;
    fireEvent.click(locate);
    expect(container.querySelector(".acl-object-comparison")).toBeNull();
    expect(container.querySelector(".acl-system-edge[aria-pressed=true]")?.getAttribute("data-relation")).toBe(thread.entry);
    expect(container.querySelectorAll(".acl-system-edge[data-linked=true]")).toHaveLength(Object.keys(thread.annotations).length);
    expect(container.querySelectorAll(".acl-path-note")).toHaveLength(Object.keys(thread.annotations).length);
    const selected = container.querySelector<HTMLSelectElement>(".acl-material-picker select")!.value;
    expect(thread.sourceIds).toContain(selected);
    expect(readingModels[id].placements[selected].notes[thread.entry]).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "退出定位" }));
    expect(container.querySelector(".acl-path-caption")).toBeNull();
    expect(container.querySelector(".acl-object-comparison-header")!.textContent).toBe(original);
    expect(document.activeElement).toBe(locate);
  });

  it.each(["p2", "p3", "p4", "p5"])("centers the %s entry after switching from a comparison on a narrow screen", id => {
    const { container } = show("?view=analysis&problem=" + id);
    fireEvent.click(container.querySelector(".acl-map-switch button:last-child")!);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    try {
      fireEvent.click(container.querySelector(".acl-discussion-grid .acl-locate-path")!);
      expect(document.activeElement).toBe(container.querySelector(".acl-system-edge[aria-pressed=true]"));
      expect(Element.prototype.scrollIntoView).toHaveBeenLastCalledWith({ block: "center" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["p2", "p3", "p4", "p5"])("renders the selected evidence under each %s observation", id => {
    const { container } = show("?view=analysis&problem=" + id);
    const problem = ACLGRAPH_PROBLEMS.find(item => item.id === id)!;
    const cards = [...problem.papers, ...problem.prs];
    const observations = readingModels[id].research[0].observations;
    const panels = container.querySelectorAll(".acl-observation details");
    expect(panels).toHaveLength(observations.length);
    observations.forEach((point, index) => {
      const panel = panels[index];
      fireEvent.click(panel.querySelector("summary")!);
      const refs = point.sources.flatMap(source =>
        selectReadingEvidence(cards.find(card => card.id === source.cardId)!, source.refIds));
      const supplemental = problem.assessment!.sourceRefs!.filter(ref => point.sourceRefIds.includes(ref.refId));
      expect(panel.querySelectorAll("p")).toHaveLength(refs.length + supplemental.length);
      for (const ref of [...refs, ...supplemental]) expect(panel.textContent).toContain(ref.quoteExcerpt);
      const ids = refs.map(ref => ref.refId);
      expect(ids).not.toContain("ev-nanoflow-3");
      expect(ids).not.toContain("ev-pr-66799-1");
      if (id === "p3" && index === 0) expect(ids).toContain("ev-autograph-3");
      if (id === "p4" && index === 2) {
        expect(panel.querySelectorAll("p strong")).toHaveLength(4);
        for (const text of ["组内完成计数", "接收侧确认", "微批", "计数和标志"]) expect(panel.textContent).toContain(text);
      }
    });
  });

  it.each(ACLGRAPH_PROBLEMS)("keeps each $id material and its evidence together across relation changes", problem => {
    const { container } = show("?view=analysis&problem=" + problem.id);
    const picker = container.querySelector<HTMLSelectElement>(".acl-material-picker select")!;
    for (const card of [...problem.papers, ...problem.prs]) {
      fireEvent.change(picker, { target: { value: card.id } });
      const placement = readingModels[problem.id].placements[card.id];
      for (const [edge, note] of Object.entries(placement.notes)) {
        fireEvent.click(container.querySelector(`.acl-system-edge[data-relation="${edge}"]`)!);
        expect(picker.value).toBe(card.id);
        const column = container.querySelector(".acl-progress-column")!;
        expect(column.querySelector("p")?.textContent).toBe(note.finding);
        expect(column.querySelector(".acl-relation-limit")?.textContent).toContain(note.limit);
        const paragraphs = column.querySelectorAll("details p");
        expect(paragraphs).toHaveLength(note.evidenceRefIds.length);
        selectReadingEvidence(card, note.evidenceRefIds).forEach((ref, index) => {
          expect(paragraphs[index].textContent).toContain(ref.quoteExcerpt);
          expect(paragraphs[index].textContent?.startsWith("卡片解读")).toBe(ref.refId.startsWith("card:"));
        });
      }
    }
  });

  it("shows latency evidence for dispatch and correctness evidence for capture on #21921", () => {
    const { container } = show("?view=analysis&problem=p5");
    fireEvent.change(container.querySelector(".acl-material-picker select")!, { target: { value: "pr-vllm-ascend-21921" } });
    const evidence = (relation: string) => {
      fireEvent.click(container.querySelector(`[data-relation="${relation}"]`)!);
      const panel = container.querySelector(".acl-progress-column details")!;
      fireEvent.click(panel.querySelector("summary")!);
      return panel.textContent;
    };
    expect(evidence("capture")).toContain("首个输出");
    expect(evidence("dispatch")).toMatch(/首词时延改善.*卡片解读.*155 ms.*140 ms/);
    expect(container.querySelector(".acl-relation-limit")?.textContent).toMatch(/32768.*3318 ms.*3314 ms/);
  });

  it("shows zero research opportunities for P6 alongside the canonical reason", () => {
    const { container } = show("?view=analysis&problem=p6");
    expect(container.querySelectorAll(".acl-discussion-grid article")).toHaveLength(0);
    expect(screen.getAllByText(ACLGRAPH_PROBLEMS.find(p => p.id === "p6")!.assessment!.reason).length).toBeGreaterThan(0);
  });

  it("returns from a cross-problem material detail to its search context", () => {
    show("?view=analysis&panel=materials&q=%2323481&kind=pr&utm_source=search", "?view=analysis");
    const input = screen.getByRole("searchbox") as HTMLInputElement;
    expect(input.value).toBe("#23481");
    fireEvent.click(screen.getByRole("button", { name: /#23481/ }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("#23481");
    expect(screen.getByLabelText("query").textContent).toContain("kind=pr");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByRole("navigation", { name: "核心问题导航" })).toBeTruthy();
  });

  it("captures and relocates a pinned note in the new reading beside the interactive diagram", () => {
    const { container } = show("?view=analysis&problem=p5");
    const paragraph = container.querySelector<HTMLElement>('[data-report-pointer="/analysis/4/0/0"]')!;
    const range = document.createRange();
    range.setStart(paragraph.firstChild!, 0);
    range.setEnd(paragraph.firstChild!, 8);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    const source = { kind: "topic" as const, id: "aclgraph", version: versions.aclgraph, surface: "analysis" as const };
    const blocks = projectAnalysis(graphSections(ACLGRAPH_PROBLEMS));
    const note = capturePublicSelection(container, source, blocks)!;
    expect(note.highlightText).toBe(paragraph.textContent!.slice(0, 8));
    expect(publicSelectionPath(note.target)).toContain("view=analysis-source");
    expect(findPublicSelectionRange(container, note, blocks)?.range.toString()).toBe(note.highlightText);
    expect(container.querySelector(".acl-lifecycle-object-figure")).toBeTruthy();
    paragraph.textContent = "Changed source text";
    expect(findPublicSelectionRange(container, note, blocks)).toBeNull();
  });
});
