import type { AclGraphPaperCard, AclGraphProblem } from "./aclgraph-analysis";
import { evidence } from "./kv-evidence";

const pruning = "https://aclanthology.org/2025.findings-emnlp.429";
const hybrid = "https://aclanthology.org/2026.findings-acl.201";
const pareto = "https://aclanthology.org/2026.eacl-industry.9";
export const pruningTable = pruning + ".pdf#page=7";
export const hybridTable = hybrid + ".pdf#page=7";

// Table 2, Llama-3-8B-Instruct. Token count × bit width is the paper's
// nominal budget per feature, not the allocator's byte count.
export const budgetResults = [
  { tokens: 512, bits: 16, ruler: 67.5, code: 57.6 },
  { tokens: 1024, bits: 8, ruler: 74.9, code: 58.0 },
  { tokens: 2048, bits: 4, ruler: 82.2, code: 57.6 },
] as const;

const moreTokens: AclGraphPaperCard = {
  id: "paper-more-tokens", kind: "paper", paperId: "more-tokens",
  title: "More Tokens, Lower Precision: Towards the Optimal Token-Precision Trade-off in KV Cache Compression",
  authors: ["Jiebin Zhang", "Dawei Zhu", "Yifan Song", "Wenhao Wu", "Chuqiao Kuang", "Xiaoguang Li", "Lifeng Shang", "Qun Liu", "Sujian Li"],
  url: pruning + "/", venueOrYear: "Findings of EMNLP 2025", venueName: "Findings of EMNLP",
  venueTier: "peer_reviewed", publicationStatus: "accepted", readDepth: "sections",
  summaryLine: "把省下来的位数用来多保留几倍的历史。同一预算下，检索和代码补全得分最高的组合不同。",
  problem: {
    question: "一段长文超过缓存预算时，删掉位置会漏掉证据，保留更多位置又会降低每个数的精度。应当留下多少位置、每个数用几位，才能让指定任务得分尽量高？",
    inputs: "固定的模型、文档和查询，保留位置的策略，可选位宽，以及相对完整浮点缓存的预算。",
    output: "给定任务与预算下，保留位置数和位宽的组合及其任务得分。",
    constraints: "固定模型的层数、头数和维度，按位置数乘位宽比较名义预算。相同的乘积未必对应相同的实际分配字节。",
  },
  method: {
    keyIdea: "先选位置，再量化保留下来的 K/V。把位宽减半时，尝试把保留数量翻倍，并在相同任务上重新评分。",
    designPoints: [
      { title: "拆开两种损失", challengeAddressed: "位置减少和数值失真都可能让分数下降", mechanism: "先固定保留数量比较不同位宽，再在相同预算下联动调整数量和位宽。主实验比较不同筛选策略，表 2 固定用 PyramidKV。" },
      { title: "按任务读结果", challengeAddressed: "找出远处的一句话和补全代码需要的上下文不同", mechanism: "把 LongBench 各类任务和 RULER 检索分开比较，观察同一组合的优势能否跨任务维持。" },
    ],
  },
  effectsAndLimits: {
    performanceSummary: "Llama-3-8B-Instruct 按 512 × 16 位、1,024 × 8 位、2,048 × 4 位依次比较。RULER-8K 为 67.5、74.9、82.2，LongBench 代码补全为 57.6、58.0、57.6。",
    experimentalConditions: "表 2 的 Llama 行，PyramidKV 筛选，名义预算为 8K 个 16 位位置的 1/16。主量化方案沿用 KIVI 的分组方向，附录 B 的默认组大小为 64。",
    limitations: "两列评分任务不同，只能在各列内部比较。代码补全相差 0.4 分，表中没有给出显著性检验。这里也未核实三种方案实际分配的显存相等。",
    engineeringApplicability: "先用目标任务缩小候选，再把系数、保留索引、未量化尾部和页内空槽算回预算。若超出限制，应调整可保留的数量并重新评分。",
  },
  evidenceRefs: [
    evidence("MoreTokens-table", "§7.1 · 表 2 · Llama-3-8B-Instruct", pruningTable, "同一筛选策略下对照三组保留数量与位宽，取 RULER-8K 和 Code 两列。", "RULER 67.5 / 74.9 / 82.2", "Code 57.6 / 58.0 / 57.6"),
    evidence("MoreTokens-setup", "附录 B · Memory Budgets 和 KV quantization", pruning + ".pdf#page=13", "Llama 的完整预算参考 8K × 16 位。分组与保留窗口需要另行核对。"),
    evidence("MoreTokens-code", "作者代码 · README 第 44–105 行 · LongBench 和 RULER", "https://github.com/zhzihao/QPruningKV/blob/43687a27ebc327b58baacdb310d08cd848d0478b/README.md", "两个基准分别有评测入口。运行前要同时指定保留数量、筛选策略、量化方法和位宽。"),
  ],
};

const hqeKv: AclGraphPaperCard = {
  id: "paper-hqekv", kind: "paper", paperId: "hqekv",
  title: "HqeKV: Towards Hybrid Quantization and Eviction for KV Cache in Long-Context LLM Inference",
  authors: ["He Wang", "Yu Gu", "Fangfang Li", "Zhigang Wang", "Zhenghao Liu", "Ning Wang", "Xiaohua Li", "Ge Yu"],
  url: hybrid + "/", venueOrYear: "Findings of ACL 2026", venueName: "Findings of ACL",
  venueTier: "peer_reviewed", publicationStatus: "accepted", readDepth: "sections",
  summaryLine: "给不同历史块分配不同位宽，也允许丢弃。除长文平均分外，还要单看分配与重算带来的延迟。",
  problem: {
    question: "历史块对后续回答的影响不同。给定平均位宽，哪些块值得多用几位，哪些块可以丢弃，才能尽量保留原模型的输出？",
    inputs: "模型、校准文本、目标平均位宽、历史注意力权重，以及各位置 V 的数值范围。",
    output: "各精度及丢弃所占比例，推理时按重要性分配给具体历史块，并按生成进度更新。",
    constraints: "比例搜索把丢弃记为零位，另保留高重要性块和近期数据。平均位宽不能直接当作整段缓存的实测开销。",
  },
  method: {
    keyIdea: "离线决定各档占多少，在线决定每一块归哪一档。丢弃与降精度共用同一个预算。",
    designPoints: [
      { title: "决定哪些块值得保留", challengeAddressed: "只看注意力权重容易漏掉 V 的数值差异", mechanism: "用累计注意力衡量 K 的重要性，在 V 侧再考虑数值范围。将同一块内各位置的重要性取平均，再为不同块分配精度。" },
      { title: "决定每一档有多大", challengeAddressed: "相同平均位宽可由许多比例组成", mechanism: "用 WikiText-2 的 16K 校准序列搜索 4、2、1 位及丢弃的比例，考察相对浮点输出的交叉熵并约束过低精度。保留最重要的两块为全精度。" },
      { title: "跟随新问题更新", challengeAddressed: "生成时重要性会改变，丢失的细节无法直接恢复", mechanism: "按固定间隔重新评估。对需要降位的旧数据继续压缩，需要升位的旧数据维持原样。" },
    ],
  },
  effectsAndLimits: {
    performanceSummary: "Qwen3-8B 在 LongBench 的平均分为 FP16 51.24、KIVI-2 50.36、HqeKV-2 51.37。另一个 Llama 实验中，KIVI-2 和 HqeKV-2 的首 token 延迟分别为 9.35 秒和 10.64 秒。",
    experimentalConditions: "RTX A6000 48GB。表 4 取 Qwen3-8B 未带星号的完整行。表 5 换成 Llama-3.1-8B 和 WikiText-2，输入 161、生成 338 个 token。附录 A.6 设组大小和更新间隔均为 32。",
    limitations: "首 token 延迟与上面的质量数字来自不同模型和任务。表 4 中另有带星号的均值排除了显存不足或执行报错的项目，不能与完整均值直接排名。",
    engineeringApplicability: "逐块决策需要维护重要性、残留数据和重算状态。迁移到分页引擎时先查看释放的块是否真的可复用，再测首字和持续生成的延迟。",
  },
  evidenceRefs: [
    evidence("HqeKV-method", "§3.2–3.5 · 式 3 和解码更新", hybrid + ".pdf#page=4", "先搜索不同位宽和丢弃的比例，再根据块的重要性分配。"),
    evidence("HqeKV-tables", "§4.2–4.3 · 表 4 和表 5", hybridTable, "分别读取 Qwen3-8B 的 LongBench 平均分和 Llama 的首 token 延迟。", "KIVI-2 与 HqeKV-2 均分 50.36 / 51.37", "首 token 延迟 9.35 / 10.64 秒"),
    evidence("HqeKV-setup", "附录 A.2 与 A.6 · 校准集和超参数", hybrid + ".pdf#page=12", "WikiText-2 用于校准，长文质量用 LongBench。下一页给出各方法参数。", "组大小 32，间隔 32 个 token"),
    evidence("HqeKV-code", "作者代码 · README 第 23–44 行 · 评测入口", "https://github.com/skywclouds/HqeKV/blob/90bd47cd97222df0129adb9b063dc73e3622065b/README.md", "推理、离线比例搜索和批量测试分别提供入口。"),
  ],
};

const kvPareto: AclGraphPaperCard = {
  id: "paper-kv-pareto", kind: "paper", paperId: "kv-pareto",
  title: "KV Pareto: Systems-Level Optimization of KV Cache and Model Compression for Long Context Inference",
  authors: ["Sai Gokhale", "Devleena Das", "Rajeev Patwari", "Ashish Sirasao", "Elliott Delaye"],
  url: pareto + "/", venueOrYear: "EACL 2026 Industry Track", venueName: "EACL Industry Track",
  venueTier: "peer_reviewed", publicationStatus: "accepted", readDepth: "sections",
  summaryLine: "把权重、KV 缓存和峰值激活加起来，估算一次长文推理需要多少显存。预填充分块大小也会改变结果。",
  problem: {
    question: "当显存还要装下模型和计算中的临时数据时，能否在指定任务质量下选出总内存更小的配置？",
    inputs: "模型、任务、上下文长度、预填充分块、权重量化选项以及 K 和 V 各自的位宽。",
    output: "保留一组在质量和估算总内存之间各有优势的候选配置，供不同预算选择。",
    constraints: "同一模型和任务下比较质量与内存。分析框架用量化再还原来模拟 K/V 误差，用公式估算内存。",
  },
  method: {
    keyIdea: "把权重、缓存和峰值激活分开计量，再比较不同组合。若另一个配置质量至少相同且更省空间，就可以排除当前配置。",
    designPoints: [
      { title: "分项估算", challengeAddressed: "KV 元素少占一半空间时，其他内存可能不变", mechanism: "依据参数与数据类型估算权重，按序列和位宽计算缓存，取注意力与输出层激活峰值的较大者。分块大小会改变注意力临时空间。" },
      { title: "分开核对质量和容量", challengeAddressed: "一个预算下可放入的最长输入未必能准确作答", mechanism: "在长文任务上选择候选，另用检索和短任务检验质量。读更长输入的内存图时，保留该长度的质量证据边界。" },
    ],
  },
  effectsAndLimits: {
    performanceSummary: "图 4 的 128K、W4A16、普通 MHA、1K 分块条件下，K8V8 与 K4V4 的显存估算为 46.76 GB 与 34.72 GB，均计入权重、KV 缓存和峰值激活。固定 K8V8，把分块从 4K 改为 1K，估算由 69.64 GB 降至 46.76 GB。",
    experimentalConditions: "论文报告 AMD MI-210 与 MI-325 平台。图 4 取普通注意力一组柱，不与 Flash MHA 混算。W4A16 指 4 位权重和 16 位激活。",
    limitations: "图中单位按原文为 GB。128K 结果是容量分析，论文将该长度的质量验证留待后续。内存估算不等于运行时的实际峰值或吞吐量。",
    engineeringApplicability: "在实际引擎上另记已分配页、预留池、临时区与峰值时刻。固定模型权重和分块，只改变 KV 位宽，才能比较 KV 本身的影响。",
  },
  evidenceRefs: [
    evidence("KVPareto-chart", "§6.3 · 图 4 下半图", pareto + ".pdf#page=6", "固定普通 MHA 和 W4A16 后，分别比较分块大小和 KV 位宽。", "128K · 1K 分块 · K8V8 46.76 GB / K4V4 34.72 GB"),
    evidence("KVPareto-model", "§4–5 · 量化模拟（第 3 页）与硬件（第 4 页）", pareto + ".pdf#page=3", "用量化再反量化模拟 KV 效果，权重可独立使用 AWQ。"),
    evidence("KVPareto-memory", "附录 I · 式 6–8", pareto + ".pdf#page=12", "按模型参数、KV 缓存和峰值激活合计估算内存。"),
  ],
};

export const budgetProblem: AclGraphProblem = {
  id: "budget-tradeoff", index: 6, slug: "budget-tradeoff",
  title: "显存固定时，该多留一些低精度历史，还是少留一些高精度历史？",
  shortTitle: "历史覆盖与精度", priorityBadge: "预算分配",
  gap: {
    keyTakeaway: "先问答案所在的位置还在不在，再看余下的数值能否分清新旧信息。任务不同，两种错误造成的影响也不同。",
    background: "一份合同在两处写过交付日期。摘要要引用修订后的版本，但显存装不下完整的浮点缓存。给定模型、文档和查询、可用字节数及答题质量门槛，需要决定各层保留哪些位置、每段历史各用几位。删错位置会丢掉修订记录，表示太粗又可能让模型把两次日期混在一起。",
    existingLimitations: "在相同的名义预算下，多保留一些低精度位置提高了论文中一组检索分数，代码补全的最高分却出现在中间档。HqeKV 将丢弃和分配位宽一起考虑。KV Pareto 进一步把权重与临时空间算入总预算。各自采用的预算口径不同，不能据此推断同一引擎的实际显存和速度。",
    researchOpportunity: "用同一批长文固定模型、问题、上下文长度和解码规则。先将索引、系数、空槽等费用计入，把候选压到相同的可用字节上限。再按长度和答案位置分别记录证据是否保留、原本答对的题是否答错、峰值显存和请求时延，检查检索与摘要是否偏好同一配置。",
  },
  papers: [moreTokens, hqeKv, kvPareto],
  prs: [],
};
