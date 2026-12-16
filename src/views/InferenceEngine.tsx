import { memo, useId, useRef } from "react";
import { Pause, Play } from "lucide-react";
import { Materials, Processor, TokenBuses } from "./EngineParts";
import { useCoverPlayback } from "./EnginePlayback";
import { useEngineDust } from "./EngineDust";
import "./inference-engine.css";

// Fine, tilted orbital paths frame the chip. All motion uses the cover SVG
// clock, including the points of light travelling along these paths.
function Orbits() {
  return (
    <g fill="none" className="engine-orbits">
      {Array.from({ length: 23 }, (_, i) => {
        const t = i / 22;
        const a = t * Math.PI;
        const rx = 143 + 135 * Math.sin(a);
        const ry = 60 + 41 * Math.cos(1.55 * a) ** 2;
        const x = (310 + 12 * Math.cos(a)).toFixed(2);
        const y = (110 - 6 * Math.sin(2 * a)).toFixed(2);
        return (
          <g key={i} transform={`translate(${x} ${y}) rotate(${(-25 + 44 * t).toFixed(2)})`}>
            <ellipse
              rx={rx}
              ry={ry}
              stroke="currentColor"
              strokeWidth={i % 7 === 0 ? 0.95 : 0.59}
              strokeDasharray={i % 6 === 0 ? "1.4 4" : undefined}
              opacity={0.16 + 0.16 * Math.sin(a) ** 2}
            />
            {i % 4 === 1 && (
              <g>
                <animateMotion
                  path={`M${-rx},0A${rx},${ry} 0 1 0 ${rx},0A${rx},${ry} 0 1 0 ${-rx},0`}
                  dur={`${20 + i * 0.48}s`}
                  begin={`-${i * 2.07}s`}
                  repeatCount="indefinite"
                />
                <circle r={i % 8 === 1 ? 2.2 : 1.65} fill="currentColor" />
                <circle r="4.2" stroke="currentColor" strokeWidth=".75" opacity=".27" />
              </g>
            )}
          </g>
        );
      })}
    </g>
  );
}

const Scene = memo(function Scene({ id }: { id: string }) {
  return (
    <>
      <Materials id={id} />
      <rect width="620" height="220" className="engine-land" fill={`url(#${id}land)`} />
      <Orbits />
      <TokenBuses id={id} />
      <Processor id={id} />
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

export default function InferenceEngine() {
  const id = "engine" + useId().replace(/[^a-z0-9]/gi, "");
  const { surface, paused, toggle } = useCoverPlayback();
  const dust = useRef<HTMLCanvasElement>(null);
  useEngineDust(surface, dust, paused);
  const action = paused ? "播放推理引擎动画" : "暂停推理引擎动画";
  return (
    <div className="inference-engine">
      <svg
        viewBox="0 0 620 220"
        ref={surface}
        role="img"
        aria-label="推理引擎示意图，输入 token 经过计算层，更新 KV 缓存并生成输出"
      >
        <Scene id={id} />
      </svg>
      <canvas className="engine-dust" ref={dust} aria-hidden="true" />
      <button type="button" aria-label={action} title={action} onClick={toggle}>
        {paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
      </button>
    </div>
  );
}
