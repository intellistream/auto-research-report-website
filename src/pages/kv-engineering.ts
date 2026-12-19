import type { AclGraphPrCard } from "./aclgraph-analysis";
import { evidence } from "./kv-evidence";
import { pageSource } from "./kv-page-budget";

const offloadUrl = "https://github.com/vllm-project/vllm/pull/48411";
const refillUrl = "https://github.com/vllm-project/vllm-ascend/pull/24792";

export const offloadScales: AclGraphPrCard = {
  id: "pr-vllm-48411", kind: "pr", prId: "vllm-48411", repository: "vllm-project/vllm", number: 48411,
  title: "[Bugfix] Include inline per-token-head scales in offloaded page transfer width",
  displayTitle: "卸载量化页时把每个位置、每个头的缩放系数一起搬走",
  url: offloadUrl, state: "merged", mergedAt: "2026-07-14T13:07:27Z", vllmStatus: "merged_core",
  ascendApplicability: "unverified", hardwareDependency: "vLLM 逐层卸载路径",
  ascendEvidence: "原始测试计划列出 H100 80GB。使用其他后端前需确认页格式、传输宽度和跨层布局。",
  summaryLine: "修复只按 K/V 数据长度搬页导致的尾部缺失，区分内容字节与为对齐而预留的空间。",
  problem: "同一实例把历史缓存卸到其他存储再读回，为什么还会读错？当每个 token 的每个头都保存系数时，只按 K/V 元素计算的传输长度偏短，最后几个槽位的数据或系数可能丢失。",
  optimization: "在 AttentionSpec 中计算未填充的整页字节数，将 K、V 各自的 FP32 系数计入传输范围。逐层卸载使用这段长度。分配空间时另按页对齐要求留出填充。",
  effectsAndLimits: {
    resultSummary: "合入实现每个槽位的每个 KV 头额外计入 8 字节。回归用例覆盖无量化、按位置和头存系数及额外填充。",
    experimentalConditions: "合入提交 32aef443 的 AttentionSpec、逐层卸载 worker 和 test_kv_cache_utils.py。PR 所列环境为 H100 80GB。",
    limitations: "跨层缓存分配有独立的兼容条件。页长核算无法说明卸载带宽或服务速度。",
  },
  evidenceRefs: [
    evidence("vLLM-48411-width", "合入版 kv_cache_interface.py · AttentionSpec", pageSource, "每页另计 K、V 两套 FP32 系数，填充后的空间可更大。", "新增字节 = 2 × 槽位数 × KV 头数 × 4"),
    evidence("vLLM-48411-test", "Files changed · 卸载 worker 和测试", offloadUrl + "/files", "逐层卸载采用未填充页长。测试区分内容长度和分配长度。"),
  ],
};

export const refillScales: AclGraphPrCard = {
  id: "pr-ascend-24792", kind: "pr", prId: "ascend-24792", repository: "vllm-project/vllm-ascend", number: 24792,
  title: "[Performance][KVPool] Vectorize C8 V-scale refill on recycled KV blocks",
  displayTitle: "回收大量缓存页时，批量恢复静态 V 缩放系数",
  url: refillUrl, state: "merged", mergedAt: "2026-12-07T19:21:53Z", vllmStatus: "merged_core",
  ascendApplicability: "ascend_pr_available", hardwareDependency: "vLLM Ascend · C8_MXFP · KVPool",
  ascendEvidence: "PR 给出昇腾 NPU 上的分离部署测试和 CPU 单测，原文未在这组数字中指定精确卡型。",
  summaryLine: "把按块逐次拷贝改为按缓存项批量回填，减少长请求结束时的主机开销。",
  problem: "长请求结束时会释放许多块，沿用静态 V 系数的后端需要恢复这些常量。原先每个块都由主机单独构建视图并发起拷贝，延长了下一步开始前的等待。",
  optimization: "先检查块编号，再按设备共享编号列表，展开为去重后的物理页索引。每个缓存项只发起一次索引写入，越界编号仍在写入前拒绝。",
  effectsAndLimits: {
    resultSummary: "相对显存前缀缓存基线，使用主存池时总 token 吞吐的降幅从 16.3% 收窄到约 1.7%，首 token 延迟的增幅从 19% 收窄到约 1.7%。",
    experimentalConditions: "Qwen3.5-397B-A17B，W4A8C8，P/D 分离，输入 128K、输出 1 token，160 个请求，并发 16。作者报告两轮吞吐测试。",
    limitations: "数字是相对显存基线的差距，不能当作 INT8 相对 BF16 的收益。输出仅一个 token，也不能说明长回答的生成速度。",
  },
  evidenceRefs: [
    evidence("Ascend-24792-steps", "改动说明 · C8KVBlockZeroer.zero_block_ids", refillUrl, "按缓存项合并写入，减少逐块主机操作。"),
    evidence("Ascend-24792-pool", "性能表与测试说明 · DRAM pool 对 HBM prefix", refillUrl, "两轮长输入测试，另有 CPU 回填和越界测试。", "128K 输入 · 1 输出 · 并发 16", "总吞吐相对差距 −16.3% → 约 −1.7%"),
  ],
};

const tokenHeadUrl = "https://github.com/vllm-project/vllm/pull/38378";
const tritonOps = "https://github.com/vllm-project/vllm/blob/2ce3d0ce360bf1e31e7ea3b2b0971a37bf5707c6/vllm/v1/attention/ops/";
export const fp8Calibration = "https://docs.vllm.ai/en/latest/features/quantization/quantized_kvcache/";

export const tokenHeadScales: AclGraphPrCard = {
  id: "pr-vllm-38378", kind: "pr", prId: "vllm-38378", repository: "vllm-project/vllm", number: 38378,
  title: "[Feature] KV cache per-token-head INT8/FP8 quantization",
  displayTitle: "在 Triton 写缓存时，为每个 token 的每个 KV 头计算刻度",
  url: tokenHeadUrl, state: "merged", mergedAt: "2026-04-02T12:13:26Z", vllmStatus: "merged_core",
  ascendApplicability: "unverified", hardwareDependency: "vLLM Triton Attention",
  ascendEvidence: "改动和测试针对 Triton Attention。昇腾后端是否采用同一页布局与计算流程需另行验证。",
  summaryLine: "让新写入的 K 和 V 各自按这行数据定刻度。读历史时，按物理页、页内位置和 KV 头找到原来的系数。",
  problem: "历史中不同位置的数值范围可能差很多。只给每个头一套固定刻度时，新位置可能超出范围。若写入时逐行更新刻度，怎样确保读旧位置时还能找到当时的系数？",
  optimization: "写入内核沿每个头的特征维求最大绝对值，分别计算 K、V 的缩放系数，再编码为 INT8 或 FP8。两套 FP32 系数按块、槽位、KV 头索引。注意力内核读分块时，用对应位置的系数处理 K 和 V。",
  effectsAndLimits: {
    resultSummary: "合入版本增加逐 token、逐头的写入和读取路径，测试覆盖量化类型、缓存写入、系数与参考实现的对照。",
    experimentalConditions: "合入提交 2ce3d0ce 的 Triton 内核与 tests/quantization/test_per_token_kv_cache.py。每个 token、每个 KV 头需要两份 FP32 系数。",
    limitations: "额外统计和读写系数都有成本。PR 吞吐表缺少可复现的完整负载与硬件条件，不能据此判断动态刻度比静态校准更快。",
  },
  evidenceRefs: [
    evidence("vLLM-38378-write", "合入版 · triton_reshape_and_cache_flash.py", tritonOps + "triton_reshape_and_cache_flash.py", "分别统计 K、V 每行的范围，在写入时保存系数。", "每个 token 每个 KV 头共 8 字节系数"),
    evidence("vLLM-38378-read", "合入版 · triton_unified_attention.py · _prepare_kv_tile", tritonOps + "triton_unified_attention.py", "按缓存位置读取系数，供当前注意力分块使用。"),
    evidence("vLLM-38378-tests", "Files changed · test_per_token_kv_cache.py", tokenHeadUrl + "/files", "检查 INT8 与 FP8 路径的缓存写入和系数。"),
  ],
};

const zeroUrl = "https://github.com/vllm-project/vllm/pull/70427";
export const includeZero: AclGraphPrCard = {
  id: "pr-vllm-70427", kind: "pr", prId: "vllm-70427", repository: "vllm-project/vllm", number: 70427,
  title: "[Bugfix][Quantization] Keep zero inside the INT4 per-token-head KV cache quantization range",
  displayTitle: "修复 INT4 逐行量化时整行同号造成的截断",
  url: zeroUrl, state: "merged", mergedAt: "2026-12-04T15:59:20Z", vllmStatus: "merged_core",
  ascendApplicability: "unverified", hardwareDependency: "vLLM int4_per_token_head 写入内核",
  ascendEvidence: "修复针对这一路径的非对称 INT4 与零点编码。不能直接套用到昇腾 C8 或其他编码格式。",
  summaryLine: "让量化范围包含零，修正一小部分 V 行的读回误差。模型答题与 BF16 仍有差距。",
  problem: "旋转后若一整行全正或全负，按行最小值、最大值计算的区间不含零。零点编号却只能取 0 到 15，超界时强行限制编号会平移表示范围，截掉一端的值。",
  optimization: "把下界取为原最小值与 0 中较小者，上界取为原最大值与 0 中较大者，再用范围宽度除以 15 计算步长。例如全正的 [2, 5] 改用 [0, 5]，零点编号能落在 0。原有区间已含零的行保持不变。",
  effectsAndLimits: {
    resultSummary: "Llama-3.2-1B 首个特殊符号对应的 128 个层与头组合中，2 行 V 的相对误差从 21%–28% 降到 2.3%–2.9%。另 40,176 行真实 K/V 的存储结果逐位一致。",
    experimentalConditions: "PR 作者对比修改前主干与修改后版本，另构造旋转后全正、全负的回归用例。上述百分比衡量行向量误差。",
    limitations: "同一 PR 报告的 GSM8K 分数从 0.254 变为 0.260，BF16 为 0.320。局部修复无法解释全部差距，不能把误差降幅换算成答题提升。",
  },
  evidenceRefs: [
    evidence("vLLM-70427-range", "合入版 · int4_per_token_head.py", "https://github.com/vllm-project/vllm/blob/c49bd75c4816c6294f77b5eaac2094fd7a126bc6/vllm/v1/attention/ops/int4_per_token_head.py", "在计算步长前让 K 与 V 的区间都覆盖零，读缓存的格式不变。"),
    evidence("vLLM-70427-rows", "PR · Overview 和 Claims · BOS 的 V 行", zeroUrl, "作者报告两行同号 V 的修复结果，并单列整模型分数。", "行误差 21%–28% → 2.3%–2.9%", "GSM8K 0.254 → 0.260，BF16 0.320"),
  ],
};
