import type { Summary } from "../features/reader/snapshot";
import { type CSSProperties, useId } from "react";
import {
  ArrowUpRight,
  Box,
  Cable,
  Recycle,
  Sparkles,
} from "lucide-react";
import stageNames from "../inference-stages.json";
import type { IndexedPR } from "./InferenceMap";
import "./complete-inference-flow.css";

const stages = [
  {
    key: "startup",
    label: stageNames.startup,
    detail: "加载权重，准备运行环境",
    kind: "startup",
    icon: Box,
    x: 40,
    y: 65,
    width: 170,
    height: 110,
  },
  {
    key: "scheduling",
    label: stageNames.scheduling,
    detail: "接收请求，组成执行批次",
    kind: "main",
    step: "01",
    term: "Scheduling",
    x: 40,
    y: 280,
    width: 170,
    height: 152,
  },
  {
    key: "prefill",
    label: stageNames.prefill,
    detail: "处理输入，建立 KV 缓存",
    kind: "main",
    step: "02",
    term: "Prefill",
    x: 240,
    y: 280,
    width: 170,
    height: 152,
  },
  {
    key: "pd_transfer",
    label: stageNames.pd_transfer,
    detail: "分离部署时，将 KV 交给 Decode",
    kind: "optional",
    icon: Cable,
    x: 240,
    y: 65,
    width: 170,
    height: 110,
  },
  {
    key: "decode",
    label: stageNames.decode,
    detail: "读取 KV，逐个生成 token",
    kind: "main",
    step: "03",
    term: "Decode",
    x: 440,
    y: 280,
    width: 170,
    height: 152,
  },
  {
    key: "speculative",
    label: stageNames.speculative,
    detail: "生成草稿，再由主模型验证",
    kind: "optional",
    icon: Sparkles,
    x: 440,
    y: 65,
    width: 170,
    height: 110,
  },
  {
    key: "output_return",
    label: stageNames.output_return,
    detail: "流式返回结果，更新请求状态",
    kind: "main",
    step: "04",
    term: "Output",
    x: 640,
    y: 280,
    width: 170,
    height: 152,
  },
  {
    key: "resource_reclaim",
    label: stageNames.resource_reclaim,
    detail: "释放请求占用，保留可复用的缓存",
    kind: "resource",
    icon: Recycle,
    x: 240,
    y: 496,
    width: 370,
    height: 92,
  },
] as const;
type FlowStage = (typeof stages)[number]["key"];

export default function CompleteInferenceFlow({
  entries,
  summary,
  selection,
  onSelect,
  embedded = false,
}: {
  entries: IndexedPR[];
  summary?: Summary;
  selection: string | null;
  onSelect: (stage: FlowStage) => void;
  embedded?: boolean;
}) {
  const id = useId();
  const counts = new Map<string, number>();
  const ascend = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.stage, (counts.get(entry.stage) ?? 0) + 1);
    if (entry.workId.split("#")[0].endsWith("-ascend"))
      ascend.set(entry.stage, (ascend.get(entry.stage) ?? 0) + 1);
  }
  const count = (stage: FlowStage) => summary?.total.n(stage) ?? counts.get(stage) ?? 0;
  const busiest = stages.reduce((best, stage) =>
    count(stage.key) > count(best.key) ? stage : best,
  );
  const selected = selection
    ? stages.find((stage) => stage.key === selection)?.key
    : !embedded && count(busiest.key)
      ? busiest.key
      : undefined;
  const located = stages.reduce((sum, stage) => sum + count(stage.key), 0);
  const unplaced = (summary?.total.total ?? entries.length) - located;

  return (
    <section
      className={"complete-inference-flow" + (embedded ? " is-embedded" : "")}
      aria-labelledby={embedded ? undefined : id + "-title"}
      aria-label={embedded ? "完整推理生命周期连线" : undefined}
    >
      {!embedded && <header className="complete-flow-heading">
        <div>
          <h2 id={id + "-title"}>推理流程全图</h2>
          <p>看清主路径、可选优化与资源复用，再深入查看每个环节。</p>
        </div>
        <span className="complete-flow-total">
          <strong>{located}</strong> 个 PR 已定位
        </span>
      </header>}
      <div className="complete-flow-toolbar">
        <div className="complete-flow-legend" aria-label="连线图例">
          <span>
            <i className="complete-flow-main-line" />
            请求主路径
          </span>
          <span>
            <i className="complete-flow-option-line" />
            可选路径
          </span>
          <span>
            <i className="complete-flow-reuse-line" />
            资源复用
          </span>
          <span className="complete-flow-sources"><i />vLLM<i />Ascend</span>
        </div>
        {embedded && <span className="complete-flow-total"><strong>{located}</strong> 个 PR 已定位</span>}
      </div>
      <p id={id + "-description"} className="complete-flow-sr-only">
        模型准备在服务启动时完成。请求依次经过请求调度、输入处理、循环生成、输出返回。
        P/D
        分离部署时，输入处理经缓存交接进入循环生成。推测解码是循环生成的可选往返路径。
        请求结束后回收资源，保留可供后续请求复用的缓存。点击任一环节，可查看下方交互演示与实际
        PR。
      </p>
      <div
        className="complete-flow-scroll"
        role="group"
        aria-label="推理流程连接关系"
        aria-describedby={id + "-description"}
        tabIndex={0}
      >
        <div className="complete-flow-canvas">
          <svg
            className="complete-flow-wires"
            viewBox="0 0 880 626"
            aria-hidden="true"
          >
            <defs>
              {[
                ["main", "var(--color-vllm)"],
                ["option", "var(--color-ascend)"],
                ["reuse", "var(--color-paper)"],
              ].map(([key, color]) => (
                <marker
                  key={key}
                  id={id + "-" + key}
                  markerWidth="8"
                  markerHeight="8"
                  refX="7"
                  refY="4"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M0 0 L8 4 L0 8 Z" fill={color} />
                </marker>
              ))}
            </defs>
            <g
              className="complete-flow-main-wire"
              markerEnd={`url(#${id}-main)`}
            >
              <path d="M125 179 V276" />
              <path d="M214 356 H236" />
              <path d="M414 356 H436" />
              <path d="M614 356 H636" />
            </g>
            <g
              className="complete-flow-option-wire"
              markerEnd={`url(#${id}-option)`}
            >
              <path d="M285 276 V179" />
              <path d="M360 179 V204 Q360 218 374 218 H446 Q460 218 460 232 V276" />
              <path d="M489 276 V179" />
              <path d="M561 179 V276" />
            </g>
            <g
              className="complete-flow-reuse-wire"
              markerEnd={`url(#${id}-reuse)`}
            >
              <path d="M814 356 H836 Q850 356 850 370 V528 Q850 542 836 542 H614" />
              <path d="M236 542 H26 Q12 542 12 528 V370 Q12 356 26 356 H36" />
            </g>
          </svg>
          <span className="complete-flow-wire-note complete-flow-ready">
            服务就绪
          </span>
          <span className="complete-flow-wire-note complete-flow-draft">
            提出草稿
          </span>
          <span className="complete-flow-wire-note complete-flow-verify">
            返回结果
          </span>
          <span className="complete-flow-wire-note complete-flow-end">
            请求结束
          </span>
          <span className="complete-flow-wire-note complete-flow-reuse">
            供后续请求使用
          </span>
          {stages.map((stage) => {
            const nAscend = summary?.down.n(stage.key) ?? ascend.get(stage.key) ?? 0;
            const nUpstream = count(stage.key) - nAscend;
            const breakdown = "vLLM " + nUpstream + " · vLLM Ascend " + nAscend;
            const Icon = "icon" in stage ? stage.icon : undefined;
            return (
              <button
                key={stage.key}
                type="button"
                className={`complete-flow-card complete-flow-${stage.kind}`}
                style={{
                  "--flow-x": stage.x + "px",
                  "--flow-y": stage.y + "px",
                  "--flow-w": stage.width + "px",
                  "--flow-h": stage.height + "px",
                } as CSSProperties}
                title={breakdown}
                aria-description={breakdown}
                data-stage={stage.key}
                aria-pressed={selected === stage.key}
                aria-label={`${stage.label}，${count(stage.key)} 个 PR，查看交互演示与实际 PR`}
                onClick={() => onSelect(stage.key)}
              >
                {stage.kind === "resource" ? (
                  <>
                    {Icon && (
                      <Icon
                        className="complete-flow-resource-icon"
                        size={25}
                        aria-hidden
                      />
                    )}
                    <span className="complete-flow-resource-copy">
                      <strong>{stage.label}</strong>
                      <small>{stage.detail}</small>
                    </span>
                    <span className="complete-flow-pr-count">
                      <b>{count(stage.key)}</b>
                      <small>PR</small>
                    </span>
                    <ArrowUpRight size={15} aria-hidden />
                  </>
                ) : (
                  <>
                    <span className="complete-flow-card-top">
                      {"step" in stage ? (
                        <>
                          <span className="complete-flow-step">
                            {stage.step}
                          </span>
                          <span>{stage.term}</span>
                        </>
                      ) : (
                        <>
                          {Icon && <Icon size={16} aria-hidden />}
                          <span>
                            {stage.kind === "startup" ? "启动准备" : "可选优化"}
                          </span>
                          <span className="complete-flow-support-count">
                            {count(stage.key)} PR
                          </span>
                        </>
                      )}
                    </span>
                    <strong className="complete-flow-card-title">
                      {stage.label}
                    </strong>
                    <span className="complete-flow-card-detail">
                      {stage.detail}
                    </span>
                    {stage.kind === "main" && (
                      <span className="complete-flow-card-bottom">
                        <span className="complete-flow-pr-count">
                          <b>{count(stage.key)}</b>
                          <small>PR</small>
                        </span>
                        <ArrowUpRight size={15} aria-hidden />
                      </span>
                    )}
                  </>
                )}
                {count(stage.key) > 0 && (
                  <span className="complete-flow-split" aria-hidden="true">
                    <i style={{ flex: nUpstream }} /><i style={{ flex: nAscend }} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
      <p className="complete-flow-footnote">
        点击环节，查看交互演示与实际 PR；数量随首页来源和日期筛选变化。
        {unplaced > 0 &&
          `另有 ${unplaced} 个 PR 分类待核对，保留在页面总数中。`}
      </p>
    </section>
  );
}
