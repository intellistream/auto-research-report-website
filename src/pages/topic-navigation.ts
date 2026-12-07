export const topicAnalysisSections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;

export const controlPlaneDirections = [
  ["scheduling", "分布式请求调度"],
  ["kv", "分布式 KV 优化"],
  ["instances", "分布式多实例优化"],
] as const;

export const distributedParallelTitle = "分布式并行计算优化";
export const distributedParallelDescription = "大模型推理的多设备协同：并行配置、通信重叠、流水线与专家负载、上下文分片。";
export const inferenceDiagnosisTitle = "推理优化定位";
export const inferenceDiagnosisDescription = "面向不同负载与运行环境的 LLM 推理性能分析、瓶颈定位与优化决策。";
