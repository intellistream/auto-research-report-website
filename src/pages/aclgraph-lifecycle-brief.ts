import type { AclGraphCard } from "./aclgraph-analysis";
import { readingModels } from "./aclgraph-readings";

export type EvidenceContext = { label: string; claim: string };
type Finding = { result: string; conditions: string; motivation?: string };

const findings: Record<string, Finding> = {
  "paper-zeng2025medusa": {
    motivation: "在作者所测的模型加载阶段，KV 初始化和图捕获合计平均占 47%。这是优化前的时间构成。",
    result: "十个模型的加载时延相对原版 vLLM 平均降低 42.5%。收益同时包含 KV 初始化、异步加载和图恢复。",
    conditions: "加载阶段实验使用单张 A100，每个模型准备 35 个批量图。离线物化平均另需 39.2 秒，单独计时。",
  },
  "paper-liu2026foundry": {
    result: "Qwen3-14B 的引擎初始化由 36–48 秒降至 1.7–1.8 秒。",
    conditions: "DP1 至 DP8，使用暖编译缓存和已有本地归档。计时排除了权重加载、环境初始化和离线归档生成。",
  },
  "paper-zeng2026gcr": {
    result: "GCR 自身的第二次检查点相比第一次平均少写 86.6% 的数据，保存时延减少 43.8%。",
    conditions: "检查点存入主存。两次保存之间执行五个请求，对照的是同一系统的首次完整保存与后续增量保存。",
  },
  "paper-kabakibo2026breakingice": {
    result: "Llama2-7B 的预定捕获尺寸由 3 个增加到 60 个时，捕获由 0.33 秒增至 1.80 秒。",
    conditions: "比较的是捕获尺寸集合大小对引擎启动的影响。主实验采用暖文件缓存与已有编译缓存，每项重复五次取均值。",
  },
  "pr-vllm-ascend-21921": {
    result: "1024 词元输入的首词延迟中位数从 155 毫秒降至 140 毫秒。没有共享缓存时，单节点准备约 25 分钟。",
    conditions: "16 张 Ascend 910B，关闭前缀缓存，每个输入长度测试 80 个请求，每个请求生成一个词元。",
  },
  "pr-vllm-ascend-22754": {
    result: "作者在旧版布局中连续两次编译，第二次成功安装已有运行包。最终目录布局缺少实机复测和端到端冷暖计时。",
    conditions: "旧版功能验证使用两张 Ascend 910B3。该提案已经关闭。",
  },
  "pr-vllm-67279": {
    result: "引擎关闭后，图池里原先残留的一个 32 MiB 活跃块降为零，同进程的下一次捕获成功。",
    conditions: "GB200、CUDA、Qwen3.5-0.8B，启用多词元预测与自适应验证。结果来自 PR 作者的分配器快照。",
  },
  "pr-vllm-67583": {
    result: "作者在树外语音插件上验证了 200 条语音的转写与即时执行一致。图与执行内存进入预算后，KV 容量为 32.0 GiB，对照为 32.9 GiB。",
    conditions: "单张 A40、32 路并发，验收来自较早提交。该工作是开放的 RFC 草稿。",
  },
};

export function lifecycleBrief(card: AclGraphCard, context?: EvidenceContext) {
  const model = Object.values(readingModels).find(item => item.placements[card.id]);
  const map = model?.works.find(item => item.cardId === card.id);
  if (!map || !model) return undefined;
  const finding: Finding = findings[card.id] ?? {
    result: map.effect[1],
    conditions: card.effectsAndLimits.experimentalConditions,
  };
  return { name: map.name, label: context?.label ?? (model.id === "p5" ? "对第五题的贡献" : "对本题的贡献"),
    claim: context?.claim ?? map.intervention.action, ...finding, boundary: map.boundary };
}
export type LifecycleBrief = NonNullable<ReturnType<typeof lifecycleBrief>>;
