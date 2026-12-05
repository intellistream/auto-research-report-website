// Coordinates describe the system. Evidence references relation IDs and never supplies layout.
export const systemObjects = {
  archive: { title: "持久化产物", detail: "权重、图模板、内核包", x: 1, y: 1 },
  build: { title: "图构建器", detail: "编译、捕获或重建", x: 3, y: 1 },
  graph: { title: "可执行图", detail: "拓扑与已绑定的节点", x: 5, y: 1 },
  checkpoint: { title: "检查点", detail: "控制状态与缓冲数据", x: 1, y: 3 },
  context: { title: "进程运行状态", detail: "内核、地址和设备数据", x: 3, y: 3 },
  service: { title: "服务实例", detail: "接单、执行、交付首词", x: 5, y: 3 },
  pool: { title: "设备内存池", detail: "分配块与可回收容量", x: 1, y: 5 },
  owners: { title: "资源持有者", detail: "图、库缓存、模型状态", x: 3, y: 5 },
  close: { title: "引擎关闭入口", detail: "等待完成、触发清理", x: 5, y: 5 },
} as const;

export type SystemObject = keyof typeof systemObjects;
type Relation = {
  from: SystemObject; to: SystemObject; verb: string; background: { lead: string; detail: string }; future: string; experiment: string;
};
export const systemRelations = {
  reuse: {
    from: "archive", to: "build", verb: "读取",
    background: {
      lead: "磁盘上的产物可能已失配。",
      detail: "构建器须核对模型、形状和运行环境，再决定复用哪些缓存或模板。",
    },
    future: "能否只重建失配的部分，同时保证恢复出的图可用？",
    experiment: "只改变形状、设备或版本，对比缓存命中、局部重建和完整重建的就绪时间与输出。",
  },
  capture: {
    from: "build", to: "graph", verb: "构造",
    background: {
      lead: "每多捕获一种形状，启动就多一笔开销。",
      detail: "请求命中时可直接用图。即使从未命中，准备时间也已付出。",
    },
    future: "哪些形状值得在启动时准备，哪些应等请求到达再做？",
    experiment: "固定请求序列，逐步增加预捕获形状。分别计时编译、捕获、首次未命中和随后命中。",
  },
  bind: {
    from: "context", to: "build", verb: "绑定",
    background: {
      lead: "模板保存拓扑，资源绑定属于当前进程。",
      detail: "构图时须逐项核对节点调用的内核和读写地址。",
    },
    future: "恢复中途只有部分地址或内核可用时，怎样识别并撤销半成品？",
    experiment: "在最后一次绑定前注入故障，检查是否拒绝接单并归还分配。重试后与从头构图的输出对照。",
  },
  restore: {
    from: "checkpoint", to: "context", verb: "恢复",
    background: {
      lead: "驱动状态和数据须回到同一个恢复点。",
      detail: "显存保存计算数据，CUDA 上下文和流决定如何继续执行。",
    },
    future: "能否在多个 rank 恢复到同一轮请求后才放行，避免混用不同轮次的状态？",
    experiment: "错开各 rank 的故障时刻，核对请求轮次、通信进度和无故障对照的输出，记录首个正确响应时间。",
  },
  dispatch: {
    from: "graph", to: "service", verb: "重放",
    background: {
      lead: "图就绪后，请求还要选图、执行。",
      detail: "实例寿命越短，能用后续请求摊回启动开销的机会越少。",
    },
    future: "首词变快能否抵消预编译开销，短命实例是否也能受益？",
    experiment: "固定负载和设备预算，改变实例寿命，比较通用图与特化图的含启动总耗时及首词尾延迟。",
  },
  serve: {
    from: "context", to: "service", verb: "供给",
    background: {
      lead: "首请求依赖的状态必须到齐。",
      detail: "除可执行图外，实例还需权重、KV 缓冲和模型私有状态。",
    },
    future: "哪些就绪条件要一起核验，才能放行恢复后的第一条请求？",
    experiment: "逐项延迟依赖就绪，核对放行时刻与首请求输出，并检查失败后的资源回收。",
  },
  drain: {
    from: "service", to: "close", verb: "排空",
    background: {
      lead: "停止接单时，设备上可能仍有操作在执行。",
      detail: "请求返回与设备完成可能不同步。过早清理会释放仍在使用的资源。",
    },
    future: "如何判断最后一个使用者已经退出，可以开始释放？",
    experiment: "分别在空闲、请求执行中和刚返回时关闭，核对末次输出、设备同步时刻与关闭延迟。",
  },
  cleanup: {
    from: "close", to: "owners", verb: "清理",
    background: {
      lead: "引擎退出后，库缓存仍可能持有工作区。",
      detail: "旧图已销毁，工作区却可能继续占用图池，阻碍下一次捕获。",
    },
    future: "多个引擎共享设备时，关闭其中一个该清理哪些对象？",
    experiment: "同设备双引擎只关一个，用分配器快照核对独占块是否归还，再对照存活方关闭前后的请求输出。",
  },
  release: {
    from: "owners", to: "pool", verb: "归还",
    background: {
      lead: "图销毁后，图池仍可能有活跃块。",
      detail: "库缓存可通过辅助流的工作区持有分配。快照能将残留块追到持有者。",
    },
    future: "反复启停时，怎样区分可复用缓存和每轮累积的残留？",
    experiment: "在同一进程反复创建、关闭和再捕获，逐轮对照活跃块、持有者和捕获结果。",
  },
} as const satisfies Record<string, Relation>;
export type RelationId = keyof typeof systemRelations;

export type ResearchPath = {
  label: string;
  question: string;
  evidence: string | readonly string[];
  inference: string;
  entry: RelationId;
  source: string;
  annotations: Partial<Record<RelationId, string>>;
};

export const researchPaths: ResearchPath[] = [
  { label: "要服务多少次请求才能收回准备成本？", entry: "capture", source: "paper-kabakibo2026breakingice",
    question: "短命实例该提前准备哪些图？",
    evidence: ["Breaking the Ice 测到预捕获更多形状会拉长启动。", "Ascend #21921 测到命中预编译分段可降低首词延迟。"],
    inference: "两项测量条件不同。在同一负载下，一种形状历次命中省下的时间，能否在实例退出前抵偿准备开销？",
    annotations: { capture: "提前准备的成本", dispatch: "请求命中后的节省" } },
  { label: "故障恢复后何时可以接单？", entry: "restore", source: "paper-zeng2026gcr",
    question: "恢复后的实例何时能接第一条请求？",
    evidence: ["GCR 恢复驱动状态与设备数据。", "Foundry 重建图的内核和地址绑定。"],
    inference: "即使各部分均可重建，仍需核对执行轮次和绑定状态。多卡进度不齐时，何时才能放行首请求？",
    annotations: { restore: "恢复同一轮状态", bind: "重建内核与地址绑定", serve: "核对首请求依赖" } },
  { label: "共享设备时能回收哪些资源？", entry: "cleanup", source: "pr-vllm-67279",
    question: "共享设备上，哪些资源可以安全释放？",
    evidence: "vLLM #67279 的 GB200 复测先关旧引擎再启新引擎，清理 cuBLAS 工作区后，32 MiB 残留归零。",
    inference: "双引擎共存时，还需区分退出方的独占分配与存活方仍在访问的资源。",
    annotations: { cleanup: "识别资源持有者", release: "核对归还的分配" } },
];
