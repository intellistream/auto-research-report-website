import { useId } from "react";
import { ArrowLeft, ArrowRight, Check, Pause, Play, RotateCcw } from "lucide-react";
import { inferenceDemos, type DemoStage } from "./inference-demo-data";
import { useStagePlayback } from "../views/EnginePlayback";
import { StageScene } from "../views/StageScenes";
import "./inference-demo.css";

export default function InferenceStageDemo({
  stage,
  onSelect,
}: {
  stage: DemoStage;
  onSelect?: (stage: DemoStage) => void;
}) {
  const scenario = inferenceDemos[stage];
  const { step, paused, surface, toggle, seek, replay } = useStagePlayback();
  const frame = scenario.steps[step];
  const playing = !paused;
  const id = useId();
  const sceneId = "guide" + id.replace(/[^a-z0-9]/gi, "");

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
            onClick={() => seek(index)}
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
        <svg className="reader-engine" ref={surface} role="img" aria-label={frame.explanation} viewBox="0 0 620 170">
          <StageScene stage={stage} id={sceneId} />
        </svg>
        <div className="engine-progress" aria-hidden>
          <i />
        </div>
      </div>
      <div className="flow-demo-controls">
        <button type="button" className="flow-demo-play" onClick={toggle}>
          {playing ? <Pause size={15} aria-hidden /> : <Play size={15} aria-hidden />}
          {playing ? "暂停" : "播放"}
        </button>
        <div className="flow-demo-seek">
          <button
            type="button"
            aria-label="上一步"
            title="上一步"
            disabled={step === 0}
            onClick={() => seek(step - 1)}
          >
            <ArrowLeft size={15} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="下一步"
            title="下一步"
            disabled={step === scenario.steps.length - 1}
            onClick={() => seek(step + 1)}
          >
            <ArrowRight size={15} aria-hidden />
          </button>
          <button type="button" aria-label="重播" title="重播" onClick={replay}>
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
