import type { AclGraphPrCard } from "./aclgraph-analysis";
import { evidence } from "./kv-evidence";

export const qfaUrl = "https://github.com/vllm-project/vllm-ascend/pull/21570";
const merged = "https://github.com/vllm-project/vllm-ascend/blob/aef1029c272b563392b00758aed8725dbd85a7bb/";
const operator = merged + "vllm_ascend/attention/attention_int8_gqa.py";
export const qfaRelease = merged + "release_notes/fragments/21570.yaml#L5-L28";
export const qfaConditions = "昇腾 A3（910_93），CANN 9.3.0.P257，Qwen3.8-27B 混合模型，ModelSlim W8A8 权重，张量并行度 2，图模式与 MTP-3。用 aisbench 在同一软件栈内对比 BF16 与 INT8 缓存。";
export const qfaBlocks = "可用缓存块从 8,799 增至 17,459，约为原来的 1.98 倍。";
export const qfaBoundary = "两组 64K 实验的前缀缓存比例和并发同时变化，不能分离单个因素的作用。原表未给出首字延迟，A3 结果也不能外推到 910B2。";

// Each percentage compares INT8 KV with BF16 KV *within one row* of #21570.
// "flat" is a qualitative observation. It is not a measured zero.
export const qfaRows = [
  { id: "qfa-16k-c9", input: "16K", prefix: "0%", concurrency: 9, throughput: "+0.9%", tpot: "持平" },
  { id: "qfa-64k-c2", input: "64K", prefix: "0%", concurrency: 2, throughput: "+2.5%", tpot: "+3.0%" },
  { id: "qfa-64k-c7", input: "64K", prefix: "90%", concurrency: 7, throughput: "+10.3%", tpot: "−7.9%" },
  { id: "qfa-128k-c4", input: "128K", prefix: "90%", concurrency: 4, throughput: "+16.1%", tpot: "−13.3%" },
] as const;

export const qfaCase = (id?: string | null) => qfaRows.find(row => row.id === id);

export const qfaCases = qfaRows.map(row => ({
  id: row.id, platform: "昇腾 A3", load: "前缀与并发", model: "Qwen3.8-27B · GQA",
  input: "前缀缓存 " + row.prefix + "，并发 " + row.concurrency + " · 输入 " + row.input + "，输出 1K",
  metric: "输出吞吐与 TPOT",
  result: "BF16 换成 INT8 后，输出吞吐 " + row.throughput + "，后续每个 token 的平均耗时 " + row.tpot + "。",
  conditionsIndex: {
    formats: ["bf16", "int8"], inputs: [row.input.toLowerCase()], outputs: ["1k"],
    concurrency: row.concurrency, prefixCachePercent: parseInt(row.prefix, 10), metrics: ["tpot", "吞吐"],
  },
  conditions: qfaConditions + qfaBlocks,
  advice: "TPOT 越低，后续生成越快。请在同一行内比较两种缓存格式。" + qfaBoundary,
  source: "vLLM Ascend #21570 · QFA 服务对照", url: qfaUrl,
}));

export const qfaCache: AclGraphPrCard = {
  id: "pr-ascend-21570", kind: "pr", prId: "ascend-21570", repository: "vllm-project/vllm-ascend", number: 21570,
  title: "[Attention][Feature] QFA INT8-GQA KV cache support",
  displayTitle: "让昇腾 A2/A3 的分组查询注意力读写 INT8 分页缓存",
  url: qfaUrl, state: "merged", mergedAt: "2026-12-10T03:35:42Z", vllmStatus: "merged_core",
  ascendApplicability: "ascend_pr_available", hardwareDependency: "A2/A3 · ModelSlim · QFA V6 分页元数据",
  ascendEvidence: "合入提交 aef1029c 面向 A2/A3。算子包须支持 quant_flash_attn 和 quant_flash_attn_metadata 的 V6 分页约定及 quant_mode=12。公开服务对照只覆盖 A3。",
  summaryLine: "将 K、K 的反量化系数与 V 放在同一分页缓存中。A3 上可用块数接近翻倍，四种负载的输出吞吐增幅从 0.9% 到 16.1%。",
  problem: "一组查询头共用一对 K/V 头时，怎样让预填充和生成都读到同一页里的 INT8 数据及对应系数？原有路径缺少这套写入和读取约定。只改缓存类型，注意力算子仍无法按正确位置和刻度恢复历史。",
  optimization: "检查点需声明 QK_INT8_DYNAMIC_V_INT8，并启用 --kv-cache-dtype int8。Q、K 按 token 和头动态量化，V 采用逐头校准值。写入时把 K、FP32 的 K 反量化系数与 V 分区存放，按块号和页内位置寻址。预填充和生成共用量化注意力算子（QFA）。",
  effectsAndLimits: {
    resultSummary: qfaBlocks + "输入 64K、输出 1K 时，无前缀缓存、并发 2 的输出吞吐提高 2.5%，TPOT 增加 3.0%。前缀缓存 90%、并发 7 时，吞吐提高 10.3%，TPOT 降低 7.9%。",
    experimentalConditions: qfaConditions + "四组输出均为 1K。每个百分比都相对该负载自己的 BF16 基线。",
    limitations: qfaBoundary + "检查点缺少 fa_v.scale 时，代码回退到未经校准的全 1 系数，需另查量化误差。",
  },
  evidenceRefs: [
    evidence("QFA-scheme", "合入提交 aef1029c · 发布说明第 5–28 行 · 2026-12-19 核对", qfaRelease, "声明适用设备、检查点、V6 算子包，以及同栈对比的输出吞吐和块容量。", "BF16 为 8,799 块，INT8 为 17,459 块"),
    evidence("QFA-layout", "attention_int8_gqa.py · 缓存视图与读写路径", operator + "#L160-L174", "每层的缓存包含 K、K 的 FP32 系数、V 三段。K 动态量化，V 按头使用静态系数。"),
    evidence("QFA-scale", "attention_int8_gqa.py · V 的校准值与回退", operator + "#L392-L406", "读取检查点中的 fa_v.scale。校准值缺失时，使用全 1 的替代系数。"),
    evidence("QFA-rows", "PR · A3 性能表与 How was this patch tested", qfaUrl, "相同服务栈对照两种缓存，按输入、前缀缓存比例、并发列出输出吞吐和 TPOT 相对变化。",
      ...qfaRows.map(row => row.input + "/1K · 前缀 " + row.prefix + " · 并发 " + row.concurrency + " · 输出吞吐 " + row.throughput + " · TPOT " + row.tpot)),
  ],
};
