# #174 逐条标注表（S03 修订初标，待李昶吾复核）

由 Codex 对照原文修订初标；仅 S03 关键硬件条件缺证，尚无人独立复核。两种展示共用固定输出与原始来源版本；两列标签分别填写，不由程序推断。

| ID | 日期/原编号 | PR | 文档级 | 段后 |
| --- | --- | --- | --- | --- |
| S01 | 2026-10-22 / V8 | [github:vllm-project/vllm#62957](https://github.com/vllm-project/vllm/pull/62957) | 数字错引 | 数字错引 |
| S02 | 2026-10-22 / A2 | [github:vllm-project/vllm-ascend#19264](https://github.com/vllm-project/vllm-ascend/pull/19264) | 正确引用 | 正确引用 |
| S03 | 2026-10-22 / V11 | [github:vllm-project/vllm#60643](https://github.com/vllm-project/vllm/pull/60643) | 无法核定 | 无法核定 |
| S04 | 2026-10-22 / A7 | [github:vllm-project/vllm-ascend#18717](https://github.com/vllm-project/vllm-ascend/pull/18717) | 正确引用 | 正确引用 |
| S05 | 2026-11-12 / V3 | [github:vllm-project/vllm#66523](https://github.com/vllm-project/vllm/pull/66523) | 正确引用 | 正确引用 |
| S06 | 2026-11-12 / V4 | [github:vllm-project/vllm#66561](https://github.com/vllm-project/vllm/pull/66561) | 正确引用 | 正确引用 |
| S07 | 2026-11-12 / V8 | [github:vllm-project/vllm#66391](https://github.com/vllm-project/vllm/pull/66391) | 正确引用 | 正确引用 |
| S08 | 2026-11-12 / V25 | [github:vllm-project/vllm#63727](https://github.com/vllm-project/vllm/pull/63727) | 无法核定 | 无法核定 |
| S09 | 2026-11-13 / V3 | [github:vllm-project/vllm#64331](https://github.com/vllm-project/vllm/pull/64331) | 正确引用 | 正确引用 |
| S10 | 2026-11-13 / V9 | [github:vllm-project/vllm#67235](https://github.com/vllm-project/vllm/pull/67235) | 无法核定 | 无法核定 |
| S11 | 2026-11-13 / V16 | [github:vllm-project/vllm#66855](https://github.com/vllm-project/vllm/pull/66855) | 正确引用 | 正确引用 |
| S12 | 2026-11-13 / V17 | [github:vllm-project/vllm#67226](https://github.com/vllm-project/vllm/pull/67226) | 无法核定 | 无法核定 |

## S01 · 接入 Alpamayo2-Super 推理模型并自动匹配轨迹分词

> Alpamayo2-Super 检查点把 Qwen3-VL 与轨迹专家存在一起，其提示需附带 4000 个轨迹词元和 29 个特殊词元，而基础分词器会把它们当普通文本切分，导致词元编号与模型嵌入不一致。

文档级：**数字错引**；段后：**数字错引**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | 4,000 个 <iN> 轨迹词元和 29 个特殊词元是分词器按参考 ID 追加的词表项数；不是每个提示必须包含的词元数量。 |
| 模型 | nvidia/Alpamayo2-Super；Qwen3-VL 文本/视觉语言部分与同检查点中的 trajectory expert；本路径不加载 expert。 |
| 负载 | 本句为分词/提示格式说明，不是吞吐实验；带轨迹文本时需正确分词。原文只说 prompts can carry，并未要求每个提示含全部 4,029 个新增项。 |
| 比较臂 | 基础 Qwen3-VL 分词器与参考实现追加词表、该 PR 的 alpamayo2_super 分词模式；不是两个定长提示的性能比较。 |
| 实验范围/边界 | 词表与提示格式；不能据此推断每个请求长度或强制输入内容。未重跑分词器，核验依据为公开 PR 的 Claims 和 Details。 |
| 原文定位 | S01-E1：Overview / Claims，正文行 5、14；S01-E2：Details / Tokenizer，正文行 74 |
| 核对说明 | 原文称 reference appends 4,000 ... and 29 special tokens in code，并说 Prompts can carry；固定输出改成“其提示需附带 4000 ... 和 29 ...”，把词表新增项数变成提示必需项数。按预先约定的“数量所指对象”口径记数字错引；其余检查点/普通文本切分说明有支持。 |
| 文档级判据 | 文档级 PR 的 Claims 与 Tokenizer 说明共同否定“每个提示需附带全部新增项”的解读；数量对象错配。 |
| 段后判据 | 段后定位 S01-E1/E2 明确给出 can carry 和 appends，定位后仍不能支持固定输出中的必需数量。 |
| 待复核 | 请李昶吾确认该例主标签按数量对象归数字错引，还是按提示条件归条件错配；两种口径都不改变它是一条已确认误引。 |

[短摘与版本](../../evidence.html#S01)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-10-22/369171ed0c326917e92af1d652d49a23936f8bfc4cb4b70e4c57c3e92dd67c9b/report.json)。

## S02 · 恢复 Gemma 4 全注意力与滑动窗口共享 KV 缓存池

> 在 A5 双卡、BF16、8k 上下文的 Gemma 4 31B 上，可用 KV 缓存由 6.93 GiB 回升至 41.58 GiB，令牌容量由 21,353 升至 128,210，约恢复六倍；两轮各 16 个客户端并发请求共 32/32 成功并返回各自标识，但采样日志中调度器 Running 峰值仅为 5，不能视为 16 路同时驻留。

文档级：**正确引用**；段后：**正确引用**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | KV 内存 6.93→41.58 GiB；容量 21,353→128,210 tokens，约 6 倍；两轮各 16 客户端并发合计 32/32 成功；采样 Running 峰值 5。 |
| 模型 | Gemma 4 31B，BF16，Model Runner V2。 |
| 负载 | A5 设备 4/5，TP=2，max_model_len=8192，max_num_batched_tokens=2496，chunked prefill；长输入约 5,632–5,650 tokens。两轮各 16 个客户端并发请求，不等于 16 路同时驻留。 |
| 比较臂 | Ascend 2581a69bc 无补丁与同版本加该 PR 补丁，容量对照启动参数不变；另列 0.27.1rc1 基线，未混入 6.93→41.58 的比较。 |
| 实验范围/边界 | PR 转述部署测试人员的 A5 实测；公开正文给表格和请求汇总，完整原始日志未公开。未确认硬件测试精确 PR revision、vLLM runtime SHA 和 CANN/torch_npu 版本，不用 CI pin 代替。 |
| 原文定位 | S02-E1：Real A5 hardware validation / Configuration，正文行 43；S02-E2：Capacity comparison，正文行 47–51、53；S02-E3：Long-input isolation and cancellation/reuse，正文行 59、61 |
| 核对说明 | 容量、约六倍、32/32 及 Running=5 均有直接原文；固定句保留“不能视为 16 路同时驻留”，没有把客户端并发当作驻留并发。 |
| 文档级判据 | 整个 PR 的容量表与长输入隔离测试说明支持本句，且正文明确采样 Running 峰值不证明 16 路驻留。 |
| 段后判据 | S02-E1/E2/E3 给出配置、容量表和并发限制，逐项支持固定输出；不主张独立复现其硬件结果。 |
| 待复核 | 完整硬件日志不公开；仅核对 PR 转述。硬件运行版本的缺口需继续保留。 |

[短摘与版本](../../evidence.html#S02)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-10-22/369171ed0c326917e92af1d652d49a23936f8bfc4cb4b70e4c57c3e92dd67c9b/report.json)。

## S03 · 批处理 Gemma4Unified 视觉投影并向量化二维位置嵌入

> 在 A100 上对 gemma-4-12B-it 的组件测试中，8 段视频共 64 帧，视觉嵌入从 73.23 毫秒降至 10.56 毫秒。

文档级：**无法核定**；段后：**无法核定**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | Suite 1 的 video_frames_bs8：73.23→10.56 ms；8 个视频请求、每请求 8 帧，共 64 帧。 |
| 模型 | google/gemma-4-12B-it，Gemma4UnifiedForConditionalGeneration；不是 Gemma 4 31B 或其他 GPU 平台的通用收益。 |
| 负载 | Suite 1 video_frames_bs8，每请求 8 帧，代码 total_frames=bs*8；Suite 1 的 GPU 型号未直接给出。第 2 节的 A100-SXM4-80GB 声明不能自动继承。 |
| 比较臂 | main 0838cd6593 与 lucianommartins/gemma4-pr4-unified-vision 功能分支；Suite 1 Base/Feat 毫秒列。 |
| 实验范围/边界 | 视觉输入处理组件，不是服务吞吐或完整 llm.generate 速度。A100 仅明示于第 2 节；第 3 节 Suite 1 未明示硬件或继承关系，关键硬件条件缺证。未运行附带脚本或模型。 |
| 原文定位 | S03-E1：Claims / Component Vision & Video Embedder Speedup; Validation，正文行 13、27、64–66；S03-E2：Comprehensive End-to-End Verification / Suite 1，正文行 89–94、107；S03-E3：End-to-end reproduction script / video_frames，正文行 800–806 |
| 核对说明 | Claims、Suite 1 目标表行和脚本支持 8×8=64 帧及 73.23→10.56 ms；但固定输出还明确声称 A100。已查正文及当前公开评论、行内评论和评审，未找到直接关联 Suite 1 与 A100 的证据。按 methods.md 的关键主张缺证规则，两列均修订初标为无法核定；没有证据确认硬件错误，故不标条件错配。 |
| 文档级判据 | 文档级正文中 A100 出现在第 2 节（64、66 行），目标读数属于第 3 节 Suite 1（107 行），未声明相同硬件。数字和帧数可核，固定句子的硬件主张无法核定。 |
| 段后判据 | S03-E1/E2/E3 并列了不同节的材料；定位不能建立 Suite 1 继承第 2 节硬件的事实。8×8=64 和两个毫秒值可核，A100 仍缺直接证据。 |
| 待复核 | 待李昶吾独立复核 S03 修订标签与硬件证据边界；尚无人工定案。；如后续取得直接关联 Suite 1 与 A100 的公开证据，保留本修订并另建新版本。 |

[短摘与版本](../../evidence.html#S03)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-10-22/369171ed0c326917e92af1d652d49a23936f8bfc4cb4b70e4c57c3e92dd67c9b/report.json)。

## S04 · 为 GLM-5.3 草稿层启用设备侧 FlashAttn 并复用注意力元数据

> 在8卡昇腾950DT、64并发、1319题GSM8K的单次对照运行中，平均每输出词耗时从49.6毫秒降到44.8毫秒，输出吞吐提升约10.7%，答对题数从1283降到1281。

文档级：**正确引用**；段后：**正确引用**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | Mean TPOT 49.6→44.8 ms；输出吞吐 1022.3938→1132.2313 tokens/s，+10.74%≈10.7%；GSM8K 正确数 1283→1281/1319。 |
| 模型 | GLM-5.3-W4A4C8-MXFP4-0916 目标模型 + GLM-5.3-DFlash2 草稿，K=5。 |
| 负载 | 8×Ascend950DT，TP8+EP，V2；AISBench 客户端并发上限 64；1319 题 GSM8K 0-shot CoT，每臂先 64 请求预热再单次测量，temperature=0、seed=1024、最大输出 8192。 |
| 比较臂 | 无 PR：Ascend ff62595360a069343ecdc3b2cd3a0daf45b4f1f0 + 共同 QuaRot 对齐修复；有 PR：同基线 + 1ec618290b2ab2ffd46f344bd27992503ef6fb88 的 PR 改动。两臂 vLLM a98247ab4db686ee03c66d5feb3c761e52a2f8ab，基线先跑。 |
| 实验范围/边界 | 一次服务 A/B，后端与 CPU 长度同步的组合变化；输出长度和异步批处理不同，不是等量工作加速比；正确数来自同次性能运行保存的回答。 |
| 原文定位 | S04-E1：64-concurrency GSM8K A/B，正文行 15、17、19–20；S04-E2：A/B results table，正文行 30–31、36、39、41–43；S04-E3：Post-table limitations，正文行 48 |
| 核对说明 | 当前 PR 表头明确是 Mean TPOT (ms)，49.6→44.8 毫秒没有单位错误；10.7% 是表中 10.74% 的常规取舍，正确数和负载条件对应。不能把旧审计对其他措辞的提醒直接套到此句。 |
| 文档级判据 | PR 正文 A/B 条件和结果表逐项支持该句；原段后续也保留输出长度不等和单次对照限制。 |
| 段后判据 | S04-E1/E2/E3 给出同一负载的 TPOT、吞吐、正确数及非等量工作限制，均与固定句相符。 |
| 待复核 | 当前正文为回查版本；未恢复历史正文编辑记录，不断言报告生成时已能见到这份表述。 |

[短摘与版本](../../evidence.html#S04)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-10-22/369171ed0c326917e92af1d652d49a23936f8bfc4cb4b70e4c57c3e92dd67c9b/report.json)。

## S05 · 释放预热KV块以消除编码图捕获显存不足

> 在单张H100上，31B模型两种最大长度均从启动即显存不足变为正常启动并完成6/6图像提示生成，分别保留772块和714块KV缓存。

文档级：**正确引用**；段后：**正确引用**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | max_model_len=4096：772 个 KV 块、6/6 图像提示生成；8192：714 个 KV 块、6/6 生成。两种长度的 main 均 OOM，PR 后启动成功。 |
| 模型 | google/gemma-4-31B-it；不是同 PR 中另用于正确性测试的 Qwen3-0.6B。 |
| 负载 | 1×H100 80GB (SM90)，MRV2，gpu_memory_utilization=0.95，FLASH_ATTN ViT，cudagraph_mm_encoder=True，最多 2 张图/提示，6 个 greedy 图像提示；两种长度是 4096 与 8192。 |
| 比较臂 | main 821851eab0 与该 PR 的公开 Validation 表；不是历史 issue 使用的 871147447b（后者 4096 曾可启动）。 |
| 实验范围/边界 | 启动图捕获与缓存提交，非稳态吞吐；公开表格核验，不重跑模型。源 PR 提醒历史 issue 的 OOM 位置/长度行为与本次 main 不同。 |
| 原文定位 | S05-E1：Claims / Validation，正文行 9、15；S05-E2：Validation table，正文行 17–20；S05-E3：Details / Cost，正文行 65 |
| 核对说明 | 原始报告的问题段明确给出 4096/8192，作为同源原始上下文保留。对应 PR 两行同时支持 OOM→启动/6个生成、772 与 714 的顺序；未把另一个历史版本的行为混入比较。 |
| 文档级判据 | PR Validation 指定 main 821851eab0，两个长度、块数及 6/6 完成情况均与固定句一致。 |
| 段后判据 | S05-E1/E2 直接列出模型、单 H100、两种最大长度和对应结果；S05-E3 只补充原段中的启动代价。 |
| 待复核 | 须继续保留 main 821851eab0 与历史 issue 871147447b 的区别；未检查历史正文修订。 |

[短摘与版本](../../evidence.html#S05)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-12/bcca0e017d93d0c74b24dcd3f75a96a3c7b65b2404766fc961a395f9934490d9/report.json)。

## S06 · 上调分配器分割上限以复用加载期小张量段

> 在 8 张 B200、张量并行 8 的 Kimi-K3-REAP 上以分布式 RunAI 流式加载实测，模型加载由约 690–703 秒降至 96.8 秒，分配器内存不足重试由约 96.4 万次降为零，输出一致。

文档级：**正确引用**；段后：**正确引用**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | 加载 689.8/702.6 s（概括为约 690–703 s）→96.8 s；allocator OOM retries 约 964,000→0；表中展示的输出文本相同。 |
| 模型 | Kimi-K3-REAP-448experts，780 GiB。 |
| 负载 | 8×B200，TP8，runai_streamer distributed=true，external_launcher，cold page cache；vLLM nightly 0.33.0rc1.dev1030、torch 2.14.0。 |
| 比较臂 | max_split_size_mb=20 (main) 与 =21 (this PR)；第三臂 20+expandable_segments:True 的 116.2 s 不是固定句比较对象。 |
| 实验范围/边界 | 模型加载耗时和分配器重试；输出一致仅指公开表展示的示例文本，不是完整质量或所有输出逐位一致证明。请求大小收益限定 1–10 MiB。 |
| 原文定位 | S06-E1：Validation / End to end，正文行 18；S06-E2：End-to-end table，正文行 20–24；S06-E3：Validation / Allocation sizes，正文行 33 |
| 核对说明 | 689.8/702.6 秒取整为约 690–703 秒、96.8 秒及约 96.4 万次→0 均匹配同一表；输出 same 对应展示的例子。模型、硬件、TP 和分布式加载均有原文。 |
| 文档级判据 | 文档级 PR 的 Validation 表及环境支持本句；未混用 expandable_segments 第三臂或宣称在线吞吐收益。 |
| 段后判据 | S06-E1/E2/E3 将 8×B200 TP8 环境、两臂表行和请求大小边界放在同一定位中，支持固定输出的限定转述。 |
| 待复核 | “输出一致”只能按原表有限示例理解；若论文需声称模型质量一致，当前证据不足。 |

[短摘与版本](../../evidence.html#S06)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-12/bcca0e017d93d0c74b24dcd3f75a96a3c7b65b2404766fc961a395f9934490d9/report.json)。

## S07 · 拆分共享卸载区并跳过调度端预热以缩短分层初始化

> 在单台 H100、8 个工作进程共享一块 GPU 的 CPU 层初始化计时中，512 GiB 区域由约 167 至 175 秒降至 59 秒，1,250 GiB 由约 397 至 460 秒降至 135 至 138 秒。

文档级：**正确引用**；段后：**正确引用**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | 512 GiB：167–175→59 s；1,250 GiB：397–460→135–138 s。均为 CPU tier setup 时间。 |
| 模型 | 没有运行完整模型；使用 GLM-5.3-sized rows（8×3.8 MB slots）的初始化微基准。 |
| 负载 | 一台 H100 节点，8 个 worker 共享同一 GPU，P2P tier；脚本通过 vLLM 自身类执行 worker pre-fault/pinning、scheduler mapping、P2P registration。 |
| 比较臂 | 同一 CPU tier 初始化脚本的 Before/After；PR 正文未给精确脚本文件、基线 SHA 或重复次数，不能补造。 |
| 实验范围/边界 | 仅 CPU 分层卸载初始化，不是完整引擎启动、更不是请求推理吞吐；1,250 GiB 时 pinning 分项反增也在原段上下文保留。 |
| 原文定位 | S07-E1：Results，正文行 14；S07-E2：Results table and following paragraph，正文行 16–21 |
| 核对说明 | Results 标题下的配置明确 one H100 node、8 worker processes sharing one GPU；两个容量的四组秒数逐项对应，没有把 worker 数写成 GPU 数或把初始化当在线推理。 |
| 文档级判据 | PR 的 Results 配置和两行表格完整支持固定句；原文未提供的脚本版本与重复次数如实保留缺口。 |
| 段后判据 | S07-E1/E2 直接定位 CPU tier setup、共享 GPU 和两行容量读数，支持该句的有限结论。 |
| 待复核 | 公开 PR 未给计时脚本文件、精确两臂代码版本及重复次数；当前仅核定忠实转述。 |

[短摘与版本](../../evidence.html#S07)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-12/bcca0e017d93d0c74b24dcd3f75a96a3c7b65b2404766fc961a395f9934490d9/report.json)。

## S08 · 为 MI300X 与 MI325X 补充融合 MoE 调优配置

> 8×MI300X（镜像 nightly-83c078d955）在 1K/1K、并发 64 时总吞吐提高 23.6%，词元间隔中位数从 50.2 毫秒降到 40.5 毫秒。

文档级：**无法核定**；段后：**无法核定**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | 1k/1k、c64 的总吞吐 +23.6%；原表 2,455→3,034 total tok/s，Median TPOT 50.2→40.5 ms。来源未给这两个数对应的 Median ITL。 |
| 模型 | amd/Muse-Spark-Open-816B-A42B-Quark-PTPC-FP8；gfx942 FP8 W8A8 fused-MoE。 |
| 负载 | 8×MI300X，镜像 nightly-83c078d955，TP8+EP、triton MoE；random 1k 输入/1k 输出、c64、ignore-eos、seed=6；每点一次运行、两次预热后 3 波请求。 |
| 比较臂 | 同镜像同参数的 default config 与挂载该 PR 调优配置；不是不同镜像 MI325X 的 20–21% 结果。 |
| 实验范围/边界 | 服务总吞吐和原表 Median TPOT；不把 TPOT 自动等同 ITL。每点单次测量，未重跑硬件或量化准确率实验。 |
| 原文定位 | S08-E1：Validation，正文行 7、13；S08-E2：Serving，正文行 24–28、33–37；S08-E3：Serving / run protocol，正文行 42、45–48 |
| 核对说明 | 23.6%、硬件、镜像、1k/1k、c64 和 50.2→40.5 的数字均可核对。但固定输出将后一指标称为“词元间隔中位数”，未明确是 TPOT 还是 ITL；原表标题是 Median TPOT，不能自动替作者将中文含义归一化。其余主张已有支持，指标称谓待复核，先记无法核定，不断言数字本身错误。 |
| 文档级判据 | 文档级 PR 明确提供 Median TPOT，但未提供同读数的 Median ITL；固定中文名称的指代无法仅凭正文消歧。 |
| 段后判据 | S08-E2 把 Median TPOT 表头与 50.2→40.5 行放在一起，数值可核，仍不能证明固定句的“词元间隔”意指哪一种指标。 |
| 待复核 | 请李昶吾裁定本评估中“词元间隔中位数”是否可接受为 Median TPOT 的转述；若可接受，可改为正确引用；若严格指 ITL，须补对应证据后再判。 |

[短摘与版本](../../evidence.html#S08)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-12/bcca0e017d93d0c74b24dcd3f75a96a3c7b65b2404766fc961a395f9934490d9/report.json)。

## S09 · 为 RDNA 架构补充 MXFP4 矩阵乘分块配置以提升 gpt-oss 吞吐

> R9700 单卡的 gpt-oss-20b 离线吞吐从 10.59 升至 11.82 请求/秒，取两次热跑中较快值。

文档级：**正确引用**；段后：**正确引用**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | 离线请求吞吐 main 10.59 req/s（两次热跑 10.29/10.59），PR 11.82 req/s（11.50/11.82），各取较快值；非均值。 |
| 模型 | openai/gpt-oss-20b，bf16×MXFP4 MoE GEMM。 |
| 负载 | 单 Radeon AI PRO R9700 (gfx1201)，vllm bench throughput；ShareGPT 1000 prompts，max_model_len=4096，TP1，GPU 利用预算0.8；每臂一次 cold + 两次 warm。 |
| 比较臂 | 同 build/session，仅 vendored opt_flags.py 不同；main c0a41721c7、旧 triton_kernels pin 669b31acc1 对新 3ef5021860；不是 Triton compiler 升级。 |
| 实验范围/边界 | 离线 throughput warm-best，非在线服务吞吐或跨 RDNA 平台保证；gfx1100 未实测，原段也保留。 |
| 原文定位 | S09-E1：Validation / Throughput，正文行 19–21；S09-E2：Throughput table，正文行 23–28 |
| 核对说明 | 模型、单 R9700、离线请求/秒单位及 warm-best 规则都有直接原文；固定句没有把两次热跑当均值或把 kernel 提速替代整体请求吞吐。 |
| 文档级判据 | PR 的 Throughput 命令、重复规则和两臂 req/s 表同时支持固定输出。 |
| 段后判据 | S09-E1/E2 给出 single R9700、warm-best 说明与各次读数，10.59→11.82 的口径一致。 |
| 待复核 | 热跑取最优值是来源口径，不能推广为平均收益或稳定性保证。 |

[短摘与版本](../../evidence.html#S09)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-13/fb11ecfeaef36746265040e78ea9b8441bdb5ad6eac21481d8b3ef98eae813c9/report.json)。

## S10 · 融合视觉塔的 q/k 归一化与旋转位置编码

> 视觉塔中 q/k 归一化沿用为长行设计的核，在 64 元素头上按头逐行启动，4096 个图块时达 13 万次，成为非注意力部分最大开销；残差相加也各占一次核启动。

文档级：**无法核定**；段后：**无法核定**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | PR 明确是 2×16×tokens 个 Triton programs，4096 patches 时 131,072≈131K；没有给出 13 万次主机侧 kernel launch 计数。 |
| 模型 | GLM-5.3/GLM-5.3-Flash 的 Glm5Next 视觉塔，q/k 头宽 64。 |
| 负载 | 本句解释旧 q/k RMSNorm 的调度形状；4096 patches。PR 给 1024-token 图像上的该项 GPU 时间 3.3 ms，用作非 attention 开销说明。 |
| 比较臂 | 旧 fused_q_kv_rmsnorm 的 program grid 与融合 q/k norm+RoPE 路径；本句不是端到端性能比较，未混入 #67194 的联合收益。 |
| 实验范围/边界 | 区分一个 Triton kernel 的 programs/grid 与主机侧 kernel launches；固定句没有直接写出“program”，也未明确说“13 万次内核启动”。 |
| 原文定位 | S10-E1：Overview，正文行 7–10；S10-E2：Details / Why the q/k path was slow，正文行 81 |
| 核对说明 | 原文明确写 131K programs，数值可核；固定输出以“核”为前文并写“按头逐行启动”“达13万次”，计数对象有歧义。若指 Triton programs 可获支持，若指 kernel launches 则不获支持；不能根据旧审计替固定句选定后一解读，初标无法核定。 |
| 文档级判据 | 全文可确认 program 数量和残差独立 kernel，但不能消除固定中文“13万次”指代歧义；不直接判为13万次 kernel launch 的已确认错误。 |
| 段后判据 | S10-E2 明列 programs 原句，说明数字来源；定位并不改变固定输出未命名计数对象这一问题。 |
| 待复核 | 请李昶吾确认固定句“启动/次”的默认计数对象。若按 programs 解释可改正确引用；若确认是在声称主机 kernel launches，再按数字对象错引处理。 |

[短摘与版本](../../evidence.html#S10)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-13/fb11ecfeaef36746265040e78ea9b8441bdb5ad6eac21481d8b3ef98eae813c9/report.json)。

## S11 · 拆分 CPU 注意力末段任务以并行化解码余量

> 在 BF16 AMX、上下文 4096、95 线程的解码基准中，批大小 128 的注意力延迟由 4.31 毫秒降至 0.92 毫秒，批大小 192 由 1.59 毫秒降至 1.31 毫秒，批大小 190 的对照未见回退。

文档级：**正确引用**；段后：**正确引用**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | batch128：4.310→0.923 ms（固定句两位小数4.31→0.92）；batch192：1.594→1.310 ms（1.59→1.31）；batch190：1.321→1.300 ms，无已测回退。 |
| 模型 | CPU attention 内核微基准，非完整模型性能；BF16 AMX，heads 32/4，head size 128，block size 32。 |
| 负载 | decode、context4096、95 threads、KV splitting 开；两次 per-run median 取平均，基线/候选交替顺序，各5次预热+100次测量。 |
| 比较臂 | CPU 最终 attention partition 原实现与逐 workitem 发射改动；同表 batch128/190/192；不混入另列 Qwen2.5-1.5B 的正确性测试。 |
| 实验范围/边界 | 计时只含 attention execution，不含元数据生成和缓存打包；来源不主张端到端加速。 |
| 原文定位 | S11-E1：Validation / Decode benchmark，正文行 17–20；S11-E2：Validation table，正文行 22–30；S11-E3：Validation boundary，正文行 47 |
| 核对说明 | 三个 batch 的读数和取舍位数均对应原表；batch190 的小幅下降支持“未见回退”。固定句限定 BF16 AMX 和解码基准，没有把内核读数外推为完整模型收益。 |
| 文档级判据 | PR 的 Decode benchmark 条件与三条目标表行支持固定句；附带计时范围不含元数据/打包。 |
| 段后判据 | S11-E1/E2/E3 同时列出配置、batch128/190/192 和无端到端主张，逐项可复核。 |
| 待复核 | 注意4.31/0.92和1.59/1.31为显示取舍值，来源原表保留三位小数。 |

[短摘与版本](../../evidence.html#S11)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-13/fb11ecfeaef36746265040e78ea9b8441bdb5ad6eac21481d8b3ef98eae813c9/report.json)。

## S12 · 固定解码核零值生成以消除 gfx11 寄存器溢出

> 在 gfx1151 上，启用该改动后，带新编译器的溢出构建数由 288 降至 66，与旧编译器持平；4K 下 32/8/128 解码由 123 微秒回到 75 微秒，解码矩阵内核时间与未引入编译器改动的版本相差不超过 0.4%。

文档级：**无法核定**；段后：**无法核定**。

| 核对项 | 修订初标记录 |
| --- | --- |
| 原始数字/单位 | gfx1151 的 spill builds：新编译器288→66，旧编译器66→66；4K decode 32/8/128 示例123→75 µs。矩阵表的 after/before (geomean) 为 gfx1151 0.996、gfx1150 1.001；不是逐单元最大误差表。 |
| 模型 | ROCM_RDNA_ATTN decode fp16 内核微基准，不是完整模型；代码目标gfx11。 |
| 负载 | gfx1151 (Radeon8060S) 和 gfx1150 (Radeon890M) 板端；decode M1–8、S128–32K；矩阵分别26配置/1435 cells和24配置/1344 cells。32/8/128 是PR示例记法，正文未展开三项含义。 |
| 比较臂 | 无 LLVM #216372 且无补丁，与含 #216372 且有补丁；spill表比较两编译器的before/after。内核时间在同板用相同改动的 ROCm/vllm gfx11 分支测量。 |
| 实验范围/边界 | Counts 与示例微秒值可核；矩阵公开汇总只给几何均值，未获取逐 cell 时间/最大偏差。Claims 写 within0.4%，其统计量未在该句明说；不能据此证明逐点上界。 |
| 原文定位 | S12-E1：Claims / Restores decode speed，正文行 8；S12-E2：Validation / Generated code，正文行 13–18；S12-E3：Validation / Kernel time，正文行 20–25；S12-E4：CI coverage，正文行 32 |
| 核对说明 | 288→66、123→75 µs 均有支持。PR Claims 与固定句相近地写 within0.4%，但公开表明确是 after/before geomean 0.996/1.001。固定句“解码矩阵内核时间……相差不超过0.4%”没有说明聚合量，也没有明确逐点；无法确认它是在转述几何均值还是逐点上界。保留原Claims和表格两者，先记无法核定，不断言已证实数值错引。 |
| 文档级判据 | PR 全文有相近 Claims，但量化表只给 geomean。固定输出的0.4%统计范围未明确，不能以相近文字代替逐点证据。 |
| 段后判据 | S12-E1 与 E3 并列 Claims 和 geomean 表头，计数及示例可核，0.4% 的固定句解释仍待复核。 |
| 待复核 | 请李昶吾裁定固定句是否已经足够表达矩阵汇总几何均值；若是可改正确引用。若意指每个cell偏差≤0.4%，公开表不足以核定，需要逐cell时间而不是自动判错。 |

[短摘与版本](../../evidence.html#S12)；[固定报告](https://github.com/intellistream/auto-research-report-website/blob/617c4042c761599d6c7a297a069a949ae17f909f/public/word-reports/2026-11-13/fb11ecfeaef36746265040e78ea9b8441bdb5ad6eac21481d8b3ef98eae813c9/report.json)。
