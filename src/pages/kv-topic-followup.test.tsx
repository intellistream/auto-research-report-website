// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import index from "../../public/word-reports/topics.json";
import type { TopicIndex } from "./TopicPages";
import KvQuantizationTopic from "./KvQuantizationTopic";
import { roundingExample } from "./KvQuantizationExample";
import { budgetResults } from "./kv-budget-research";
import { contractExample } from "./KvBudgetTradeoff";
import { reviews, reviewAnchor } from "./KvEvidenceReview";
import { analysisLink, kvQuantizationProblems } from "./kv-quantization-data";
import { a3Rows } from "./kv-a3";
import { alignChoices, blockChoices, pageBudget } from "./kv-page-budget";
import { experimentSearch, findExperiments, guideLink, loads, platformFilters, platforms, readGuideSelection } from "./kv-experiments";
import { baselineRun, batchCases, breakEvenTokens, int8Run } from "./kv-batch";
import { matchPageRange, pageBlocks } from "./public-page-dom";

const base = "/topics/kv-quantization";
function Location() {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  return <><output data-testid="url">{search}{hash}</output>
    <button onClick={() => navigate(-1)}>后退</button>
    <button onClick={() => navigate(1)}>前进</button></>;
}
function view(query = "") {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  return render(<MemoryRouter initialEntries={[base + query]}>
    <Location /><KvQuantizationTopic topic={(index as unknown as TopicIndex).topics.find(t => t.id === "kv-quantization")!} />
  </MemoryRouter>);
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const urls = (q: string) => findExperiments(q).map(hit => hit.to);

describe("KV queries use reported conditions", () => {
  it("connects the 11 guide comparisons and 22 experiment entries without dropping extra filters", () => {
    expect(urls("")).toHaveLength(22);
    expect(readGuideSelection(new URLSearchParams()).matches).toHaveLength(11);
    for (const platform of ["", ...platforms]) {
      for (const load of ["", ...loads]) {
        const search = new URL(experimentSearch({ platform, load }), "https://example.org").searchParams;
        const q = search.get("q") ?? "";
        expect(platformFilters(q)).toEqual({ platform, load });
        const guide = readGuideSelection(new URLSearchParams({ platform, load }));
        const results = findExperiments(q).map(hit => hit.id).filter(Boolean);
        expect(results).toEqual(guide.matches.map(row => row.id));
      }
    }
    expect(platformFilters("910B2，16K，并发8")).toBeUndefined();
    expect(platformFilters("H100 C8")).toBeUndefined();
    expect(platformFilters("，；")).toBeUndefined();
    view("?view=analysis&panel=materials&q=910B2， 并发8&kind=experiment");
    expect(document.querySelectorAll(".acl-experiment-results li")).toHaveLength(2);
    fireEvent.click(screen.getByText("用相同条件看导引"));
    expect(document.querySelectorAll(".kv-case")).toHaveLength(1);
    expect((screen.getByLabelText("硬件平台") as HTMLSelectElement).value).toBe("昇腾 910B2");
  });

  it("matches filtered metrics to the same archived experiment even when the destination changes", () => {
    const { container } = view("?view=analysis&panel=materials");
    const published = pageBlocks(container).map(({ text, context }) => ({ text, context }));
    const row = published.findIndex(b => b.text.includes("MMLU-Pro · 输出速度"));
    expect(row).toBeGreaterThan(-1);
    const input = screen.getByRole("searchbox");
    fireEvent.click(screen.getByRole("button", { name: "实验" }));
    for (const [metric, label, anchor] of [
      ["TPOT", "TPOT", "kv-ascend-results"], ["显存占用", "HBM", "kv-ascend-hbm"],
      ["HBM", "HBM", "kv-ascend-hbm"], ["等输出", "等输出推算", "kv-batch-equal"],
      ["持平", "耗时持平点", "kv-batch-balance"],
    ]) {
      fireEvent.change(input, { target: { value: "910B2 " + metric } });
      const link = container.querySelector(".acl-experiment-results a")!;
      expect(link.querySelector("mark")?.textContent).toContain(label);
      expect(link.getAttribute("href")).toBe(analysisLink("serving-benefit") + "#" + anchor);
      const visible = pageBlocks(container);
      const at = visible.findIndex(block => block.element === link.closest("li"));
      expect(at).toBeGreaterThan(-1);
      expect(matchPageRange(visible, at, at, published)).toBe(row);
      expect(visible.some(block => block.text.includes("实验对照 · 1 项"))).toBe(false);
    }
  });

  it("accepts pasted lists of conditions without splitting thousands or changing the C8 filter", () => {
    const target = urls("910B2 16K 并发8");
    expect(target).toHaveLength(1);
    for (const q of ["910B2，16K，并发8", "910B2, 16K, 并发8", "昇腾910B2、16,384；并发 8", "910B2;16，384, 并发：8"]) {
      expect(urls(q)).toEqual(target);
    }
    expect(urls("910B2,512")).toEqual(urls("910B2 512"));
    expect(urls("910B2，16K，C8")).toEqual([]);
    expect(urls("H100、C8")).toEqual([]);
    expect(urls("A3；C8")).toHaveLength(3);
    expect(urls("，，；")).toEqual([]);
  });

  it("does not index concurrency suffixes or commit hashes as C8 formats", () => {
    expect(urls("C8")).toEqual(urls("昇腾 A3 C8"));
    expect(urls("C8")).toHaveLength(3);
    expect(urls("910B2 C8")).toHaveLength(0);
    expect(urls("910B2 INT8 16K")).toEqual(urls("910b2-qwen-c8"));
    expect(urls("C8").some(url => url.includes("h100"))).toBe(false);
    expect(urls("h100-llama-c8")).toHaveLength(1);
    expect(urls("H100 C8")).toEqual([]);
    view("?view=analysis&panel=materials&q=C8");
    expect(document.querySelector('[data-card-id="pr-vllm-24914"]')).toBeNull();
    expect(document.querySelector('[data-card-id="pr-ascend-11228"]')).toBeTruthy();
  });

  it("treats concurrency as a whole value regardless of whitespace", () => {
    expect(urls("并发 8")).toEqual(urls("并发8"));
    expect(urls("并发 8")).toHaveLength(4);
    expect(urls("H100 并发 8")).toHaveLength(2);
    expect(urls("并发 1")).not.toEqual(urls("并发8"));
    expect(urls("并发 80")).toEqual([]);
    expect(urls("Ｂ２００ 并发 1")).toEqual([]);
    expect(urls("B70 逐档加并发")).toHaveLength(1);
  });

  it.each([["910B2 16K", "910B2 16,384"], ["910B2 4k", "910B2 4096"],
    ["H100 20K", "H100 20000"], ["KVQuant 4bit", "KVQuant 4 位"]])("resolves %s like %s", (left, right) => {
    expect(urls(left).length).toBeGreaterThan(0);
    expect(urls(left)).toEqual(urls(right));
  });

  it("keeps numeric PR lookup, source terms and independent experiment filtering", () => {
    expect(urls("#693")).toEqual([]);
    expect(urls("B70")).toHaveLength(2);
    expect(urls("H100 7659")).toHaveLength(1);
    expect(urls("H100 16K")).toEqual([]);
    expect(urls("分层 FP8")).toHaveLength(2);
    expect(urls("MMLU-Pro")).toHaveLength(2);
    expect(urls("910B2 动态量化")).toContainEqual(expect.stringContaining("kv-gsm8k"));
  });
});

describe("KV demonstration link", () => {
  it.each(["kv-size-latency", "kv-cache-reading"])("retains the same selection via scenario and chapter links to %s", id => {
    const query = "?largest=1.2&group=2&tokens=4000&path=tile&used=129&bits=4&mode=v&platform=" + encodeURIComponent("昇腾") + "+910B2";
    view(query + "#kv-platforms");
    const chapter = document.querySelector<HTMLAnchorElement>('.kv-guide-nav a[href$="#' + id + '"]')!;
    const entry = document.querySelector<HTMLAnchorElement>('.kv-scenarios a[href$="#' + id + '"]')!;
    expect(entry.href).toBe(chapter.href);
    fireEvent.click(entry);
    expect(screen.getByTestId("url").textContent).toBe(query + "#" + id);
    expect((screen.getByLabelText("摘要输入长度") as HTMLInputElement).value).toBe("4000");
    expect(screen.getByRole("button", { name: "分块还原" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByText("后退"));
    expect(screen.getByTestId("url").textContent).toBe(query + "#kv-platforms");
  });

  it("shares the example, reading path and experiment settings together", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    const first = view();
    const button = (name: string) => screen.getByRole("button", { name });
    fireEvent.change(screen.getByRole("slider", { name: "第四个数" }), {target: {value: "0.5"}});
    fireEvent.click(button("每两个数一组"));
    fireEvent.click(button("较短文档 · 4K"));
    fireEvent.click(button("分块还原"));
    fireEvent.click(button("2 位"));
    fireEvent.change(screen.getByRole("combobox", { name: "硬件平台" }), { target: { value: "NVIDIA B200" } });
    fireEvent.click(button("复制当前演示"));
    await screen.findByText("已复制");
    const link = new URL(copy.mock.calls[0][0]);
    expect(link.search + link.hash).toBe(screen.getByTestId("url").textContent);
    first.unmount();
    view(link.search + link.hash);
    for (const name of ["每两个数一组", "较短文档 · 4K", "分块还原", "2 位"]) {
      expect(button(name).getAttribute("aria-pressed")).toBe("true");
    }
    expect((screen.getByRole("slider", { name: "第四个数" }) as HTMLInputElement).value).toBe("0.5");
    expect((screen.getByRole("combobox", { name: "硬件平台" }) as HTMLSelectElement).value).toBe("NVIDIA B200");
  });

  it("preserves default links and rejects malformed or out-of-range settings", () => {
    const invalid = new URLSearchParams("largest=1.43&group=999&tokens=999999&path=oops");
    expect(guideLink(readGuideSelection(invalid), "kv-size-latency")).toBe(base + "#kv-size-latency");
    expect(guideLink(readGuideSelection(new URLSearchParams("bits=2")), "kv-quality")).toBe(base + "?bits=2#kv-quality");
  });

  it("restores history on chapter navigation without adding a history entry per adjustment", () => {
    view("?tokens=4000#kv-size-latency");
    const slider = screen.getByRole("slider", { name: "摘要输入长度" }) as HTMLInputElement;
    fireEvent.click(within(screen.getByRole("navigation", {name:"导引章节"})).getByText("读回来怎么算"));
    for (const value of ["6000", "13000", "19000"]) fireEvent.change(slider, { target: { value } });
    fireEvent.click(screen.getByText("后退"));
    expect(slider.value).toBe("4000");
    fireEvent.click(screen.getByText("前进"));
    expect(slider.value).toBe("19000");
  });
});

describe("Allocated KV pages", () => {
  it("charges a full page and its scales on allocation, and padding per page", () => {
    expect(pageBudget(127, 128, 0)).toMatchObject({data: 254*1024, vacancies: 2*1024, metadata: 8*1024, int8: 264*1024});
    expect(pageBudget(128, 128, 0)).toMatchObject({pages: 1, int8: 264*1024, bf16: 512*1024, empty: 0});
    expect(pageBudget(129, 128, 0)).toMatchObject({pages: 2, int8: 528*1024, bf16: 1024*1024, empty: 127});
    expect(pageBudget(129, 128, 64)).toMatchObject({padding: 112*1024, int8: 640*1024});
    for (const block of blockChoices) for (const align of alignChoices) {
      for (let tokens = 1; tokens <= 256; tokens++) {
        const b = pageBudget(tokens, block, align);
        expect(b.data + b.vacancies + b.metadata + b.padding).toBe(b.int8);
        expect(b.empty + tokens).toBe(b.pages * block);
        expect(b.int8 % (b.pages * (align * 1024 || 1))).toBe(0);
        expect(b.metadata).toBe(b.pages * block * 64);
      }
    }
  });

  it("keeps page capacity separate from the H100 curve and restores the allocation example", () => {
    view("?used=129&align=64#kv-page-budget");
    const calculator = within(document.querySelector<HTMLElement>(".kv-budget")!);
    expect(calculator.getByRole("status").textContent).toContain("640 KiB");
    fireEvent.change(calculator.getByLabelText("每页槽位"), {target: {value:"64"}});
    fireEvent.click(calculator.getByRole("button", {name:"65 · 多一个"}));
    expect(calculator.getByRole("status").textContent).toContain("384 KiB");
    expect(screen.getByTestId("url").textContent).toContain("used=65&block=64&align=64#kv-page-budget");
    expect((screen.getByRole("slider", {name:"摘要输入长度"}) as HTMLInputElement).value).toBe("64000");
  });
});

describe("A3 benchmark operating points", () => {
  it("reports stage-specific throughput and never labels a changing load as fixed concurrency", () => {
    expect(a3Rows.map(row => ((row.output[1] / row.output[0] - 1) * 100).toFixed(1))).toEqual(["72.0", "3.9", "23.1"]);
    expect(urls("A3 C8 128K")).toHaveLength(2);
    expect(urls("A3 16K")).toHaveLength(1);
    expect(urls("A3 并发8")).toHaveLength(0);
    expect(urls("A3 128K 端到端")).toHaveLength(1);
    expect(urls("昇腾A3 128 K TTFT")).toEqual(urls("A3 128K 首字延迟"));
    expect(urls("A3 128K TPOT")).toHaveLength(2);
    expect(urls("A3 ITL")).toHaveLength(0);
    expect(urls("H100 ITL")).toHaveLength(2);
    expect(urls("H100 B200")).toEqual([]);
    expect(urls("H100")).toHaveLength(4);
    expect(urls("NVIDIAH100")).toEqual(urls("H100"));
    expect(urls("Ascend 910b2")).toEqual(urls("昇腾910B2"));
    expect(urls("H100 TTFT 并发8")).toHaveLength(2);
    expect(urls("H100 并发 8 TPOT")).toHaveLength(0);
  });
  it("switches the measured metric while keeping stage and in-flight denominators visible", () => {
    view("?view=analysis&problem=serving-benefit#kv-a3-ttft");
    const focus = within(document.querySelector<HTMLElement>(".kv-a3")!);
    expect(focus.getByRole("table").textContent).toContain("6.825");
    fireEvent.click(focus.getByRole("link", {name:"每秒输出多少？"}));
    expect(focus.getByRole("table").textContent).toContain("6,342.23");
    fireEvent.click(focus.getByRole("link", {name:"后续每个词元呢？"}));
    expect(focus.getByRole("table").textContent).toContain("19.37");
    expect(focus.getByRole("table").textContent).toContain("128 → 164");
    expect(screen.getByTestId("url").textContent).toContain("#kv-a3-tpot");
  });
});

describe("Calibration and numerical error", () => {
  it("clips at the fixed boundary and keeps per-group rounding independent", () => {
    for (const split of [true, false]) for (let n = 5; n <= 80; n++) {
      const fixed = roundingExample(n / 10, split, true);
      const dynamic = roundingExample(n / 10, split);
      expect(fixed[1].restored).toBeCloseTo(0.3, 10);
      expect(fixed[3].restored).toBeCloseTo(Math.min(n / 10, 0.7), 10);
      expect(dynamic[3].restored).toBeCloseTo(n / 10, 10);
      if (split) expect(dynamic[1].restored).toBeCloseTo(0.3, 10);
      for (const row of [...fixed, ...dynamic]) expect(row.code).toBeLessThanOrEqual(7);
    }
    expect(roundingExample(8, false)[1].restored).toBe(0);
  });

  it("uses the same four numbers on both rulers and shares calibration presets", () => {
    view("?largest=0.7&tokens=4000#kv-calibration");
    const panel = within(document.querySelector<HTMLElement>("#kv-calibration")!);
    expect(panel.getByRole("status").textContent).toContain("没有截断");
    fireEvent.click(panel.getByText("超出范围 · 8.0"));
    expect(panel.getByRole("status").textContent).toContain("被舍入到 0.000");
    fireEvent.click(panel.getByText("拆成两组 · 8.0"));
    expect(screen.getByTestId("url").textContent).toBe("?group=2&tokens=4000#kv-calibration");
    expect(panel.getByRole("status").textContent).toContain("可以准确读回");
    expect(screen.getByRole("button", { name: "每两个数一组" }).getAttribute("aria-pressed")).toBe("true");
    expect(panel.getByText("Triton 的逐位置方案").getAttribute("href")).toContain("card=pr-vllm-38378");
  });
});

describe("Holding the byte budget fixed", () => {
  it("separates discarded evidence, preserved order and rounding ties at eight bytes", () => {
    const [lost, found, tied] = [16, 8, 4].map(contractExample);
    for (const row of [lost, found, tied]) expect(row.bits * row.keep.length * 2).toBe(64);
    expect(lost.revision).toBeNull();
    expect(found.revision).toBeGreaterThan(found.original);
    expect(tied.revision).toBe(tied.original);
    expect(tied.original).toBeCloseTo(3 / 7);
    expect(contractExample(5)).toEqual(lost);
  });

  it("restores each scenario by fragment and links to the published evidence", () => {
    view("?view=analysis&problem=budget-tradeoff#kv-budget-4");
    const demo = within(document.querySelector<HTMLElement>(".kv-contract-demo")!);
    expect(demo.getByRole("status").textContent).toContain("分不出高低");
    fireEvent.click(demo.getByText("8 位 · 留 4 段"));
    expect(demo.getByRole("status").textContent).toContain("找回 6 月 8 日");
    fireEvent.click(demo.getByText("16 位 · 留 2 段"));
    expect(demo.getByRole("status").textContent).toContain("修订段已丢弃");
    expect(screen.getByTestId("url").textContent).toBe("?view=analysis&problem=budget-tradeoff#kv-budget-16");
    expect(document.querySelectorAll(".kv-passages [data-retained=true]")).toHaveLength(2);
    expect(document.querySelectorAll(".kv-tradeoff-table tbody tr")).toHaveLength(3);
    expect(screen.getByText("核对论文表 2").getAttribute("href")).toContain("2025.findings-emnlp.429.pdf#page=7");
    expect(screen.getByText("核对表 4 与表 5").getAttribute("href")).toContain("2026.findings-acl.201.pdf#page=7");
  });

  it("keeps the retrieved scores and their nominal denominator together", () => {
    expect(budgetResults.map(row => row.tokens * row.bits)).toEqual([8192, 8192, 8192]);
    expect(budgetResults.map(row => row.ruler)).toEqual([67.5, 74.9, 82.2]);
    expect(budgetResults.map(row => row.code)).toEqual([57.6, 58, 57.6]);
    expect(urls("PyramidKV RULER 8K")[0]).toContain("#kv-budget-table");
    expect(urls("HqeKV 2 位")[0]).toContain("#kv-budget-joint");
    expect(urls("HqeKV 161")).toEqual([]);
    const results = findExperiments("");
    expect(new Set(results.map(row => row.to)).size).toBe(results.length);
    expect(results).toHaveLength(22);
    const cards = kvQuantizationProblems.flatMap(p => [...p.papers, ...p.prs]);
    expect(new Set(cards.flatMap(c => c.evidenceRefs.map(e => e.refId))).size)
      .toBe(cards.flatMap(c => c.evidenceRefs).length);
  });

  it("links all three boundary cases from paging to the guide using the actual byte formula", () => {
    view("?view=analysis&problem=paged-layout");
    const table = document.querySelector<HTMLTableElement>(".kv-page-figure details table")!;
    expect(table.textContent).toContain("528 KiB");
    expect(table.querySelector("a")?.getAttribute("href")).toBe(base + "?used=127#kv-page-budget");
    fireEvent.click(within(table).getByText("129"));
    expect(document.querySelector(".kv-budget-summary")?.textContent).toContain("528 KiB");
  });
});

describe("Following the same three pages through attention", () => {
  it("compares the same step, preserves existing settings and shares a paused frame", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    const start = view("?tokens=4000&used=129#kv-cache-reading");
    const replay = () => within(document.querySelector<HTMLElement>(".kv-attention-figure")!);
    const button = (name: string) => replay().getByRole("button", { name });
    fireEvent.click(button("下一步"));
    for (const [name, count, message, precision, reference] of [
      ["整段还原", 3, "完整副本", "FP16", "cache_utils.py#L704-L710"],
      ["分块还原", 1, "这一小块", "FP16", "2503.18773v3#page=8"],
      ["低精度乘法", 1, "与 K 相乘的 Q", "FP4", "2503.18773v3#page=9"],
    ] as const) {
      fireEvent.click(button(name));
      expect(button("2 准备").getAttribute("aria-current")).toBe("step");
      expect(replay().getByRole("status").textContent).toContain(message);
      expect(document.querySelectorAll('.kv-replay-pages [data-read="true"]')).toHaveLength(count);
      expect(document.querySelector(".kv-path-details dl:not([hidden]) dd")?.textContent).toContain(precision);
      expect(document.querySelector(".kv-path-details p:not([hidden]) a")?.getAttribute("href")).toContain(reference);
    }
    fireEvent.click(button("3 乘法"));
    fireEvent.click(button("复制这一步"));
    await screen.findByText("已复制");
    const url = new URL(copy.mock.calls[0][0]);
    expect(url.search + url.hash).toBe("?tokens=4000&path=multiply&step=3&used=129#kv-cache-reading");
    start.unmount();
    view(url.search + url.hash);
    expect(button("播放")).toBeTruthy();
    expect(button("3 乘法").getAttribute("aria-current")).toBe("step");
    fireEvent.click(button("下一步"));
    expect(button("下一步").hasAttribute("disabled")).toBe(true);
    expect(document.querySelectorAll('.kv-replay-pages [data-read="true"]')).toHaveLength(0);
    fireEvent.click(button("回到第一步"));
    expect(screen.getByTestId("url").textContent).not.toContain("step=");
    for (const step of ["0", "2.5", "5", "nan"]) {
      expect(readGuideSelection(new URLSearchParams({ step })).step).toBe(1);
    }
  });

  it("plays only on request, pauses, ends at release and cancels on navigation", () => {
    vi.useFakeTimers();
    try {
      const first = view("?path=tile#kv-cache-reading");
      const replay = within(document.querySelector<HTMLElement>(".kv-attention-figure")!);
      const tick = () => act(() => { vi.advanceTimersByTime(4000); });
      const click = (name: string) => fireEvent.click(replay.getByRole("button", { name }));
      const current = () => document.querySelector('[aria-current="step"]')?.textContent;
      tick();
      expect(current()).toBe("1 读取");
      click("播放");
      tick();
      click("暂停");
      tick();
      expect(current()).toBe("2 准备");
      click("播放");
      tick();
      tick();
      tick();
      expect(current()).toBe("4 释放");
      click("重播");
      expect(current()).toBe("1 读取");
      first.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("Reading an observation and checking its source", () => {
  it("links every opportunity to its stages and all 20 observation rows back to their stage", () => {
    let count = 0;
    for (const problem of kvQuantizationProblems) {
      const reader = view("?view=analysis&problem=" + problem.id);
      const { rows, stages } = reviews[problem.id];
      const links = document.querySelectorAll<HTMLAnchorElement>(".kv-opportunity-links a");
      expect(links).toHaveLength(stages.length);
      for (const [i, stage] of stages.entries()) {
        fireEvent.click(links[i]);
        expect(document.activeElement?.id).toBe(links[i].hash.slice(1));
        expect(document.querySelector(".kv-stages a[aria-current]")?.textContent).toBe(stage.label);
        const panel = document.querySelector(".kv-stage-reading:not([hidden])")!;
        expect(panel.textContent).toContain(stage.limit);
        expect(panel.textContent).toContain(stage.test);
        const refs = rows.filter(row => row.stage === stage.id);
        expect(refs.length).toBeGreaterThan(0);
        for (const row of refs) {
          fireEvent.click(screen.getByText("定位 " + row.name));
          expect(document.activeElement?.getAttribute("data-evidence")).toBe(row.ref);
          expect(document.activeElement?.getAttribute("data-matched")).toBe("true");
          fireEvent.click(document.activeElement!.querySelector("a[href*='#kv-mechanism-']")!);
          expect(document.activeElement?.id).toBe(links[i].hash.slice(1));
          count++;
        }
        fireEvent.click(screen.getByText(/回到研究机会/));
        expect(document.activeElement?.id).toBe("kv-opportunity-" + problem.id);
      }
      reader.unmount();
    }
    expect(count).toBe(20);
  });

  it("keeps the history and query branches separate on direct entry and after card close", () => {
    const entry = "?view=analysis&problem=attention-consumption#kv-mechanism-attention-consumption-query";
    view(entry);
    expect(document.querySelector(".kv-stage-reading:not([hidden])")?.textContent).toContain("两侧都保留 FP8 缓存");
    const currentSources = () => [...document.querySelectorAll('[data-matched="true"]')].map(node => node.getAttribute("data-evidence"));
    expect(currentSources()).toEqual(["vLLM-24914"]);
    fireEvent.click(screen.getByRole("link", { name: "vLLM #24914" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭卡片详情" }));
    expect(screen.getByTestId("url").textContent).toBe(entry);
    expect(currentSources()).toEqual(["vLLM-24914"]);
    fireEvent.click(document.querySelector(".kv-stages a")!);
    expect(currentSources()).toEqual(["BitDecoding-mechanism"]);
  });

  it("uses every card exactly once and resolves the cited reference on that card", () => {
    expect(Object.keys(reviews).sort()).toEqual(kvQuantizationProblems.map(p => p.id).sort());
    for (const p of kvQuantizationProblems) {
      const { rows, question, check } = reviews[p.id];
      const cards = [...p.papers, ...p.prs];
      expect(rows.map(r => r.card).sort()).toEqual(cards.map(c => c.id).sort());
      expect(check).not.toEqual(p.gap.researchOpportunity);
      const reading = view("?view=analysis&problem=" + p.id);
      const section = screen.getByRole("region", { name: question });
      expect(section.querySelectorAll("[data-evidence]")).toHaveLength(cards.length);
      for (const row of rows) {
        const card = cards.find(c => c.id === row.card)!;
        const ref = card.evidenceRefs.find(r => r.refId === row.ref)!;
        const item = section.querySelector('[data-evidence="' + row.ref + '"]')!;
        expect(item.textContent).toContain(row.finding);
        if (card.kind === "pr") expect(row.name).toContain("#" + card.number);
        expect(item.querySelector("a[data-reading-link]")?.getAttribute("href")).toBe(analysisLink(p.id, card.id));
        expect(item.querySelector("a[target]")?.getAttribute("href")).toBe(ref.sourceUrl);
        expect(item.querySelector("a[target]")?.getAttribute("title")).toBe(ref.section);
      }
      reading.unmount();
    }
  });

  it.each([
    ["serving-benefit", "#kv-a3-ttft", "看 A2/A3 的实现和限制", "首字等多久？"],
    ["budget-tradeoff", "#kv-budget-4", "读实验条件", "4 位 · 留 8 段"],
    ["serving-benefit", "#kv-a3-tpot", "Ascend C8 的容量对照", "后续每个词元呢？"],
  ])("restores the originating question, control and link for %s%s", (question, fragment, name, selected) => {
    const entry = "?view=analysis&problem=" + question + fragment;
    view(entry);
    fireEvent.click(screen.getByRole("link", { name }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("url").textContent).toBe(entry);
    expect(screen.getByRole("link", { name: selected }).getAttribute("aria-current")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("link", { name }));
  });

  it("returns from another question even after switching cards and using Forward", () => {
    const entry = "?view=analysis&problem=model-quality#" + reviewAnchor("model-quality");
    view(entry);
    fireEvent.click(screen.getByRole("link", { name: "vLLM #70427" }));
    fireEvent.click(screen.getByRole("button", { name: "全专题" }));
    fireEvent.click(screen.getByRole("button", { name: "下一张" }));
    expect(screen.getByTestId("url").textContent).toContain("problem=paged-layout&card=paper-kitty");
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("url").textContent).toBe(entry);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "vLLM #70427" }));
    fireEvent.click(screen.getByRole("button", { name: "前进" }));
    expect(screen.getByTestId("url").textContent).toContain("card=paper-kitty");
    fireEvent.click(screen.getByRole("button", { name: "关闭卡片详情" }));
    expect(screen.getByTestId("url").textContent).toBe(entry);
  });

  it("returns a summary card to the previous demo without changing a shared card URL", () => {
    const entry = "?view=analysis&problem=budget-tradeoff#kv-budget-8";
    const reading = view(entry);
    const card = document.querySelector<HTMLElement>('[data-card-id="paper-hqekv"]')!;
    fireEvent.click(card);
    const shared = screen.getByTestId("url").textContent!;
    expect(shared).toBe("?view=analysis&problem=budget-tradeoff&card=paper-hqekv");
    fireEvent.click(screen.getByRole("button", { name: "关闭卡片详情" }));
    expect(screen.getByTestId("url").textContent).toBe(entry);
    expect(document.activeElement).toBe(card);
    reading.unmount();
    view(shared);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("url").textContent).toBe("?view=analysis&problem=budget-tradeoff");
  });

  it("returns from a guide link to its controls, including an expanded scenario", () => {
    const entry = "?largest=2&group=2&bits=4#kv-calibration";
    view(entry);
    const details = document.querySelector<HTMLDetailsElement>(".kv-scenarios")!;
    details.open = true;
    fireEvent.click(screen.getByRole("link", { name: /换到昇腾没有提速/ }));
    expect(screen.getByTestId("url").textContent).toContain("card=pr-hust-693");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("url").textContent).toBe(entry);
    expect(document.querySelector<HTMLDetailsElement>(".kv-scenarios")!.open).toBe(true);
    expect(document.activeElement?.textContent).toContain("换到昇腾没有提速");
  });

  it("returns from a timing table and nested card to the filtered experiment link", () => {
    const entry = "?view=analysis&panel=materials&q=910B2+TPOT&kind=experiment";
    view(entry);
    const result = screen.getByRole("link", { name: /MMLU-Pro.*TPOT/ });
    expect(result.hasAttribute("aria-haspopup")).toBe(false);
    fireEvent.click(result);
    expect(document.activeElement?.id).toBe("kv-ascend-results");
    fireEvent.click(screen.getByRole("link", { name: "查看平台适配条件与实验边界" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement?.textContent).toBe("查看平台适配条件与实验边界");
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(screen.getByTestId("url").textContent).toBe(entry);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: /MMLU-Pro.*TPOT/ }));
  });

  it("restores a manually expanded experiment list after leaving the guide", () => {
    view("?view=analysis&panel=materials");
    const list = document.querySelector<HTMLDetailsElement>(".acl-experiment-results")!;
    list.open = true;
    const result = within(list).getByRole("link", { name: /Gpt-oss-20b.*长度扫描/i });
    fireEvent.click(result);
    expect(document.querySelector<HTMLDetailsElement>("#kv-h100-gpt-oss-length")?.open).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(document.querySelector<HTMLDetailsElement>(".acl-experiment-results")?.open).toBe(true);
    expect(document.activeElement?.textContent).toBe(result.textContent);
  });

  it("distinguishes token rate, request rate and time per output token in the HUST record", () => {
    view("?view=analysis&problem=serving-benefit#kv-ascend-results");
    const pair = within(document.querySelector<HTMLElement>(".kv-service-pair")!);
    const rows = pair.getAllByRole("row").map(row => Array.from(row.querySelectorAll("td"), cell => cell.textContent));
    const seconds = [669.6414255071431, 671.2478602509946];
    expect(rows).toContainEqual(seconds.map(sec => (200 / sec).toFixed(5)));
    expect(rows).toContainEqual([689141, 705836].map((n, i) =>
      (n / seconds[i]).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })));
    expect(rows).toContainEqual([0.09621836459523522, 0.09628791624759424].map(t => (t * 1000).toFixed(2)));
    expect(pair.getByText(/TPOT/)).toBeTruthy();
    expect(urls("910B2 TPOT")).toEqual([analysisLink("serving-benefit") + "#kv-ascend-results"]);
    expect(urls("910B2 TTFT")).toEqual(urls("910B2 TPOT"));
    expect(urls("910B2 并发 200")).toEqual([]);
    expect(screen.getByText(/113,817 和 113,255 MB/).textContent).toContain("漏采");
    expect(urls("910B2 TPOT")).toEqual(urls("910B2 请求完成速率"));
    expect(urls("910B2 TPOT 16K")).toEqual([]);
  });

  it("uses unrounded observed rates and distinguishes a hypothetical time from a measurement", async () => {
    expect(int8Run.rate).toBeCloseTo(1051.52811918994, 10);
    expect(baselineRun.rate).toBeCloseTo(1029.119426830694, 10);
    expect(int8Run.seconds - baselineRun.seconds).toBeCloseTo(1.60643474, 7);
    expect(breakEvenTokens).toBeCloseTo(704146.788695, 5);
    expect(batchCases[1].seconds).toBeCloseTo(655.3709667136, 8);
    expect(Math.floor(breakEvenTokens) / int8Run.rate).toBeLessThan(baselineRun.seconds);
    expect(Math.ceil(breakEvenTokens) / int8Run.rate).toBeGreaterThan(baselineRun.seconds);
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    const start = view("?view=analysis&panel=materials&q=910B2+等输出&kind=experiment");
    const result = () => screen.getByRole("link", { name: /MMLU-Pro.*等输出/ });
    fireEvent.click(result());
    const visible = () => document.querySelector(".kv-duration-case:not([hidden])")!.textContent!;
    expect(visible()).toContain("早 14.27 秒");
    expect(visible()).toContain("未实测");
    fireEvent.click(screen.getByRole("link", { name: "实际输出" }));
    expect(visible()).toContain("原始实测");
    expect(visible()).toContain("晚 1.61 秒");
    fireEvent.click(screen.getByRole("link", { name: "耗时持平点" }));
    expect(visible()).toContain("约 704,147");
    expect(visible()).toContain("未实测");
    fireEvent.click(screen.getByRole("button", { name: "复制整批耗时对照" }));
    await screen.findByText("已复制");
    const link = new URL(copy.mock.calls[0][0]);
    expect(link.hash).toBe("#kv-batch-balance");
    fireEvent.click(screen.getByText("后退"));
    expect(document.activeElement).toBe(result());
    start.unmount();
    view(link.search + link.hash);
    expect(document.activeElement?.id).toBe("kv-batch-balance");
    expect(visible()).toContain("固定速率推算");
  });

  it("opens the HBM sampling limits, shares that disclosure and restores the filtered result", async () => {
    const target = analysisLink("serving-benefit") + "#kv-ascend-hbm";
    for (const q of ["910B2 HBM", "910B2，显存占用", "910B2 显存采样", "ＨＢＭ"]) expect(urls(q)).toEqual([target]);
    const entry = "?view=analysis&panel=materials&q=910B2+HBM&kind=experiment";
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    const first = view(entry);
    const hit = () => screen.getByRole("link", { name: /MMLU-Pro.*HBM/ });
    fireEvent.click(hit());
    const details = () => document.querySelector<HTMLDetailsElement>("#kv-ascend-hbm")!;
    expect(details().open).toBe(true);
    expect(document.activeElement).toBe(details().querySelector("summary"));
    fireEvent.click(screen.getByRole("button", {name:"复制显存采样说明"}));
    await screen.findByText("已复制");
    const link = new URL(copy.mock.calls[0][0]);
    expect(link.pathname + link.search + link.hash).toBe(target);
    fireEvent.click(screen.getByText("后退"));
    expect(document.activeElement).toBe(hit());
    expect(screen.getByTestId("url").textContent).toBe(entry);
    first.unmount();
    view(link.search + link.hash);
    expect(details().open).toBe(true);
    expect(details().textContent).toContain("漏采");
  });
});
