import type { ReactElement } from "react";

// Local identifiers for the lab's implementations, including connectors.
// These marks belong to the directory, not to the upstream dependencies.
type Ink = "blue" | "copper" | "iris" | "jade";
const line = (d: string, width = 3.5) =>
  <path d={d} fill="none" stroke="currentColor" strokeWidth={width} />;
const axis = <path d="M21 4h6v40h-6z" />;
const marks: Record<string, [Ink, ReactElement]> = {
  bidkv: ["blue", <path d="M4 31V18h9v-7h9V4h10v10h-9v7h-9v10zm40-14v13h-9v7h-9v7H16V34h9v-7h9V17z" />],
  traceloom: ["iris", <>
    {[-9, 0, 9].map(y => <path key={y} transform={"translate(0 " + y + ")"}
      d="M3 30C16 30 14 18 24 18S32 30 45 30" fill="none" stroke="currentColor" strokeWidth="4.4" />)}
    <circle cx="24" cy="36" r="3.6" />
  </>],
  "pegaflow-vllm-connectors": ["jade", <path d="M3 12Q11 4 45 6L38 14H3zM6 18H35L28 26H10zM12 30h13L13 44z" />],
  latchmoe: ["copper", <path d="M23 3A20 20 0 0 0 3 23v9h9v-9a11 11 0 0 1 11-11h9V3zm2 42a20 20 0 0 0 20-20v-9h-9v9a11 11 0 0 1-11 11h-9v9zM16 24a8 8 0 1 1 16 0 8 8 0 1 1-16 0" />],
  betterscale: ["jade", <path d="M3 42V30l8-5v17zm11 0V23l8-5v24zm11 0V16l8-5v31zm11 0V9l8-5v38z" />],
  superload: ["blue", <path d="M4 20 24 4l20 16H32l-8-6-8 6zm0 12 20-16 20 16H32l-8-6-8 6zm0 12 20-16 20 16H32l-8-6-8 6z" />],
  "prefix-router-migration": ["blue", <>
    {line("M5 24h8c14 0 5-15 20-15h8M13 24c14 0 5 15 20 15h8M20 24h21", 4)}
    {[4, 19, 34].map(y => <rect key={y} x="34" y={y} width="10" height="10" rx="2" />)}
  </>],
  "vllm-hust-opset": ["iris", <>
    {[0, 45, 90, 135].map(a => <rect key={a} x="20" y="3" width="8" height="42" transform={"rotate(" + a + " 24 24)"} />)}
  </>],
  dla: ["blue", <path fillRule="evenodd" d="M5 5h15a19 19 0 1 1 0 38H5zm9 9v20h6a10 10 0 0 0 0-20zm3 3 9 7-9 7z" />],
  "stateaxis-automatic-prefix-cache": ["iris", <>
    {axis}
    <ellipse cx="24" cy="24" rx="21" ry="10" transform="rotate(-32 24 24)" fill="none" stroke="currentColor" strokeWidth="3.8" />
  </>],
  "vllm-hust-extension-manager": ["jade", <path d="M4 4h16v16H4zm0 20h16v16H4zm20 0h16v16H24zM31 2h6v7h7v6h-7v7h-6v-7h-7V9h7z" />],
  "mooncake-vllm-connectors": ["iris", <>
    <path d="M28 4A20 20 0 1 0 44 28 16 16 0 0 1 28 4" />
    <circle cx="34" cy="14" r="7" />
  </>],
  adm: ["copper", <path fillRule="evenodd" d="M24 3 47 42H1zm0 15L14 35h20zm0 7 4 7h-8z" />],
  "vllm-local-control-host": ["jade", <>
    {line("M5 11l13 13L5 37M23 37h20", 6)}
    <circle cx="34" cy="14" r="6" />
  </>],
  "ride-runtime-bridge": ["blue", <path d="M3 39V25a21 21 0 0 1 42 0v14h-7V25a14 14 0 0 0-28 0v14zm11 0V25a10 10 0 0 1 20 0v14h-7V25a3 3 0 0 0-6 0v14z" />],
  "quantized-kv-cache-migration": ["jade", <path d="M3 5h18v18H3zm21 0h9v9h-9zm12 0h9v9h-9zm-12 12h9v9h-9zm12 0h6v6h-6zM3 26h18v17H3zm21 3h9v9h-9zm12-3h5v5h-5zm0 8h3v3h-3z" />],
  "kv-transfer-observability-migration": ["blue", <>
    {line("M3 24Q24-7 45 24 24 55 3 24Z", 4)}
    <circle cx="24" cy="24" r="7.5" />
  </>],
  "request-lifecycle-profiler": ["iris", <>
    {line("M9 7h20M9 7v21h14m0-9v22h15", 4)}
    <circle cx="33" cy="7" r="5" /><circle cx="9" cy="7" r="5" /><circle cx="38" cy="41" r="5" />
  </>],
  "llm-serving-cost-pricing-model": ["copper", <>
    {line("M9 37 39 11M7 28A19 19 0 0 1 29 6M41 20A19 19 0 0 1 19 42", 4.2)}
    <circle cx="16" cy="17" r="4.5" /><circle cx="32" cy="31" r="4.5" />
  </>],
  "clm-lifecycle": ["jade", <>
    {line("M40 13A19 19 0 1 0 40 35M8 24h9l5-8 5 16 5-8h12", 4)}
  </>],
  "kv-materialization-arrival-control": ["blue", <path d="M24 3a21 21 0 1 0 21 21H24zm4 0v17h17A21 21 0 0 0 28 3" />],
  "ascend-attention-boundary": ["blue", line("M5 33 23 9l19 24M13 40l10-13 10 13", 6)],
  "gdn-state-codec": ["iris", <path d="M3 6 21 16v16L3 42zm42 0L27 16v16l18 10zM17 4h14l-7 8zm0 40h14l-7-8z" />],
  "instance-controller": ["jade", <>
    {line("M18 6H6v12m24-12h12v12M6 30v12h12m12 0h12V30", 4.5)}
    <rect x="16" y="16" width="16" height="16" rx="2" />
  </>],
  "kv-controller": ["blue", <path d="M4 6 23 24 4 42zM21 6l19 18-19 18zM40 6h5v36h-5z" />],
  "request-throttling-controller": ["copper", <path d="M3 5h42L28 25v12l-8 6V25zm8 11h26l3-4H8z" fillRule="evenodd" />],
  "core-attention-boundary": ["blue", <>
    {line("M19 5 5 19m24-14 14 14M5 29l14 14m10 0 14-14", 4)}
    <path d="m24 12 12 12-12 12-12-12z" />
  </>],
  "graph-coverage": ["iris", <>
    {line("M7 11l32 4-12 26z", 3.8)}
    <circle cx="7" cy="11" r="5.8" /><circle cx="39" cy="15" r="5.8" /><circle cx="27" cy="41" r="5.8" />
  </>],
  "prefill-admission": ["jade", line("M4 24h25L18 13m11 11L18 35M30 6h11v36H30", 5)],
  "hust-m01-correction": ["blue", <path d="M4 26 17 40 45 10H34L17 29l-7-8zM4 17l6-6 7 7 12-13H18l-3 4-5-5z" />],
  "hust-joint-packed": ["copper", line("M4 6c22 0 12 18 27 18h13M4 42c22 0 12-18 27-18M4 24h12", 6)],
  "sealed-serving-warmup": ["copper", <path d="M12 28C3 14 24 12 24 2c9 11-5 15 4 22q8-5 6-13C55 36 30 47 23 45c10-6 4-13 1-17-1 7-9 7-6 16Q3 39 7 22z" />],
  "guarded-progress-async": ["jade", <path fillRule="evenodd" d="M24 3 42 9v13q0 14-18 23Q6 36 6 22V9zm-6 11v18l15-9z" />],
  "capacity-tuning": ["blue", line("M5 40V17m10 23V6m10 34V24m10 16V11m9 29V18", 4.5)],
  "short-prefill-tail": ["jade", <path d="M4 7h38L36 15H4zM4 20h28l-6 8H4zm0 13h18l-6 8H4zM32 24l13 9-13 9z" />],
  "intern-s2": ["iris", <path d="M4 11Q14 8 22 14v29Q14 37 4 40zM44 11q-10-3-18 3v29q8-6 18-3zM13 6q5-5 11-2 6-3 11 2-5 0-11 5Q18 6 13 6" />],
  "state-page-copy": ["blue", line("M16 4h26v29H16zM7 14v29h26", 4.6)],
  "tricard-clm-lifecycle": ["iris", <path d="M24 2 34 19H14zM12 23l10 18H2zm24 0L26 41h20z" />],
  "stateaxis-async-kv-transfer": ["iris", <>
    {axis}{line("M4 20h37l-9-9M44 28H7l9 9", 4)}
  </>],
  "stateaxis-pipelined-weight-loading": ["iris", <>
    {axis}{line("M4 9h12v13H4zm28 17h12v13H32zM6 31h11M31 17h11", 3.5)}
  </>],
  "memory-tracker": ["jade", <>
    {line("M4 8v33h40M11 29l6-10 6 7 10-15", 4.5)}
    <circle cx="37" cy="8" r="5" />
  </>],
};

export function ModMark({ id }: { id: string }) {
  const [ink, shape] = marks[id] ?? ["blue", line("M6 16 24 6l18 10-18 10zM6 26l18 10 18-10", 4)];
  return (
    <svg className={"mod-emblem mark-" + ink} viewBox="0 0 48 48" fill="currentColor" aria-hidden="true" focusable="false">
      {shape}
    </svg>
  );
}
