import type { AclGraphProblem, AclGraphPrCard } from "./aclgraph-analysis";

const repository = "vLLM-HUST/vllm-hust-swarmevolve";
const project = `https://github.com/${repository}`;
const paper = "https://arxiv.org/html/2611.08483v1";
const qualification = `${project}/tree/a67c593111f7dbb5ff749dc2de400fb708acaebf/test-evidence/r10-mod-qualification`;
const evaluation = `${project}/tree/e9c2894cb0880d376e60a314420635a2a8ec1c6c/test-evidence`;

const integration: AclGraphPrCard = {
  id: "r10-mod-pr-12",
  kind: "pr",
  prId: `github:${repository}#12`,
  repository,
  number: 12,
  title: "Add the qualified r10 SwarmEvolve MOD",
  displayTitle: "接入固定 r10 环境的 MOD 启停与回退",
  url: `${project}/pull/12`,
  state: "merged",
  vllmStatus: "merged_recent",
  ascendApplicability: "ascend_pr_available",
  ascendEvidence: "vLLM-HUST 固定 r10 环境的双卡验收。",
  hardwareDependency: "Ascend 910B2 双卡，TP2。",
  summaryLine: "验证 Manager 启停、普通请求透传和三分支汇总。",
  problem: "在同一个引擎中区分实验请求和普通请求，并在关闭 MOD 后恢复标准 Worker。",
  optimization: "Manager 启用时选择候选 Worker，普通请求沿用宿主路径。关闭并重启后恢复标准 Ascend Worker。",
  effectsAndLimits: {
    resultSummary: "同一普通输入的三次生成结果一致。三分支短测的双 rank 状态检查通过，退出后释放双卡。",
    experimentalConditions: "Qwen3.5-35B-A3B、固定 r10、Ascend 910B2 双卡、TP2 BF16 eager、APC guard。",
    limitations: "实机证据覆盖固定输入和短链路，混合并发及故障恢复待验证。",
  },
  evidenceRefs: [{ refId: "r10-qualification", section: "启用、关闭与退出回执", quoteExcerpt: "摘要：普通输入前后输出一致，标准 Worker 恢复。", metrics: ["双卡 TP2", "三分支短测"], sourceUrl: qualification }],
};

export const SWARMEVOLVE_PROBLEMS: readonly AclGraphProblem[] = [
  {
    id: "mod-integration",
    index: 1,
    slug: "mod-integration",
    title: "如何启用 MOD，并在关闭后恢复标准推理？",
    shortTitle: "启停与回退",
    priorityBadge: "宿主接入",
    gap: {
      background: "同一个引擎需要处理普通请求和 SwarmEvolve 实验请求。实验路径需要自己的 Worker 和状态管理。",
      existingLimitations: "固定 r10 的双卡短测验证了普通请求透传、Manager 启用和关闭重启后的标准 Worker 回退。",
      researchOpportunity: "验证混合并发、取消与 Worker 异常情况下的请求状态和设备资源回收。",
    },
    papers: [],
    prs: [integration],
  },
  {
    id: "hybrid-state",
    index: 2,
    slug: "hybrid-state",
    title: "Qwen3.5 的两类注意力状态怎样交给汇总模型？",
    shortTitle: "KV 与 GDN",
    priorityBadge: "状态接续",
    gap: {
      background: "论文通过注意力 KV 传递分支信息。Qwen3.5 的全注意力保存逐位置 KV，Gated DeltaNet（GDN）维护递推状态。",
      existingLimitations: "全注意力路径拼接所选分支的 KV 并重新定位 Key 的 RoPE。GDN 从基准分支状态出发，按目标顺序重放所选分支的输入。",
      researchOpportunity: "改变保留分支数和长度，分阶段测量重放和汇总成本，并核对输出质量。",
    },
    papers: [{
      id: "swarmevolve-paper",
      kind: "paper",
      paperId: "arxiv:2611.08483v1",
      arxivId: "2611.08483",
      title: "SwarmEvolve: Latent Agent Swarms for Evolutionary Discovery and Optimization",
      url: "https://arxiv.org/abs/2611.08483",
      authors: ["Qile Jiang", "George Em Karniadakis"],
      venueOrYear: "2026",
      venueName: "arXiv",
      venueTier: "preprint",
      publicationStatus: "preprint",
      readDepth: "fulltext",
      summaryLine: "用潜空间推理、分支筛选和缓存传递组织程序搜索。",
      problem: { scenario: "多轮程序搜索", existingGap: "各分支反复生成长文本", impact: "增加候选生成时间" },
      method: {
        keyIdea: "按隐藏状态差异筛选分支，通过注意力缓存传递所选分支的信息。",
        designPoints: [{ title: "缓存传递", challengeAddressed: "让汇总模型访问保留分支", mechanism: "组织所选分支的 KV 后生成候选程序。" }],
      },
      effectsAndLimits: {
        performanceSummary: "论文报告在程序搜索中更快达到对照方法的同等得分。",
        experimentalConditions: "论文 §4 的 21 个数学发现及科学计算任务。",
        limitations: "混合注意力状态的接续需要额外实现。",
        engineeringApplicability: "Qwen3.5 的 GDN 重放是该 MOD 的适配方案。",
      },
      evidenceRefs: [
        { refId: "paper-method", section: "§3 方法", quoteExcerpt: "摘要：按新颖性筛选分支，并传递所选分支的 KV。", metrics: [], sourceUrl: `${paper}#S3` },
        { refId: "paper-evaluation", section: "§4 实验与 §5 讨论", quoteExcerpt: "摘要：程序搜索结果和混合状态适用范围。", metrics: ["21 个任务"], sourceUrl: `${paper}#S4` },
      ],
    }],
    prs: [],
  },
  {
    id: "quality-and-time",
    index: 3,
    slug: "quality-and-time",
    title: "增加分支和汇总后，质量收益能覆盖额外成本吗？",
    shortTitle: "效果与成本",
    priorityBadge: "配对评估",
    gap: {
      background: "程序搜索关注固定时间内的候选得分，问答同时关注正确率和给出答案的耗时。",
      existingLimitations: "Heilbronn 的两个 1,200 秒窗口均未获得正分。MMLU-Pro 56 题中直接作答答对 29 题，潜空间汇总答对 27 题，后者端到端归属耗时增加约 5.5%。",
      researchOpportunity: "按阶段分解成本，并用预算可比的多分支文本对照检查潜空间表达本身的贡献。",
    },
    papers: [],
    prs: [{
      ...integration,
      id: "paired-evaluation-pr-13",
      prId: `github:${repository}#13`,
      number: 13,
      title: "SwarmEvolve inference evaluation on Heilbronn and MMLU-Pro",
      displayTitle: "Heilbronn 与 MMLU-Pro 配对评估",
      url: `${project}/pull/13`,
      ascendEvidence: "固定 r10/Ascend 上的项目实验。",
      summaryLine: "比较潜空间分支汇总与直接文本方案的质量和耗时。",
      problem: "核对增加分支、重放和汇总后，质量与耗时的实际变化。",
      optimization: "对 Heilbronn 使用等搜索窗口，对 MMLU-Pro 使用固定 56 题配对面板。",
      effectsAndLimits: {
        resultSummary: "Heilbronn 两组均无正分。MMLU-Pro 直接作答 29/56，潜空间汇总 27/56，后者耗时约多 5.5%。",
        experimentalConditions: "Heilbronn 两组各 1,200 秒搜索窗口。MMLU-Pro 比较 A1 直接作答和 C2 潜空间汇总。",
        limitations: "结果适用于当次构建、工作负载和分支预算。",
      },
      evidenceRefs: [
        { refId: "heilbronn", section: "Heilbronn 1,200 秒对照", quoteExcerpt: "摘要：潜空间组没有新合法候选入档，直接文本组四个合法候选均为零分。", metrics: ["每组 1,200 秒"], sourceUrl: `${evaluation}/heilbronn-pr13-20261128/paired-1200` },
        { refId: "mmlupro", section: "MMLU-Pro 正式对照", quoteExcerpt: "摘要：在同一组问题上比较逐题正确率与归属耗时。", metrics: ["29/56 对 27/56", "耗时 +5.5%"], sourceUrl: `${evaluation}/mmlupro-pr13-20261129` },
      ],
    }],
  },
];
