import { memo, useId, useLayoutEffect, useRef } from "react";
import { Pause, Play, RotateCcw } from "lucide-react";
import { inferenceDemos } from "../pages/inference-demo-data";
import { Materials, TokenBuses, Processor } from "./EngineParts";
import { useEngine } from "./EnginePlayback";
import { StageScene } from "./StageScenes";
import "./inference-engine.css";

const Scene = memo(function Scene({ id }: { id: string }) {
  return (
    <>
      <Materials id={id} />
      <rect width="620" height="220" className="engine-land" fill={`url(#${id}land)`} />
      <TokenBuses id={id} />
      <g className="unit-motion">
        <g className="stage-unit">
          <Processor id={id} />
        </g>
      </g>
      <g className="engine-marks">
        <text x="37" y="44">
          INPUT TOKENS
        </text>
        <text x="489" y="44">
          OUTPUT
        </text>
        <path d="M389 141 L435 199 H472" fill="none" stroke="currentColor" strokeWidth=".8" />
        <circle cx="389" cy="141" r="2.5" fill="currentColor" />
        <text x="480" y="202">
          KV CACHE
        </text>
      </g>
    </>
  );
});

export function EngineProgress() {
  return (
    <div className="engine-progress" aria-hidden>
      <i />
    </div>
  );
}

export default function InferenceEngine({ name }: { name?: string }) {
  const id = "engine" + useId().replace(/[^a-z0-9]/gi, "");
  const { stage, paused, toggle, replay, setHero, step } = useEngine()!;
  const ordinal = stage ? Object.keys(inferenceDemos).indexOf(stage) + 1 : 0;
  const action = paused ? "播放推理引擎动画" : "暂停推理引擎动画";
  const root = useRef<HTMLDivElement>(null);
  const prevUnits = useRef<DOMRect[]>([]);
  useLayoutEffect(() => {
    const svg = root.current?.querySelector("svg");
    if (!svg || !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) return;
    const prev = prevUnits.current;
    // Reposition the physical processors when splitting or joining instances.
    // Keep all data motion on the SVG clock so pausing also freezes packets.
    const units = Array.from(svg.querySelectorAll<SVGGElement>(".stage-unit"));
    const area = svg.getBoundingClientRect();
    // Store local coordinates so scrolling cannot offset a transition.
    const boxes = units.map((unit) => {
      const box = unit.getBoundingClientRect();
      return new DOMRect(box.x - area.x, box.y - area.y, box.width, box.height);
    });
    prevUnits.current = boxes;
    if (!prev.length || paused) return;
    units.forEach((unit, i) => {
      const start = prev[i] ?? prev[0],
        end = boxes[i];
      if (!end.width) return;
      const dx = start.x + start.width / 2 - end.x - end.width / 2;
      const dy = start.y + start.height / 2 - end.y - end.height / 2;
      const scale = start.width / end.width;
      const factor = svg.getScreenCTM?.()?.a || 1;
      unit.parentElement?.animate?.(
        [{ transform: `translate(${dx / factor}px,${dy / factor}px) scale(${scale})` }, { transform: "none" }],
        { duration: 410, easing: "cubic-bezier(.2,.7,.14,1)" },
      );
    });
  }, [stage]);
  return (
    <div ref={root} className="inference-engine" data-stage={stage ?? undefined}>
      <svg
        viewBox={stage ? "0 0 620 170" : "0 0 620 220"}
        ref={setHero}
        role="img"
        aria-label={
          stage
            ? `推理引擎示意图，${name}，${inferenceDemos[stage].purpose}`
            : "推理引擎示意图，输入 token 经过计算层，更新 KV 缓存并生成输出"
        }
      >
        {stage ? <StageScene key={stage} id={id} stage={stage} /> : <Scene id={id} />}
      </svg>
      <button type="button" aria-label={action} title={action} onClick={toggle}>
        {paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
      </button>
      {stage && (
        <>
          <div className="engine-caption">
            <span>0{ordinal} / 08</span>
            <strong>{name}</strong>
            <span key={stage + step} className="engine-phase">
              {inferenceDemos[stage].steps[step].title}
            </span>
          </div>
          <button
            type="button"
            className="engine-replay"
            aria-label="重新演示当前环节"
            title="重新演示当前环节"
            onClick={replay}
          >
            <RotateCcw size={14} aria-hidden />
          </button>
          <EngineProgress />
        </>
      )}
    </div>
  );
}
