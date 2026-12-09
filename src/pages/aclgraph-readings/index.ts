import { lifecycleMaps, type LifecycleMap } from "../aclgraph-lifecycle-maps";
import { researchPaths, systemObjects, systemRelations } from "../aclgraph-system";
import { systemEvidence } from "../aclgraph-system-evidence";
import p1 from "./p1";
import p2 from "./p2";
import p3 from "./p3";
import p4 from "./p4";
import p6 from "./p6";
import works1 from "./p1-works";
import works2 from "./p2-works";
import works3 from "./p3-works";
import works4 from "./p4-works";
import works6 from "./p6-works";
import type { Placement, ReadingModel, TopicOutline, WorkStudy } from "./types";

function comparison(work: WorkStudy): LifecycleMap {
  return {
    name: work.name, cardId: work.id, question: work.question,
    states: work.states, effect: work.effects, boundary: work.limit,
    outcomeObject: "observer", intervention: { object: "actor", action: work.contribution ?? work.actions[1] },
    objects: [
      { id: "input", column: 1, row: 1, kind: "输入", title: work.input, detail: work.inputs[0] },
      { id: "dependency", column: 1, row: 2, kind: "运行依赖", title: work.dependency, detail: work.inputs[1] },
      { id: "actor", column: 2, row: 1, span: 2, kind: "", title: work.actor, detail: work.actions, tone: ["neutral", "active"] },
      { id: "observer", column: 3, row: 1, span: 2, kind: "", title: work.observer, detail: work.observation },
    ],
    relations: [
      { from: "input", to: "actor", label: work.links[0] },
      { from: "dependency", to: "actor", label: work.links[1] },
      { from: "actor", to: "observer", label: work.links[2], tone: ["neutral", "active"] },
    ],
  };
}

// A secondary placement records what the material actually establishes on that particular edge.
const secondary: Record<string, Record<string, { finding: string; limit: string }>> = {
  "paper-kwon2023vllm": { allocate: { finding: "块表允许请求逐块增长，不必先为最长序列预留连续空间。", limit: "论文没有计入常驻图池与 KV 争用的容量。" } },
  "paper-she2026plaserve": { resident: { finding: "单个预填充图也有捕获时间和显存占用，支持限制常驻桶数量。", limit: "尚缺固定总显存下的图命中和请求准入联合测量。" } },
  "paper-yang2026polygraph": { consume: { finding: "消费者按本轮发布的设备计划跳过不活跃计算。", limit: "合成工作负载未检验真实权重下的端到端输出。" } },
  "pr-vllm-ascend-22156": { consume: { finding: "草稿输入中的有效行按后端约定一起裁齐，消费者读取同一批请求。", limit: "通过的硬件用例未覆盖所有草稿模型与注意力后端。" } },
  "paper-zhu2025nanoflow": { share: { finding: "仅拆批会退化，同时考虑干扰的重叠方案才改善利用率。", limit: "请求不足时没有同样的资源重叠机会。" } },
  "pr-vllm-66812": { finish: { finding: "固定 KV 容量后，部分负载仍有收益，也出现退化。", limit: "单次服务测点不足以支持对尾延迟和请求分布的普遍结论。" } },
  "pr-vllm-66465": { layout: { finding: "接收段按本地图桶重新安排真实词元，无需两端采用同一填充尺寸。", limit: "现有用例支持尺寸兼容，尚无端到端提速测量。" } },
  "paper-aimuyo2025flashmoe": { mask: { finding: "线上派发真实词元，本地补齐专家计算所需形状。", limit: "单层前向实验不能说明完整模型的尾延迟。" } },
  "paper-miao2024specinfer": { verify: { finding: "目标模型以一次并行验证检验候选树的多条路径。", limit: "树越宽，单次验证计算与缓存成本越高。" } },
};

function topic(id: string, outline: TopicOutline, studies: WorkStudy[]): ReadingModel {
  const placements: Record<string, Placement> = {};
  for (const work of studies) {
    placements[work.id] = {
      kind: work.id.startsWith("pr-") ? "pr" : "论文",
      primary: work.edge,
      notes: { ...secondary[work.id], [work.edge]: { finding: (work.contribution ?? work.actions[1] + "。") + work.effects[1], limit: work.limit } },
    };
  }
  return { ...outline, id, defaultSource: outline.research[0].source, works: studies.map(comparison), placements };
}

export const readingModels: Record<string, ReadingModel> = {
  p1: topic("p1", p1, works1), p2: topic("p2", p2, works2), p3: topic("p3", p3, works3),
  p4: topic("p4", p4, works4), p6: topic("p6", p6, works6),
  p5: {
    id: "p5", defaultSource: "pr-vllm-67279",
    question: "一个推理实例何时就绪，又何时真正释放？", title: "冷启动、恢复与回收难在哪？",
    background: ["冷启动时，图需要绑定内核和地址。", "故障恢复时，驱动状态与显存数据要对齐。", "同进程重启时，旧引擎的残留分配可能阻碍下次捕获。"],
    progress: ["复用归档，加快构图。", "增量保存检查点，减少写入。", "关闭引擎时，回收库工作区。"],
    limits: ["离线准备何时回本？", "恢复后的首个响应是否正确？", "反复启停后，显存能否归还？"],
    objects: systemObjects, relations: systemRelations, research: researchPaths, works: lifecycleMaps, placements: systemEvidence,
  },
};
