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

function Inks({ id }: { id: string }) {
  const palette = { blue: ["#a9ebff", "#2363ff", "#1b39db"], ice: ["#fff", "#d2e7ff", "#90b9fa"], violet: ["#e3ceff","#956bff","#5047dd"] };
  return (
    <defs>
      {Object.entries(palette).map(([ink, colors]) => (
        <linearGradient id={id + "-" + ink} key={ink} x2=".7" y2="1">
          {colors.map((color, i) => <stop key={color} offset={i * .5} stopColor={color} />)}
        </linearGradient>
      ))}
    </defs>
  );
}

export function TopicArt({ kind }: { kind: Diagram }) {
  const id = "figure" + useId().replace(/[^a-z0-9]/gi, "");
  return (
    <div className={"topic-plate plate-" + kind} aria-hidden="true">
      <svg className="research-mark" viewBox="0 0 400 220" fill="none">
        <Inks id={id} />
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

type Block = [x: number, y: number, size: number, depth: number, ink: Ink];
const symbols = {
  // A selected cache block, a profiler timeline and two connected instances.
  cache: [[50,48,41,6,"ice"],[50,28,18,16,"blue"],[30,37,18,17,"ice"],[70,27,18,27,"violet"],[50,48,18,16,"blue"]],
  profiler: [[50,53,41,6,"ice"],[24,39,10,10,"ice"],[37,32,10,24,"violet"],[50,19,10,43,"blue"],[63,41,10,15,"ice"],[76,22,10,27,"violet"]],
  transfer: [[75,28,21,10,"ice"],[75,17,21,7,"violet"],[25,57,21,10,"ice"],[25,46,21,7,"blue"]],
  experts: [[50,42,43,7,"ice"],[50,16,15,11,"ice"],[23,31,15,11,"violet"],[77,31,15,11,"blue"],[50,24,18,21,"blue"],[50,51,15,11,"ice"]],
  parallel: [[50,49,40,6,"ice"],[50,22,17,14,"violet"],[30,34,17,12,"blue"],[70,34,17,12,"blue"],[50,46,17,12,"ice"]],
  reload: [[50,50,38,9,"blue"],[50,35,38,8,"ice"],[50,19,38,8,"violet"]],
  routing: [[24,23,15,14,"ice"],[76,23,15,14,"violet"],[50,49,22,17,"blue"]],
  chip: [[50,45,41,9,"ice"],[50,37,36,6,"blue"],[50,29,32,5,"ice"],[50,19,23,9,"blue"]],
  scheduling: [[50,50,39,8,"ice"],[29,28,16,16,"blue"],[50,39,16,16,"violet"],[71,49,16,16,"blue"]],
  memory: [[50,48,40,10,"violet"],[50,35,34,10,"ice"],[50,22,26,10,"blue"],[50,11,14,10,"ice"]],
} satisfies Record<string, Block[]>;

export type ModSymbol = keyof typeof symbols;

// Reuse one set of miniature illustrations across all plugins, including the wraparound.
export function ModSymbols({ id }: { id: string }) {
  return (
    <svg width="0" height="0" aria-hidden="true" style={{ position: "absolute" }}>
      <Inks id={id} />
      {Object.entries(symbols).map(([name, blocks]) => (
        <symbol key={name} id={id + "-" + name} viewBox="0 0 100 82">
          {name === "routing" && <path d="M24 34L50 50L76 34" stroke="#7199ff" strokeWidth="2" fill="none" />}
          {name === "transfer" && [-5, 0, 5].map(y => (
            <path key={y} d="M25 55C68 55 32 26 75 26" transform={`translate(0 ${y})`} stroke="#7199ff" strokeWidth="1.6" fill="none" />
          ))}
          {blocks.map(([x,y,size,depth,ink], i) => (
            <Prism key={i} id={id} x={x} y={y} size={size} depth={depth} ink={ink} />
          ))}
        </symbol>
      ))}
    </svg>
  );
}
