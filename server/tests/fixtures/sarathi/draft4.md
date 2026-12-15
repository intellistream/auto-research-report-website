争议与待澄清（指控须人工确认）

## 材料与审查范围

本次核查对象为 OSDI'24 论文《Taming Throughput-Latency Tradeoff in LLM Inference with Sarathi-Serve》的**授权摘录** [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1]。论文确为 USENIX OSDI 2024 录用论文 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1]，报告 Mistral-7B、Yi-34B、LLaMA2-70B、Falcon-180B 四类模型及 vLLM、Orca 等基线 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]。

**材料完整性先声明**：摘录存在大量 `removedOffsets` 裁剪与 `continuesTo` 断行。例如 Abstract 第 24 段被移除 118 字符 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，第 25 段被移除 242 字符 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，第 46 段被移除 238 字符 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，Evaluation 第 1198 段仅有半句 "- 7059 vs 1730 median tokens as shown in Table 2" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]。因此本报告**不能把摘要数值当作全文实验细节**，也不能据摘录外推未注入的正文推导。

**可核对范围**：本核查仅限文字层。摘录中可见：Abstract 主张 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]；Introduction 问题定义 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]；Background 分阶段分析 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.6][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9]；Table 1–4、Figure 10–14 题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]；Evaluation 部分段落 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]。

**缺失内容**：Table 1–4 的**表格数值单元格**几乎未注入；Figure 10–14 的具体坐标值、P99/TBT 曲线读数、QPS 绝对值未出现。引用中"7059 vs 1730 median tokens"为 worktrace/SHARE GPT prompt 尺寸对比 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]。这些是本节判断证据充分性的基准。

## 主张-证据逐条盘点

| # | 作者主张（原文逐字） | 支持/反证定位 | 适用条件（模型/硬件/并行/数据集/指标） | 充分性 |
|---|---|---|---|---|
| C1 | "Each LLM serving request goes through two phases" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，prefill compute-bound、decode memory-bound [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3] | Figure 3/4 吞吐与耗时曲线 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.6][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.6]；Figure 5 算术强度 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7]；Figure 6 线性层耗时 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7] | LLaMA2-70B linear ops、A100 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7]；"∼200 tokens on A100 GPUs"及“∼500-600 tokens for higher tensor parallel dimensions” [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7] | **充分**（定性）／**不足**（具体数值需表格单元格，未注入） |
| C2 | 现有系统存在 throughput–latency 权衡，"Prioritizing prefills optimizes throughput but sacrifices TBT...Prioritizing decodes has the opposite effect." [168][169][170] | Figure 2 示意 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]，但该题注明示"the figure is illustrative and actual values will depend on the model and workload characteristics" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]；FasterTransformer decode-prioritizing [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]；Orca/vLLM prefill-prioritizing [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3] | 分类属概念层，非实测 | **缺前提**：主表为示意性，不能替代实测对照；若无独立测量则 C2 属于动机假设 |
| C3 | "prefill-prioritizing schedulers lead to an undesirable phenomenon that we refer to as generation stalls" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]，且 "a generation stall can last over several seconds" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3] | Figure 1a，题注"a generation stall lasting over several seconds in vLLM" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]；Figure 7 生成停顿示意 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7]；Abstract §图注 "1b shows impact of increasing load on tail latency" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | Yi-34B、2×A100、128 requests、arxiv-summarisation trace [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | **部分充分**：存在现象观测；但“several seconds”为单 case，未给 P50/P95 分布或跨模型复现 |
| C4 | "Sarathi-Serve introduces chunked-prefills which splits a prefill request into near equal sized chunks" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，并"creates stall-free schedules that adds new requests in a batch without pausing ongoing decodes" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | Figure 14 分块开销 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]；正文"even with the smallest"分块仍有开销 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14][待核对页码]；"prefill throughput starts saturating around sequence length of 512 tokens" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9] | Yi-34B [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]；饱和点 512 来自 Figure 4 | **充分**（机制）／**不足**（开销量级须读图，未注入） |
| C5 | "uniform batches in Sarathi-Serve ameliorate the imbalance between iterations...resulting in minimal pipeline bubbles" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | Figure 8 2-way PP 迭代级调度 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.8]；"PP...introduces pipeline bubbles" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.8]；Figure 13 "TP scales poorly across nodes" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13] | Falcon-180B、2-way PP×4-way TP、8×A100、commodity ethernet [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4] | **不足**：bubble 比例等定量未注入；"minimal"无阈值定义 |
| C6 | "For Mistral-7B on single A100 GPUs, we achieve 2.6× higher serving capacity and up to 3.7× higher serving capacity for the Yi-34B model on two A100 GPUs as compared to vLLM." [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | Figure 10 题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]；"relaxed and strict settings, respectively, except for the" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]；Table 3 SLO [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11] | 具体 SLO 值、QPS 数值未注入；对照基线 vLLM | **部分充分**：倍率有摘要与题注支撑，但 SLO 严格/宽松边界与绝对 QPS 不可复核；"up to"为峰值而非平均 |
| C7 | "When used with pipeline parallelism on Falcon-180B, Sarathi-Serve provides up to 5.6× gain in the end-toend serving capacity" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | Figure 11 题注"models with pipeline parallelism" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]；Figure 13b"capacity for tensor and hybrid parallel configurations for Falcon-180B" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13] | LLaMA2-70B 与 Falcon-180B；openchat_sharegpt4 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13] | **部分充分**：倍率可引；hybrid vs PP-only 的对照条件未明 |
| C8 | "demonstrating that Sarathi-Serve improves model serving capacity by up to an order of magnitude" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4] | 仅 Introduction 贡献 3 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]，未在摘录中见对应具体数值（最大为 5.6×） | — | **不足**：与 C6/C7 的 2.6–5.6× 存在**内部张力**："order of magnitude"需 ≥10× 实测或该说法仅对特定配置成立；需作者明确所指配置 |
| C9 | "coupled with significant increase in their usage, has made LLM inference a dominant GPU workload today." [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | 引用性陈述，摘录未含 workload 统计支撑 | — | **缺前提**：无量化来源，属背景断言，不宜作为技术主张 |
| C10 | "In servers with high bandwidth connectivity such as NVIDIA DGX A100 [16], tensor-parallelism (TP) [64] can enable deployment of an LLM on up to 8 GPUs" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3] | 引用 [16]，非本文实测；TP 高通信成本 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.5] | — | **缺前提**：依赖外部引文；但本文将 TP 跨节点扩展差作为动机有 Figure 13 支撑 |
| C11 | "chunked-prefills splits a prefill request into equal computesized chunks and computes a prompt’s prefill phase over multiple iterations" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]；"it throttles the number of prefill tokens in each iteration while admitting new requests in a running batch" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4] | 机制描述；Figure 14 开销 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14] | Yi-34B | **充分**（设计）／**不足**（chunk size 敏感性 sweep 未见完整表） |
| C12 | "Sarathi-Serve serves high throughput with low TBT latency via stall-free batching" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3] | Figure 12 TP 与吞吐权衡 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]；Figure 1b P99 时延 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] | Mistral-7B、Yi-34B [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12] | **部分充分**：需读 P99 曲线与 SLO 交点数值 |
| C13 | "the relaxed and strict settings" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12] 下的容量对照 | Table 3 SLO [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]；"Table 3 shows a summary of the absolute SLO" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11] | 4 个模型配置 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11] | **不足**：SLO 绝对数值、P99 阈值与 percentile 定义未注入 |
| C14 | "disaggregation requires..."分 Leaving 优缺点 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]；相关系统 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.15] 的结论 | 陈述型 | — | **缺前提**：无本文对 disaggregation 的对照实验 |

## 证据充分性

### 充分区（可直接采信的定性/机制证据）
1. **两阶段计算特征**（C1）由 Figure 3–6 与 "∼200 tokens on A100"、"∼500-600 tokens for higher tensor parallel dimensions" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7] 支撑，且有"prefill throughput starts saturating around sequence length of 512 tokens" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9] 作为明确饱和点。这是机制可靠、可复核的。
2. **chunked-prefills 存在可测开销**：Figure 14 与 "introduce higher overhead as shown by the gradually decreasing bar heights" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14] 表明作者已做 chunk size 扫描（定性方向正确），只是数值未注入。
3. **实验矩阵覆盖面**：4 模型 × 多 GPU/并行（PP、TP、hybrid）× 2 数据集 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11] × relaxed/strict SLO，广度上优于单一 baseline 图。

### 不足区（数值不可复核）
4. **倍率主张仅余"up to"**：2.6× / 3.7× / 5.6× 均出现在摘要 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] 与题注，但 Figure 10/11 各点 QPS 未注入，无法判断倍率对应的是 strict 还是 relaxed SLO、以及是否为最优点对最优点的比较。审稿须要求：报出每个倍率对应的 (SLO 设置, 模型, trace, P99 实测, QPS 绝对值)。
5. **"up to an order of magnitude"** [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4] 与 5.6× 的最大值不一致（C8）。应视为**需澄清的表述**，影响作者可信度：需或改措辞、或给出 ≥10× 的特定配置与条件。
6. **SLO 表（Table 3）数值缺失**，导致"capacity under SLO"核心指标不可复证。
7. **P99 TBT 尾延迟**是论文脉络主干（"load can significantly increase tail latency" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]），但摘录只出现 "(P99, seconds)" 图例 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，缺 P99 定义（per-request? token-level? 滑窗？）与采样口径。

### 基线薄弱诊断
- **仅 vLLM 与 Orca 作定量基线** [待核对页码]：未设"无 chunked-prefills 但保留 iteration-level batching"的消融，无法分离 chunked-prefills 与 stall-free scheduling 各自贡献。Figure 14 只测了二者合并的开销 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]。
- **缺 throughput-matched 对照**：C2 声称的 tradeoff 需在两系统调至相同 QPS 下比较 TBT，否则倍率为"最优基线 vs 本方法"。
- **未对照 disaggregated 系统**（Splitwise/DistServe 仅在脚注归类 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]，无实测），但结论涉及吞吐-延迟联合目标，构成结论覆盖缺口。
- **FasterTransformer** 仅在分类图出现 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]，未见定量对比。

### 实验给最小复现协议（建议）
- 硬件：单 A100（Mistral-7B）、2×A100 TP2（Yi-34B）、8×A40（LLaMA2-70B）、8×A100 PP2×TP4 over commodity ethernet（Falcon-180B）；记录驱动/CUDA 版本、GPU 互联拓扑与实测带宽。
- 负载：arxiv_summarization 与 openchat_sharegpt4 两 trace，报 prompt/output 长度分位数（中位数 7059 vs 1730 tokens [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12] 应作为门槛值复核）。
- 指标：TTFT、TBT 的 P50/P99，QPS 绝对值，per-request 与 token-level 两种 TBT 均报。
- 控制系统：vLLM（版本 + prefill-prioritizing 默认调度）、Orca（iteration-level，无 chunked）；新增"无 chunked 的 stall-free"与"Sarathi 无 stall-free"两消融，以隔离两技术贡献。
- 扫描：chunk size ∈ {64,128,256,512,1024}，对应 Figure 14 复现；每配置 × warmup × 重复，报均值与 95% CI。
- SLO：对 each model 报 strict 与 relaxed 的绝对阈值（TTFT/TBT，P95/P99），并给容量在 SLO 边界下的交点图。

### 实验预算（建议最小复现）
按上 4 硬件 × 2 trace × 2 SLO × 5 chunk × {vLLM,Orca,Sarathi,2 消融} 的网格，需说明未做规模为作者**未测**（摘录亦无证据），此处仅为**建议计划**，非既有事实：

```research
{
  "claims": [
    {
      "statement": "Sarathi-Serve introduces chunked-prefills which splits a prefill request into near equal sized chunks and creates stall-free schedules",
      "role": "mechanism",
      "spanIds": ["da68e92394c6621d", "d9f4e6597ca2b36e", "77ce3143b7e38879"],
      "counterSpanIds": ["21325d77a0f238df"],
      "conditions": {"model": "Yi-34B", "task": "LLM inference", "dataset": "arxiv_summarization, openchat_sharegpt4", "baseline": "vLLM, Orca", "metric": "TTFT, TBT", "percentile": "P99", "SLO": "relaxed/strict", "hardware": "2xA100", "parallelism": "TP2", "unit": "tokens", "value": "near equal sized chunks"}
    },
    {
      "statement": "For Mistral-7B on single A100 GPUs, we achieve 2.6× higher serving capacity",
      "role": "fact",
      "spanIds": ["803757fe8f388ae2", "84b447aa3af91894"],
      "counterSpanIds": ["1b115c7361155675", "a66160b197e3cae8"],
      "conditions": {"model": "Mistral-7B", "task": "LLM serving", "dataset": "arxiv_summarization", "baseline": "vLLM", "metric": "serving capacity", "percentile": null, "SLO": "under tail latency constraints", "hardware": "single A100", "parallelism": "none", "unit": "x", "value": "2.6"}
    },
    {
      "statement": "up to 3.7× higher serving capacity for the Yi-34B model on two A100 GPUs as compared",
      "role": "fact",
      "spanIds": ["84b447aa3af91894", "7e219f7c65b727bf"],
      "counterSpanIds": ["1b115c7361155675"],
      "conditions": {"model": "Yi-34B", "task": "LLM serving", "dataset": "arxiv_summarization", "baseline": "vLLM", "metric": "serving capacity", "percentile": null, "SLO": "under tail latency constraints", "hardware": "2xA100", "parallelism": "TP2", "unit": "x", "value": "3.7"}
    },
    {
      "statement": "When used with pipeline parallelism on Falcon-180B, Sarathi-Serve provides up to 5.6× gain in the end-toend serving capacity.",
      "role": "fact",
      "spanIds": ["7e219f7c65b727bf", "50e3573674f8b085"],
      "counterSpanIds": ["9331758b592fb440"],
      "conditions": {"model": "Falcon-180B", "task": "LLM serving", "dataset": "openchat_sharegpt4", "baseline": "vLLM", "metric": "end-to-end serving capacity", "percentile": null, "SLO": "under tail latency constraints", "hardware": "8xA100", "parallelism": "PP2xTP4", "unit": "x", "value": "5.6"}
    },
    {
      "statement": "we show generality through extensive evaluation over multiple models, hardware, and parallelism strategies demonstrating that Sarathi-Serve improves model serving capacity by up to an order of magnitude",
      "role": "fact",
      "spanIds": ["7b77f69a7fbaedd3", "220aa3e136cd69d4", "0b20740bb28483ba"],
      "counterSpanIds": ["7e219f7c65b727bf", "84b447aa3af91894"],
      "conditions": {"model": "Mistral-7B, Yi-34B, LLaMA2-70B, Falcon-180B", "task": "LLM serving", "dataset": "arxiv_summarization, openchat_sharegpt4", "baseline": "vLLM, Orca", "metric": "serving capacity", "percentile": null, "SLO": "various", "hardware": "A100, A40", "parallelism": "TP, PP, hybrid", "unit": "x", "value": "order of magnitude, contrast max 5.6"}
    },
    {
      "statement": "prefill-prioritizing schedulers lead to an undesirable phenomenon that we refer to as generation stalls",
      "role": "limitation",
      "spanIds": ["c39bdad057a17b07", "1589227abfda7e6b", "88a3fb99823089d5"],
      "counterSpanIds": ["6dfc1723d3e8ef3f", "ee42cd2ce256c540"],
      "conditions": {"model": "Yi-34B", "task": "LLM serving", "dataset": "arxiv_summarization", "baseline": "vLLM", "metric": "generation stall duration", "percentile": null, "SLO": null, "hardware": "2xA100", "parallelism": "none", "unit": "seconds", "value": "several seconds, single case"}
    },
    {
      "statement": "uniform batches in Sarathi-Serve ameliorate the imbalance between iterations, resulting in minimal pipeline bubbles.",
      "role": "attack",
      "spanIds": ["da5f5064fd1756c1", "cd6766fccb231e54"],
      "counterSpanIds": ["41ea606ef3a225e5", "3003e4996ed4b263"],
      "conditions": {"model": "Falcon-180B", "task": "LLM serving", "dataset": "openchat_sharegpt4", "baseline": "vLLM, Orca", "metric": "pipeline bubbles", "percentile": null, "SLO": null, "hardware": "8xA100", "parallelism": "PP2", "unit": "ratio", "value": "minimal, undefined threshold"}
    },
    {
      "statement": "prefill throughput starts saturating around sequence length of 512 tokens.",
      "role": "fact",
      "spanIds": ["368034d49f2459c6"],
      "counterSpanIds": ["cb0d4ba20252cbe3"],
      "conditions": {"model": "LLaMA2-70B", "task": "prefill throughput", "dataset": null, "baseline": null, "metric": "prefill throughput", "percentile": null, "SLO": null, "hardware": "A100", "parallelism": "TP", "unit": "tokens", "value": "512"}
    },
    {
      "statement": "This attention computation can be performed across multiple heads, whose outputs are combined using a linear transformation.",
      "role": "hypothesis",
      "spanIds": ["2fdbf0dff49b085a", "f4a8151842f8b2bd"],
      "counterSpanIds": [],
      "conditions": {"model": "decoder-only transformer", "task": "background", "dataset": null, "baseline": null, "metric": null, "percentile": null, "SLO": null, "hardware": null, "parallelism": null, "unit": null, "value": null}
    }
  ]
}
```

（本报告在正文中已为每条主张区分证据充分/不足/缺前提，并以"Code"附注标记作者未做实验——新增实验为**建议**，非作者陈述；所有数值均取自原文逐字，未从图表反推。）
</br>

**审稿意见对照（待澄清/Minor 压缩版）**

- **待澄清 1**｜"order of magnitude"与最大 5.6× 冲突 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4] vs [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]。依据：仅摘要与 introduction 章，影响：结论强度；补证：给出≥10× 的模型/硬件/数据集/基线配置或改措辞。
- **待澄清 2**｜Mistral-7B 2.6×、Yi-34B 3.7× 的 SLO 边界未量化 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2][材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]。依据：Table 3 数值未注入；补证：报 P99 P50、QPS 绝对值与 strict/relaxed 阈值。
- **待澄清 3**｜缺"无 chunked"与"无 stall-free"消融，无法归因两技术贡献 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]。依据：Figure 14 只并测开销；补证：控制变量消融。
- **待澄清 4**｜generation stall 仅单 case [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，未给分布。依据：Figure 1a 题注"one of the many"；补证：跨模型复现与 P95 duration。
- **待澄清 5**｜未测 disaggregated 系统（Splitwise/DistServe）[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]。依据：结论覆盖联合目标；补证：至少或讨论，或限制应用范围。
- **Minor 1**｜"several seconds" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3] 缺单位定义；补证：注明是否含排队时间与 TBT 起点。
- **Minor 2**｜"∼200 tokens on A100"与"∼500-600 tokens for higher TP" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7] 基准未对齐（不同 batch？不同模型？）；补证：图示注释。
- **Minor 3**｜Figure 13 TP 跨节点扩展差 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13] 是推理而非本文方法证据；需说明该图属动机还是结果。
- **Minor 4**｜"up to"表述与图名"up to"的 peak-vs-average 混用；建议统一为 last-QPS-boundary 口径。
