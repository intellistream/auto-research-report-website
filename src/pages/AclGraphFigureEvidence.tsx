import { ArrowRight, ChevronRight } from "lucide-react";
import { useState } from "react";
import { formatPrStateBadge, type AclGraphCard } from "./aclgraph-analysis";

type FlowStep = { title: string; detail: string };
type FigureWork<Stage extends string> = {
  cardId: string;
  label: string;
  stages: readonly Stage[];
  flow: readonly [FlowStep, FlowStep, FlowStep];
  boundary: string;
};

export type ReplayStage = "value" | "binding" | "range" | "ready";

export const replayWorks: readonly FigureWork<ReplayStage>[] = [
  {
    cardId: "pr-vllm-ascend-22156",
    label: "Ascend #22156",
    stages: ["range"],
    flow: [
      { title: "桶内还有填充行", detail: "草稿图预期 54 行，查询改写和辅助元数据原先带着额外一行。" },
      { title: "按同一范围裁齐", detail: "重写 Q 边界，并按图桶请求数裁剪 KV 长度与块表，保留有效行的值和顺序。" },
      { title: "三组行数一致", detail: "报告中的 54 槽用例，Q、KV 长度、块表均从 55 对齐到 54。" },
    ],
    boundary: "这是特定草稿路径的形状修复。DSpark、DFlash 有变批次真机回归，DFlash2 缺修复后端到端结果。同地址内的旧值仍需单独检查。",
  },
  {
    cardId: "paper-yang2026polygraph",
    label: "PolyGraph",
    stages: ["range"],
    flow: [
      { title: "本轮形状变化", detail: "草稿长度或工作量改变，固定图仍按捕获的执行结构运行。" },
      { title: "有序发布本轮计划", detail: "把实际工作范围写到固定地址的计划缓冲，图内兼容内核在执行前读取。" },
      { title: "屏蔽无效工作", detail: "内核只做计划指定的部分，仍在捕获范围内复用同一张图。" },
    ],
    boundary: "证据来自单卡合成工作负载，形状相关内核都须接入计划。它没有验证真实服务调度、任意拓扑变化或通用旧状态检测。",
  },
  {
    cardId: "paper-ghosh2026grace",
    label: "GraCE",
    stages: ["value"],
    flow: [
      { title: "本轮输入指针改变", detail: "捕获时固定的绑定需要复用，实际输入却随调用变化。" },
      { title: "刷新稳定参数槽", detail: "编译器让内核通过稳定槽位间接读取指针，调用前更新少量参数。" },
      { title: "读取当前输入", detail: "保持图的绑定，同时让计算指向本轮数据，省去整张量复制。" },
    ],
    boundary: "需要稳定的内核启动依赖。编译与候选捕获有前置成本，任意隐式工作区、计数器的新鲜度仍没有被统一检查。",
  },
  {
    cardId: "pr-vllm-ascend-21191",
    label: "Ascend #21191",
    stages: ["value"],
    flow: [
      { title: "运行器已有设备边界", detail: "注意力构建器原先另拷一份查询边界到设备。" },
      { title: "直接复用设备视图", detail: "构建器读取运行器已经更新的边界，省去独立副本。" },
      { title: "在消费点比对", detail: "已测动态边界用例核对了当前值和有效范围，目标图重放中的冗余复制被移除。" },
    ],
    boundary: "仍依赖写入、读取、再次覆盖的次序，补丁没有新增通用运行时守卫。单次端到端延迟配对不足以证明稳定服务收益。",
  },
  {
    cardId: "pr-vllm-52440",
    label: "vLLM #52440",
    stages: ["binding"],
    flow: [
      { title: "捕获记录张量地址", detail: "全图描述记录注意力元数据绑定的设备张量地址。" },
      { title: "重放前比对快照", detail: "调试模式下取出本轮地址，检查是否与该图的捕获快照一致。" },
      { title: "地址变化则停止", detail: "提案要求缺快照或地址不一致时在重放前报错。" },
    ],
    boundary: "开放提案，范围是调试模式的全图。地址相等时，值是否过期、行是否有效、依赖是否完成都需要其他检查。",
  },
  {
    cardId: "paper-zhang2026moonbright",
    label: "MoonBright",
    stages: ["binding"],
    flow: [
      { title: "虚拟地址需要映射", detail: "访问同一个虚拟地址时，还依赖底层页映射和地址转换缓存。" },
      { title: "新址走快速映射", detail: "设备并行建页表。复用旧址时保留必要的转换失效与一致性处理。" },
      { title: "维护映射可见性", detail: "新地址的快路径绕开一类旧转换，同址重映射仍经过一致性边界。" },
    ],
    boundary: "这是图下层的 GPU 映射机制，需要驱动支持。原文没有验证改变捕获地址背后物理页之后的设备图重放。",
  },
  {
    cardId: "pr-vllm-67181",
    label: "vLLM #67181",
    stages: ["ready"],
    flow: [
      { title: "上轮标记还在", detail: "专家并行的合并端可能读到前一次重放留下的就绪标记。" },
      { title: "在既有屏障前清零", detail: "参与卡先清本地标记，再由现有分发屏障保证清零先于本轮的跨卡完成通知。" },
      { title: "等本轮通知再合并", detail: "修复后的跨卡回归中，图重放与逐次执行对照通过。" },
    ],
    boundary: "普通内核套件没有覆盖这个跨专家并行重放场景，专项回归在持续集成外执行。补丁复用旧屏障，运行开销仍未量化。",
  },
  {
    cardId: "paper-jin2026eventtensor",
    label: "Event Tensor",
    stages: ["ready"],
    flow: [
      { title: "消费者只需其中一块数据", detail: "等整个算子会让已能执行的部分继续空等。" },
      { title: "把通知和等待写成事件", detail: "将细粒度依赖与任务调度一起编译到常驻内核，按实际数据依赖唤起后续任务。" },
      { title: "所需数据就绪即可消费", detail: "等待缩到数据生产者与消费者之间，减少整算子同步。" },
    ],
    boundary: "依赖由开发者显式提供，动态队列有竞争成本。论文没有提供自动提取任意跨重放依赖的工具。",
  },
];

export function AclGraphFigureEvidence<Stage extends string>({ stage, works, cards, openCard }: {
  stage: Stage;
  works: readonly FigureWork<Stage>[];
  cards: readonly AclGraphCard[];
  openCard: (card: AclGraphCard) => void;
}) {
  const matching = works.filter(work => work.stages.includes(stage));
  const [selectedId, setSelectedId] = useState("");
  const selected = matching.find(work => work.cardId === selectedId) ?? matching[0];
  if (!selected) return null;
  const card = cards.find(item => item.id === selected.cardId);

  return <div className="acl-figure-evidence">
    <div className="acl-figure-evidence-bar">
      <strong>这一步的论文与 PR</strong>
      <div className="acl-figure-source-switch" role="group" aria-label="切换图中的论文或 PR">
        {matching.map(work => <button key={work.cardId} type="button" aria-pressed={selected === work} onClick={() => setSelectedId(work.cardId)}>
          {work.label}
        </button>)}
      </div>
      {card && <button className="acl-figure-source-detail" type="button" aria-haspopup="dialog" aria-label={`打开 ${selected.label} 证据详情`} onClick={() => openCard(card)}>
        {card.kind === "pr" && <span>{formatPrStateBadge(card.state).label}</span>}
        证据详情 <ChevronRight size={14} aria-hidden="true" />
      </button>}
    </div>
    <div aria-live="polite">
      <ol className="acl-figure-evidence-flow" aria-label={`${selected.label} 的机制`}>
        {selected.flow.map(({ title, detail }, index) => <li key={title}>
          <small>{["原场景", "做法", "结果"][index]}</small>
          <strong>{title}</strong>
          <p>{detail}</p>
          {index < selected.flow.length - 1 && <ArrowRight className="acl-figure-evidence-arrow" size={16} aria-hidden="true" />}
        </li>)}
      </ol>
      <p className="acl-figure-boundary"><strong>证据边界</strong><span>{selected.boundary}</span></p>
    </div>
  </div>;
}
