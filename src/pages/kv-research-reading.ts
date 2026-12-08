type ResearchPaper = [name: string, venue: string, year: number, question: string, url: string];

type ResearchCategory = {
  category: string;
  question: string;
  focus: string;
  papers: ResearchPaper[];
  cases: string[];
};

export const researchCategories = {
  sharing: {
    category: "跨请求共享与重复开销", question: "共享了一份 KV，同一块数据还会被读几遍？",
    focus: "先固定一批请求的公共前缀长度，再分开看三笔开销：定位相同前缀、保存物理块、并发读取共享数据。SGLang 组织可重用的前缀，ChunkAttention 研究注意力计算怎样利用共享，LazyAttention 则把位置编码延后以减少物理复制。",
    cases: ["q1"],
    papers: [
      ["SGLang", "NeurIPS", 2024, "用基数树寻找并复用公共前缀", "https://proceedings.neurips.cc/paper_files/paper/2024/hash/724be4472168f31ba1c9ac630f15dec8-Abstract-Conference.html"],
      ["ChunkAttention", "ACL", 2024, "多个请求怎样一起读取共享块", "https://aclanthology.org/2024.acl-long.623/"],
      ["LazyAttention", "ICML", 2026, "延后位置编码，让多个逻辑位置共享一份物理 KV", "https://proceedings.mlr.press/v306/xia26f.html"],
    ],
  },
  context: {
    category: "上下文依赖与复用范围", question: "相同的文本换了前文、位置或模型，哪些状态仍可用？",
    focus: "以新输入的完整计算为参照，分别改变文档顺序、前文内容或模型权重。比较方法时既要记录补算了哪些层和位置，也要用同一任务检验答案质量。CacheBlend 处理文档拼接，DroidSpeak 研究同一基座的不同微调模型，两者的复用条件不同。",
    cases: ["q6"],
    papers: [
      ["CacheBlend", "EuroSys", 2025, "拼接文档块时选择哪些 token 补算", "https://doi.org/10.1145/3689031.3696098"],
      ["EPIC", "ICML", 2025, "在不同位置使用预先计算的文本块", "https://proceedings.mlr.press/v267/hu25j.html"],
      ["KVLink", "NeurIPS", 2025, "连接独立编码的文档，恢复跨文档注意力", "https://proceedings.neurips.cc/paper_files/paper/2025/hash/c217d123885341853cecbdd2be809983-Abstract-Conference.html"],
      ["RelayCaching", "ICML", 2026, "将上一个智能体生成时的 KV 用于下一次输入", "https://proceedings.mlr.press/v306/geng26a.html"],
      ["CacheSlide", "FAST", 2026, "可变片段导致位置变化时怎样复用固定片段", "https://www.usenix.org/conference/fast26/presentation/liu-yang"],
      ["DroidSpeak", "NSDI", 2026, "同一基座的微调模型之间能共享哪些层", "https://www.usenix.org/conference/nsdi26/presentation/liu-yuhan"],
    ],
  },
  storage: {
    category: "缓存驻留与取回成本", question: "该为哪段状态占用显存，什么时候取回比重算划算？",
    focus: "记录缓存大小、两次访问的间隔、有效带宽和重算用时。线上负载决定哪些内容值得留，存储层级决定取回要等多久。对混合模型，还要把恢复所需的循环状态计入空间预算。命中率与首 token 延迟应分别测量。",
    cases: ["q2", "q3", "q5"],
    papers: [
      ["CacheGen", "SIGCOMM", 2024, "怎样压缩 KV 以缩短网络回载时间", "https://doi.org/10.1145/3651890.3672274"],
      ["KVCache Cache in the Wild", "USENIX ATC", 2025, "线上复用间隔与频率如何影响淘汰策略", "https://www.usenix.org/conference/atc25/presentation/wang-jiahao"],
      ["IMPRESS", "FAST", 2025, "分层存储中优先取回哪些前缀 KV", "https://www.usenix.org/conference/fast25/presentation/chen-weijian-impress"],
      ["KVFlow", "NeurIPS", 2025, "利用工作流顺序决定保留和预取时机", "https://proceedings.neurips.cc/paper_files/paper/2025/hash/b7971d31a7d5eb0f1eed2f8f6f368195-Abstract-Conference.html"],
      ["Marconi", "MLSys", 2025, "混合模型的哪些状态值得占用缓存", "https://proceedings.mlsys.org/paper_files/paper/2025/hash/7c180af017258d239bac6248d1eb26ac-Abstract-Conference.html"],
    ],
  },
  routing: {
    category: "缓存局部性与负载均衡", question: "有缓存的副本正在排队，这次请求发给谁？",
    focus: "把请求送到缓存所在的副本可以省下重复计算，却会改变各个副本的队列。固定到达的请求，在相同负载下比较排队、搬运和重算的代价，并同时观察慢请求的首 token 延迟与整个服务的吞吐。",
    cases: ["q4"],
    papers: [
      ["Parrot", "OSDI", 2024, "利用应用调用之间的依赖组织执行", "https://www.usenix.org/conference/osdi24/presentation/lin-chaofan"],
      ["Preble", "ICLR", 2025, "在多副本间同时考虑前缀共享和负载", "https://openreview.net/pdf?id=meKEKDhdnx"],
      ["Mooncake", "FAST", 2025, "围绕分布式 KV 存储安排请求执行", "https://www.usenix.org/conference/fast25/presentation/qin"],
      ["LMetric", "OSDI", 2026, "把待算的输入长度和副本批大小一起计入路由", "https://www.usenix.org/conference/osdi26/presentation/zhang-dingyan"],
    ],
  },
} satisfies Record<string, ResearchCategory>;

export type ResearchCategoryKey = keyof typeof researchCategories;

export const researchOrder = ["sharing", "context", "storage", "routing"] as const;
export const representativePaperCount = researchOrder.reduce((total, key) => total + researchCategories[key].papers.length, 0);

export function matchingReadings(keyword: string) {
  const term = keyword.trim().toLowerCase();
  if (!term) return [];
  return researchOrder.flatMap(key => researchCategories[key].papers
    .filter(([name, , , focus]) => (name + " " + focus).toLowerCase().includes(term))
    .map(paper => ({ key, paper })));
}
