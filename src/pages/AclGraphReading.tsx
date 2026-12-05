import { ArrowDown, ArrowRight } from "lucide-react";
import { useState } from "react";
import { AclGraphFigureEvidence, replayWorks, type ReplayStage } from "./AclGraphFigureEvidence";
import type { EvidenceContext } from "./aclgraph-lifecycle-brief";
import { readingModels } from "./aclgraph-readings";
import type { ReadingModel } from "./aclgraph-readings/types";
import AclGraphLifecycleMap from "./AclGraphLifecycleMap";
import SummaryCard from "./AclGraphSummaryCard";
import type { AclGraphCard, AclGraphProblem } from "./aclgraph-analysis";
import "./aclgraph-reading.css";

type FigureProps = { cards: readonly AclGraphCard[]; openCard: (card: AclGraphCard) => void };

const lifecycleNotes: Record<string, string> = {
  "paper-zeng2025medusa": "将启动状态离线物化，在线重建图依赖。",
  "paper-liu2026foundry": "重建内核与地址绑定，用模板替代重复捕获。",
  "paper-zeng2026gcr": "分开恢复驱动状态和数据，只保存变化区间。",
  "paper-kabakibo2026breakingice": "分段测量编译、加载和捕获开销。",
  "pr-vllm-ascend-21921": "为实际请求形状预编译，缩短首词等待。",
  "pr-vllm-ascend-22754": "提议校验版本与设备后复用静态内核包。",
  "pr-vllm-67279": "关闭引擎时清理库工作区，归还图池活跃块。",
  "pr-vllm-67583": "提议用回调统一管理模型持久状态。",
};

const replayModes = [
  { label: "第一轮 · 4 条", read: "读取 4 行", result: "A–D 都属于本轮，四行元数据都有效。" },
  { label: "第二轮 · 正确读取", read: "只读取 2 行", result: "E、F 覆盖前两行。旧内容可以留在缓冲区，重放只消费本轮的有效范围。" },
  { label: "第二轮 · 越界误读", read: "多读了 2 行", result: "地址保持不变。若消费者仍沿用四行范围，上一轮 C、D 的元数据就会混入本轮。" },
] as const;

const replayStages: readonly { id: ReplayStage; label: string; detail: string }[] = [
  { id: "value", label: "刷新本轮值", detail: "沿用槽位时，谁负责写入当前请求的值？" },
  { id: "binding", label: "核对地址绑定", detail: "捕获地址和本轮传入的引用是否一致？" },
  { id: "range", label: "限定有效行", detail: "缓冲区仍能容纳四行，本轮只有哪几行可以读取？" },
  { id: "ready", label: "等待本轮完成", detail: "就绪信号属于上一轮，还是来自本轮的生产者？" },
];

function ReplayBuffer() {
  const [mode, setMode] = useState(1);
  const replay = replayModes[mode];
  const firstRound = mode === 0;
  const overread = mode === 2;
  const requests = firstRound ? ["A", "B", "C", "D"] : ["E", "F", "C", "D"];
  const lengths = firstRound ? [7, 5, 8, 6] : [9, 4, 8, 6];

  return <div className="acl-replay-example">
    <div className="acl-replay-example-heading">
      <strong>同一块缓冲区，连续重放两轮</strong><span>机制示意</span>
    </div>
    <div className="acl-reading-switches" role="group" aria-label="选择重放场景">
      {replayModes.map((item, index) => <button key={item.label} type="button" aria-pressed={mode === index} onClick={() => setMode(index)}>{item.label}</button>)}
    </div>
    <div className="acl-replay-diagram">
      <div className="acl-replay-input">
        <span>本轮写入</span>
        <strong>{firstRound ? "A、B、C、D" : "E、F"}</strong>
        <small>{firstRound ? "覆盖全部 4 行" : "覆盖前 2 行"}</small>
      </div>
      <ArrowRight className="acl-reading-flow-arrow" aria-hidden="true" size={20} />
      <div className="acl-replay-buffer">
        <div className="acl-replay-buffer-title"><strong>元数据缓冲区</strong><code>同一地址</code></div>
        <ol className="acl-replay-slots">
          {requests.map((request, index) => {
            const stale = !firstRound && index >= 2;
            const status = stale ? overread ? "旧值被读" : "旧值跳过" : "本轮有效";
            return <li key={index} data-slot-state={stale ? overread ? "wrong" : "skipped" : "valid"}>
              <span>{index + 1}</span><strong>请求 {request}</strong><span>KV 长度 {lengths[index]}</span><small>{status}</small>
            </li>;
          })}
        </ol>
      </div>
      <ArrowRight className="acl-reading-flow-arrow" aria-hidden="true" size={20} />
      <div className="acl-replay-output" data-overread={overread}>
        <span>图重放消费</span>
        <strong>{replay.read}</strong>
        <small>{firstRound || overread ? "缓冲区第 1–4 行" : "缓冲区第 1–2 行"}</small>
      </div>
    </div>
    <p className="acl-reading-figure-result" aria-live="polite">{replay.result}</p>
  </div>;
}

function ReplayFigure({ cards, openCard }: FigureProps) {
  const [phase, setPhase] = useState("range" as ReplayStage);
  const current = replayStages.find(stage => stage.id === phase);

  return <figure className="acl-reading-figure" aria-labelledby="acl-replay-figure-title">
    <figcaption id="acl-replay-figure-title">
      <strong>重放前要核对什么？</strong>
      <span>选一个检查点，查看对应研究与修复</span>
    </figcaption>
    <div className="acl-replay-checkpoints" role="group" aria-label="选择重放检查点">
      {replayStages.map(({ id, label }) => <button key={id} type="button" aria-pressed={phase === id} onClick={() => setPhase(id)}>
        <span aria-hidden="true" /><strong>{label}</strong>
      </button>)}
    </div>
    <p className="acl-replay-question">{current?.detail}</p>
    {phase === "range" && <ReplayBuffer />}
    <AclGraphFigureEvidence key={phase} stage={phase} works={replayWorks} cards={cards} openCard={openCard} />
  </figure>;
}

function EvidenceGroup({ label, cards, model, openCard }: {
  label: string; cards: AclGraphCard[]; model: ReadingModel; openCard: (card: AclGraphCard) => void;
}) {
  const paper = cards[0]?.kind === "paper";
  return <div className="acl-evidence-shelf">
    <h4 className="acl-card-group-title"><span aria-hidden="true" className={`acl-card-group-dot ${paper ? "acl-paper-dot" : "acl-pr-dot"}`} />
      {label} · {cards.length} {paper ? "篇" : "条"}</h4>
    <div className="acl-card-grid">{cards.map(card =>
      <SummaryCard key={card.id} card={card} onOpen={() => openCard(card)}
        summary={lifecycleNotes[card.id] ?? model.works.find(work => work.cardId === card.id)?.intervention.action} />
    )}</div>
  </div>;
}

export function renderAclGraphReading(problem: AclGraphProblem, openCard: (card: AclGraphCard, context?: EvidenceContext) => void) {
  const model = readingModels[problem.id];
  if (!model) return null;
  const cards = [...problem.papers, ...problem.prs];
  const evidenceId = `acl-reading-evidence-${problem.id}`;
  const heading = <>
    <h2 id={`acl-problem-heading-${problem.id}`} tabIndex={-1}>{problem.shortTitle}</h2>
    <h3>{model.question}</h3>
  </>;

  return <div key={problem.id} className="acl-reading acl-lifecycle-reading">
    <AclGraphLifecycleMap model={model} cards={cards} openCard={openCard} heading={heading} />
    {problem.id === "p2" && <details className="acl-reading-example"><summary>缩批示例 · 四行缓冲如何重放两条请求</summary>
      <ReplayFigure cards={cards} openCard={openCard} />
      <button type="button" className="acl-reading-jump" onClick={() => {
        const target = document.getElementById(evidenceId);
        target?.scrollIntoView({ block: "start" });
        target?.focus({ preventScroll: true });
      }}>跳到本题证据 <ArrowDown aria-hidden="true" size={15} /></button>
    </details>}
    <section className="acl-reading-section" aria-labelledby={evidenceId}>
      <h3 id={evidenceId} tabIndex={-1}>本题证据</h3>
      <div className="acl-reading-evidence">
        <EvidenceGroup label="学术论文精读" cards={problem.papers} model={model} openCard={openCard} />
        <EvidenceGroup label="工程 PR" cards={problem.prs} model={model} openCard={openCard} />
      </div>
    </section>
  </div>;
}
