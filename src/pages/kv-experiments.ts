import { analysisLink, kvTopicPath, pairedScores } from "./kv-quantization-data";
import { alignChoices, blockChoices } from "./kv-page-budget";
import { kvMatcher, kvTerms, relaxedQueries, type KvConditions } from "./kv-search";
import { batchAnchor } from "./kv-batch";
import { a3Rows } from "./kv-a3";
import { qfaCase } from "./kv-qfa";
import { h100Anchor, h100Metrics, platformCases } from "./kv-quantization-comparisons";
import { bitWidths, matchQualityRows, qualityPair, qualityPairId, qualityTable, type Bits } from "./kv-quality";

export const hbmAnchor = "kv-ascend-hbm";
export const platforms = [...new Set(platformCases.map(row => row.platform))];
export const loads = [...new Set(platformCases.map(row => row.load))];
export const platformMatches = (platform: string, load: string) => platformCases.filter(row =>
  (!platform || row.platform === platform) && (!load || row.load === load));
export const errorModes = { original: "原始精度", k: "只量化 K", v: "只量化 V", both: "同时量化" };
export type ErrorMode = keyof typeof errorModes;

export const inputSizes = { min: 1_000, max: 120_000, step: 1_000, initial: 64_000 };
const paths = ["restore", "tile", "multiply"] as const;
export const replaySteps = ["读取", "准备", "乘法", "释放"] as const;

function rangeValue(value: string | null, min: number, max: number, step: number, fallback: number) {
  if (!value || !/^\d+(\.\d+)?$/.test(value)) return fallback;
  const number = Number(value);
  return number >= min && number <= max && Number.isInteger(number * (1 / step)) ? number : fallback;
}

export function readGuideSelection(query: URLSearchParams) {
  const platform = platforms.find(value => value === query.get("platform")) ?? "";
  const load = loads.find(value => value === query.get("load")) ?? "";
  const bits = bitWidths.find(value => String(value) === query.get("bits")) ?? 3;
  const pair = qualityPair(query.get("pair"))?.key;
  const mode = (Object.keys(errorModes) as ErrorMode[]).find(value => value === query.get("mode")) ?? "original";
  const matches = platformMatches(platform, load);
  const opened = matches.filter(row => query.getAll("case").includes(row.id)).map(row => row.id);
  const largest = rangeValue(query.get("largest"), 0.5, 8, 0.1, 8);
  const split = query.get("group") === "2";
  const tokens = rangeValue(query.get("tokens"), inputSizes.min, inputSizes.max, inputSizes.step, inputSizes.initial);
  const path = paths.find(option => option === query.get("path")) ?? "restore";
  const step = rangeValue(query.get("step"), 1, replaySteps.length, 1, 1);
  const occupancy = rangeValue(query.get("used"), 1, 256, 1, 128);
  const block: number = blockChoices.find(n => String(n) === query.get("block")) ?? 128;
  const align: number = alignChoices.find(n => String(n) === query.get("align")) ?? 0;
  return { platform, load, bits, pair, mode, opened, matches, largest, split, tokens, path, step, occupancy, block, align };
}
export type GuideSelection = ReturnType<typeof readGuideSelection>;
export type ChangeSelection = (changes: Partial<Omit<GuideSelection, "matches">>, anchor: string) => void;

export function guideParams({ bits, pair, mode, platform, load, opened, largest, split, tokens, path, step, occupancy, block, align }: Partial<GuideSelection>) {
  const params = new URLSearchParams();
  if (largest !== undefined && largest !== 8) params.set("largest", String(largest));
  if (split) params.set("group", "2");
  if (tokens && tokens !== inputSizes.initial) params.set("tokens", String(tokens));
  if (path && path !== "restore") params.set("path", path);
  if (step && step !== 1) params.set("step", String(step));
  if (occupancy && occupancy !== 128) params.set("used", String(occupancy));
  if (block && block !== 128) params.set("block", String(block));
  if (align) params.set("align", String(align));
  if (bits && bits !== 3) params.set("bits", String(bits));
  if (pair) params.set("pair", pair);
  if (mode && mode !== "original") params.set("mode", mode);
  if (platform) params.set("platform", platform);
  if (load) params.set("load", load);
  opened?.forEach(id => params.append("case", id));
  return params;
}

export function guideLink(selection: Partial<GuideSelection>, anchor: string) {
  const query = guideParams(selection).toString();
  return kvTopicPath + (query ? "?" + query : "") + (anchor ? "#" + anchor : "");
}

type Case = (typeof platformCases)[number];
export function caseLink(row: Case, anchor = "kv-platforms") {
  return guideLink({ platform: row.platform, load: row.load, opened: [row.id] }, anchor);
}

export const a3Case = (id?: string | null) => a3Rows.find(row => row.id === id);
export function a3Comparison(metric: "output" | "ttft" | "tpot", id?: string) {
  const row = a3Case(id);
  return analysisLink("serving-benefit") + (row ? "&case=" + row.id : "") + "#kv-a3-" + metric;
}

export function qfaComparison(id?: string) {
  const row = qfaCase(id);
  return analysisLink("serving-benefit") + (row ? "&case=" + row.id : "") + "#kv-qfa";
}

type Experiment = {
  title: string;
  detail: string;
  to: string;
  terms: string;
  id?: string;
  qualityBits?: Bits;
  conditionsIndex: KvConditions;
};

const timing = "TTFT、TPOT 与请求完成速率";
const capacity = "引擎报告的 KV 容量";
const memory = "显存采样（HBM）";
const equal = "等输出推算";
const balance = "耗时持平点";
function runSize({ deviceCount, requests, requestScope, sharedPrefixPercent }: KvConditions) {
  const cards = deviceCount === 1 ? "单卡" : deviceCount === 2 ? "双卡" : deviceCount ? deviceCount + " 卡" : "";
  const count = requests && [requestScope?.label, requests + " 个请求"].filter(Boolean).join(" ");
  const overlap = sharedPrefixPercent == null ? "" : sharedPrefixPercent ? sharedPrefixPercent + "% 共享前缀" : "无共享前缀";
  return [cards, count, overlap].filter(Boolean).map(label => label + " · ").join("");
}

const gradedRun = {
  platform: "昇腾 910B2", deviceCount: 2, formats: ["bf16", "int8"], questions: 200, requests: 200,
} as const;
function scoredRun([bf16, int8]: readonly [string, string]) {
  return { ...gradedRun, scores: { bf16, int8 } };
}
const batchDetail = "昇腾 910B2 · 双卡 · Qwen3.5-35B-A3B · 200 题";
const experiments: Experiment[] = [
  ...platformCases.map(row => ({
    title: row.platform + " · " + row.model,
    detail: runSize(row.conditionsIndex) + row.load + " · " + row.input
      + ("service" in row ? "，输出约 2,000" : "") + " token · " + row.metric
      + (a3Case(row.id) ? " · TTFT · TPOT" : "")
      + ("service" in row ? h100Metrics.filter(m => !row.metric.includes(m.term)).map(m => " · " + m.term).join("") : ""),
    to: caseLink(row),
    id: row.id, conditionsIndex: { ...row.conditionsIndex, platform: row.platform },
    terms: [row.conditions, row.result, row.advice, row.source,
      "service" in row ? "首字等待 生成间隔 中位数 整批耗时 输出吞吐 " +
        row.service.map(run => [run.ttft, run.itl.toFixed(2), run.seconds, run.output].join(" ")).join(" ") : "",
      row.metric.startsWith("分层选择") ? "分层 FP8" : ""].join(" "),
  })),
  ...bitWidths.map(bits => ({
    qualityBits: bits,
    title: "KVQuant · " + bits + " 位缓存",
    detail: "LLaMA-7B · WikiText-2 独立评测困惑度 · 128K 只估算缓存容量",
    to: guideLink({ bits }, "kv-quality"),
    conditionsIndex: { formats: ["fp16", "int" + bits], estimatedLengths: ["128k"] },
    terms: "PPL 困惑度与容量估算 " + qualityTable(bits).map(row => [row.method, row.size.toFixed(1), "GB", row.ppl].join(" ")).join(" "),
  })),
  {
    conditionsIndex: { formats: [], inputs: ["8k"] },
    title: "RULER 8K 与代码补全 · 同一预算的三种分配", detail: "Llama-3-8B-Instruct · PyramidKV · 16 位、8 位、4 位",
    to: analysisLink("budget-tradeoff") + "#kv-budget-table", terms: "More Tokens Lower Precision 量化 剪枝 驱逐 LongBench 历史覆盖 512 1024 2048",
  },
  {
    conditionsIndex: { platform: "NVIDIA RTX A6000", formats: ["fp16"] },
    title: "HqeKV · 混合位宽与丢弃", detail: "Qwen3-8B · LongBench · 目标平均 2 位",
    to: analysisLink("budget-tradeoff") + "#kv-budget-joint", terms: "KIVI-2 HqeKV-2 FP16 量化 驱逐 RTX A6000 质量",
  },
  {
    conditionsIndex: { formats: ["bf16", "int4"] },
    title: "LongBench · 平均 4 位怎样分配", detail: "Qwen2.5-7B-Instruct · 20 个数据集",
    to: analysisLink("model-quality") + "#kv-longbench", terms: "KVTuner 分层 混合精度",
  },
  {
    conditionsIndex: { platform: "Intel Arc Pro B70", deviceCount: 1, formats: ["bf16", "fp8"], inputs: ["4k", "4096"] },
    title: "RULER · Intel Arc Pro B70", detail: "DeepSeek-R1-Distill-Qwen-7B · 单卡 4K 上下文",
    to: analysisLink("model-quality") + "#kv-ruler", terms: "BF16 FP8 综合分 长文检索",
  },
  {
    conditionsIndex: { formats: ["bf16", "fp8"], inputs: ["256k"] },
    title: "MRCR · 长度分档", detail: "Qwen3-30B-A3B-Instruct-2507 · 最长 256K",
    to: analysisLink("model-quality") + "#kv-mrcr", terms: "vLLM BF16 FP8 Attention AUC 多轮对话 长文检索",
  },
  {
    conditionsIndex: scoredRun(pairedScores.mmlu),
    title: "MMLU-Pro · 逐题对错变化", detail: batchDetail + " · BF16 答对 " + pairedScores.mmlu.join(" → INT8 答对 "),
    to: analysisLink("model-quality") + "#kv-pairs", terms: "动态 INT8 BF16 答题质量 配对准确率差 近似 95% 置信区间 截断 输出上限",
  },
  {
    conditionsIndex: { ...gradedRun, metrics: ["ttft", "tpot", "吞吐"] },
    title: "MMLU-Pro · 输出速度与整批耗时",
    detail: [batchDetail, timing, capacity, memory, equal, balance].join(" · "),
    to: analysisLink("serving-benefit") + "#kv-ascend-results", terms: "动态 INT8 BF16 首字延迟 平均后续 token 耗时 输出吞吐 请求吞吐 请求/秒 HBM 显存占用 显存采样 显存峰值 KV 容量 假设等量 等输出 耗时持平点",
  },
  {
    conditionsIndex: { ...scoredRun(pairedScores.gsm8k), concurrency: 8 },
    title: "GSM8K · 答题质量与截断", detail: batchDetail + " · 并发 8 · BF16 答对 " + pairedScores.gsm8k.join(" → INT8 答对 "),
    to: analysisLink("serving-benefit") + "#kv-gsm8k", terms: "动态 INT8 BF16 准确率 输出上限",
  },
];

export const experimentCount = experiments.length;
export const platformCount = platformCases.length;

type Filters = Pick<GuideSelection, "platform" | "load">;
const platformCode = (platform: string) => platform.split(" ").at(-1) ?? "";

export function experimentSearch({ platform, load }: Filters) {
  const query = [platformCode(platform), load].filter(Boolean).join(" ");
  return experimentQuery(query);
}

export function experimentQuery(query: string) {
  const params = new URLSearchParams({ view: "analysis", panel: "materials" });
  if (query) params.set("q", query);
  params.set("kind", "experiment");
  return kvTopicPath + "?" + params;
}

// Only offer a reverse shortcut for a complete, representable set of conditions.
// "910B2 16K" must not silently lose the length when mapped to the two selectors.
const filterKey = (query: string) => kvTerms(query).sort().join(" ");
const filters = new Map<string, Filters>();
for (const platform of ["", ...platforms]) {
  for (const load of ["", ...loads]) {
    for (const name of [platform, platformCode(platform)]) filters.set(filterKey(name + " " + load), { platform, load });
  }
}
export function platformFilters(keyword: string) {
  const key = filterKey(keyword);
  return key || !keyword.trim() ? filters.get(key) : undefined;
}

export function experimentAlternatives(keyword: string) {
  return relaxedQueries(keyword).flatMap(({ removed, query }) => {
    const count = findExperiments(query).length;
    return count ? [{ removed, query, count, to: experimentQuery(query) }] : [];
  });
}

type ExperimentResult = Experiment & { highlight?: string; comparison?: { to: string; label: string } };

export function findExperiments(keyword: string): ExperimentResult[] {
  const input = keyword.normalize("NFKC").trim().toLowerCase();
  if (input.startsWith("#")) return [];
  const tokens = kvTerms(input);
  const requested = [
    { id: "ttft", name: "TTFT", label: "对照首字等待", match: tokens.includes("ttft") },
    { id: "tpot", name: "TPOT", label: "对照后续 token 耗时", match: tokens.includes("tpot") },
    { id: "output", name: "输出吞吐", label: "对照输出吞吐", match: tokens.includes("输出吞吐") || tokens.includes("吞吐") },
  ] as const;
  const metrics = requested.filter(item => item.match);
  const metric = metrics.length === 1 ? metrics[0] : undefined;
  const serviceMetrics = h100Metrics.filter(m => tokens.includes(m.term.toLowerCase())
    || m.key === "output" && tokens.includes("吞吐"));
  const scores = tokens.filter(term => /^\d+\/\d+$/.test(term));
  const match = kvMatcher(input);
  const hits = experiments.flatMap(hit => {
    if (hit.id !== input && !match([hit.title, hit.detail, hit.terms].join(" "), hit.conditionsIndex)) return [];
    const rows = hit.qualityBits ? matchQualityRows(hit.qualityBits, tokens) : undefined;
    return rows?.length === 0 ? [] : [{ hit, rows }];
  });
  return hits.map(({ hit, rows }) => {
    if (rows?.length === 1 && rows[0].id !== "fp16") {
      const row = rows[0];
      return { ...hit, comparison: {
        to: guideLink({ bits: hit.qualityBits, pair: "fp16." + row.id }, qualityPairId),
        label: row.method + " 与 FP16 对照",
      } };
    }
    if (scores.length === 1 && hit.detail.includes(scores[0])) return { ...hit, highlight: scores[0] };
    if (metric && a3Case(hit.id)) return {
      ...hit, highlight: metric.name,
      comparison: { to: a3Comparison(metric.id, hit.id), label: metric.label },
    };
    if (qfaCase(hit.id)) return {
      ...hit, highlight: metric?.name,
      comparison: { to: qfaComparison(hit.id), label: "并排看四组吞吐与 TPOT" },
    };
    if (hit.conditionsIndex.metrics?.includes("itl")) {
      if (serviceMetrics.length !== 1) return hit;
      const field = serviceMetrics[0];
      const row = platformCases.find(item => item.id === hit.id);
      if (row && "service" in row) return {
        ...hit, highlight: field.term,
        comparison: { to: caseLink(row, h100Anchor(row.id, field.key)), label: "定位" + field.name },
      };
      return field.key === "itl" ? { ...hit, highlight: field.term } : hit;
    }
    if (!hit.to.endsWith("#kv-ascend-results")) return hit;
    const base = analysisLink("serving-benefit") + "#";
    // A pasted summary can include several metrics. Keep the overview in that
    // case instead of sending readers to whichever subsection is checked first.
    const targets = [
      { match: /hbm|显存/.test(input), to: base + hbmAnchor, highlight: memory },
      { match: input.includes("容量"), to: hit.to, highlight: capacity },
      { match: input.includes("持平"), to: base + batchAnchor("balance"), highlight: balance },
      { match: /等量|等输出/.test(input), to: base + batchAnchor("equal"), highlight: equal },
      { match: metrics.length > 0 || /ttft|tpot|吞吐|请求完成速率|请求\/秒|首字|首.*token|后续/.test(input), to: hit.to, highlight: timing },
    ].filter(target => target.match);
    if (targets.length !== 1) return hit;
    const [{ to, highlight }] = targets;
    return { ...hit, to, highlight };
  });
}
