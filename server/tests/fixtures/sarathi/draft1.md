## 材料范围与限制

本期授权摘录覆盖《Taming Throughput-Latency Tradeoff in LLM Inference with Sarathi-Serve》（OSDI 2024）第 1–15 页的**文字层**片段，含题目、作者、会议信息、Abstract、Introduction、Background、Evaluation、Related Work 与 Conclusion 的标题或正文断句，以及 Table 1–4、Figure 1–14 的题注。来源以 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] 等 sid 标识；正文只按段落的 sectionPath 与 page 字段定位，**不自行填写页码**。

| 项目 | 状态 | 依据 |
|---|---|---|
| 题目与会议 | 已见文字层 | [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1]；OSDI 2024，July 10–12, 2024 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.1] |
| Abstract 完整度 | 多段被裁剪 | 例如 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] 前后均续接，removedOffsets 非空 |
| Introduction / Background | 片段式可见 | 判断与实验设计线索可见，但许多句子被裁断 |
| 表格数值 | **不可见** | Table 1–4 仅见题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14] |
| 图形数值 | **不可见** | Figure 1–14 仅见题注或相邻文字，视觉未核查 |
| 算法伪码 | 部分可见 | Algorithm 1/2 的片段 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.5]–[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.5]，但 vLLM 的迭代级批处理完整逻辑需回原文核对 |
| 复现细节 | 不足 | 请求到达率、batch 上限、采样设置、硬件型号细节、随机种子未见 |
| 版本与路径 | 仅见 GitHub 链接 | [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] 指向 microsoft/sarathi-serve，未读取源码 |

**阅读深度声明**：以上仅为**文字层摘录**；未查看任何原图或原始 PDF 页面图像，**视觉未核查**。图中曲线、柱高、坐标轴刻度、误差线、表格单元格数值均不得推测。材料被裁剪不等于作者未做实验；无法由摘要中的数字反推正文未展示的实验条件，也不得据片段反推算法或通信复杂度阶数。以下所有"×倍"数字均为作者在摘录中的主张，须回原文表格与图中核对。

### 主题判断

当前摘录足以建立论文主线：LLM 推理中存在 prefill 与 decode 两类计算特性差异显著的阶段，现有批处理与调度策略在吞吐与 TBT（time-between-tokens）尾延迟之间存在权衡；Sarathi-Serve 通过 **chunked-prefills** 与 **stall-free（混合）batching** 缓解这一权衡，并在流水并行（PP）下减少 pipeline bubbles [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]。

## 背景

### 阶段结构与计算特性

LLM 推理请求分两阶段：prefill 处理整个输入 prompt 并产出第一个输出 token；decode 逐 token 自回归生成 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]。摘录明确给出 prefill 因并行处理 prompt 而"compute-bound"、decode 每次只处理一个 token 而"memory-bound" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]。Decode 需要 KV-cache 保存历史激活以避免重复计算 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]。

### 批处理与性能指标

批处理对 decode 尤其有效，因为更大的 batch 能摊薄模型参数取用成本 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]。多租户下请求并发是常态，串行处理会导致 GPU 利用率严重不足 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]。PagedAttention 通过消除 KV-cache 碎片支持更大 batch [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[待核对页码]；GQA/MQA 与 sliding window 也被提及 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]。

论文关注的性能指标包括：吞吐/服务容量（queries per second）、TTFT、TBT（time-between-tokens）与其尾延迟（P99，见 Figure 1b 题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]）、端到端 serving capacity [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]、[待核对页码]。作者以 vLLM 与 Orca 作为主要基线 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]、[待核对页码]。

### 调度策略谱系

摘录区分三类策略：

| 策略 | 行为 | 优点 | 代价 | 依据 |
|---|---|---|---|---|
| Decode 优先 / 请求级批处理 | 有新 decode 时不接纳新 prefill | 优化 TBT | batch 后期规模下降，吞吐受损 | [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[待核对页码]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] |
| Prefill 优先 / 迭代级批处理（Orca、vLLM） | 内存可用即急切执行 prefill，与 decode 混跑 | 更好吞吐 | 长 prompt 计算造成 ongoing decode 的"generation stall"，可超过数秒 | [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3] |
| Sarathi-Serve | chunked-prefills + stall-free batching | 同时追求高吞吐与低 TBT | 需评估 chunk 切分开销与实现复杂度 | [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.7] |

Figure 2 题注说明这是说明性示意，实际值依赖模型与负载 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]。论文指出 vLLM 的 generation stall 可达"several seconds" [待核对页码]。

### 流水并行（PP）与气泡问题

当跨节点扩展且缺少高带宽互联时，TP 通信代价高、延迟可能不可接受，PP 成为常见选择 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.5]。Orca 式迭代级批处理的 micro-batch 中 prefill 与 decode 混合，导致各 micro-batch 运行时间差异大，从而产生 pipeline bubbles [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]。

## 核心问题

材料支持研究者提出的核心问题是一个**吞吐–延迟权衡（throughput-latency tradeoff）**，具体包含四条可核查的因果链：

1. **Prefill 与 decode 的计算不对称**：prefill 计算密集、decode 内存带宽密集，二者在同一 batch 内混跑时相互干扰 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]。
2. **Prefill 优先带来尾延迟**：新请求 prefill 可任意长（依赖 prompt 长度），急切调度会阻塞正在进行的 decode，造成 generation stalls [待核对页码]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]。
3. **Decode 优先带来吞吐下降**：等待 decode 完成期间，batch 逐渐收缩，小 batch decode 浪费 GPU 计算 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.5]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]。
4. **PP 中被放大的不平衡**：不同 micro-batch 的 prefill/decode 构成差异致 pipeline bubbles，进一步损失吞吐 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[待核对页码]。

摘录还显示作者对现有离散化方案的批评：TP 在额外维度上变现差（Figure 13 题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13]）；将 prefill 与 decode 分离部署可消除干扰但引入专机/通信成本 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]、[待核对页码]；简单合并 prefill 与 decode 批处理会显著抬升延迟（Figure 9 题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9]）。

**需要用原文核对的量化问题**：chunked-prefills 在何种输入长度区间仍能保持高 prefill 吞吐（摘录提到 prefill 吞吐在 sequence length ~512 tokens 附近开始饱和 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9]）；SLO 断点下容量曲线的拐点位置（Table 3 数值不可见 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]）；TP/Hybrid 配置的下界（Figure 13b 引文见 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13]）。

## 初步机制因果链

### 机制一：Chunked-Prefills

- **源述机制**：把 prefill 请求切成近似等大的 chunk，跨多个迭代计算，每个迭代只处理部分 prompt tokens [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]；引入"新 chunk 与已有 decode 合并，使 batch 达到预设 token budget"，从而限制每次迭代的 prefill 计算量 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]。
- **因果链**：prefill 工作量被摊薄 → 每迭代的额外计算量有上界 → ongoing decode 的 TBT 受 prefill 干扰减小 → 可在较大常驻并发下维持 TBT SLO → 服务容量在高负载段上升 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]。
- **隐含前提**：(a) chunk 化会造成额外 kernels 与状态维护开销，但作者称影响有限，见 Figure 14 题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]；(b) 长期 prompt 下 chunk 数量的累积延迟需评估；(c) 多轮对话长上下文需重新计算 KV，不同实现细节可能影响结果。
- **已知代价**：题注指出 chunk 越小，额外开销越高，但即便最小 chunk 也……（句子被裁断 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]、[待核对页码]）；Table 4 给出与 TTFT/TBT 的实测对照 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]，数值未可见。

### 机制二：浅显混合批处理的成本

来源指出"naive hybrid batching leads to dramatic increase in…"（题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9]），Figure 9 考虑两种 batching scheme（题注被裁断 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9]）。这支持"若无 token budget 上限，prefill 与 decode 合并本身不能解决延迟"的判断，也是论文设 chunk 上限的动机。

### 机制三：Stall-Free Batching 与流水并行

- **源述机制**：混合 batch 由全部正在运行的 decode + 一个或多个新 prefill chunk 组成，使每批达到 chunk 预设规模 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]；混合 batch"near-uniform compute requirement"，用于平衡 PP micro-batch，显著减少 pipeline bubbles [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]。
- **因果链**：chunk 使每批计算量相近 → 相邻 micro-batch 执行时间接近 → 流水线空泡减少 → GPU 利用率提高 → PP 配置下端到端容量上升（见 Falcon-180B 的 pipeline parallelism 论据 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]）。
- **流水平衡之度量**：Figure 8 的题注与正文片段涉及 2-way pipeline 的迭代级 schedule [待核对页码] 以及 "prefill and decode tokens in the micro-batch" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.8]，但图形与数值不可见。

### 机制四：SLO 驱动的容量衡量

作者在不同 SLO 目标（relaxed 与 strict 两类，见 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12] 及其上下文）下比较服务容量，用"满足 SLO 时的最大 queries per second"为比较口径（Figure 10 题注 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]；Figure 11 题注针对含 PP 的模型 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]）。摘要给出的纵向数字包括：Mistral-7B 单 A100 上 2.6×，Yi-34B 双 A100 上最高 3.7×（相对 vLLM）[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[待核对页码]；Falcon-180B 使用 PP 时端到端容量增益最高 5.6× [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]。**这些倍率对应的 SLO 类别、吞吐绝对值与是否达到 SLO 的检验方式，需核对 Table 3、Figure 10/11 原图。**

### 反证与支持证据对照

| 主张 | 支持（摘录可见） | 反证或需核查项 |
|---|---|---|
| 单节点吞吐–延迟可解耦 | 容量曲线与 latency–throughput tradeoff 图 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12] | 瓶颈可能转移为 KV 内存容量；文中 "smaller token budget can result…" 被裁断 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.10] |
| PP 端到端增益显著 | 摘要 5.6× 对应 Falcon-180B [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]；Figure 11 专测 PP 配置 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12] | 题注明言"TP scales poorly across nodes" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13]，说明增益部分来自 PP 替代 TP，不能等同于调度器单独贡献 |
| Chunk 化代价可忽略 | Figure 14 与 Table 4 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14] | 数值与"even with smallest"结论被裁断 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]；缺少长 prompt 极端分布下的证据 |
| 减少 pipeline bubbles | Introduction 因果说明 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4] | 缺少 bubble 率的绝对值与 profile 证据在摘录中可见 |

### 最小复现协议（从摘录可支撑的部分）

1. **模型与硬件**：按 Table 1 配置，Mistral-7B（单 A100）、Yi-34B（2×A100，TP=2）、LLaMA2-70B（8×A40）、Falcon-180B（2-way PP × 4-way TP，8×A100，普通以太网）[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.4]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]。
2. **负载**：两个数据集（Table 2 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]），摘录提到 openchat_sharegpt4 trace 与 arxiv_summarization [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]；某 trace 的中位 prompt 长度为 7059 vs 1730 tokens（见 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12] 片段，具体对应哪个 trace 需核 Table 2）。
3. **指标**：TTFT、TBT（含 P99）、queries per second，在 relaxed/strict 两类 SLO 下比较（Table 3 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.11]）。
4. **对比**：vLLM、Orca，以及 TP 与 Hybrid 配置对照（Figure 13b [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13]）。
5. **变体**：chunk 大小扫描（Figure 14 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]）、TTFT/TBT 与无 chunk 基线（Table 4 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]）、naive hybrid（Decode+Prefill 合并）对照（Figure 9 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.9]）。
6. **发布物**：GitHub 仓库 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]，未核验 commit 与运行命令。

### 审稿式问题清单

**Major**
1. *核心增益归因不清*：摘要的 2.6×/3.7×/5.6× [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2] 混用了不同模型、并行方式与 SLO；缺对照，无法区分 chunked-prefills、stall-free batching 与 PP 化各自贡献。→ 补证：同一部署下开关两个机制的消融（部分见 Figure 14 与 Table 4 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.14]）。
2. *比较口径*：Figure 13 明示 TP 跨节点扩展差 [18a8bfa659e8c…]，PP 结果可能部分来自避开 TP 失败；需要说明 vLLM 基线在相同 PP 配置下是否可用与其缺陷。→ 补证：PP 与 TP 同预算下对照。
3. *Chunk 化的隐性代价与最优 chunk size 的敏感性*：值域、最优条件与长 prompt 分布下的尾部延迟未见于摘录。→ 补证：prompt 长度分位分段与 chunk 大小网格。
4. *数据与负载概括性*：两个数据集（Table 2）以及个别 trace 的中位长度差异大 7059 vs 1730 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.12]；一般性结论需在多种到达率与生成长度下复验。
5. *"消除 generation stall"的强表述* [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]；是否在 P99.9 或极端 token budget 配置下仍成立，需看原文。

**Minor**
1. Figure 2 自注为说明性示意 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]，避免在展示中被当作实测。
2. Figure 1b 的坐标与曲线不可见，引用 P99 时需回原图 [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]。
3. "TP scales poorly" [材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.13] 缺少网络带宽与拓扑条件描述于摘录。
4. 仓储 commit 与依赖版本未在摘录中给出。
5. 摘录中的 many "However" 段落被裁（[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.3]、[材料:e3e8fb0a-c69a-4333-90f0-6f9d57e51c8e p.2]），对照前文结论需回原文。

### 复现预算（估算框架，数值待原文核查）

以下为**计划性估算**，不是从材料中读出的实测数字；未知项标 null。

```research
{"budget":{"total":null,"once":null,"rows":[{"cards":1,"warmup":10,"measurement":20,"repeats":3,"configs":"Mistral-7B(single A100), Yi-34B(2×A100, TP=2)","cap":null},{"cards":8,"warmup":5,"measurement":15,"repeats":3,"configs":"Falcon-180B(2-way PP × 4-way TP, 8×A100 over ethernet), LLaMA2-70B(8×A40)","cap":null}]},"claims":[{"statement":"The prefill phase corresponds to the processing of the input prompt and the","role":"fact","spanIds":["49386dcabd2ab931"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"The prefill phase is compute-bound because it processes","role":"fact","spanIds":["821633f98a9b95db"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"decode phase is memory-bound because it processes only one token","role":"fact","spanIds":["1805f9c62519aded"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"For Mistral-7B on single A100 GPUs, we achieve","role":"fact","spanIds":["803757fe8f388ae2"],"counterSpanIds":[],"conditions":{"model":"Mistral-7B","task":"LLM serving capacity","dataset":"","baseline":"vLLM","metric":"serving capacity","percentile":"","SLO":"SLO","hardware":"single A100","parallelism":"","unit":"×","value":"2.6"}},{"statement":"2.6× higher serving capacity and up to 3.7× higher serving capacity for the Yi-34B model on two A100 GPUs as compared","role":"fact","spanIds":["84b447aa3af91894"],"counterSpanIds":[],"conditions":{"model":"Yi-34B; Mistral-7B","task":"LLM serving capacity","dataset":"","baseline":"vLLM","metric":"serving capacity","percentile":"","SLO":"SLO","hardware":"two A100 GPUs; single A100","parallelism":"","unit":"×","value":"2.6–3.7"}},{"statement":"180B, Sarathi-Serve provides up to 5.6× gain in the end-toend serving capacity. The source code for Sarathi-Serve is","role":"fact","spanIds":["50e3573674f8b085"],"counterSpanIds":[],"conditions":{"model":"Falcon-180B","task":"LLM serving","dataset":"","baseline":"","metric":"end-to-end serving capacity","percentile":"","SLO":"SLO","hardware":"8 A100","parallelism":"pipeline parallelism","unit":"×","value":"5.6"}},{"statement":"Serve introduces chunked-prefills which splits a prefill request","role":"mechanism","spanIds":["da68e92394c6621d"],"counterSpanIds":["21325d77a0f238df"],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"into near equal sized chunks and creates stall-free schedules","role":"mechanism","spanIds":["d9f4e6597ca2b36e"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"prefill-prioritizing schedulers lead to an undesirable phenomenon that we refer to as generation stalls in","role":"fact","spanIds":["c39bdad057a17b07"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"vLLM","metric":"generation stall","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"stall in vLLM can last over several seconds.","role":"fact","spanIds":["1589227abfda7e6b"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"arxiv-summarisation trace","baseline":"vLLM","metric":"generation stall duration","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"seconds","value":"several"}},{"statement":"A generation stall occurs when one or more prefills","role":"fact","spanIds":["e57b9c2851862fef"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"TP scales poorly across nodes. (a) Median TBT for","role":"fact","spanIds":["18a8bfa6f9e58c42"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"median TBT","percentile":"median","SLO":"","hardware":"","parallelism":"TP","unit":"","value":""}},{"statement":"Figure 12 shows the results for Mistral-7B and Yi-","role":"fact","spanIds":["5e21edd27636d772"],"counterSpanIds":[],"conditions":{"model":"Mistral-7B, Yi","task":"","dataset":"","baseline":"vLLM","metric":"latency–throughput tradeoff","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"However, these systems fail to","role":"limitation","spanIds":["fcb5b280d79ffa45"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"These solutions can entirely eliminate the interference between prefills and decodes. However, disaggregation requires","role":"limitation","spanIds":["51332844c5baa193"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"disaggregation","metric":"","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"introduce higher overhead as shown by the gradually decreasing bar heights in Figure 14. However, even with the smallest","role":"limitation","spanIds":["21325d77a0f238df"],"counterSpanIds":[],"conditions":{"model":"Yi-","task":"","dataset":"","baseline":"","metric":"chunking overhead","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"at optimizing TBT latency. However, none of them is ideal","role":"limitation","spanIds":["d3e519a608568dfc"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"TBT latency","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"prefill throughput starts saturating around sequence length of 512 tokens.","role":"fact","spanIds":["368034d49f2459c6"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"prefill throughput","percentile":"","SLO":"","hardware":"A100","parallelism":"","unit":"tokens","value":"512"}},{"statement":"Figure 13a shows the latency for decode-only batches for","role":"fact","spanIds":["9ce9375ccf3004ed"],"counterSpanIds":[],"conditions":{"model":"","task":"","dataset":"","baseline":"","metric":"latency","percentile":"","SLO":"","hardware":"","parallelism":"","unit":"","value":""}},{"statement":"Figure 13b shows the capacity for tensor and hybrid parallel configurations for Falcon-180B on openchat_sharegpt4","role":"fact","spanIds":["10648d64fbccbecb"],"counterSpanIds":[],"conditions":{"model":"Falcon-180B","task":"","dataset":"openchat_sharegpt4","baseline":"","metric":"capacity","percentile":"","SLO":"","hardware":"","parallelism":"tensor and hybrid parallel","unit":"","value":""}}]}}
```