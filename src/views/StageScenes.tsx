import { memo, type ReactNode } from "react";
import type { DemoStage } from "../pages/inference-demo-data";
import { Materials, Processor } from "./EngineParts";
import { period } from "./EnginePlayback";

// Positions in a 620 × 170 projection. The overview and detail use the
// same components and the same 3s chapters, even when read one step at a time.
type Point = [number, number];
type Key<T> = [time: number, value: T];
type Children = { children: ReactNode };
type SceneProps = { id: string };
const sequence = <T extends string | number>(keys: Key<T>[]) => {
  const all = [...keys];
  if (keys[0][0] > 0) all.unshift([0, keys[0][1]]);
  if (keys.at(-1)![0] < period) all.push([period, keys.at(-1)![1]]);
  return {
    dur: period + "s",
    repeatCount: "indefinite",
    keyTimes: all.map(([t]) => +(t / period).toFixed(5)).join(";"),
    values: all.map(([, v]) => v).join(";"),
  };
};
function Opacity({ keys }: { keys: Key<number>[] }) {
  return <animate attributeName="opacity" {...sequence(keys)} />;
}

function Window({ from = 0, to = period, children }: Children & { from?: number; to?: number }) {
  const keys: Key<number>[] = [];
  if (from > 0) keys.push([from, 0], [from + 0.18, 1]);
  if (to < period) keys.push([to - 0.18, 1], [to, 0]);
  return (
    <g opacity={from > 0 ? 0 : 1}>
      {keys.length > 0 && <Opacity keys={keys} />}
      {children}
    </g>
  );
}

type Waypoint = [seconds: number, x: number, y: number];
function Move({ via, children }: Children & { via: Waypoint[] }) {
  return (
    <g>
      <animateTransform
        attributeName="transform"
        type="translate"
        {...sequence(via.map(([t, x, y]) => [t, x + " " + y]))}
      />
      {children}
    </g>
  );
}

function Wire({ d, at, span = 1.3 }: { d: string; at?: number; span?: number }) {
  return (
    <g strokeLinecap="round" fill="none">
      <path d={d} stroke="var(--vivid)" strokeOpacity=".32" strokeWidth="1.6" />
      <path d={d} stroke="var(--rblue)" strokeOpacity=".14" strokeWidth="1" transform="translate(0 5)" />
      {at != null && (
        <path d={d} pathLength="1" stroke="var(--rblue)" strokeWidth="3.3" strokeDasharray=".19 1.2">
          <animate
            attributeName="stroke-dashoffset"
            {...sequence([
              [at, 0.2],
              [at + span, -1.02],
            ])}
          />
        </path>
      )}
    </g>
  );
}

function Label({ x, y, children, accent = false }: Children & { x: number; y: number; accent?: boolean }) {
  return (
    <text x={x} y={y} className={accent ? "stage-label accent" : "stage-label"}>
      {children}
    </text>
  );
}

type Tone = "blue" | "ice" | "void" | "discard" | "purple";
function Tile({
  x = 0,
  y = 0,
  tone = "blue",
  w = 39,
  children,
}: {
  x?: number;
  y?: number;
  tone?: Tone;
  w?: number;
  children?: ReactNode;
}) {
  const pending = tone === "void";
  return (
    <g transform={`translate(${x} ${y})`} className={"stage-token " + tone}>
      {!pending && <rect x={-w / 2} y="-13" width={w} height="34" rx="7" className="edge" />}
      <rect x={-w / 2} y="-17" width={w} height="34" rx="7" className="face" />
      {children && <text y="7">{children}</text>}
      {tone === "discard" && <path stroke="currentColor" strokeWidth="2" d="M-15 13L15 -13" />}
    </g>
  );
}

function Packet({
  id,
  start,
  end,
  from,
  to,
  scale = 1,
}: SceneProps & {
  start: Point;
  end: Point;
  from: number;
  to: number;
  scale?: number;
}) {
  return (
    <Window from={from} to={to}>
      <Move
        via={[
          [from, ...start],
          [to, ...end],
        ]}
      >
        <use href={"#" + id + "token"} transform={`scale(${scale})`} />
      </Move>
    </Window>
  );
}

function Chip({
  id,
  x = 310,
  y = 81,
  size = 0.55,
  pulses,
  load,
}: SceneProps & {
  x?: number;
  y?: number;
  size?: number;
  pulses: number[];
  load?: boolean;
}) {
  return (
    <g className="unit-motion">
      <g className="stage-unit" transform={`translate(${x} ${y}) scale(${size}) translate(-310 -110)`}>
        {load ? <Processor id={id} demo load /> : <use href={"#" + id + "processor"} />}
        {pulses.map((at) => (
          <Window key={at} from={at} to={at + 0.98}>
            <path fill="#bafaff" fillOpacity=".68" stroke="#f1ffff" strokeWidth="2" d="M310 24l63 28-63 28-63-28Z" />
            <path d="M310 21l73 31-73 31-73-31Z" stroke="#70bcff" strokeWidth="4" fill="none">
              <animateTransform
                attributeName="transform"
                type="translate"
                {...sequence([
                  [at, "0 0"],
                  [at + 0.93, "0 104"],
                ])}
              />
            </path>
          </Window>
        ))}
      </g>
    </g>
  );
}

function Tick({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <circle r="12" fill="var(--vivid)" />
      <path d="M-6 0l4 5 8-10" fill="none" stroke="var(--paper)" strokeWidth="2.8" strokeLinecap="round" />
    </g>
  );
}
const four = [0, 1, 2, 3];
const tokens = ["春", "风", "入", "梦"];

function Startup({ id }: SceneProps) {
  return (
    <>
      <Wire d="M121 68H265" at={0.25} />
      <Wire d="M121 102H264" at={1.1} />
      <Wire d="M351 84H527" at={5.9} />
      {four.map((i) => (
        <g key={i} transform={`translate(92 ${111 - i * 20})`}>
          <path fill={`url(#${id}silver)`} stroke="#749aee" d="M-52 -6v14l68 11 36-12v-14Z" />
          <path fill={`url(#${id}lid)`} stroke="#719af1" d="M-52 -6l68 11 36-12-68-11Z" />
          <path d="M-43 3l39 6" stroke="#467dea" strokeWidth="4" />
        </g>
      ))}
      {four.map((i) => (
        <Packet
          id={id}
          key={i}
          start={[133, i % 2 ? 98 : 62]}
          end={[289, i % 2 ? 98 : 62]}
          from={0.12 + i * 0.44}
          to={1.42 + i * 0.44}
          scale={1.32}
        />
      ))}
      <Chip id={id} pulses={[3.1, 4.32, 5.52]} size={0.62} load />
      <g transform="translate(513 82)">
        <circle r="35" fill="var(--tint)" stroke="var(--vivid)" strokeOpacity=".28" />
        <circle
          r="35"
          fill="none"
          stroke="var(--rblue)"
          strokeWidth="4"
          strokeDasharray="1"
          pathLength="1"
          transform="rotate(-90)"
        >
          <animate
            attributeName="stroke-dashoffset"
            {...sequence([
              [0.1, 1],
              [3, 0.58],
              [5.98, 0],
            ])}
          />
        </circle>
        <Window to={6.2}>
          <circle r="8" fill="var(--muted)" />
        </Window>
        <Window from={6}>
          <g transform="scale(2)">
            <Tick x={0} y={0} />
          </g>
        </Window>
      </g>
      <Label x={92} y={162}>
        模型权重
      </Label>
      <Window to={3}>
        <Label x={310} y={162}>
          GPU 装载
        </Label>
      </Window>
      <Window from={3} to={6}>
        <Label x={310} y={162} accent>
          KV 池 · 预热
        </Label>
      </Window>
      <Window from={6}>
        <Label x={310} y={162}>
          权重常驻
        </Label>
      </Window>
      <Window from={6.39} to={8.74}>
        <Move
          via={[
            [6.4, 473, 83],
            [7.3, 411, 83],
            [8, 411, 83],
            [8.7, 344, 83],
          ]}
        >
          <Tile tone="ice">A</Tile>
        </Move>
      </Window>
      <Window to={6}>
        <Label x={513} y={162}>
          等待初始化
        </Label>
      </Window>
      <Window from={6}>
        <Label x={513} y={162} accent>
          服务就绪
        </Label>
      </Window>
    </>
  );
}

function Scheduling({ id }: SceneProps) {
  return (
    <>
      <Wire d="M138 60H266L296 80H470" at={2.9} />
      <Wire d="M138 102H266L296 85H470" at={6.1} />
      <Window from={0.15} to={2.78}>
        <path d="M22 47V39H109V47" stroke="var(--vivid)" strokeWidth="2" fill="none" />
      </Window>
      {[0, 1, 2].map((i) => (
        <Tile key={i} x={42 + i * 48} y={81} tone="void" />
      ))}
      <rect
        x="250"
        y="43"
        width="120"
        height="76"
        rx="16"
        fill="var(--tint)"
        stroke="var(--rblue)"
        strokeDasharray="4 3"
      />
      <Tile tone="void" x={284} y={80} />
      <Tile tone="void" x={336} y={80} />
      <Chip id={id} x={521} pulses={[4.26, 7.55]} />
      <Window from={4.25} to={5.96}>
        {[60, 102].map((y) => (
          <Packet key={y} id={id} start={[370, y]} end={[486, y]} from={4.25} to={5.92} />
        ))}
      </Window>
      <Move
        via={[
          [2.98, 42, 81],
          [3.32, 109, 28],
          [3.76, 212, 28],
          [4.18, 284, 80],
          [6, 284, 80],
          [6.45, 304, 29],
          [6.96, 415, 33],
        ]}
      >
        <Tile>A</Tile>
        <Window from={6.62}>
          <Tick x={19} y={-14} />
        </Window>
      </Move>
      <Move
        via={[
          [3.08, 90, 81],
          [3.44, 162, 119],
          [3.96, 259, 119],
          [4.38, 336, 80],
          [6.36, 336, 80],
          [7.14, 284, 80],
        ]}
      >
        <Tile>B</Tile>
      </Move>
      <Move
        via={[
          [6.5, 138, 81],
          [7, 218, 122],
          [7.34, 309, 122],
          [7.74, 336, 80],
        ]}
      >
        <Window to={6.5}>
          <Tile tone="ice">C</Tile>
        </Window>
        <Window from={6.32}>
          <Tile>C</Tile>
        </Window>
      </Move>
      <Window from={7.56}>
        {[60, 102].map((y) => (
          <Packet key={y} id={id} start={[370, y]} end={[486, y]} from={7.56} to={8.88} />
        ))}
      </Window>
      <Window to={3.5}>
        <Label x={90} y={162}>
          等待队列
        </Label>
      </Window>
      <Window from={3.5} to={6.6}>
        <Label x={90} y={162}>
          C 等待
        </Label>
      </Window>
      <Window from={6.6}>
        <Label x={90} y={162}>
          队列已空
        </Label>
      </Window>
      <Window to={3}>
        <Label x={310} y={162}>
          本轮预算 · 2
        </Label>
      </Window>
      <Window from={3} to={6}>
        <Label x={310} y={162} accent>
          批次 A + B
        </Label>
      </Window>
      <Window from={6}>
        <Label x={310} y={162} accent>
          批次 B + C
        </Label>
      </Window>
      <Label x={521} y={162}>
        GPU
      </Label>
    </>
  );
}

function Prefill({ id }: SceneProps) {
  return (
    <>
      {four.map((i) => {
        const y = 20 + i * 34;
        return (
          <g key={i}>
            <Wire d={`M112 ${y}H185L278 ${71 + i * 6}`} at={3.01} span={1.25} />
            <Wire d={`M346 ${70 + i * 8}L425 ${y}H455`} at={4.35} />
            <Window from={0.03 + i * 0.3}>
              <g transform={`translate(83 ${y}) scale(1 .8)`}>
                <Tile w={60} tone="ice">
                  P{["₁", "₂", "₃", "₄"][i]}
                </Tile>
              </g>
              <Packet id={id} start={[120, y - 4]} end={[275, 66 + i * 7]} from={3} to={4.3} />
            </Window>
            <g transform={`translate(455 ${y}) scale(1 .8)`}>
              <Tile tone="void" w={58} />
              <Window from={5.05}>
                <Tile w={58}>KV{["₁", "₂", "₃", "₄"][i]}</Tile>
              </Window>
            </g>
          </g>
        );
      })}
      <Chip id={id} pulses={[3.55, 4.57, 6.1]} />
      <Wire d="M485 121H520L559 82" at={6.23} />
      <Window from={6.28}>
        <Move
          via={[
            [6.32, 510, 121],
            [7.24, 563, 81],
          ]}
        >
          <Tile>春</Tile>
        </Move>
      </Window>
      <Label x={83} y={162}>
        输入序列
      </Label>
      <Label x={310} y={162} accent>
        Prefill
      </Label>
      <Label x={455} y={162}>
        KV 缓存
      </Label>
      <Window from={7.12}>
        <Label x={563} y={162} accent>
          首 token
        </Label>
      </Window>
    </>
  );
}

function Transfer({ id }: SceneProps) {
  return (
    <>
      <Wire d="M99 88H520" at={3.08} span={2.7} />
      <Wire d="M99 66H520" at={3.2} span={2.4} />
      <Chip id={id} x={94} pulses={[0.1, 1.23]} />
      <g>
        <Opacity
          keys={[
            [5.95, 0.44],
            [6.44, 1],
          ]}
        />
        <Chip id={id} x={526} pulses={[6.12, 7.36]} />
      </g>
      {four.map((i) => (
        <Tile key={i} x={223 + i * 58} y={77} w={52} tone="void" />
      ))}
      {four.map((i) => {
        const from = 3 + (3 - i) * 0.19;
        return (
          <g key={i}>
            <Window from={0.26 + i * 0.43}>
              <use href={"#" + id + "token"} x={60 + i * 23} y={24} />
            </Window>
            <Window from={from} to={6.02}>
              <Move
                via={[
                  [from, 132, 77],
                  [from + 0.89, 223 + i * 58, 77],
                  [5.59, 223 + i * 58, 77],
                  [6, 223 + i * 58, 58],
                ]}
              >
                <Tile w={52}>KV{["₁", "₂", "₃", "₄"][i]}</Tile>
              </Move>
            </Window>
            <Packet id={id} start={[223 + i * 58, 58]} end={[492 + i * 23, 24]} from={5.62} to={6.28} />
            <Window from={6.1}>
              <use href={"#" + id + "token"} x={492 + i * 23} y={24} />
            </Window>
          </g>
        );
      })}
      <Label x={310} y={28}>
        KV 连接器
      </Label>
      <Window to={3}>
        <Label x={310} y={125}>
          请求 A · 等待交接
        </Label>
      </Window>
      <Window from={3} to={6}>
        <Label x={310} y={125} accent>
          传输 KV 块 →
        </Label>
      </Window>
      <Window from={6}>
        <Label x={310} y={125} accent>
          已接收 4 / 4
        </Label>
        <Tick x={599} y={79} />
      </Window>
      <Label x={94} y={162}>
        Prefill 实例
      </Label>
      <Label x={526} y={162}>
        Decode 实例
      </Label>
    </>
  );
}

function Decode({ id }: SceneProps) {
  return (
    <>
      <Wire d="M93 69H256" at={2.66} />
      <Wire d="M355 69H525" at={4.02} />
      <Wire d="M517 90L457 128H107Q93 128 93 114V97" at={5.95} span={1.37} />
      <Wire d="M209 147L202 144V106L265 86" at={3.1} span={0.94} />
      <Chip id={id} y={68} size={0.51} pulses={[3.5, 6.93]} />
      <Window to={6.6}>
        <Tile x={93} y={67}>
          春
        </Tile>
      </Window>
      <Packet id={id} start={[114, 64]} end={[268, 64]} from={2.78} to={3.97} scale={1.26} />
      <Packet id={id} start={[114, 64]} end={[268, 64]} from={6.75} to={7.51} scale={1.26} />
      <Window from={0.22}>
        <Tile x={472} y={67} tone="ice">
          春
        </Tile>
      </Window>
      <Window from={4.08}>
        <Move
          via={[
            [4.08, 362, 60],
            [4.68, 409, 33],
            [5.16, 519, 33],
            [5.53, 519, 67],
          ]}
        >
          <Tile>风</Tile>
        </Move>
      </Window>
      <Window from={5.92}>
        <Move
          via={[
            [5.95, 519, 67],
            [6.18, 458, 124],
            [6.75, 93, 124],
            [6.99, 93, 67],
          ]}
        >
          <Tile>风</Tile>
        </Move>
      </Window>
      <Window from={7.45}>
        <Move
          via={[
            [7.46, 362, 60],
            [7.75, 409, 29],
            [8.19, 566, 29],
            [8.54, 566, 67],
          ]}
        >
          <Tile>入</Tile>
        </Move>
      </Window>
      <g transform="translate(0 154)">
        <Label x={181} y={7}>
          KV
        </Label>
        {four.map((i) => (
          <rect key={i} x={211 + i * 30} y="-9" width="25" height="17" rx="4" fill="var(--rblue)" opacity=".55" />
        ))}
        {["春", "风"].map((v, i) => (
          <g key={v}>
            <rect x={331 + i * 51} y="-11" width="46" height="22" rx="4" fill="var(--tint)" stroke="var(--line)" />
            <Window from={4.02 + i * 3.31}>
              <Label x={354 + i * 51} y={6} accent>
                +{v}
              </Label>
            </Window>
          </g>
        ))}
      </g>
      <Label x={93} y={24}>
        本轮输入
      </Label>
      <Label x={546} y={131} accent>
        累计输出
      </Label>
    </>
  );
}

function Speculative({ id }: SceneProps) {
  return (
    <>
      <Wire d="M108 35H498" at={0.07} span={1.96} />
      <Wire d="M155 96H485" at={3.02} />
      <Chip id={id} x={82} y={36} size={0.27} pulses={[0.3, 1.4]} />
      <Chip id={id} x={82} y={113} size={0.43} pulses={[3.16, 4.17, 6.25]} />
      <Label x={163} y={41}>
        草稿
      </Label>
      <Label x={163} y={102}>
        验证
      </Label>
      <Label x={163} y={156} accent>
        提交
      </Label>
      {["春", "风", "海", "月"].map((v, i) => {
        const x = 251 + i * 77,
          t = 0.14 + i * 0.54;
        return (
          <g key={i}>
            <Tile x={x} y={34} tone="void" />
            <Window from={t}>
              <Move
                via={[
                  [t, x, 15],
                  [t + 0.43, x, 34],
                ]}
              >
                <Tile tone="ice">{v}</Tile>
              </Move>
            </Window>
            <path d={`M${x} 53v26`} stroke="var(--muted)" strokeDasharray="3 3" />
            <Window from={3} to={4.1}>
              <Move
                via={[
                  [3, x, 34],
                  [3.85, x, 93],
                ]}
              >
                <Tile tone="ice">{v}</Tile>
              </Move>
            </Window>
            <Window from={3.94} to={i >= 2 ? 6.51 : period}>
              <Move
                via={
                  i >= 2
                    ? [
                        [6, x, 93],
                        [6.48, x + 32, 93],
                      ]
                    : [[0, x, 93]]
                }
              >
                <Tile tone={i < 2 ? "blue" : "discard"}>{v}</Tile>
                {i < 2 && <Tick x={23} y={-17} />}
              </Move>
            </Window>
            {i < 3 && (
              <Window from={6.89}>
                <Move
                  via={[
                    [6.9, x, 93],
                    [7.65, x, 145],
                  ]}
                >
                  <Tile tone={i === 2 ? "purple" : "blue"}>{tokens[i]}</Tile>
                </Move>
              </Window>
            )}
          </g>
        );
      })}
      <Window from={4.35} to={6.38}>
        <Label x={552} y={100}>
          舍弃后缀
        </Label>
      </Window>
      <Window from={6.43}>
        <Tile x={405} y={93} tone="purple">
          入
        </Tile>
        <Label x={482} y={100} accent>
          补正
        </Label>
      </Window>
      <Window from={7.68}>
        <Label x={504} y={153} accent>
          春风入
        </Label>
      </Window>
    </>
  );
}

function Streaming({ id }: SceneProps) {
  return (
    <>
      <Wire d="M123 86H476" at={0.43} span={1.9} />
      <Chip id={id} x={95} pulses={[0.12, 3.09, 6.04]} />
      <g transform="translate(484 77)">
        <rect
          x="-108"
          y="-54"
          width="216"
          height="116"
          rx="13"
          fill="var(--tint)"
          stroke="var(--rblue)"
          strokeOpacity=".35"
          strokeWidth="2"
        />
        <path d="M-108 -25H108" stroke="var(--rblue)" strokeOpacity=".38" />
        {[0, 1, 2].map((i) => (
          <circle key={i} cx={-89 + 14 * i} cy="-39" r="3.5" fill="var(--rblue)" opacity={1 - i * 0.28} />
        ))}
        {tokens.map((v, i) => (
          <Window from={[1.86, 4.86, 7.58, 7.8][i]} key={i}>
            <text x={-65 + i * 37} y={28} className="stage-stream">
              {v}
            </text>
          </Window>
        ))}
        <Window to={8.38}>
          <Move
            via={[
              [1.8, -84, 15],
              [2.06, -47, 15],
              [4.8, -47, 15],
              [5.06, -10, 15],
              [7.58, -10, 15],
              [7.8, 27, 15],
              [8.01, 64, 15],
            ]}
          >
            <path stroke="var(--vivid)" strokeWidth="3.2" d="M0 -18V18">
              <Opacity keys={Array.from({ length: 19 }, (_, i) => [i * 0.5, i % 2 ? 0.14 : 1])} />
            </path>
          </Move>
        </Window>
        <Window from={8.28}>
          <Tick x={83} y={-39} />
        </Window>
      </g>
      {["春", "风", "入梦"].map((v, i) => {
        const t = i * 3;
        return (
          <Window from={t + 0.35} to={t + 1.99} key={v}>
            <Move
              via={[
                [t + 0.35, 136, 82],
                [t + 0.9, 252, 82],
                [t + 1.39, 252, 82],
                [t + 1.96, 385, 82],
              ]}
            >
              <Tile w={i === 2 ? 68 : 46}>{v}</Tile>
            </Move>
          </Window>
        );
      })}
      <Window from={7.75} to={8.43}>
        <Move
          via={[
            [7.75, 135, 83],
            [8.4, 344, 83],
          ]}
        >
          <Tile w={86} tone="ice">
            结束
          </Tile>
        </Move>
      </Window>
      <Label x={95} y={163}>
        服务端
      </Label>
      <Label x={256} y={46}>
        文本增量
      </Label>
      {["春", "风", "入梦"].map((v, i) => (
        <Window key={i} from={1.92 + i * 3} to={i === 2 ? 9 : 3 + i * 3}>
          <Label x={252} y={128} accent>
            已发送「{v}」
          </Label>
        </Window>
      ))}
      <Window to={8.4}>
        <Label x={484} y={163}>
          客户端
        </Label>
      </Window>
      <Window from={8.4}>
        <Label x={484} y={163} accent>
          响应完成
        </Label>
      </Window>
    </>
  );
}

function Reclaim({ id }: SceneProps) {
  return (
    <>
      <Wire d="M84 80H542" at={3.04} span={1.79} />
      <Chip id={id} x={84} y={80} size={0.44} pulses={[0.12]} />
      <g>
        <Opacity
          keys={[
            [6, 0.36],
            [6.68, 1],
          ]}
        />
        <Chip id={id} x={536} y={80} size={0.44} pulses={[7.48]} />
      </g>
      <Window from={0.88}>
        <Tick x={129} y={46} />
      </Window>
      <rect
        x="199"
        y="49"
        width="222"
        height="61"
        rx="11"
        fill="var(--tint)"
        stroke="var(--rblue)"
        strokeDasharray="5 4"
      />
      {four.map((i) => {
        const x = 235 + i * 50,
          t = 3.08 + i * 0.44;
        return (
          <g key={i}>
            <Tile x={x} y={79} tone="void" />
            <Window to={t + 0.35}>
              <Move
                via={[
                  [t, x, 79],
                  [t + 0.32, x, 58],
                ]}
              >
                <Tile>{i + 1}</Tile>
              </Move>
            </Window>
            {i < 2 && (
              <Window from={t + 0.31}>
                <Tile x={x} y={79} tone="ice">
                  {i + 1}
                </Tile>
                <Window from={6.21 + i * 0.29}>
                  <Tick x={x + 16} y={63} />
                </Window>
                <Packet
                  id={id}
                  start={[x, 54]}
                  end={[502, 73]}
                  from={6.6 + i * 0.37}
                  to={7.81 + i * 0.42}
                  scale={1.22}
                />
              </Window>
            )}
          </g>
        );
      })}
      <Label x={310} y={26}>
        KV 块池
      </Label>
      <Window to={3}>
        <Label x={310} y={144}>
          请求 A 持有 4 块
        </Label>
      </Window>
      <Window from={3} to={6}>
        <Label x={310} y={144} accent>
          解除引用 · 返回空闲池
        </Label>
      </Window>
      <Window from={6}>
        <Label x={310} y={144} accent>
          前缀命中 · 复用 2 块
        </Label>
      </Window>
      <Label x={84} y={144}>
        A 结束
      </Label>
      <Window to={6}>
        <Label x={536} y={144}>
          等待 B
        </Label>
      </Window>
      <Window from={6}>
        <Label x={536} y={144}>
          B 复用
        </Label>
      </Window>
    </>
  );
}

const scenes = {
  startup: Startup,
  scheduling: Scheduling,
  prefill: Prefill,
  pd_transfer: Transfer,
  decode: Decode,
  speculative: Speculative,
  output_return: Streaming,
  resource_reclaim: Reclaim,
} satisfies Record<DemoStage, React.ComponentType<SceneProps>>;

export const StageScene = memo(function StageScene({ id, stage }: SceneProps & { stage: DemoStage }) {
  const Diagram = scenes[stage];
  return (
    <>
      <Materials id={id} />
      <defs>
        <g id={id + "processor"}>
          <Processor id={id} demo />
        </g>
      </defs>
      <rect width="620" height="170" fill={`url(#${id}land)`} className="engine-land" />
      <g className="stage-graphics" data-scene={stage}>
        <Opacity
          keys={[
            [0, 0.78],
            [0.19, 1],
            [8.74, 1],
            [9, 0.78],
          ]}
        />
        <Diagram id={id} />
      </g>
    </>
  );
});
