export type LifecycleStage = "load" | "graph" | "ready" | "request" | "release";
export type MapTone = "neutral" | "active" | "warning" | "inactive";
type Pair<T> = readonly [T, T];

export type RuntimeObject = {
  id: string;
  column: 1 | 2 | 3;
  row: 1 | 2;
  span?: 2;
  kind: string;
  title: string;
  detail: string | Pair<string>;
  tone?: Pair<MapTone>;
};

export type ObjectRelation = {
  from: string;
  to: string;
  label: string | Pair<string>;
  tone?: Pair<MapTone>;
};

export type LifecycleMap = {
  cardId: string;
  name: string;
  stages?: readonly LifecycleStage[];
  question: string;
  intervention: { object: string; action: string };
  outcomeObject: string;
  states: Pair<string>;
  objects: readonly RuntimeObject[];
  relations: readonly ObjectRelation[];
  effect: Pair<string>;
  measurement?: { paired?: true; label: string; value: Pair<string>; condition: string };
  boundary: string;
};

export const lifecycleMaps: readonly LifecycleMap[] = [
  {
    cardId: "pr-vllm-67279",
    name: "vLLM #67279",
    stages: ["release"],
    question: "图实例已销毁，谁还占着图池？",
    intervention: { object: "engine", action: "引擎关闭时主动清理库缓存，让辅助流归还捕获时借用的显存。" },
    outcomeObject: "pool",
    states: ["旧关闭流程", "修复后关闭"],
    objects: [
      { id: "engine", column: 1, row: 1, kind: "GPUModelRunner", title: "引擎关闭入口", detail: ["关闭同一进程里的旧引擎", "关闭时调用 ATen 的 cuBLAS 工作区清理"], tone: ["neutral", "active"] },
      { id: "graph", column: 2, row: 1, kind: "图对象", title: "CUDA 图实例", detail: "随旧引擎销毁，图本身的使用计数归零。", tone: ["inactive", "inactive"] },
      { id: "cache", column: 1, row: 2, kind: "进程内库缓存", title: "ATen 的 cuBLAS 缓存", detail: ["按 handle 与 stream 保留工作区", "清理缓存时一并释放工作区"], tone: ["warning", "active"] },
      { id: "workspace", column: 2, row: 2, kind: "隐含分配", title: "辅助流工作区", detail: ["捕获时首次调用 cuBLAS，工作区由全局图池分配", "缓存不再持有该工作区，分配块归还图池"], tone: ["warning", "active"] },
      { id: "pool", column: 3, row: 1, span: 2, kind: "PyTorch CUDA 分配器", title: "全局图池", detail: ["一块活跃分配仍留在池中。下一个同进程引擎用同一池捕获时触发分配器断言。", "该活跃块已归还。复测中，下一个引擎可以继续捕获。"], tone: ["warning", "active"] },
    ],
    relations: [
      { from: "engine", to: "graph", label: "销毁" },
      { from: "graph", to: "pool", label: "计数归零", tone: ["inactive", "inactive"] },
      { from: "engine", to: "cache", label: ["未清理", "触发清理"], tone: ["inactive", "active"] },
      { from: "cache", to: "workspace", label: ["持有", "释放"], tone: ["warning", "active"] },
      { from: "workspace", to: "pool", label: ["占用活跃块", "归还活跃块"], tone: ["warning", "active"] },
    ],
    effect: [
      "图实例已释放，库缓存仍经工作区持有图池的一块分配。图引用归零和图池可回收是两个条件。",
      "补丁改变的是关闭入口到库缓存的关系。库工作区随关闭释放，图池里原先卡住的活跃块也随之归还。",
    ],
    measurement: { paired: true, label: "关闭后全局图池残留", value: ["1 块 · 32 MiB", "0 块"], condition: "PR 分配器快照 · GB200 · Qwen3.5-0.8B · MTP + 自适应验证" },
    boundary: "针对 CUDA 同进程关停。仅 MTP 的配置没有修复后复测，ROCm 和同设备仍有其他活跃引擎的情形不在这次验证范围内。",
  },
  {
    cardId: "paper-zeng2025medusa",
    name: "Medusa",
    stages: ["load"],
    question: "哪些启动状态可以提前做一次？",
    intervention: { object: "artifact", action: "把可重复的启动工作提前物化，在线实例按归档恢复图、内核和地址依赖。" },
    outcomeObject: "engine",
    states: ["直接初始化", "离线物化后"],
    objects: [
      { id: "artifact", column: 1, row: 1, kind: "离线产物", title: "物化归档", detail: ["启动时没有可恢复的归档", "保存可重复的启动状态与图信息"], tone: ["inactive", "active"] },
      { id: "graph", column: 2, row: 1, kind: "图运行时", title: "图与内核资源", detail: ["在线预热后捕获", "在当前进程重建图依赖与运行资源"], tone: ["neutral", "active"] },
      { id: "weights", column: 1, row: 2, kind: "模型输入", title: "模型权重", detail: "具体模型与设备约束了可复用范围。" },
      { id: "resources", column: 2, row: 2, kind: "设备分配", title: "权重与 KV 缓冲", detail: ["沿启动路径加载并分配", "按可复现的顺序建立资源和地址"], tone: ["neutral", "active"] },
      { id: "engine", column: 3, row: 1, span: 2, kind: "在线实例", title: "推理引擎", detail: ["等待加载、预热与捕获", "等待当前进程的图与内存依赖齐备"] },
    ],
    relations: [
      { from: "artifact", to: "graph", label: ["无可用产物", "恢复图上下文"], tone: ["inactive", "active"] },
      { from: "weights", to: "resources", label: "加载与分配" },
      { from: "resources", to: "graph", label: "提供地址" },
      { from: "graph", to: "engine", label: ["捕获后交付", "重建后交付"], tone: ["neutral", "active"] },
      { from: "resources", to: "engine", label: "可用权重与 KV" },
    ],
    effect: [
      "图与内核资源随在线初始化建立，实例支付这轮准备开销。",
      "可重复的准备移到离线，当前进程仍需建立地址、加载权重并恢复运行资源。",
    ],
    boundary: "论文的加载收益还包含 KV 初始化和异步加载优化。离线物化单独计时，已支持场景以单 GPU 与可重复分配顺序为前提。",
  },
  {
    cardId: "paper-kabakibo2026breakingice",
    name: "Breaking the Ice",
    stages: ["load"],
    question: "启动变慢，是哪一个对象拖住了引擎？",
    intervention: { object: "compile", action: "在引擎初始化路径分段计时，单独观察编译缓存与捕获尺寸各自带来的等待。" },
    outcomeObject: "metrics",
    states: ["仅量总时长", "按依赖归因"],
    objects: [
      { id: "cache", column: 1, row: 1, kind: "磁盘产物", title: "编译缓存", detail: "冷暖条件改变编译产物能否复用。" },
      { id: "compile", column: 2, row: 1, kind: "准备环节", title: "引擎初始化任务", detail: ["把编译、装载等开销汇总", "按日志拆出产物生成、保存、加载等开销"], tone: ["neutral", "active"] },
      { id: "shapes", column: 1, row: 2, kind: "配置输入", title: "预定捕获尺寸", detail: "设置覆盖的形状个数，区别于单次请求批量。" },
      { id: "capture", column: 2, row: 2, kind: "设备图", title: "图捕获任务", detail: ["成本混进初始化总时长", "可单独观测图集合扩大时捕获变慢"], tone: ["neutral", "active"] },
      { id: "metrics", column: 3, row: 1, span: 2, kind: "测量口径", title: "引擎初始化日志", detail: ["一项总耗时", "每个样本有阶段耗时，可同条件比较"] },
    ],
    relations: [
      { from: "cache", to: "compile", label: "决定需否编译" },
      { from: "shapes", to: "capture", label: "决定捕获量" },
      { from: "compile", to: "metrics", label: ["计入总计时", "分段打点"], tone: ["neutral", "active"] },
      { from: "capture", to: "metrics", label: ["计入总计时", "单列耗时"], tone: ["neutral", "active"] },
    ],
    effect: [
      "同一个初始化总时长可能来自不同瓶颈。仅用总数无法判断该优化哪一段。",
      "论文给出捕获尺寸集合扩大时的独立捕获耗时，使读者可以把图成本和其他初始化成本分开。",
    ],
    measurement: { label: "示例中的捕获阶段", value: ["原始总表难以归因", "0.33 秒 → 1.80 秒"], condition: "论文 Llama2-7B 示例 · 捕获尺寸集合从 3 个扩大到 60 个" },
    boundary: "研究观察的是引擎初始化。容器获取、外部存储和完整故障恢复另计，MoE 等非线性行为也超出当前预测适用范围。",
  },
  {
    cardId: "paper-liu2026foundry",
    name: "Foundry",
    stages: ["graph"],
    question: "新进程怎样让旧图重新找到内核与地址？",
    intervention: { object: "builder", action: "从归档重建图拓扑，再用当前进程的内核句柄和地址映射绑定节点参数。" },
    outcomeObject: "exec",
    states: ["重新预热捕获", "从归档恢复"],
    objects: [
      { id: "archive", column: 1, row: 1, kind: "离线归档", title: "图模板与节点参数", detail: ["用当前进程重新捕获", "保存可共享的拓扑与可特化的节点参数"], tone: ["inactive", "active"] },
      { id: "builder", column: 2, row: 1, kind: "在线图构建", title: "图构建器", detail: ["录制当前进程的工作", "从模板重建，按批次或 rank 特化参数"], tone: ["neutral", "active"] },
      { id: "record", column: 1, row: 2, kind: "离线归档", title: "二进制与地址记录", detail: ["预热触发加载，运行时分配地址", "记录内核模块与捕获窗口的分配序列"], tone: ["inactive", "active"] },
      { id: "context", column: 2, row: 2, kind: "新进程 CUDA 上下文", title: "内核句柄与设备映射", detail: ["由初始化与预热逐步产生", "重载内核，并重建图参数指向的设备地址"], tone: ["neutral", "active"] },
      { id: "exec", column: 3, row: 1, span: 2, kind: "运行对象", title: "可执行图", detail: ["依赖当前进程的内核和地址", "重建拓扑、有效内核句柄和地址映射会合后可重放"] },
    ],
    relations: [
      { from: "archive", to: "builder", label: ["归档未用", "提供拓扑"], tone: ["inactive", "active"] },
      { from: "record", to: "context", label: ["归档未用", "重载和重映射"], tone: ["inactive", "active"] },
      { from: "context", to: "builder", label: ["预热就绪", "校验依赖"], tone: ["neutral", "active"] },
      { from: "builder", to: "exec", label: ["从头捕获", "构造图实例"], tone: ["neutral", "active"] },
      { from: "context", to: "exec", label: "绑定地址与函数" },
    ],
    effect: [
      "在线预热生成可绑定的地址和内核，图随后捕获当前进程的资源。",
      "归档恢复同时替换了两条路径：模板提供拓扑，上下文记录提供重建内核和地址所需的信息。",
    ],
    measurement: { paired: true, label: "论文引擎初始化计时", value: ["36–48 秒", "1.7–1.8 秒"], condition: "Qwen3-14B · DP1–DP8 · 暖环境及暖编译缓存 · 排除权重加载" },
    boundary: "需要可用归档、兼容拓扑与可复现布局。公开初始化计时排除离线归档生成、环境准备与权重加载，不能当作完整冷启动。",
  },
  {
    cardId: "pr-vllm-ascend-21921",
    name: "Ascend #21921",
    stages: ["graph", "request"],
    question: "请求变快的代价，记在启动的哪一笔？",
    intervention: { object: "compiler", action: "让分段编译覆盖实际的预填充和解码尺寸，将一部分请求开销前移到启动阶段。" },
    outcomeObject: "request",
    states: ["通用分段", "静态特化"],
    objects: [
      { id: "prefill", column: 1, row: 1, kind: "形状输入", title: "prefill 词元桶", detail: "决定预填充分段图要覆盖的输入规模。" },
      { id: "decode", column: 1, row: 2, kind: "形状输入", title: "decode 请求批量", detail: "影响解码路径需要准备的形状集合。" },
      { id: "compiler", column: 2, row: 1, kind: "启动准备", title: "分段编译器", detail: ["沿用通用捕获尺寸与产物", "把静态编译与超级内核的尺寸和分段捕获集合对齐"], tone: ["neutral", "active"] },
      { id: "request", column: 2, row: 2, kind: "请求路径", title: "同条件首请求", detail: "请求开始后单独记录首词延迟。" },
      { id: "artifact", column: 3, row: 1, span: 2, kind: "执行产物", title: "对应形状的图分段", detail: ["使用通用产物", "分段可以使用针对该形状编译的静态产物"], tone: ["neutral", "active"] },
    ],
    relations: [
      { from: "prefill", to: "compiler", label: "给出预填充形状" },
      { from: "decode", to: "compiler", label: "给出生成形状" },
      { from: "compiler", to: "artifact", label: ["准备通用产物", "生成特化产物"], tone: ["neutral", "active"] },
      { from: "request", to: "artifact", label: "命中并执行" },
    ],
    effect: [
      "通用方案减少形状特化的准备工作。用同样的请求做运行时比较。",
      "特化发生在启动路径，收益出现于请求执行路径。两项计时分别对应编译器和首请求。",
    ],
    measurement: { paired: true, label: "1024 词元输入的首词延迟中位数", value: ["155 毫秒", "140 毫秒"], condition: "作者报告 · 首请求计时与编译准备时间分别记录" },
    boundary: "无共享缓存时作者报告单节点准备约 25 分钟。长输入下组合优化不一定更快，缺长期服务吞吐和尾延迟结果。",
  },
  {
    cardId: "pr-vllm-ascend-22754",
    name: "Ascend #22754",
    stages: ["graph"],
    question: "磁盘上有运行包，新进程可以直接用吗？",
    intervention: { object: "gate", action: "提案在安装前比对构建记录与当前环境，命中才复用，失配就转回编译。" },
    outcomeObject: "artifact",
    states: ["兼容命中", "版本或设备失配"],
    objects: [
      { id: "archive", column: 1, row: 1, kind: "磁盘缓存", title: "已有静态内核运行包", detail: "缓存目录按图摘要、形状、拓扑和版本区分。" },
      { id: "gate", column: 2, row: 1, kind: "提案检查点", title: "兼容性校验", detail: ["版本、设备和设置与归档匹配", "CANN 版本、设备或配置与记录不匹配"], tone: ["active", "warning"] },
      { id: "environment", column: 1, row: 2, kind: "本次启动", title: "设备与运行环境", detail: "安装前用当前配置比对构建产物的记录。" },
      { id: "compile", column: 2, row: 2, kind: "回退路径", title: "重新编译", detail: ["跳过对应静态产物的重复编译", "按当前环境重新生成静态产物"], tone: ["inactive", "active"] },
      { id: "artifact", column: 3, row: 1, span: 2, kind: "在线加载", title: "可安装的内核运行包", detail: ["装载通过校验的已有包，执行图仍按原有路径准备", "待本次编译结束后，装载新生成的兼容包"] },
    ],
    relations: [
      { from: "archive", to: "gate", label: "读构建记录" },
      { from: "environment", to: "gate", label: "提供当前配置" },
      { from: "gate", to: "artifact", label: ["命中后安装", "拒绝旧包"], tone: ["active", "inactive"] },
      { from: "gate", to: "compile", label: ["跳过编译", "回退编译"], tone: ["inactive", "active"] },
      { from: "compile", to: "artifact", label: ["无需新产物", "生成兼容包"], tone: ["inactive", "active"] },
    ],
    effect: [
      "兼容性检查打开安装边，已经存在的运行包可以重新装载。",
      "版本或设备失配时，安装旧包的路径关闭，启动需要支付重新编译的成本。",
    ],
    boundary: "这是已关闭的提案。最终缓存目录布局未重跑实机，缺完整冷暖启动数据。运行包仅覆盖内核产物，不能恢复完整图、在途请求或通信状态。",
  },
  {
    cardId: "paper-zeng2026gcr",
    name: "GCR",
    stages: ["ready"],
    question: "恢复 GPU 状态，控制与数据各由谁交还？",
    intervention: { object: "shadow", action: "在主机侧追踪写入区间，让后续检查点只保存变化的数据，并单独处理驱动控制状态。" },
    outcomeObject: "buffers",
    states: ["完整检查点", "GCR 增量检查点"],
    objects: [
      { id: "driver", column: 1, row: 1, kind: "设备运行时", title: "GPU 驱动", detail: "持有需要由驱动保存及恢复的控制状态。" },
      { id: "control", column: 2, row: 1, kind: "控制路径", title: "控制状态快照", detail: "作为独立于显存数据的恢复输入。" },
      { id: "shadow", column: 1, row: 2, kind: "主机跟踪", title: "写入区间追踪", detail: ["首次保存以完整数据为起点", "CPU 侧使用影子执行分析后续写入区间"], tone: ["neutral", "active"] },
      { id: "buffers", column: 2, row: 2, kind: "数据路径", title: "设备缓冲数据", detail: ["保存完整缓存状态", "记录自上次以来发生变化的区间"], tone: ["neutral", "active"] },
      { id: "restore", column: 3, row: 1, span: 2, kind: "恢复入口", title: "新进程的 GPU 状态", detail: ["从主存中的完整快照恢复后继续执行", "依靠主存的基线和增量恢复数据，同时恢复控制状态"] },
    ],
    relations: [
      { from: "driver", to: "control", label: "保存控制状态" },
      { from: "shadow", to: "buffers", label: ["完整范围", "标出脏区间"], tone: ["neutral", "active"] },
      { from: "control", to: "restore", label: "还原控制状态" },
      { from: "buffers", to: "restore", label: ["载入完整数据", "基线叠加增量"], tone: ["neutral", "active"] },
    ],
    effect: [
      "驱动控制状态和完整数据都需要进入恢复路径。",
      "这里减少的是后续检查点需保存的数据量。控制状态仍要恢复，服务仍要验证其余运行依赖。",
    ],
    measurement: { label: "GCR 自身检查点大小对照", value: ["第一次完整保存", "第二次平均减少 86.6%"], condition: "论文的第一次与第二次检查点对照" },
    boundary: "依赖驱动支持、可解释的写入语义和可恢复地址。实验没有联合验证图模板版本失配、多 rank 故障协调和长期图池回收。",
  },
  {
    cardId: "pr-vllm-67583",
    name: "vLLM #67583",
    stages: ["ready", "release"],
    question: "模型私有状态的占用和清理该由谁协调？",
    intervention: { object: "hooks", action: "草案把模型自有状态的准备、捕获与回收接入执行器回调，并把执行内存计入容量预算。" },
    outcomeObject: "pool",
    states: ["分散在各路径", "草案的生命周期接口"],
    objects: [
      { id: "engine", column: 1, row: 1, kind: "启动与关闭", title: "模型执行器", detail: ["模型各自组织准备路径", "按顺序调度执行内存准备、捕获、预热和关闭回调"], tone: ["neutral", "active"] },
      { id: "hooks", column: 2, row: 1, kind: "模型接口", title: "模型生命周期回调", detail: ["准备与清理职责散见各路径", "捕获窗口内开放状态池，关闭先同步设备再调用清理"], tone: ["inactive", "active"] },
      { id: "budget", column: 1, row: 2, kind: "容量规划", title: "设备内存预算", detail: "模型执行状态占用的设备内存会影响可分给 KV 的容量。" },
      { id: "kv", column: 2, row: 2, kind: "设备内存", title: "KV 容量规划", detail: ["容量需要和运行状态统筹", "从总额里扣除探测到的执行内存"], tone: ["neutral", "active"] },
      { id: "pool", column: 3, row: 1, span: 2, kind: "模型自有资源", title: "图与持久状态池", detail: ["需要各实现自行保证状态生命周期", "模型先声明占用与捕获计划，再由回调清理所持状态"] },
    ],
    relations: [
      { from: "engine", to: "hooks", label: ["调用分散路径", "按序执行回调"], tone: ["inactive", "active"] },
      { from: "hooks", to: "pool", label: ["各自管理", "准备并清理"], tone: ["neutral", "active"] },
      { from: "budget", to: "kv", label: "给出总额" },
      { from: "pool", to: "kv", label: ["占用设备内存", "申报执行内存"], tone: ["neutral", "active"] },
    ],
    effect: [
      "持久状态既占显存，也需要在捕获和关闭时处理。这两类职责容易分散。",
      "草案让执行器协调调用顺序，并把模型申报的执行内存纳入 KV 预算。",
    ],
    boundary: "开放 RFC 草案，最新头提交没有重跑 GPU。当前接口未实现跨进程序列化，长期异常清理仍需验证。",
  },
];
