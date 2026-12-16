import { useId, type CSSProperties } from "react";
import { ArrowLeft, ArrowRight, Check, Database, Layers, Pause, Play, RotateCcw, X } from "lucide-react";
import { inferenceDemos, type DemoStage, type DemoCell } from "./inference-demo-data";
import { useEngine } from "../views/EnginePlayback";
import { StageScene } from "../views/StageScenes";
import { EngineProgress } from "../views/InferenceEngine";
import "./inference-demo.css";

const stateLabels = {
  pending: "待就绪",
  ready: "已有",
  active: "本步处理",
  accepted: "已确认",
  rejected: "不采用",
  released: "已释放占用",
  moved: "已进入执行",
};

export default function InferenceStageDemo({
  stage,
  onSelect,
}: {
  stage: DemoStage;
  onSelect?: (stage: DemoStage) => void;
}) {
  const scenario = inferenceDemos[stage];
  const player = useEngine();
  const step = player?.stage === stage ? player.step : 0;
  const frame = scenario.steps[step];
  const playing = player && !player.paused;
  const id = useId();
  const sceneId = "guide" + id.replace(/[^a-z0-9]/gi, "");

  function renderCell(cell: DemoCell | undefined, index: number) {
    return (
      <span key={index} className="flow-demo-slot">
        <span
          key={cell?.id}
          className="flow-demo-cell"
          role={cell ? "img" : undefined}
          data-state={cell?.state ?? "empty"}
          aria-label={
            cell ? `${cell.state === "pending" ? "" : cell.text + "，"}${stateLabels[cell.state]}` : undefined
          }
          aria-hidden={!cell ? true : undefined}
        >
          {cell?.state === "accepted" && <Check size={13} aria-hidden />}
          {cell?.state === "rejected" && <X size={13} aria-hidden />}
          <span>{cell?.state === "pending" ? "—" : (cell?.text ?? "\u00a0")}</span>
        </span>
      </span>
    );
  }

  return (
    <div className="flow-demo" data-stage={stage} data-playback={playing ? "playing" : "paused"}>
      <p className="flow-demo-context">
        <strong>流程示意</strong>
        {scenario.context}
      </p>
      <div className="flow-demo-steps" role="group" aria-label="演示步骤">
        {scenario.steps.map((item, index) => (
          <button
            key={item.title}
            type="button"
            aria-current={index === step ? "step" : undefined}
            aria-controls={id + "-scene"}
            aria-describedby={index === step ? id + "-caption" : undefined}
            onClick={() => player?.seek(index)}
            data-state={index === step ? "active" : index < step ? "done" : "pending"}
          >
            <span className="flow-demo-number">
              {index < step ? <Check size={14} aria-label="已查看" /> : index + 1}
            </span>
            <span className="guide-step">
              <strong>{item.title}</strong>
            </span>
          </button>
        ))}
        <p className="guide-caption" id={id + "-caption"}>
          {scenario.steps.map((entry, index) => (
            <span key={entry.title} aria-hidden={step !== index}>
              {entry.explanation}
            </span>
          ))}
        </p>
      </div>
      <div id={id + "-scene"} className="flow-demo-scene" role="group" aria-label={frame.title}>
        {player?.docked && player.stage === stage ? (
          <svg
            className="reader-engine"
            ref={player.setReader}
            role="img"
            aria-label={frame.explanation}
            viewBox="0 0 620 170"
          >
            <StageScene stage={stage} id={sceneId} />
          </svg>
        ) : (
          <div className="flow-demo-board">
            {scenario.lanes.map((label, lane) => {
              const slots = Math.max(...scenario.steps.map((item) => item.rows[lane].cells.length));
              const Icon = label.includes("KV") || label.includes("缓存") ? Database : Layers;
              return (
                <div className="flow-demo-lane" key={label}>
                  <div className="flow-demo-lane-heading">
                    <Icon size={16} aria-hidden />
                    <strong>{label}</strong>
                  </div>
                  <div className="flow-demo-cells" style={{ "--slots": slots } as CSSProperties}>
                    {Array.from({ length: slots }, (_, index) => renderCell(frame.rows[lane].cells[index], index))}
                  </div>
                  <span className="flow-demo-lane-status">{frame.rows[lane].status}</span>
                  {lane < 2 && <ArrowRight className="flow-demo-connector" size={18} aria-hidden />}
                </div>
              );
            })}
          </div>
        )}
        <EngineProgress />
      </div>
      <div className="flow-demo-controls">
        <button type="button" className="flow-demo-play" onClick={player?.toggle}>
          {playing ? <Pause size={15} aria-hidden /> : <Play size={15} aria-hidden />}
          {playing ? "暂停" : "播放"}
        </button>
        <div className="flow-demo-seek">
          <button
            type="button"
            aria-label="上一步"
            title="上一步"
            disabled={step === 0}
            onClick={() => player?.seek(step - 1)}
          >
            <ArrowLeft size={15} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="下一步"
            title="下一步"
            disabled={step === scenario.steps.length - 1}
            onClick={() => player?.seek(step + 1)}
          >
            <ArrowRight size={15} aria-hidden />
          </button>
          <button type="button" aria-label="重播" title="重播" onClick={player?.replay}>
            <RotateCcw size={15} aria-hidden />
          </button>
        </div>
        <span className="flow-demo-position">
          {step + 1} / {scenario.steps.length}
        </span>
      </div>
      <div className="guide-result">
        <p>{scenario.result}</p>
        <p>{scenario.note}</p>
      </div>
      <div className="guide-more">
        <a href={scenario.reference.url} target="_blank" rel="noreferrer">
          {scenario.reference.label} ↗
        </a>
        {onSelect && (
          <button type="button" onClick={() => onSelect(scenario.next.stage)}>
            {scenario.next.action ?? "继续看"}：{scenario.next.label}
            <ArrowRight size={15} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}
