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
import { qualityChoices, qualityPair, qualityPairId } from "./kv-quality";
import { kvMatcher } from "./kv-search";
import { qfaCache, qfaRows } from "./kv-qfa";
import { vectorLoads, vectorRate, vectorRuns } from "./kv-vector-loads";
import { alignChoices, blockChoices, pageBudget } from "./kv-page-budget";
import { experimentAlternatives, experimentSearch, findExperiments, guideLink, loads, platformFilters, platforms, readGuideSelection } from "./kv-experiments";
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
  it("matches only known physical card counts and keeps them apart from concurrency or TP", () => {
    const h100 = urls("H100");
    expect(h100).toHaveLength(4);
    for (const q of ["单卡 H100", "单张 H100", "H100 一张卡", "NVIDIA H100 1卡", "单卡H100"]) {
      expect(urls(q), q).toEqual(h100);
    }
    const double = urls("910B2");
    expect(double).toHaveLength(4);
    for (const q of ["双卡 910B2", "2 张卡 910B2", "2 张 910B2", "两张昇腾 910B2", "910B2 卡数为 2", "双卡昇腾910B2"]) {
      expect(urls(q), q).toEqual(double);
    }
    const eight = urls("A3 TTFT");
    expect(eight).toHaveLength(3);
    for (const q of ["A3 8卡", "八卡 A3", "A3 八张卡", "A3 8 张", "8 张物理 A3 卡", "A3 8 张物理卡", "A3 卡数 8"]) {
      expect(urls(q), q).toEqual(eight);
    }
    expect(urls("A3 八卡 128K/1K")).toHaveLength(2);
    expect(urls("单卡 A100")).toEqual(urls("A100"));
    expect(urls("单卡 B70")).toEqual(urls("B70 RULER"));
    for (const q of ["A3 4 张", "A3 双卡", "A3 八卡 并发 8", "8卡 H100", "910B2 八卡", "A100 80卡", "A3 16 卡"]) {
      expect(urls(q), q).toEqual([]);
    }
  });

  it("keeps total request count separate from output length, card count and concurrency", () => {
    const load = urls("H100 并发8");
    for (const q of ["H100 卡数 1，150 个请求", "H100 150个请求", "H100 请求数 150", "H100 150 请求", "单卡 H100 并发 8，150 个请求", "H100 150 requests"]) {
      expect(urls(q), q).toEqual(load);
    }
    expect(urls("A100 128个请求")).toEqual(urls("a100-int8-loads"));
    expect(urls("A3 660 个请求")).toEqual(urls("a3-e2e-16k"));
    expect(urls("A3 C8 660 个请求")).toEqual(urls("a3-e2e-16k"));
    expect(urls("A3 BF16 660 个请求")).toEqual([]);
    expect(findExperiments("A3 660 个请求")[0].detail).toContain("C8 每轮 660 个请求");
    expect(urls("双卡 910B2 并发8，200个请求")).toEqual(urls("GSM8K"));
    expect(urls("H100 输出128")).toHaveLength(2);
    expect(urls("910B2 两张 200 题")).toEqual(urls("910B2 200 题"));
    for (const q of ["H100 128个请求", "H100 8个请求", "H100 并发150", "A3 164 个请求", "A100 128 卡", "GSM8K 8个请求"]) {
      expect(urls(q), q).toEqual([]);
    }
  });

  it("separates shared prompts from prefix caching and matches only whole percentages", () => {
    const shared = urls("a3-e2e-128k");
    const separate = urls("a3-e2e-16k");
    const cached = urls("A3 前缀缓存 90%");
    expect(cached).toHaveLength(2);
    expect(findExperiments("A3 0% 共享前缀")[0].detail).toContain("无共享前缀");
    expect(findExperiments("A3 90% 共享前缀")[0].detail).toContain("90% 共享前缀");
    for (const q of ["A3 共享前缀 90%", "A3 90%共享前缀", "共享前缀比例为 90 % A3"]) {
      expect(urls(q), q).toEqual(shared);
    }
    for (const q of ["A3 0% 共享前缀", "A3 共享前缀0%", "A3 无共享前缀"]) {
      expect(urls(q), q).toEqual(separate);
    }
    expect(urls("A3 90% 前缀缓存")).toEqual(cached);
    expect(urls("A3 0%")).toEqual([...separate, ...urls("A3 前缀缓存0%")]);
    expect(urls("A3 90%")).toEqual([...shared, ...cached]);
    expect(urls("A3 0.9%")).toEqual(urls("qfa-16k-c9"));
    expect(urls("A3 -7.9%")).toEqual(urls("qfa-64k-c7"));
    for (const q of ["A3 9%", "A3 1%", "A3 共享前缀 9%", "A3 共享前缀 0.9%", "A3 +7.9%", "A3 16K 共享前缀 90%"]) {
      expect(urls(q), q).toEqual([]);
    }
  });

  it("finds paired task scores from the source without confusing fractions and input/output lengths", () => {
    const mmlu = urls("MMLU-Pro 逐题");
    const gsm = urls("GSM8K");
    expect(mmlu).toHaveLength(1);
    expect(urls("MMLU-Pro 95% 区间")).toEqual(mmlu);
    expect(gsm).toHaveLength(1);
    for (const q of ["142/200", "MMLU-Pro 145 / 200", "双卡 910B2 142／200 → 145／200"]) {
      expect(urls(q), q).toEqual(mmlu);
    }
    for (const q of ["194/200", "GSM8K 195 / 200", "GSM8K １９４／２００，１９５／２００"]) {
      expect(urls(q), q).toEqual(gsm);
    }
    expect(urls("MMLU-Pro BF16：142 / 200 → INT8：145 / 200")).toEqual(mmlu);
    expect(urls("GSM8K INT8 答对 195/200")).toEqual(gsm);
    for (const wrong of ["BF16 145/200", "INT8 142/200", "GSM8K INT8：194/200", "BF16 答对 195/200"]) {
      expect(urls(wrong), wrong).toEqual([]);
    }
    expect(findExperiments("145 / 200")[0]).toHaveProperty("highlight", "145/200");
    expect(findExperiments("194/200 → 195/200")[0]).not.toHaveProperty("highlight");
    for (const q of ["42/200", "142/20", "142/201", "GSM8K 142/200", "200/200", "输入/输出 142/200", "A3 142/200", "MMLU-Pro 并发200"]) {
      expect(urls(q), q).toEqual([]);
    }
  });

  it("matches complete metric names, even with units and the abbreviation in parentheses", () => {
    for (const [metric, ...aliases] of [
      ["TTFT", "首字耗时", "首 token 时间", "首字等待（TTFT）", "首个 token 耗时", "首 token 延迟（TTFT）"],
      ["TPOT", "每个后续 token 的平均用时", "后续每个 token 的平均生成时间（TPOT）"],
      ["ITL", "生成间隔", "相邻 token 间隔（ITL）", "相邻两个输出 token 之间的时间"],
    ]) {
      expect(urls(metric).length).toBeGreaterThan(0);
      for (const q of aliases) expect(urls(q), q).toEqual(urls(metric));
    }
    expect(urls("A3 64K 首字耗时")).toEqual([]);
    expect(urls("H100 生成间隔 TPOT")).toEqual([]);
    expect(urls("()")).toEqual([]);
  });

  it("accepts the units readers paste without moving a number between roles", () => {
    const a3 = urls("A3 输入 128K 输出 1K");
    expect(a3).toHaveLength(3);
    for (const q of ["A3 输入长度 128K tokens，输出长度 1K tokens", "A3 输入 128 K 个 token 输出 1K 词元"]) {
      expect(urls(q), q).toEqual(a3);
    }
    expect(urls("A3 输入 1K tokens 输出 128K tokens")).toEqual([]);
    expect(urls("A3 16K并发9")).toEqual(urls("qfa-16k-c9"));
    expect(urls("A3 16K最大并发87")).toEqual(urls("a3-e2e-16k"));
    expect(urls("A3 16K并发87")).toEqual([]);
    expect(urls("A3 并发上限 7")).toEqual([]);
    expect(urls("910B2 输入 4,096 tokens 输出 512 个 token")).toEqual(urls("910b2-qwen-c8"));
    expect(urls("GSM8K 并发数为8，200道题")).toEqual(urls("GSM8K"));
    expect(urls("并发8，201道题")).toEqual([]);
    expect(urls("A100 输出1 tokens")).toEqual(urls("a100-int8-loads"));
    expect(urls("A100 输出 8,192 tokens")).toEqual([]);
  });

  it("retains the input/output order in benchmark shorthand without treating scores as lengths", () => {
    const long = urls("A3 输入128K 输出1K");
    for (const q of ["A3 128K/1K", "A3 输入/输出 128K / 1K", "A3 输入128K／输出1K", "A3 输入长度为128K 输出长度是1K"]) {
      expect(urls(q), q).toEqual(long);
    }
    expect(urls("A3 1K/128K")).toEqual([]);
    expect(urls("A3 64K/1K 前缀缓存比例为90%")).toEqual(urls("qfa-64k-c7"));
    expect(urls("A3 在途请求 23.02")).toEqual(urls("a3-e2e-16k"));
    expect(urls("A3 128K/1K 并发 164")).toEqual([]);
    expect(urls("910B2 输入/输出 4,096/512")).toEqual(urls("910b2-qwen-c8"));
    expect(urls("A100 输入/输出 8192/1")).toEqual(urls("a100-int8-loads"));
    expect(urls("H100 20K/2K")).toEqual(urls("H100 并发8"));
    expect(urls("GSM8K 题数 200 并发数是 8")).toEqual(urls("GSM8K 200题"));
    expect(urls("GSM8K 题数 201")).toEqual([]);
    expect(urls("KVQuant 128K/1K")).toEqual([]);
    expect(kvMatcher("142/200")("正确 142/200", { formats: [] })).toBe(true);
  });

  it.each([
    ["首字等待", "ttft", "763.6", "468.9"],
    ["生成间隔", "itl", "15.18", "8.09"],
    ["整批耗时", "seconds", "672.6", "364.2"],
    ["输出吞吐", "output", "450.3", "831.6"],
  ])("jumps to the H100 %s row in either model and restores the search link", (metric, key, llama, hybrid) => {
    const query = "H100 并发8 " + metric;
    view("?view=analysis&panel=materials&q=" + encodeURIComponent(query) + "&kind=experiment");
    for (const [id, value] of [["h100-llama-c8", llama], ["h100-gpt-oss-c8", hybrid]]) {
      const hash = "#kv-" + id + "-" + key;
      const direct = document.querySelector<HTMLAnchorElement>('.acl-experiment-action a[href$="' + hash + '"]');
      expect(direct).toBeTruthy();
      expect(direct!.closest("li")?.querySelector("mark")).toBeTruthy();
      fireEvent.click(direct!);
      const row = document.querySelector(hash);
      expect(row?.closest("details")?.open).toBe(true);
      expect(row?.getAttribute("aria-current")).toBe("true");
      expect(row?.textContent).toContain(value);
      expect(document.activeElement).toBe(row);
      fireEvent.click(screen.getByRole("button", { name: "后退" }));
      expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe(query);
      expect(document.activeElement?.getAttribute("href")).toBe(direct!.getAttribute("href"));
    }
  });

  it("keeps an overview for multi-metric queries and single-request fits", () => {
    for (const query of ["H100 TTFT ITL", "H100 整批耗时 输出吞吐", "H100 拟合 ITL"]) {
      const hits = findExperiments(query);
      expect(hits).toHaveLength(2);
      expect(hits.every(hit => !("comparison" in hit))).toBe(true);
    }
  });

  it("distinguishes H100 median service ITL from the two single-request fits", () => {
    const measured = findExperiments("H100 20K 并发8 ITL");
    expect(measured.map(hit => hit.id)).toEqual(["h100-llama-c8", "h100-gpt-oss-c8"]);
    expect(measured.map(hit => hit.to)).toEqual(urls("H100 实测 ITL"));
    expect(urls("H100 拟合 ITL")).toEqual(urls("H100 并发 1 ITL"));
    expect(urls("H100 拟合 ITL")).toHaveLength(2);
    expect(urls("H100 并发 8 TPOT")).toEqual([]);
    for (const row of measured) {
      expect(row.detail).toContain("ITL");
      expect(row).toMatchObject({ highlight: "ITL" });
    }
    view("?platform=NVIDIA+H100&load=并发+8&case=h100-llama-c8&case=h100-gpt-oss-c8#kv-platforms");
    const llama = document.getElementById("kv-h100-llama-c8")!;
    const hybrid = document.getElementById("kv-h100-gpt-oss-c8")!;
    expect(llama.textContent).toContain("15.18");
    expect(llama.textContent).toContain("12.93");
    for (const v of ["8.09", "7.90", "7.70", "468.9", "451.7", "456.4"]) expect(hybrid.textContent).toContain(v);
    for (const row of [llama, hybrid]) {
      expect(row.textContent).toContain("中位数");
      expect(row.querySelector("a[href*='#throughput-under-load']")).toBeTruthy();
    }
  });

  it("finds the same measurements by their displayed wording and metric alias", () => {
    for (const term of ["首 token 延迟", "首个 token 时延", "首字等待", "首词元延时", "首Token延迟"]) {
      expect(urls(term), term).toEqual(urls("TTFT"));
      expect(urls("910B2 " + term)).toEqual(urls("910B2 TTFT"));
    }
    expect(urls("B70 P99")).toEqual(urls("B70 第 99 百分位"));
    expect(urls("后续 token 耗时")).toEqual(urls("TPOT"));
    expect(urls("P99")).toHaveLength(1);
    expect(urls("H100 P99")).toEqual([]);
    expect(urls("FP8 KV")).toEqual(urls("FP8"));
    expect(urls("KV cache INT8")).toEqual(urls("INT8"));
    expect(urls("MMLU-Pro 截断")).toContainEqual(expect.stringContaining("kv-pairs"));
    expect(urls("MMLU-Pro 准确率")).toContainEqual(expect.stringContaining("kv-pairs"));
    expect(urls("GSM8K 200")).toEqual(urls("GSM8K 200 题"));
    expect(urls("GSM8K 200")).toHaveLength(1);
    expect(urls("GSM8K 并发 200")).toEqual([]);
    expect(urls("910B2 16K 首 token 延迟")).toEqual([]);
  });

  it("can retrieve every experiment using its own title or unfiltered visible detail", () => {
    for (const row of findExperiments("")) {
      for (const query of [row.title, row.detail, row.title + " " + row.detail]) {
        const hits = findExperiments(query);
        expect(hits.some(hit => hit.to === row.to && hit.detail === row.detail), query).toBe(true);
      }
    }
  });

  it("binds labeled conditions to input, output, concurrency limit, in-flight count or questions", () => {
    expect(urls("A3 输入 128K 输出 1K")).toEqual(urls("A3 128K 1K"));
    expect(urls("A3 128K 1K")).toHaveLength(3);
    expect(urls("A3 输入 1K 输出 128K")).toEqual([]);
    expect(urls("A3 输入1K")).toEqual([]);
    expect(urls("A3 输出 1K")).toHaveLength(7);
    expect(urls("H100 2K")).toEqual(urls("H100 2000"));
    expect(urls("H100 输出 2K")).toHaveLength(2);
    expect(urls("H100 输入 2000")).toEqual([]);
    expect(urls("H100 输入 4096")).toEqual([]);
    expect(urls("H100 输入 4,000")).toHaveLength(1);
    expect(urls("910B2 输入 4000")).toEqual([]);
    expect(urls("910B2 输入：4,096，输出=512，并发8")).toEqual(urls("910b2-qwen-c8"));
    expect(urls("910B2 输入512")).toEqual([]);
    expect(urls("A3 16K 并发上限 87")).toHaveLength(1);
    expect(urls("A3 16K 在途 23.02")).toHaveLength(1);
    expect(urls("A3 16K 并发87")).toEqual([]);
    expect(urls("A3 在途 87")).toEqual([]);
    expect(urls("A3 并发 8")).toEqual([]);
    expect(urls("KVQuant 输入128K")).toEqual([]);
    expect(urls("KVQuant 128K")).toHaveLength(3);
  });

  it("shows counts before filtering and lets the reader relax just one condition on an empty link", () => {
    const entry = "?bits=4&platform=昇腾+910B2&load=长度扫描#kv-platforms";
    view(entry);
    const platform = screen.getByLabelText("硬件平台") as HTMLSelectElement;
    const load = screen.getByLabelText("负载类型") as HTMLSelectElement;
    const count = (select: HTMLSelectElement, value: string) =>
      Array.from(select.options).find(o => o.value === value)?.textContent;
    expect(count(load, "并发 8")).toMatch(/1 组/);
    expect(count(load, "长度扫描")).toMatch(/0 组/);
    expect(count(platform, "NVIDIA H100")).toMatch(/2 组/);
    expect(load.value).toBe("长度扫描");
    expect(platform.value).toBe("昇腾 910B2");
    fireEvent.click(screen.getByRole("button", { name: /只看.*910B2/ }));
    expect(load.value).toBe("");
    expect(platform.value).toBe("昇腾 910B2");
    expect(document.querySelectorAll(".kv-case:not([hidden])")).toHaveLength(1);
    fireEvent.change(load, { target: { value: "长度扫描" } });
    fireEvent.click(screen.getByRole("button", { name: /只看长度扫描/ }));
    expect(platform.value).toBe("");
    expect(load.value).toBe("长度扫描");
    expect(document.querySelectorAll(".kv-case:not([hidden])")).toHaveLength(3);
    expect(screen.getByTestId("url").textContent).toContain("bits=4");
  });

  it.each([["TTFT", "ttft", "a3-e2e-16k"], ["TPOT", "tpot", "a3-e2e-128k"], ["输出吞吐", "output", "a3-decode-128k"]])(
    "opens the matching %s comparison row, keeping the source query on Back", (metric, anchor, id) => {
      const query = "A3 " + (id.endsWith("16k") ? "16K" : "128K") + " " + metric;
      view("?view=analysis&panel=materials&q=" + encodeURIComponent(query) + "&kind=experiment");
      const row = Array.from(document.querySelectorAll<HTMLElement>(".acl-experiment-results li"))
        .find(node => node.querySelector("a")?.getAttribute("href")?.includes(id))!;
      expect(row.querySelector("mark")?.textContent).toContain(metric);
      const direct = row.querySelector<HTMLAnchorElement>('a[href$="#kv-a3-' + anchor + '"]')!;
      fireEvent.click(direct);
      expect(document.querySelector(".kv-a3-switch [aria-current]")?.getAttribute("href")).toContain("#kv-a3-" + anchor);
      expect(document.querySelector(".kv-a3 table:not([hidden]) [aria-current=true]")?.getAttribute("data-case")).toBe(id);
      fireEvent.click(screen.getByRole("button", { name: "后退" }));
      expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe(query);
      expect(document.activeElement?.getAttribute("href")).toBe(direct.getAttribute("href"));
    });

  it("connects all 16 guide comparisons and 27 experiment entries without dropping extra filters", () => {
    expect(urls("")).toHaveLength(27);
    expect(readGuideSelection(new URLSearchParams()).matches).toHaveLength(16);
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
    expect(document.querySelectorAll(".kv-case:not([hidden])")).toHaveLength(1);
    expect((screen.getByLabelText("硬件平台") as HTMLSelectElement).value).toBe("昇腾 910B2");
  });

  it("keeps repeated experiment paragraphs at their published positions through filtering and empty results", () => {
    view();
    const panel = document.querySelector(".kv-case-list")!;
    const snapshot = () => pageBlocks(panel).map(({ text, context }) => ({ text, context }));
    const published = snapshot();
    fireEvent.change(screen.getByLabelText("硬件平台"), { target: { value: "昇腾 A3" } });
    expect(snapshot()).toEqual(published);
    fireEvent.change(screen.getByLabelText("负载类型"), { target: { value: "长度扫描" } });
    expect(panel.querySelectorAll(".kv-case:not([hidden])")).toHaveLength(0);
    expect(snapshot()).toEqual(published);
  });

  it.each([
    ["a3-e2e-16k", "kv-a3-ttft"],
    ["qfa-64k-c7", "kv-qfa"],
  ])("keeps the published row context when highlighting %s", (id, section) => {
    const path = "?view=analysis&problem=serving-benefit";
    const snapshot = () => pageBlocks(document.getElementById(section)!).map(({ text, context }) => ({ text, context }));
    const initial = view(path + "#" + section);
    const published = snapshot();
    initial.unmount();
    view(path + "&case=" + id + "#" + section);
    expect(document.querySelector("tr[aria-current=true]")?.getAttribute("data-case")).toBe(id);
    expect(snapshot()).toEqual(published);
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
      ["KV 容量", "KV 容量", "kv-ascend-results"],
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

  it("keeps a labeled value separate from a following three-digit question count", () => {
    const gsm = urls("GSM8K 200 题");
    expect(gsm).toHaveLength(1);
    for (const q of ["并发 8，200 题", "并发度：８,２００题", "200题，并发数8"]) {
      expect(urls(q), q).toEqual(gsm);
    }
    expect(urls("并发8,201题")).toEqual([]);
    const row = { formats: [], inputs: ["4096"], outputs: ["512"], limits: [128], inFlight: [23.02], questions: 200 };
    for (const q of ["输入4,096，200题", "输出512,200题", "并发上限128，200题", "在途23.02，200题"]) {
      expect(kvMatcher(q)("", row), q).toBe(true);
    }
    expect(kvMatcher("1,200 题")("", { ...row, questions: 1200 })).toBe(true);
    expect(kvMatcher("1,200 题")("", row)).toBe(false);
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

describe("GQA and Triton engineering comparisons", () => {
  it("indexes only the measured platform, roles and metrics of each workload", () => {
    const ids = (q: string) => findExperiments(q).map(hit => hit.id);
    expect(ids("A3 GQA TPOT")).toEqual(qfaRows.map(row => row.id));
    expect(ids("A3 64K 前缀缓存 0%")).toEqual(["qfa-64k-c2"]);
    expect(ids("A3 64K 前缀90%")).toEqual(["qfa-64k-c7"]);
    expect(ids("A3 64K 无前缀缓存")).toEqual(["qfa-64k-c2"]);
    expect(ids("A3 64K 并发2 输出1K")).toEqual(["qfa-64k-c2"]);
    expect(ids("A3 64K 并发7 输出1K")).toEqual(["qfa-64k-c7"]);
    expect(ids("A3 128K TTFT")).toEqual(["a3-decode-128k", "a3-e2e-128k"]);
    expect(ids("A3 128K 输出 1K")).toEqual([...ids("A3 128K TTFT"), "qfa-128k-c4"]);
    expect(ids("A100 8K INT8")).toEqual(["a100-int8-loads"]);
    expect(ids("A100 输入 8,192 输出 1 总吞吐")).toEqual(["a100-int8-loads"]);
    for (const query of ["A2 GQA", "A3 64K C8", "A3 64K TTFT", "910B2 QFA", "A3 64K 前缀 9%",
      "A100 输出8192", "A100 8K 输出吞吐", "A100 8192 并发128", "A100 8192 TPOT", "A100 8K BF16"]) {
      expect(ids(query), query).toEqual([]);
    }
  });

  it("shows four separate baselines and preserves the selected prefix and concurrency after closing a card", () => {
    view("?view=analysis&panel=materials&kind=experiment&q=A3+64K+并发7+TPOT");
    const direct = screen.getByRole("link", { name: "并排看四组吞吐与 TPOT" });
    expect(direct.getAttribute("href")).toBe(base + "?view=analysis&problem=serving-benefit&case=qfa-64k-c7#kv-qfa");
    fireEvent.click(direct);
    const section = document.getElementById("kv-qfa")!;
    expect(document.activeElement).toBe(section);
    expect(section.textContent).toContain("8,799 增至 17,459");
    expect(section.textContent).toContain("前缀缓存比例和并发同时变化");
    expect(section.querySelector("tr[aria-current=true]")?.getAttribute("data-case")).toBe("qfa-64k-c7");
    expect([...section.querySelectorAll("tbody tr")].map(row => [...row.querySelectorAll("td")].map(cell => cell.textContent)))
      .toEqual([["9", "+0.9%", "持平"], ["2", "+2.5%", "+3.0%变慢"], ["7", "+10.3%", "−7.9%变快"], ["4", "+16.1%", "−13.3%变快"]]);
    fireEvent.click(within(section).getByText("核对 GQA 的量化与算子条件"));
    expect(screen.getByTestId("url").textContent).toContain("card=" + qfaCache.id);
    expect(screen.getByRole("dialog").textContent).toContain("quant_mode=12");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement?.textContent).toBe("核对 GQA 的量化与算子条件");
    expect(document.querySelector("#kv-qfa [aria-current=true]")?.getAttribute("data-case")).toBe("qfa-64k-c7");
    fireEvent.click(screen.getByText("后退"));
    expect(document.activeElement?.getAttribute("href")).toBe(direct.getAttribute("href"));
  });

  it.each(["case=qfa-64k-c2#kv-a3-ttft", "case=a3-e2e-16k#kv-qfa", "case=qfa-64k-c7#kv-a3-unknown"])(
    "drops a case for a different source or an invalid view (%s)", input => {
      view("?view=analysis&problem=serving-benefit&" + input);
      expect(screen.getByTestId("url").textContent).not.toContain("case=");
      expect(document.querySelector("tr[aria-current=true]")).toBeNull();
    });

  it("keeps 8 bytes across all widths, and presents total traffic separately from generation speed", () => {
    const rounded = (values: readonly number[]) => Math.round(values.reduce((a, b) => a + b, 0) / values.length);
    expect([rounded(vectorRuns.before), rounded(vectorRuns.after)]).toEqual([3536, 4701]);
    expect(vectorRate).toBe("3,536 → 4,701 token/s");
    view("?path=tile#kv-vector-loads");
    const figure = document.getElementById("kv-vector-loads")!;
    expect(document.activeElement).toBe(figure);
    expect(figure.hidden).toBe(false);
    expect([...figure.querySelectorAll(".kv-load-diagram > div")].map(row =>
      [row.querySelectorAll("i").length, row.querySelectorAll("div > span:has(i)").length])).toEqual([[8, 8], [8, 1], [8, 2]]);
    expect(figure.textContent).toContain("总 token 吞吐 " + vectorRate);
    expect(figure.textContent).toContain("只输出 1 个");
    expect(figure.querySelector('a[href*="pr-vllm-38378"]')).toBeTruthy();
    fireEvent.click(within(figure).getByText(/看 #69170/));
    const body = screen.getByRole("dialog").textContent!;
    for (const value of ["cc00267752", "bb50346e57", "未重跑", "eb42ba63", "A100", "int8_per_token_head"]) expect(body).toContain(value);
    expect(vectorLoads.ascendApplicability).toBe("unverified");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement?.textContent).toContain("#69170");
    fireEvent.click(screen.getByRole("button", { name: "整段还原" }));
    expect(document.getElementById("kv-vector-loads")!.hidden).toBe(true);
  });
});

describe("KV demonstration link", () => {
  it("preserves the archived text and repeated citations when demo controls change", () => {
    const snapshot = () => pageBlocks(document.querySelector(".kv-quant-guide")!)
      .map(({ text, context }) => ({ text, context }));
    const guide = view();
    const published = snapshot();
    expect(published.some(block => block.text.includes("QFA"))).toBe(true);
    expect(published.some(block => block.text === "15.18")).toBe(true);
    guide.unmount();
    for (const setting of ["tokens=66000", "group=2&largest=0.7", "mode=both", "block=16&used=243&align=64",
      "pair=atom4.out3", "mode=k&largest=1.3&tokens=6000&block=64&used=129&bits=4&group=2&path=tile"]) {
      const selection = view("?" + setting);
      const current = pageBlocks(document.querySelector(".kv-quant-guide")!);
      const i = current.findIndex(block => block.text.includes("QFA"));
      expect(matchPageRange(current, i, i, published), setting).toEqual(i);
      expect(snapshot(), setting).toEqual(published);
      selection.unmount();
    }
  });

  it("shows the size estimate and the fitted change next to the length control, including the crossover", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    view("?tokens=66000&used=129#kv-size-latency");
    const picker = within(document.querySelector<HTMLElement>(".kv-size-picker")!);
    const slider = picker.getByRole("slider");
    const outcome = () => picker.getByRole("status").textContent;
    expect(outcome()).toContain("4.03 GiB");
    expect(outcome()).toContain("缩短 1.18 ms");
    expect(outcome()).toContain("拟合");
    await act(async () => { fireEvent.click(picker.getByRole("button", { name: "复制长度对照" })); });
    expect(copy.mock.calls[0][0]).toContain("tokens=66000&used=129#kv-size-latency");
    fireEvent.change(slider, { target: { value: "4000" } });
    expect(outcome()).toContain("250 MiB");
    expect(outcome()).toContain("增加 0.06 ms");
    fireEvent.change(slider, { target: { value: "7000" } });
    expect(outcome()).toContain("接近");
    expect(outcome()).not.toMatch(/缩短|增加/);
    fireEvent.change(slider, { target: { value: "8000" } });
    expect(outcome()).toContain("缩短 0.02 ms");
  });

  it("links the fitted curve to the separate load test without changing the single-request example", () => {
    view("?tokens=66000#kv-size-latency");
    const load = screen.getByRole("link", { name: /看 H100 并发 8/ });
    fireEvent.click(load);
    expect(document.querySelector<HTMLDetailsElement>("#kv-h100-llama-c8")?.open).toBe(true);
    expect(document.querySelector("#kv-h100-llama-c8")?.textContent).toContain("20,000");
    fireEvent.click(screen.getByText("后退"));
    expect(screen.getByTestId("url").textContent).toBe("?tokens=66000#kv-size-latency");
    expect(document.activeElement).toBe(load);
  });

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
    expect(urls("A3 16K")).toHaveLength(2);
    expect(urls("A3 并发8")).toHaveLength(0);
    expect(urls("A3 128K 端到端")).toHaveLength(1);
    expect(urls("昇腾A3 128 K TTFT")).toEqual(urls("A3 128K 首字延迟"));
    expect(urls("A3 128K TPOT")).toHaveLength(3);
    expect(urls("A3 ITL")).toHaveLength(0);
    expect(urls("H100 ITL")).toHaveLength(4);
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
    expect(results).toHaveLength(27);
    const paperRefs = kvQuantizationProblems.flatMap(p => p.papers.flatMap(card => card.evidenceRefs));
    for (const ref of paperRefs) {
      const url = new URL(ref.sourceUrl ?? "");
      if (url.pathname.endsWith(".pdf") || url.pathname.startsWith("/pdf/")) {
        expect(url.hash, ref.refId).toMatch(/^#page=[1-9]\d*$/);
      }
    }
    const figure = paperRefs.find(ref => ref.refId === "BitDecoding-e2e");
    expect(figure?.sourceUrl).toContain("2503.18773v3#page=11");
    expect(figure?.quoteExcerpt).toContain("OOM");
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
  it("cycles Tab through visible dialog controls even when the browser skips links", () => {
    view("?view=analysis&problem=attention-consumption&card=paper-bitdecoding");
    const root = screen.getByRole("dialog");
    const close = within(root).getByRole("button", { name: "关闭卡片详情" });
    const source = root.querySelector<HTMLAnchorElement>(".acl-modal-source-link")!;
    const scope = within(root).getByRole("button", { name: "全专题" });
    // jsdom has no layout. Give only these three controls a visible box.
    for (const el of [close, source, scope]) {
      Object.defineProperty(el, "getClientRects", { value: () => [el.getBoundingClientRect()] });
    }
    close.focus();
    for (const target of [source, scope, close]) {
      fireEvent.keyDown(document.activeElement!, { key: "Tab" });
      expect(document.activeElement).toBe(target);
    }
    for (const target of [scope, source, close]) {
      fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(target);
    }
  });

  it("exposes the design steps as a named group in the paper dialog", () => {
    view("?view=analysis&problem=attention-consumption&card=paper-bitdecoding");
    const dialog = within(screen.getByRole("dialog"));
    const designs = dialog.getByRole("group", { name: "核心设计" });
    const paper = kvQuantizationProblems.flatMap(p => p.papers).find(p => p.id === "paper-bitdecoding")!;
    expect(within(designs).getAllByRole("heading")).toHaveLength(paper.method.designPoints.length);
  });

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
    expect(count).toBe(22);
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
    expect(currentSources()).toEqual(["BitDecoding-mechanism", "vLLM-69170-width"]);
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

  it("separates estimates, fitted intervals and measured service results before opening details", () => {
    view("?bits=2#kv-quality");
    const note = document.getElementById("kv-quality-scope")!;
    expect(note.closest("details, [hidden]")).toBeNull();
    expect(note.textContent).toContain("128K 只用于估算缓存容量");
    expect(note.textContent).toContain("WikiText-2 的独立评测");
    expect(document.querySelector(".kv-quality table:not([hidden])")?.getAttribute("aria-describedby")).toBe(note.id);
    expect(findExperiments("KVQuant 128K").map(hit => hit.detail)).toEqual(
      Array(3).fill(expect.stringContaining("128K 只估算缓存容量")));
    expect(urls("LLaMA-7B · WikiText-2 困惑度与容量估算")).toEqual(urls("KVQuant 128K"));
    expect(urls("H100 ITL 拟合")).toEqual(urls("H100 长度扫描"));
    expect(urls("H100 服务实测")).toEqual(urls("H100 并发8"));
  });

  it("returns through the Ascend checklist to the expanded guide scenario and its controls", () => {
    const entry = "?largest=2&group=2&bits=4#kv-calibration";
    view(entry);
    const details = document.querySelector<HTMLDetailsElement>(".kv-scenarios")!;
    details.open = true;
    fireEvent.click(screen.getByRole("link", { name: /换到昇腾没有提速/ }));
    const diagnosis = document.getElementById("kv-ascend-diagnosis")!;
    expect(document.activeElement).toBe(diagnosis);
    expect(diagnosis.textContent).toContain("1.61 秒");
    expect(diagnosis.textContent).toContain("1.972 秒增至 2.100 秒");
    const menu = within(diagnosis);
    fireEvent.click(menu.getByRole("link", { name: "对照 16K 首字等待" }));
    expect(document.querySelector(".kv-a3 [aria-current=true][data-case]")?.getAttribute("data-case")).toBe("a3-e2e-16k");
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    expect(document.activeElement?.textContent).toBe("对照 16K 首字等待");
    fireEvent.click(menu.getByRole("link", { name: "核对 910B2 配置" }));
    expect(screen.getByTestId("url").textContent).toContain("card=pr-hust-693");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement?.textContent).toBe("核对 910B2 配置");
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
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

describe("KV reading and same-model comparisons", () => {
  it("opens either input in the length calculator without disturbing other controls", () => {
    view("?bits=2&mode=v");
    const examples = document.querySelectorAll<HTMLAnchorElement>(".kv-length-links a");
    expect(examples.length).toBe(2);
    for (const [i, tokens] of [4000, 64000].entries()) {
      const url = new URL(examples[i].href);
      expect(url.hash).toBe("#kv-size-latency");
      expect(readGuideSelection(url.searchParams)).toMatchObject({ tokens, bits: 2, mode: "v" });
      fireEvent.click(examples[i]);
      expect(document.activeElement?.id).toBe("kv-size-latency");
      const delta = document.querySelector(".kv-size-delta")!.textContent!;
      for (const value of i === 0 ? ["250 MiB", "增加 0.06 ms"] : ["3.91 GiB", "缩短 1.14 ms"]) {
        expect(examples[i].textContent).toContain(value);
        expect(delta).toContain(value);
      }
      fireEvent.click(screen.getByText("后退"));
      expect(document.activeElement).toBe(examples[i]);
    }
  });

  it("preserves the current settings from the compact chapter picker and on Back", () => {
    view("?tokens=66000&pair=kv4.out3#kv-quality-pair");
    const nav = screen.getByRole("navigation", { name: "导引章节" });
    const select = within(nav).getByRole("combobox");
    const steps = [...nav.querySelectorAll<HTMLAnchorElement>(".kv-step-links a")];
    expect([...select.querySelectorAll("option")].map(item => "#" + item.value)).toEqual(steps.map(link => link.hash));
    fireEvent.change(select, { target: { value: "kv-platforms" } });
    expect(screen.getByTestId("url").textContent).toBe("?tokens=66000&pair=kv4.out3#kv-platforms");
    expect(document.activeElement?.id).toBe("kv-platforms");
    fireEvent.click(screen.getByText("后退"));
    expect(document.activeElement).toBe(document.querySelector("#kv-quality-pair summary"));
  });

  it("only accepts two known, ordered rows from the same published table", () => {
    expect(new Set(qualityChoices.map(item => item.id)).size).toBe(19);
    for (const first of qualityChoices) for (const second of qualityChoices) {
      const key = first.id + "." + second.id;
      expect(qualityPair(key)).toEqual({ first, second, key });
      const query = new URLSearchParams({ pair: key });
      expect(guideLink(readGuideSelection(query), qualityPairId)).toBe(base + "?pair=" + key + "#" + qualityPairId);
    }
    for (const pair of ["", "kv4", "kv2.out5", "bogus.fp16", "kv3..kv4", "__proto__.kv2", "kv4.out3.nf2"]) {
      expect(readGuideSelection(new URLSearchParams({ pair })).pair).toBeUndefined();
    }
  });

  it("keeps direction, equal values, precision and units when comparing any two rows", () => {
    view("?bits=2&pair=kv4.out3#kv-quality-pair");
    const box = document.querySelector<HTMLDetailsElement>("#kv-quality-pair")!;
    expect(box.open).toBe(true);
    const delta = () => box.querySelector(".kv-pair-delta")!.textContent;
    const [first, second] = within(box).getAllByRole("combobox");
    const choose = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
    expect(delta()).toContain("少占 2.7 GB");
    expect(delta()).toContain("升高 0.03");
    const swap = within(box).getByRole("button", { name: /交换/ });
    fireEvent.click(swap);
    expect(delta()).toContain("多占 2.7 GB");
    expect(delta()).toContain("降低 0.03");
    expect(screen.getByTestId("url").textContent).toBe("?bits=2&pair=out3.kv4#kv-quality-pair");
    choose(first, "flex4");
    choose(second, "out4");
    expect(delta()).toContain("缓存估算相同");
    expect(delta()).toContain("降低 0.04");
    choose(first, "int2");
    choose(second, "nf2");
    expect(delta()).toContain("8,569");
    choose(first, "nf2");
    expect(swap.hasAttribute("disabled")).toBe(true);
    expect(delta()).not.toMatch(/[0-9]/);
    expect(screen.getByRole("button", { name: "2 位" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("binds capacity and perplexity to their own columns even in a multi-number query", () => {
    for (const row of qualityChoices.slice(1)) {
      const query = row.id.slice(-1) + " 位 " + row.method;
      const capacity = row.size.toFixed(1);
      const ppl = row.ppl.toLocaleString("en");
      const expected = "fp16." + row.id;
      for (const values of [capacity + " GB PPL " + ppl, ppl + " PPL " + capacity + "GB"]) {
        expect(findExperiments(query + " " + values)[0]?.comparison?.to).toContain(expected);
      }
      expect(urls(query + " " + ppl + " GB PPL " + capacity)).toEqual([]);
    }
    expect(urls("FlexGen 困惑度：11.09，9.1 GB")).toEqual(urls("FlexGen 2 位"));
    expect(urls("ATOM PPL 16.6 5.77 GB")).toEqual([]);
    expect(experimentAlternatives("FlexGen 9.1 GB PPL 37.37").map(item => item.query)).toEqual(["FlexGen 9.1 GB"]);
  });

  it("makes the two source baselines searchable in the three matching widths", () => {
    expect(urls("ATOM 3 位")).toEqual(urls("KVQuant 3 位"));
    expect(urls("FlexGen 11.09")).toEqual(urls("KVQuant 2 位"));
    expect(urls("FlexGen 9.84")).toEqual([]); // FlexGen-2bit on LLaMA-13B, adjacent to 7B in Table 1.
    expect(urls("FlexGen 37.37")).toEqual([]);
    expect(urls("ATOM 11.09")).toEqual([]);
    expect(findExperiments("FlexGen 11.09")[0].comparison?.to).toBe(base + "?bits=2&pair=fp16.flex2#kv-quality-pair");
    expect(findExperiments("ATOM 37.37")[0].comparison?.to).toContain("fp16.atom2");
    expect(urls("FlexGen 11.09 GB")).toEqual([]);
    expect(urls("FlexGen 4 位")).toEqual(urls("KVQuant 4 位"));
    expect(urls("ATOM 输入128K")).toEqual([]);
  });
});

describe("Experiment query recovery", () => {
  it("keeps the empty query until a separate link is opened and restores it on Back", () => {
    const initial = "?view=analysis&panel=materials&q=910B2+%E5%B9%B6%E5%8F%91+8+TTFT&kind=experiment";
    view(initial);
    expect(document.querySelector(".acl-experiment-results")).toBeNull();
    const options = screen.getByRole("navigation", { name: "放宽一项条件后检索实验" });
    const links = within(options).getAllByRole("link");
    expect(links).toHaveLength(3);
    const link = within(options).getByRole("link", { name: /910B2 TTFT/ });
    expect(screen.getByTestId("url").textContent).toBe(initial);
    fireEvent.click(link);
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("910B2 TTFT");
    expect(document.activeElement).toBe(document.querySelector(".acl-experiment-results summary"));
    expect(document.querySelectorAll(".acl-experiment-results li")).toHaveLength(1);
    fireEvent.click(screen.getByText("后退"));
    expect(screen.getByTestId("url").textContent).toBe(initial);
    expect(document.activeElement?.textContent).toBe(link.textContent);
  });

  it("preserves units and roles for paired lengths, request counts, prefix settings and scores", () => {
    for (const [input, wanted] of [
      ["A3 128K/1K 并发 164", "A3 输入 128K 输出 1K"],
      ["H100 150 个请求 输出 128", "H100 150请求"],
      ["A3 16K 共享前缀 90%", "A3 共享前缀90%"],
      ["GSM8K BF16 194/200 并发9", "GSM8K BF16:194/200"],
    ]) {
      const options = experimentAlternatives(input);
      expect(options.map(o => o.query), input).toContain(wanted);
      for (const { query, count, to } of options) {
        const url = new URL(to, "https://example.org/");
        expect(url.searchParams.get("q")).toBe(query);
        expect(url.searchParams.get("kind")).toBe("experiment");
        expect(count).toBeGreaterThan(0);
        expect(count).toBe(urls(query).length);
      }
    }
    for (const query of ["", "#693 TTFT", "X".repeat(130) + " A3", "https://example.org H100", "KV unknown", "H100"]) {
      expect(experimentAlternatives(query)).toEqual([]);
    }
  });
});
