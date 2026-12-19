import { analysisLink, kvTopicPath } from "./kv-quantization-data";
import { alignChoices, blockChoices } from "./kv-page-budget";
import { kvMatcher, kvTerms, type KvConditions } from "./kv-search";
import { batchAnchor } from "./kv-batch";
import { platformCases, qualityByBits } from "./kv-quantization-comparisons";

export const bitWidths = [2, 3, 4] as const;
export const hbmAnchor = "kv-ascend-hbm";
export type Bits = keyof typeof qualityByBits;
export const platforms = [...new Set(platformCases.map(row => row.platform))];
export const loads = [...new Set(platformCases.map(row => row.load))];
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
  const mode = (Object.keys(errorModes) as ErrorMode[]).find(value => value === query.get("mode")) ?? "original";
  const matches = platformCases.filter(row =>
    (!platform || row.platform === platform) && (!load || row.load === load));
  const opened = matches.filter(row => query.getAll("case").includes(row.id)).map(row => row.id);
  const largest = rangeValue(query.get("largest"), 0.5, 8, 0.1, 8);
  const split = query.get("group") === "2";
  const tokens = rangeValue(query.get("tokens"), inputSizes.min, inputSizes.max, inputSizes.step, inputSizes.initial);
  const path = paths.find(option => option === query.get("path")) ?? "restore";
  const step = rangeValue(query.get("step"), 1, replaySteps.length, 1, 1);
  const occupancy = rangeValue(query.get("used"), 1, 256, 1, 128);
  const block: number = blockChoices.find(n => String(n) === query.get("block")) ?? 128;
  const align: number = alignChoices.find(n => String(n) === query.get("align")) ?? 0;
  return { platform, load, bits, mode, opened, matches, largest, split, tokens, path, step, occupancy, block, align };
}
export type GuideSelection = ReturnType<typeof readGuideSelection>;
export type ChangeSelection = (changes: Partial<Omit<GuideSelection, "matches">>, anchor: string) => void;

export function guideParams({ bits, mode, platform, load, opened, largest, split, tokens, path, step, occupancy, block, align }: Partial<GuideSelection>) {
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
export function caseLink(row: Case) {
  return guideLink({ platform: row.platform, load: row.load, opened: [row.id] }, "kv-platforms");
}

type Experiment = {
  title: string;
  detail: string;
  to: string;
  terms: string;
  id?: string;
  conditionsIndex: KvConditions;
};

const timing = "TTFT、TPOT 与请求完成速率";
const memory = "显存采样（HBM）";
const equal = "等输出推算";
const balance = "耗时持平点";
const experiments: Experiment[] = [
  ...platformCases.map(row => ({
    title: row.platform + " · " + row.model,
    detail: row.load + " · " + row.input + " token · " + row.metric,
    to: caseLink(row),
    id: row.id, conditionsIndex: { ...row.conditionsIndex, platform: row.platform },
    terms: [row.conditions, row.result, row.advice, row.source,
      row.metric === "分层选择" ? "分层 FP8" : ""].join(" "),
  })),
  ...bitWidths.map(bits => ({
    title: "KVQuant · " + bits + " 位缓存",
    detail: "LLaMA-7B · WikiText-2 困惑度与容量估算",
    to: guideLink({ bits }, "kv-quality"),
    conditionsIndex: { formats: ["fp16", "int" + bits], lengths: ["128k"] },
    terms: "PPL FP16 均匀整数 NormalFloat 异常值 128K " + Object.values(qualityByBits[bits]).join(" "),
  })),
  {
    conditionsIndex: { formats: [], lengths: ["8k"] },
    title: "RULER 8K 与代码补全 · 同一预算的三种分配", detail: "Llama-3-8B-Instruct · PyramidKV · 16 位、8 位、4 位",
    to: analysisLink("budget-tradeoff") + "#kv-budget-table", terms: "More Tokens Lower Precision 量化 剪枝 驱逐 LongBench 历史覆盖 512 1024 2048",
  },
  {
    conditionsIndex: { platform: "NVIDIA RTX A6000", formats: ["fp16"], lengths: [] },
    title: "HqeKV · 混合位宽与丢弃", detail: "Qwen3-8B · LongBench · 目标平均 2 位",
    to: analysisLink("budget-tradeoff") + "#kv-budget-joint", terms: "KIVI-2 HqeKV-2 FP16 量化 驱逐 RTX A6000 质量",
  },
  {
    conditionsIndex: { formats: ["bf16", "int4"], lengths: [] },
    title: "LongBench · 平均 4 位怎样分配", detail: "Qwen2.5-7B-Instruct · 20 个数据集",
    to: analysisLink("model-quality") + "#kv-longbench", terms: "KVTuner 分层 混合精度",
  },
  {
    conditionsIndex: { platform: "Intel Arc Pro B70", formats: ["bf16", "fp8"], lengths: ["4k", "4096"] },
    title: "RULER · Intel Arc Pro B70", detail: "DeepSeek-R1-Distill-Qwen-7B · 单卡 4K 上下文",
    to: analysisLink("model-quality") + "#kv-ruler", terms: "BF16 FP8 综合分 长文检索",
  },
  {
    conditionsIndex: { formats: ["bf16", "fp8"], lengths: ["256k"] },
    title: "MRCR · 长度分档", detail: "Qwen3-30B-A3B-Instruct-2507 · 最长 256K",
    to: analysisLink("model-quality") + "#kv-mrcr", terms: "vLLM BF16 FP8 Attention AUC 多轮对话 长文检索",
  },
  {
    conditionsIndex: { platform: "昇腾 910B2", formats: ["bf16", "int8"], lengths: [] },
    title: "MMLU-Pro · 逐题对错变化", detail: "昇腾 910B2 · Qwen3.5-35B-A3B · 200 题",
    to: analysisLink("model-quality") + "#kv-pairs", terms: "动态 INT8 BF16 答题质量",
  },
  {
    conditionsIndex: { platform: "昇腾 910B2", formats: ["bf16", "int8"], lengths: [], metrics: ["ttft", "tpot", "吞吐"] },
    title: "MMLU-Pro · 输出速度与整批耗时",
    detail: ["昇腾 910B2", "Qwen3.5-35B-A3B", "200 题", timing, memory, equal, balance].join(" · "),
    to: analysisLink("serving-benefit") + "#kv-ascend-results", terms: "动态 INT8 BF16 首字延迟 平均后续 token 耗时 输出吞吐 请求吞吐 请求/秒 HBM 显存占用 显存采样 显存峰值 KV 容量 假设等量 等输出 耗时持平点",
  },
  {
    conditionsIndex: { platform: "昇腾 910B2", formats: ["bf16", "int8"], lengths: [], concurrency: 8 },
    title: "GSM8K · 答题质量与截断", detail: "昇腾 910B2 · Qwen3.5-35B-A3B · 并发 8",
    to: analysisLink("serving-benefit") + "#kv-gsm8k", terms: "动态 INT8 BF16 准确率",
  },
];

export const experimentCount = experiments.length;
export const platformCount = platformCases.length;

type Filters = Pick<GuideSelection, "platform" | "load">;
const platformCode = (platform: string) => platform.split(" ").at(-1) ?? "";

export function experimentSearch({ platform, load }: Filters) {
  const query = [platformCode(platform), load].filter(Boolean).join(" ");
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

export function findExperiments(keyword: string) {
  const input = keyword.normalize("NFKC").trim().toLowerCase();
  if (input.startsWith("#")) return [];
  const match = kvMatcher(input);
  const hits = experiments.filter(({ id, title, detail, terms, conditionsIndex }) =>
    id === input || match([title, detail, terms].join(" "), conditionsIndex));
  return hits.map(hit => {
    if (!hit.to.endsWith("#kv-ascend-results")) return hit;
    const base = analysisLink("serving-benefit") + "#";
    if (/hbm|显存/.test(input)) return { ...hit, to: base + hbmAnchor, highlight: memory };
    if (input.includes("持平")) return { ...hit, to: base + batchAnchor("balance"), highlight: balance };
    if (/等量|等输出/.test(input)) return { ...hit, to: base + batchAnchor("equal"), highlight: equal };
    return input ? { ...hit, highlight: timing } : hit;
  });
}
