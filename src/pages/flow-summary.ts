import { createContext, useContext, useEffect, useState } from "react";
import type { IndexedPR } from "./InferenceMap";
import { selectChapterIntros, type FlowIndex } from "./chapter-intros";
import { readReportJson, type Catalog } from "./report-preview-data";

export type FlowObservation = Pick<IndexedPR, "day" | "stage" | "workId">;

export function uniquePRs<Observation extends FlowObservation>(observations: Observation[]) {
  const byId = new Map<string, Observation>();
  for (const item of observations) {
    const previous = byId.get(item.workId);
    if (!previous) byId.set(item.workId, item);
    else if (previous.stage !== item.stage) byId.set(item.workId, { ...previous, stage: "classification_conflict" });
  }
  return [...byId.values()];
}

export type FlowSummary = {
  schemaVersion: 1;
  versions: Record<string, string>;
  stages: string[];
  works: string[];
  rows: [number, number, number][];
  shards: Record<string, string>;
};
type OverviewFlow = {
  versions: Record<string, string>;
  shards: Record<string, string>;
  observations: FlowObservation[];
};
type FlowShard = FlowIndex & { revision: string };

export function decodeFlowSummary(input: unknown, catalog: Catalog | undefined, days: string[]): OverviewFlow | undefined {
  if (!input || typeof input !== "object" || !catalog) return;
  const { schemaVersion, versions, stages, works, rows, shards } = input as Partial<FlowSummary>;
  if (schemaVersion !== 1 || !versions || !shards || !Array.isArray(stages) || !Array.isArray(works) || !Array.isArray(rows)) return;
  const sorted = Object.keys(versions).sort().reverse();
  if (days.length !== sorted.length || days.some((day) => versions[day] !== catalog.days[day].current)) return;
  const observations: FlowObservation[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3 || !row.every(Number.isInteger)) return;
    const [dayIndex, stageIndex, workIndex] = row;
    const day = sorted[dayIndex], stage = stages[stageIndex], workId = works[workIndex];
    if (typeof day !== "string" || typeof stage !== "string" || typeof workId !== "string" ||
        !/^[a-f0-9]{64}$/.test(shards[day.slice(0, 7)] ?? "")) return;
    observations.push({ day, stage, workId });
  }
  return { versions, shards, observations };
}

export function createFlowDetailLoader({ versions, shards }: OverviewFlow) {
  const requests = new Map<string, Promise<FlowIndex>>();
  function read(key: string) {
    const existing = requests.get(key);
    if (existing) return existing;
    const pending = (key === "all" ? readReportJson<FlowIndex>("flow-index.json") :
      readReportJson<FlowShard>(`flow-shards/${key}.json`).then((shard) => {
        if (shard.revision !== shards[key]) throw new Error("The flow shard is from another report release.");
        return shard;
      })).then((flow) => {
      if (flow.schemaVersion !== 1 || !Array.isArray(flow.entries)) throw new Error("Unsupported flow detail.");
      return {
        schemaVersion: flow.schemaVersion,
        entries: flow.entries.filter((row) => versions[row.day] === row.version),
        chapters: flow.chapters?.filter((row) => versions[row.day] === row.version),
      };
    }).catch((error) => {
      requests.delete(key);
      throw error;
    });
    requests.set(key, pending);
    return pending;
  }
  return async (months: string[]): Promise<FlowIndex> => {
    try {
      const parts = await Promise.all(months.map(read));
      return {
        schemaVersion: 1,
        entries: parts.flatMap((part) => part.entries),
        chapters: parts.flatMap((part) => part.chapters ?? []),
      };
    } catch {
      // A newer snapshot may already serve the stable month path.
      return read("all");
    }
  };
}

type DetailContext = {
  load: ReturnType<typeof createFlowDetailLoader>;
  versions: Record<string, string>;
  observations: FlowObservation[];
  days: string[];
  source: string;
};
export const FlowDetailsContext = createContext<DetailContext | undefined>(undefined);

function observationId(row: FlowObservation) {
  return row.day + "#" + row.workId;
}

export function useFlowEvidence(rows: FlowObservation[] = [], { request = true, chapterStage }: {
  request?: boolean; chapterStage?: string;
} = {}) {
  const context = useContext(FlowDetailsContext);
  const evidenceDates = rows.map((row) => row.day);
  if (chapterStage && context) {
    for (const row of context.observations) {
      if (row.stage === chapterStage) evidenceDates.push(row.day);
    }
  }
  const key = request ? [...new Set(evidenceDates.map((day) => day.slice(0, 7)))].sort().reverse().join(",") : "";
  const load = context?.load;
  const [state, setState] = useState<{ load: NonNullable<typeof load>; key: string; flow?: FlowIndex; error?: true }>();
  useEffect(() => {
    if (!load || !key) return;
    let active = true;
    load(key.split(",")).then(
      (flow) => { if (active) setState({ load, key, flow }); },
      () => { if (active) setState({ load, key, error: true }); },
    );
    return () => { active = false; };
  }, [load, key]);

  if (!context) {
    return { items: rows.filter((row): row is IndexedPR => "number" in row), pending: false, error: false };
  }
  const current = state?.load === load && state?.key === key ? state : undefined;
  const flow = current?.flow;
  const byObservation = new Map<string, IndexedPR>();
  for (const row of flow?.entries ?? []) {
    const id = observationId(row);
    if (!byObservation.has(id)) byObservation.set(id, row);
  }
  const items = rows.flatMap((row) => {
    const detail = byObservation.get(observationId(row));
    return detail ? [{ ...detail, stage: row.stage }] : [];
  });
  const chapter = chapterStage && flow
    ? selectChapterIntros(
      flow.chapters?.filter((row) => row.stage === chapterStage), flow.entries, context.versions, context.days, context.source,
    )[chapterStage]
    : undefined;
  return { items, chapter, pending: evidenceDates.length > 0 && !current,
    error: current?.error || (!!flow && items.length !== rows.length) };
}

export function useNearViewport<ElementType extends HTMLElement>(rootMargin = "0px") {
  const [target, observe] = useState<ElementType | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || !target) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin });
    observer.observe(target);
    return () => observer.disconnect();
  }, [near, target, rootMargin]);
  return [observe, near] as const;
}
