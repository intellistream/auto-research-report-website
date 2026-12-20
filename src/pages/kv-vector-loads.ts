import type { AclGraphPrCard } from "./aclgraph-analysis";
import { evidence } from "./kv-evidence";

const url = "https://github.com/vllm-project/vllm/pull/69170";
const kernel = "https://github.com/vllm-project/vllm/blob/eb42ba633eec9453f161e33494ae49d0284b12f2/vllm/v1/attention/ops/triton_unified_attention.py";
const conditions = "单张 NVIDIA A100-SXM4-80GB，Qwen3-14B，TRITON_ATTN。两版都用按 token 和头量化的 INT8 缓存（int8_per_token_head）。vllm bench serve 随机输入 8,192 个 token，每条只输出 1 个 token。预热 16 次后发出 128 个请求，不限到达率。";
const versions = "计时版本为 cc00267752 和 bb50346e57。后续把 K 基地址纳入对齐检查，作者说明未重跑这组计时。";
export const vectorRuns = { before: [3538.72, 3532.75], after: [4701.57, 4701.31] } as const;
const mean = (pair: readonly [number, number]) => (pair[0] + pair[1]) / 2;
const rounded = (pair: readonly [number, number]) => Math.round(mean(pair)).toLocaleString("en");
export const vectorRate = rounded(vectorRuns.before) + " → " + rounded(vectorRuns.after) + " token/s";
const gain = Math.round((mean(vectorRuns.after) / mean(vectorRuns.before) - 1) * 100);
const result = "输入和输出合计的总 token 吞吐为 " + vectorRate + "，约提高 " + gain + "%。";
const boundary = "比较的是同一 INT8 格式下的读取实现。每个请求只生成 1 个 token，无法推断持续生成速度、BF16 换 INT8 的净收益或昇腾上的表现。";

export const vectorLoadCase = {
  id: "a100-int8-loads", platform: "NVIDIA A100", load: "同格式读取", model: "Qwen3-14B · Triton",
  input: "输入 8,192，输出 1", metric: "总 token 吞吐",
  conditionsIndex: { deviceCount: 1, requests: 128, inputs: ["8k", "8192"], outputs: ["1"], formats: ["int8"], metrics: ["吞吐", "总吞吐"] },
  result, conditions: conditions + "各取两轮均值。" + versions,
  advice: "向量化加载让一条指令读取更多字节，页大小和缓存容量不变。" + boundary,
  source: "vLLM #69170 · INT8 预填充对照", url,
} as const;

export const vectorLoads: AclGraphPrCard = {
  id: "pr-vllm-69170", kind: "pr", prId: "vllm-69170", repository: "vllm-project/vllm", number: 69170,
  title: "[Perf][Attention] Vectorize per-token-head KV tile loads in Triton attention",
  displayTitle: "按实际地址对齐，让 Triton 一次读取多个量化字节",
  url, state: "merged", mergedAt: "2026-11-24T15:00:12Z", vllmStatus: "merged_core",
  ascendApplicability: "unverified", hardwareDependency: "vLLM Triton Attention · 逐 token、逐头量化",
  ascendEvidence: "性能示例来自 NVIDIA A100。原 PR 没有提供相同内核在昇腾上的可用性或服务数据。",
  summaryLine: "保持页大小、缓存布局和占用不变，给编译器提供地址对齐信息，让它能用更宽的指令读取 K 和 V。",
  problem: "按 token 和头量化后，Triton 在读取历史块时无法推断地址对齐，原实现一次只取 1 字节。输入很长时，同一块历史需要发出许多条加载指令。怎样在不重排缓存的情况下减少指令数？",
  optimization: "启动时根据 K 基地址、步幅、V 相对 K 的偏移和 V 的步幅计算安全的对齐宽度，传给内核做向量化读取和预取。头维度为 128 的示例中，一条指令可读 K 的 8 字节或 V 的 4 字节。对齐不足时仍可逐字节加载。",
  effectsAndLimits: {
    resultSummary: "在长输入、单 token 输出的测试中，各版取两轮均值。" + result,
    experimentalConditions: conditions + versions,
    limitations: "合入提交 eb42ba63。指令变少不能推出显存流量等比例减少。" + boundary,
  },
  evidenceRefs: [
    evidence("vLLM-69170-width", "PR · Overview 与 Claims", url, "按实际步幅和偏移决定加载宽度。布局、页大小和占用均未改变。", "头维度 128 的示例，K 每次 8 字节，V 每次 4 字节"),
    evidence("vLLM-69170-align", "合入提交 eb42ba63 · kv_tile_alignment · 2026-12-19 核对", kernel + "#L944-L959", "检查 K 地址及步幅与 V 偏移。若 V 在 K 的存储范围之外，V 的对齐宽度取 1。"),
    evidence("vLLM-69170-read", "合入版 · kernel_unified_attention", kernel + "#L414-L429", "把步幅写成对齐宽度的倍数，并基于 K 定位 V，供编译器生成向量化加载指令。"),
    evidence("vLLM-69170-run", "PR · Validation · Qwen3-14B / int8_per_token_head / 8192 输入、1 输出", url,
      "总吞吐计入输入与输出。两轮均值按原 PR 舍入。" + versions,
      "改动前 " + vectorRuns.before.join("、") + " token/s", "改动后 " + vectorRuns.after.join("、") + " token/s"),
  ],
};
