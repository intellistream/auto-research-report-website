import { useId } from "react";
import "./topic-art.css";

type Diagram = "draft" | "cache" | "transfer";

const range = (length: number) => Array.from({ length }, (_, i) => i);

// A tree of draft tokens. Only one continuous path survives verification.
const levels = [
  [112], [76, 152], [46, 105, 153, 185], [33, 65, 92, 138, 162, 193],
  [27, 53, 76, 113, 147, 178, 200], [25, 45, 66, 86, 124, 155, 182, 200],
];
const parent = [[], [0, 0], [0, 0, 1, 1], [0, 0, 1, 1, 2, 3],
  [0, 1, 2, 2, 3, 4, 5], [0, 1, 2, 2, 3, 4, 5, 6]];
const accepted = [0, 0, 1, 2, 3, 4];
const stepX = (i: number) => 40 + i * 63;
function branch(i: number, j: number, bend: number) {
  const start = levels[i - 1][parent[i][j]];
  const end = levels[i][j];
  const x = stepX(i - 1), nextX = stepX(i);
  return `M${x} ${start} C${x + 30 + bend} ${start} ${nextX - 30 + bend} ${end} ${nextX} ${end}`;
}
function Draft() {
  return <>
    <g className="draft-options">
      <path d={levels.flatMap((ys, i) => ys.map((_, j) => j === accepted[i] ? "" : branch(i, j, 0))).join(" ")}
        stroke="currentColor" opacity=".67" strokeWidth="1.4" />
      {levels.map((ys, i) => ys.map((y, j) => j !== accepted[i] && (
        <circle key={i + "-" + j} cx={stepX(i)} cy={y} r={i < 4 ? 4.6 : 3.4}
          fill="var(--sheet)" stroke="currentColor" strokeWidth="1.6" />
      )))}
    </g>
    {accepted.slice(1).map((j, n) => (
      <g key={n} stroke="var(--print)" className="draft-step">
        {[-20, -12, 12, 20].map(d => (
          <path key={d} d={branch(n + 1, j, d)} opacity=".45" strokeWidth=".85" />
        ))}
        <path d={branch(n + 1, j, 0)} strokeWidth="3" />
      </g>
    ))}
    {accepted.map((j, i) => (
      <circle key={i} cx={stepX(i)} cy={levels[i][j]} r={i === 5 ? 13 : 8}
        fill="var(--print)" stroke="var(--sheet)" strokeWidth="2.5" className="draft-node" />
    ))}
    <g className="draft-confirm">
      <circle cx="355" cy="124" r="16" stroke="var(--print)" />
      <path d="M350 124l3.3 3.5 6.8-7.3" stroke="var(--sheet)" strokeWidth="2.3" />
    </g>
  </>;
}

// Each request reads the same cached prefix and continues with its own suffix.
function Cache({ hatch }: { hatch: string }) {
  return <>
    <g stroke="currentColor" strokeWidth="1.1">
      <path d="M37 81v-6h105v6 M37 143v6h105v-6" />
    </g>
    {[46, 112, 178].map((y, row) => (
      <g className="cache-row" key={y}>
        {range(7).map(i => {
          const dy = (i - 3) * 2.6;
          return <path key={i} d={`M147 ${112 + dy} C199 ${112 + dy} 185 ${y + dy} 240 ${y + dy}`}
            stroke={row === 1 ? "currentColor" : "var(--print)"} opacity={1 - Math.abs(i - 3) * .16} strokeWidth="1.2" />;
        })}
        {range([4, 5, 3][row]).map(i => (
          <rect key={i} x={246 + i * 25} y={y - 10} width="20" height="20" rx="1.5"
            stroke="currentColor" strokeWidth="1.25"
            fill={(i + row) % 3 === 0 ? "currentColor" : "url(#" + hatch + ")"} />
        ))}
      </g>
    ))}
    <g className="cache-prefix">
      {range(5).map(i => (
        <g key={i} fill="var(--print)">
          <rect x={37 + i * 22} y="89" width="17" height="46" rx="1" />
          <path d={`M${37 + i * 22} 103h17m-17 18h17`} stroke="var(--sheet)" strokeWidth="1.5" />
        </g>
      ))}
    </g>
  </>;
}

// Dot density distinguishes the parallel prefill side from incremental decode.
function Transfer({ left, right }: { left: string; right: string }) {
  return <>
    <defs>
      <pattern id={left} width="7" height="7" patternUnits="userSpaceOnUse" x="2" y="0">
        <circle cx="3.5" cy="3.5" r="2.55" fill="currentColor" />
      </pattern>
      <pattern id={right} width="10" height="10" patternUnits="userSpaceOnUse" x="3" y="2">
        <circle cx="5" cy="5" r="2.75" fill="var(--print)" />
      </pattern>
    </defs>
    <circle cx="89" cy="112" r="60" fill={"url(#" + left + ")"} />
    <circle cx="311" cy="112" r="60" fill={"url(#" + right + ")"} />
    {[-1, 1].map(dir => (
      <g key={dir} stroke="var(--print)" strokeWidth="1.1">
        {range(9).map(i => {
          const offset = dir * (12 + i * 5.8);
          // Join just outside each field, keeping the dots clear at phone sizes.
          const x = 89 + Math.sqrt(64 ** 2 - offset ** 2);
          const y = 112 + offset;
          const mid = 112 + dir * (12 + i * 2.35);
          return <path key={i} opacity={1 - i * .044}
            d={`M${x} ${y} C165 ${y} 162 ${mid} 200 ${mid} S235 ${y} ${400 - x} ${y}`} />;
        })}
      </g>
    ))}
    <path d="M154 112H245m-7 -6 7 6-7 6" stroke="currentColor" strokeWidth="2" />
    {[179, 200, 221].map(x => <rect key={x} x={x - 7} y="105" width="14" height="14"
      className="kv-packet" fill="var(--print)" stroke="var(--sheet)" strokeWidth="2" />)}
  </>;
}

const figure = { draft: "01", cache: "02", transfer: "03" };
export function TopicArt({ kind }: { kind: Diagram }) {
  const id = "plate" + useId().replace(/[^a-z0-9]/gi, "");
  return (
    <div className={"topic-plate plate-" + kind} aria-hidden="true">
      <svg className="research-mark" viewBox="0 0 400 224" fill="none" focusable="false">
        <defs>
          <pattern id={id} width="12" height="12" patternUnits="userSpaceOnUse">
            <circle cx="6" cy="6" r=".7" fill="currentColor" opacity=".15" />
          </pattern>
          {kind === "cache" && <pattern id={id + "h"} width="5" height="5" patternUnits="userSpaceOnUse">
            <path d="M-1 1l2-2M0 5l5-5M4 6l2-2" stroke="currentColor" strokeWidth="1.2" />
          </pattern>}
        </defs>
        <rect width="400" height="224" fill={"url(#" + id + ")"} />
        <text x="17" y="24" fill="currentColor" letterSpacing="1.1">FIG. {figure[kind]}</text>
        {kind === "draft" ? <Draft /> : kind === "cache" ? <Cache hatch={id + "h"} />
          : <Transfer left={id + "p"} right={id + "d"} />}
      </svg>
    </div>
  );
}
