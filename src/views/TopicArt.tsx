import { useId } from "react";

type Ink = "blue" | "violet" | "ice";
type Diagram = "draft" | "cache" | "transfer";

function Prism({ id, ink, x, y, size = 22, depth = 15, className }: {
  id: string; ink: Ink; x: number; y: number; size?: number; depth?: number; className?: string;
}) {
  const s = size, h = size * 0.5, d = depth;
  return (
    <g transform={`translate(${x} ${y})`}>
      <g className={className} strokeLinejoin="round" strokeWidth=".85">
        <path d={`M${-s} 0V${d}L0 ${h + d}L${s} ${d}V0Z`} fill={`url(#${id}-${ink})`} stroke="currentColor" />
        <path d={`M0 ${h}V${h+d}L${s} ${d}V0Z`} fill="#132eba" opacity={ink === "ice" ? ".12" : ".36"} />
        <path d={`M0 ${-h}L${s} 0L0 ${h}L${-s} 0Z`} fill={`url(#${id}-${ink})`} stroke="currentColor" />
        <path d={`M${-s} 0L0 ${h}L${s} 0M0 ${h}V${h+d}`} fill="none" stroke="white" opacity=".86" />
        <path d={`M0 ${-h+3}L${s-6} 0L0 ${h-3}L${-s+6} 0Z`} fill="none" stroke="white" opacity=".54" />
      </g>
    </g>
  );
}

function Draft({ id }: { id: string }) {
  const branches = ["M45 112H75C114 112 98 69 149 69H174", "M45 112H75C114 112 98 155 149 155H174",
    "M174 69C232 69 226 34 285 34H340", "M174 69C232 69 226 101 285 101H340",
    "M174 155C233 155 225 177 285 177H340"];
  return (
    <>
      {branches.map((path, i) => (
        <g key={path} fill="none" stroke="currentColor">
          <path d={path} opacity=".24" strokeWidth="5" />
          <path d={path} strokeWidth="1.25" strokeDasharray={i === 0 || i === 3 ? undefined : "3 4"} />
          {(i === 0 || i === 3) && <path d={path} className="art-route" stroke="#1467ff" strokeWidth="3" />}
        </g>
      ))}
      <Prism id={id} x={45} y={103} ink="blue" size={29} depth={23} />
      <Prism id={id} x={174} y={146} ink="ice" size={26} depth={21} />
      <Prism id={id} x={174} y={60} ink="blue" size={26} depth={21} className="art-lift" />
      <Prism id={id} x={340} y={26} ink="ice" />
      <Prism id={id} x={340} y={94} ink="violet" size={26} depth={21} className="art-verify" />
      <Prism id={id} x={340} y={169} ink="ice" />
    </>
  );
}

function Cache({ id }: { id: string }) {
  return (
    <g transform="translate(200 95)">
      <Prism id={id} x={0} y={9} ink="ice" size={161} depth={10} />
      {Array.from({ length: 5 }, (_, row) => Array.from({ length: 5 }, (_, col) => {
        const hot = row === 2 || col === 2 && row < 2;
        return (
          <Prism key={row + "-" + col} id={id} x={30 * (col - row)} y={15 * (row + col - 4) - (hot ? 24 : 8)}
            ink={hot ? row === col ? "violet" : "blue" : "ice"} size={26} depth={hot ? 28 : 13}
            className={hot ? col % 2 ? "art-lift" : "art-verify" : ""} />
        );
      }))}
    </g>
  );
}

function Transfer({ id }: { id: string }) {
  return (
    <>
      {[-14, 0, 14].map((offset, i) => (
        <g key={i} transform={`translate(0 ${offset})`} fill="none" stroke="currentColor">
          <path d="M90 140C220 140 180 84 310 84" strokeWidth="2" opacity=".6" />
          <path d="M90 140C220 140 180 84 310 84" className="art-route" strokeWidth="3" stroke={i === 1 ? "#3ec5fc" : "#7366ff"} />
        </g>
      ))}
      {[0, 1].map(i => (
        <g key={i} transform={`translate(${90 + i * 220} ${134 - i * 56})`}>
          <Prism id={id} x={0} y={8} size={78} depth={11} ink="ice" />
          <Prism id={id} x={0} y={-10} size={74} depth={10} ink={i ? "violet" : "blue"} />
          <g className={i ? "art-verify" : "art-lift"}>
            <Prism id={id} x={0} y={-28} size={68} depth={9} ink="ice" />
            {Array.from({ length: 16 }, (_, n) => {
              const row = n >> 2, col = n % 4;
              return <Prism id={id} key={n} x={(col-row)*13} y={(row+col-3)*6.5-31} size={12}
                depth={2} ink={i ? "violet" : "blue"} />;
            })}
          </g>
        </g>
      ))}
    </>
  );
}

export function TopicArt({ kind }: { kind: Diagram }) {
  const id = "figure" + useId().replace(/[^a-z0-9]/gi, "");
  const palette = { blue: ["#a9ebff", "#2363ff", "#1b39db"], ice: ["#fff", "#d2e7ff", "#90b9fa"], violet: ["#e3ceff","#956bff","#5047dd"] };
  return (
    <div className={"topic-plate plate-" + kind} aria-hidden="true">
      <svg className="research-mark" viewBox="0 0 400 220" fill="none">
        <defs>
          {Object.entries(palette).map(([ink, colors]) => (
            <linearGradient id={id + "-" + ink} key={ink} x2=".7" y2="1">
              {colors.map((color, i) => <stop key={color} offset={i * .5} stopColor={color} />)}
            </linearGradient>
          ))}
        </defs>
        <g stroke="currentColor" opacity=".28" strokeWidth=".65">
          {Array.from({ length: 21 }, (_, i) => (
            <path key={i} d={`M0 ${i*22-200}l400 200 M0 ${i*22}l400 -200`} />
          ))}
        </g>
        {kind === "draft" ? <Draft id={id} /> : kind === "cache" ? <Cache id={id} /> : <Transfer id={id} />}
      </svg>
    </div>
  );
}

export function PracticeArt() {
  return (
    <svg className="practice-art" viewBox="0 0 500 180" aria-hidden="true" fill="none">
      {Array.from({ length: 25 }, (_, i) => {
        const y = 22 + i * 5.6;
        const path = `M26 ${y} C172 ${y},167 ${220 - y * 1.5},250 90 S360 ${185-y},474 ${185-y}`;
        return (
          <g key={i} stroke={i < 12 ? "var(--rblue)" : "var(--rviolet)"}>
            <path d={path} strokeWidth={i % 4 ? ".8" : "1.5"} opacity={i % 4 ? ".34" : ".8"} />
            {i % 4 === 0 && <path d={path} className="art-route" strokeWidth="3" />}
            <circle cx="26" cy={y} r="2" />
            <circle cx="474" cy={185-y} r="2" />
          </g>
        );
      })}
    </svg>
  );
}
