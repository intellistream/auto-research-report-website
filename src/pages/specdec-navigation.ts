// The guide and research map use one navigation taxonomy. The nine problem
// identities, their order in the analysis archive and the URL contract live in
// specdec-analysis.ts; these groups only organize the reader's entry points.
export const specDecProblemLanes = [
  {
    id: "serving", name: "Serving · 服务调度", detail: "决定是否投机、分配多少物理预算",
    question: "哪些候选值得验证，何时应该关闭投机？",
    guide: "根据负载、有效进度和真实执行形状分配草稿与验证预算，避免额外计算挤占正常请求。",
    methods: "LightSpec · BudgetSpec · ForeSpark",
    items: [["physical-budget", "草稿与验证联合预算"], ["profitability", "启停、容量与收益"]],
  },
  {
    id: "draft", name: "Draft · 草稿生成", detail: "候选从哪里来、如何提高有效进度",
    question: "如何更快地生成更可靠的候选？",
    guide: "对齐训练、并行草稿、自推测和历史信息共享改变候选质量、计算依赖或信息来源。",
    methods: "EAGLE-3 · DFlash · DSpark · DFly2",
    items: [["history", "历史信息与缓存共享"], ["draft-alignment", "草稿训练与表示"]],
  },
  {
    id: "verify", name: "Verify · 目标验证", detail: "组织候选路径、保证输出正确性",
    question: "如何提高候选覆盖，同时保持正确的输出？",
    guide: "树形候选共享前缀，验证规则决定接受与修正；随机验证还须遵守实际提议分布。",
    methods: "SpecInfer · PivotDraft · Block Verification",
    items: [["tree-verification", "候选树与分支条件"], ["sampling-correctness", "采样正确性与约束"]],
  },
  {
    id: "commit", name: "Commit · 状态提交", detail: "保留有效前缀，恢复模型状态",
    question: "拒绝候选后，怎样正确而高效地继续？",
    guide: "维护有效 KV 与递推状态，减少完整中间状态的物化及读写。",
    methods: "ReplaySSM · RecoverSSM",
    items: [["state-commit", "KV 与递推状态"]],
  },
  {
    id: "execution", name: "执行基础设施", detail: "端到端关键路径和多卡执行约束",
    question: "怎样将算法收益转化为真实 Serving 收益？",
    guide: "压缩草稿、验证与采样的串行关键路径，并保证多卡通信、执行图与状态的一致性。",
    methods: "DFlash2 · HybridSpec · 设备侧变长验证",
    items: [["critical-path", "关键路径与算子协同"], ["distributed", "通信契约与负载协调"]],
  },
] as const;
