import type { AclGraphPrCard } from "./aclgraph-analysis";
import { evidence } from "./kv-evidence";

// vLLM Ascend #25441, "A3 single-node performance and GPQA Diamond".
// Pairs always run from the historical W4A8/BF16 KV baseline to the C8 mean.
// In-flight client requests include the queue. They are not the concurrency cap.
export const a3Url = "https://github.com/vllm-project/vllm-ascend/pull/25441";
const a3Code = "https://github.com/vllm-project/vllm-ascend/blob/c8d1ccf532942c905455f303486bf2ac160a28e2/vllm_ascend/ops/triton/docs/qwen4_exp_c8.md#L1-L15";
export const a3Conditions = "Qwen3.8-Flash-Next，8 张物理 A3 卡，预填充和生成各 4 张。历史 W4A8（BF16 KV）基线对照 C8 三轮均值。";
export const a3Rows = [
  {
    id: "a3-decode-128k", length: "128K", stage: "Decode 稳态", prefix: "仅统计生成稳态",
    limit: [128, 164], rate: "不限 → 不限", inFlight: [128, 164], output: [3687.79, 6342.23], ttft: [17.985, 7.092], tpot: [18.60, 19.37],
    result: "输出吞吐增长 72.0%，每个后续 token 的平均用时却从 18.60 增至 19.37 ms。",
    advice: "实际在途数也提高了。这里只统计 AISBench 稳态阶段，不能据此判断同并发下单个请求会快多少。",
  },
  {
    id: "a3-e2e-128k", length: "128K", stage: "端到端", prefix: "90% 共享前缀", sharedPrefixPercent: 90,
    limit: [99, 164], rate: "2.0800 → 2.0733", inFlight: [43, 45.30], output: [1819.89, 1891.54], ttft: [5.431, 6.825], tpot: [18.40, 17.30],
    result: "整条请求的输出吞吐增长 3.9%，平均首 token 延迟从 5.431 增至 6.825 秒。",
    advice: "预填充、前缀复用和排队都影响结果。两组的请求到达率分别为 2.0800 和 2.0733 请求/秒。",
  },
  {
    id: "a3-e2e-16k", length: "16K", stage: "端到端", prefix: "无共享前缀", sharedPrefixPercent: 0,
    requests: 660, limit: [87, 165], rate: "1.5341 → 1.8500", inFlight: [23.02, 32.14], output: [1448.47, 1783.19], ttft: [1.972, 2.100], tpot: [14.00, 16.00],
    result: "输出吞吐增长 23.1%，但 C8 三轮平均首 token 延迟均超过 2 秒目标。",
    advice: "请求到达率也从每秒 1.5341 增至 1.8500。若目标是首字等待低于 2 秒，要看相同到达过程下的达标情况。",
  },
] as const;

export const a3Cases = a3Rows.map(row => ({
  id: row.id, platform: "昇腾 A3", load: row.stage, model: "Qwen3.8-Flash-Next",
  input: "输入 " + row.length + "，输出 1K", metric: "输出吞吐", result: row.result,
  conditionsIndex: {
    formats: ["c8", "int8", "bf16"], inputs: [row.length.toLowerCase()], outputs: ["1k"],
    deviceCount: 8, sharedPrefixPercent: "sharedPrefixPercent" in row ? row.sharedPrefixPercent : undefined,
    ...("requests" in row ? { requests: row.requests, requestScope: { label: "C8 每轮", formats: ["c8", "int8"] } } : {}),
    limits: row.limit, inFlight: row.inFlight, metrics: ["ttft", "tpot", "吞吐"],
  },
  conditions: a3Conditions + row.prefix + "。" + ("requests" in row ? "C8 每轮 " + row.requests + " 个请求。" : "")
    + "客户端在途数（含排队）" + row.inFlight.join(" → ")
    + "，输出速率 " + row.output.join(" → ") + " token/s。平均 TTFT " + row.ttft.join(" → ")
    + " 秒，平均 TPOT " + row.tpot.join(" → ") + " ms。",
  advice: row.advice, source: "vLLM Ascend #25441 · A3 性能表", url: a3Url,
}));

export const a3Transfer: AclGraphPrCard = {
  id: "pr-ascend-25441", kind: "pr", prId: "ascend-25441", repository: "vllm-project/vllm-ascend", number: 25441,
  title: "[Feature][Qwen4Exp] Support A2/A3 INT8 C8 KV cache, Union prefill, and P/D transfer",
  displayTitle: "让昇腾 A2/A3 的 Qwen4Exp 路径在预填充、生成与跨卡交接时使用 INT8 KV",
  url: a3Url, state: "merged", mergedAt: "2026-12-14T15:06:10Z", vllmStatus: "merged_core",
  ascendApplicability: "ascend_pr_available", hardwareDependency: "A2/A3 · ModelSlim Qwen4Exp · GBSA 模式 7、量化索引算子模式 2",
  ascendEvidence: "合入实现区分了缓存格式与硬件能力。运行还依赖支持相应模式的 CANN 算子包，公开性能数据只覆盖 A3 研制环境。",
  summaryLine: "让动态 K、静态 V 及相应系数在写入、历史读取与 Mooncake 交接中保持一致，分别报告生成稳态和完整请求的表现。",
  problem: "预填充和生成放在不同设备时，谁来保存、传送和读取缩放系数？此前的 A5 路径只为 A2/A3 预留了 INT8 接口，现有检查点还要匹配 INT8 写入、带历史的预填充和稀疏注意力算子。",
  optimization: "按当前数据为 K 计算缩放系数，V 使用预先校准的逐通道系数。将量化与分页写入合并，按需要恢复历史页，接入量化索引、稀疏注意力和 P/D 交接。",
  effectsAndLimits: {
    resultSummary: "输入 128K、输出 1K 时，生成稳态输出吞吐增长 72.0%，90% 共享前缀的完整请求增长 3.9%。另一次 16K 端到端实验的 C8 三轮平均首 token 延迟均超过目标。",
    experimentalConditions: a3Conditions + "两项 128K 对照的实际在途数分别为 128 → 164 和 43.00 → 45.30。C8 正式解码实验使用 1664-token 块。",
    limitations: "各列负载不同。不能将差值解释为单独改变 KV 精度的收益，或套用到 910B2。独立 GPQA Diamond 只列 C8 两轮分数，无法据此评价相对 BF16 的质量变化。",
  },
  evidenceRefs: [
    evidence("A3-format", "合入提交 c8d1ccf5 · Qwen4Exp 算子说明", a3Code, "主注意力的 K 使用动态 FP32 系数，V 用按通道校准的 FP32 系数。"),
    evidence("A3-load", "PR · A3 single-node performance · 128K/1K 两行", a3Url, "分别统计解码稳态和全流程，客户端在途数包括排队。", "稳态 3,687.79 → 6,342.23 token/s", "端到端 1,819.89 → 1,891.54 token/s"),
    evidence("A3-slo", "PR · 16K/1K 端到端及表下注释", a3Url, "无共享前缀，C8 每轮 660 个请求，首 token 平均等待目标为 2 秒。", "2.0995、2.1032、2.0985 秒"),
    evidence("A3-quality", "PR · GPQA Diamond accuracy", a3Url, "单独的 C8 质量评估关闭池化，客户端并发 32。", "182/198 与 181/198"),
  ],
};
