import { directionDefinitions, type DirectionKey } from "../optimization";
import type { FlowObservation } from "./flow-summary";

export const communitySources = [
  { key: "github:vllm-project/vllm", label: "vLLM" },
  { key: "github:vllm-project/vllm-ascend", label: "vLLM Ascend" },
] as const;

export function prDirection(entry: FlowObservation): DirectionKey {
  return directionDefinitions.find((direction) => direction.key === entry.stage)?.key ?? "unclassified";
}

/** Uses the homepage's already deduplicated, source/date-filtered PR entries. */
export function directionDistribution(entries: readonly FlowObservation[]) {
  const counts = new Map<DirectionKey, number>();
  for (const entry of entries) {
    const direction = prDirection(entry);
    counts.set(direction, (counts.get(direction) ?? 0) + 1);
  }
  return {
    total: entries.length,
    directions: directionDefinitions.map((d) => ({
      ...d,
      count: counts.get(d.key) ?? 0,
      share: entries.length
        ? ((counts.get(d.key) ?? 0) / entries.length) * 100
        : null,
    })),
  };
}
export type Distribution = ReturnType<typeof directionDistribution>;
