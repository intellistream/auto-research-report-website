// Orthographic projection of a square compute plane: (u,v,z) -> (u-v, .43(u+v)-z).
// Paint the back planes and buses first so packets disappear behind the processor.
export const planes = [
  { y: 159, tone: "base" },
  { y: 126, tone: "cache" },
  { y: 90, tone: "compute" },
  { y: 52, tone: "lid" },
] as const;
// In SVG units, shared by the cover planes and their particle origins.
export const planeLift = (index: number) => ((planes.length - 1) / 2 - index) * 17 + 2;

const buses = [
  "M5 67 H103 Q111 67 118 70 L199 105 H264",
  "M0 105 H105 Q112 105 119 108 L183 135 H262",
  "M28 150 H135 Q142 150 149 153 L206 177 H221 L262 159",
  "M368 109 L451 73 Q458 70 465 70 H615",
  "M372 139 L430 114 Q437 111 444 111 H620",
  "M371 166 L402 179 H440 Q447 179 454 176 L513 151 H604",
];
const cycle = "9s";
const indices = (n: number) => Array.from({ length: n }, (_, i) => i);

export function Materials({ id }: { id: string }) {
  const gradients = {
    base: ["#b1c9f9", "#f6faff", "#9cb9fa"],
    cache: ["#5796f8", "#bfdfff", "#7185ff"],
    compute: ["#3159ee", "#76c5ff", "#4646ef"],
    lid: ["#f7fcff", "#c1e0ff", "#f0f6ff"],
    silver: ["#b2c8f2", "#f9fcff", "#92b3f4", "#f0f7ff", "#789dea", "#c9ddff"],
    blue: ["#193bcc", "#509aff", "#1165f2", "#87ceff", "#393eea", "#2026ba"],
    chip: ["#1645e2", "#4a8dff", "#1232c6"],
  };
  return (
    <defs>
      {Object.entries(gradients).map(([name, stops]) => (
        <linearGradient id={id + name} key={name} x2="100%" y2={stops.length > 3 ? "0%" : "65%"}>
          {stops.map((color, i) => (
            <stop key={i} offset={i / (stops.length - 1)} stopColor={color} />
          ))}
        </linearGradient>
      ))}
      <radialGradient id={id + "shadow"}>
        <stop stopColor="#335ede" stopOpacity=".32" />
        <stop offset="1" stopColor="#5072ff" stopOpacity="0" />
      </radialGradient>
      <linearGradient id={id + "wire"}>
        <stop stopColor="#8daaf2" stopOpacity="0" />
        <stop offset=".19" stopColor="#7094f2" stopOpacity=".68" />
        <stop offset=".5" stopColor="#4567f9" />
        <stop offset=".85" stopColor="#7094f2" stopOpacity=".65" />
        <stop offset="1" stopColor="#8daaf2" stopOpacity="0" />
      </linearGradient>
      <pattern id={id + "mesh"} width="10" height="10" patternUnits="userSpaceOnUse">
        <path d="M10 0H0V10" fill="none" stroke="#6596f9" strokeOpacity=".52" strokeWidth=".65" />
      </pattern>
      <pattern id={id + "land"} width="72" height="31" patternUnits="userSpaceOnUse">
        <path d="M0 0L72 31M0 31L72 0" fill="none" stroke="currentColor" strokeWidth=".55" />
        <circle cx="36" cy="15.5" r="1.05" fill="currentColor" />
      </pattern>
      <g id={id + "token"} stroke="#bcdcff" strokeWidth=".7" strokeLinejoin="round">
        <path d="M-10 -9L0 -4.7V6L-10 1.7Z" fill="#407efa" />
        <path d="M10 -9L0 -4.7V6L10 1.7Z" fill="#273fd5" />
        <path d="M-10 -9L0 -13.3L10 -9L0 -4.7Z" fill="#93ceff" />
      </g>
    </defs>
  );
}

export function TokenBuses({ id }: { id: string }) {
  return (
    <>
      <g fill="none" stroke={`url(#${id}wire)`} strokeWidth="1.15">
        {buses.map((d) => (
          <g key={d}>
            <path d={d} />
            <path d={d} transform="translate(0 5)" strokeWidth=".65" opacity=".56" />
          </g>
        ))}
      </g>
      {buses.map((d, i) => {
        const input = i < 3;
        // Stagger the three lanes and keep a smaller packet in flight
        // while the large batch is being processed.
        const arrival = [1.15, 2.1, 0.42, 4.3, 5.35, 3.46][i];
        return (
          <g key={i}>
            {[0, 1, 2].map((packet) => {
              const scale = [1.08, 0.7, 0.54][packet];
              const offset = arrival + (input ? -1 : 1) * [0, 0.66, 4.0][packet];
              const begin = `${-((offset + 9) % 9)}s`;
              return (
                <g key={packet} opacity={[1, 0.75, 0.5][packet]}>
                  <g>
                    <animateMotion
                      path={d}
                      dur={cycle}
                      begin={begin}
                      calcMode="linear"
                      keyTimes="0;.52;1"
                      keyPoints="0;1;1"
                      repeatCount="indefinite"
                    />
                    <animate
                      attributeName="opacity"
                      dur={cycle}
                      begin={begin}
                      repeatCount="indefinite"
                      keyTimes="0;.065;.455;.52;1"
                      values="0;1;1;0;0"
                    />
                    <use href={"#" + id + "token"} transform={`scale(${scale}) translate(0 -5)`} />
                  </g>
                </g>
              );
            })}
          </g>
        );
      })}
    </>
  );
}

export function Processor({ id, demo = false, load = false }: { id: string; demo?: boolean; load?: boolean }) {
  return (
    <>
      <ellipse cx="310" cy="177" rx="137" ry="36" fill={`url(#${id}shadow)`} />
      {planes.map(({ y, tone }, index) => {
        const glass = tone === "base" || tone === "lid";
        const paint = (material: string) => `url(#${id}${material})`;
        return (
          <g
            key={tone}
            transform={`translate(310 ${y})`}
            style={demo ? undefined : { translate: `0 calc(var(--unfold, 0) * ${planeLift(index)}px)` }}
          >
            {!demo && (
              <animateTransform
                attributeName="transform"
                type="translate"
                additive="sum"
                values={`0 0;0 ${-1.4 - index * 0.65};0 0`}
                calcMode="spline"
                keyTimes="0;.5;1"
                keySplines=".4 0 .6 1;.4 0 .6 1"
                dur="6s"
                repeatCount="indefinite"
              />
            )}
            {load && (
              <>
                <animateTransform
                  attributeName="transform"
                  type="translate"
                  additive="sum"
                  values="0 -16;0 -16;0 0;0 0"
                  dur={cycle}
                  repeatCount="indefinite"
                  keyTimes={`0;${0.06 + index * 0.06};${0.15 + index * 0.06};1`}
                />
                <animate
                  attributeName="opacity"
                  values=".18;.18;1;1"
                  dur={cycle}
                  repeatCount="indefinite"
                  keyTimes={`0;${0.06 + index * 0.06};${0.15 + index * 0.06};1`}
                />
              </>
            )}
            {!demo && index > 0 && (
              <g className="engine-bridges" fill="none">
                {[-1, 1].map((side) => (
                  <g key={side} transform={`scale(${side} 1)`}>
                    {[0, 1, 2, 3, 4, 5].map((lane) => {
                      const x = 48 + lane * 8;
                      const start = 51 - x * 0.43;
                      return (
                        <g key={lane} transform={`translate(${x} ${start})`}>
                          <path d="M0 0v32" stroke="#5284ff" strokeOpacity=".55" strokeDasharray="1.8 2" />
                          <circle r="1.4" fill="#48caff" stroke="#fff" strokeWidth=".5">
                            <animate attributeName="cy" values="2;30" dur="1.7s"
                              begin={`-${(lane * 0.27 + index * 0.45).toFixed(2)}s`} repeatCount="indefinite" />
                          </circle>
                        </g>
                      );
                    })}
                  </g>
                ))}
              </g>
            )}
            {index > 0 && (
              <path
                d="M-90 0v41 M90 0v41 M0 40v35 M-61 15v34 M61 15v34"
                stroke="#6e9bfa"
                strokeDasharray="2 3"
                fill="none"
                strokeWidth="1.1"
              />
            )}
            <path
              d="M-100 0 v11 Q-100 14 -94 16 L-8 53 Q0 56 8 53 L94 16 Q100 14 100 11 V0Z"
              fill={paint(glass ? "silver" : "blue")}
              stroke={glass ? "#97b4f1" : "#3751e9"}
              strokeWidth=".9"
            />
            <path d="M-99 10 L-7 49.5 Q0 52.5 7 49.5 L99 10" fill="none" stroke="#dffbff" opacity=".78" />
            <g transform="matrix(1 .43 -1 .43 0 0)">
              <rect
                x="-52"
                y="-52"
                width="104"
                height="104"
                rx="7"
                fill={paint(tone)}
                stroke={glass ? "#91b6f9" : "#497aff"}
                strokeWidth="1.5"
              />
              <rect
                x="-50"
                y="-50"
                width="100"
                height="100"
                rx="6"
                fill={paint("mesh")}
                stroke="white"
                strokeOpacity=".85"
                strokeWidth="1.5"
              />
              <rect x="-46" y="-46" width="92" height="92" rx="5" fill="none" stroke="#f1fcff" strokeWidth=".65" />
              {tone === "lid" ? (
                <>
                  {[0, 90, 180, 270].map((angle) => (
                    <g key={angle} transform={`rotate(${angle})`}>
                      <circle cx="-41" cy="-41" r="1.9" fill="#608cee" stroke="#fff" strokeWidth=".8" />
                      {indices(9).map((n) => (
                        <path key={n} d={`M${n * 6 - 24} -29v-10`} stroke="#769df1" strokeWidth="1" />
                      ))}
                    </g>
                  ))}
                  <rect
                    x="-32"
                    y="-32"
                    width="64"
                    height="64"
                    rx="5"
                    fill={paint("chip")}
                    stroke="#fff"
                    strokeWidth="1.5"
                  />
                  {indices(6).map((i) => (
                    <g key={i}>
                      {indices(6).map((j) => (
                        <rect
                          key={j}
                          x={-27 + i * 9.2}
                          y={-27 + j * 9.2}
                          width="8"
                          height="8"
                          rx="1"
                          fill="#c5ebff"
                          fillOpacity={0.2 + ((i * 5 + j * 7) % 11) * 0.036}
                        />
                      ))}
                      {!demo && (
                        <rect x={-27 + i * 9.2} y="-27" width="8" height="54" fill="#d2ffff" opacity="0" rx="1">
                          <animate
                            attributeName="opacity"
                            values="0;.85;0;0"
                            keyTimes="0;.035;.125;1"
                            dur={cycle}
                            begin={`${2.25 + i * 0.17}s`}
                            repeatCount="indefinite"
                          />
                        </rect>
                      )}
                    </g>
                  ))}
                </>
              ) : (
                <>
                  <rect x="-41" y="-41" width="82" height="82" rx="3" fill="#1f55e6" opacity=".28" />
                  {indices(9).map((i) => (
                    <path
                      key={i}
                      d={`M${i * 9 - 36} -36v72`}
                      stroke="#d8f6ff"
                      strokeOpacity=".6"
                      strokeWidth="3"
                      strokeDasharray="2 4"
                    />
                  ))}
                </>
              )}
            </g>
            <path d="M-97 7 L-7 45.7 Q0 48.7 7 45.7 L97 7" stroke="#deffff" fill="none" opacity=".18">
              {!demo && (
                <animate
                  attributeName="opacity"
                  values=".18;1;1;.18;.18"
                  keyTimes="0;.05;.12;.18;1"
                  begin={`${4.55 - index * 0.55}s`}
                  dur={cycle}
                  repeatCount="indefinite"
                />
              )}
            </path>
            {indices(6).map((i) => (
              <path
                key={i}
                d={`M${-84 + i * 6} ${13.5 + i * 2.58}v4`}
                stroke={glass ? "#648cf0" : "#ceffff"}
                strokeWidth="2"
              />
            ))}
            {tone === "cache" &&
              indices(10).map((i) => (
                <path
                  key={i}
                  d={`M${15 + i * 7.5} ${43.6 - i * 3.225}l5 -2.15`}
                  stroke="#c5faff"
                  strokeWidth="4"
                  opacity={i < 4 ? 1 : 0.28}
                >
                  {!demo && (
                    <animate
                      attributeName="opacity"
                      values=".22;1;1;.22;.22"
                      keyTimes="0;.04;.38;.46;1"
                      begin={`${3.45 + i * 0.14}s`}
                      dur={cycle}
                      repeatCount="indefinite"
                    />
                  )}
                </path>
              ))}
          </g>
        );
      })}
    </>
  );
}
