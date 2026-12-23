import { useSyncExternalStore } from "react";
import { abortable } from "../../abort";
import type { Catalog } from "../../pages/report-preview-data";
import type { Stage } from "../../pages/InferenceMap";
import type { DirectoryIndex } from "../../pages/topic-directory-model";

type Revision = [sha256: string, upstream: number, ascend: number, papers: number, path?: string];
export type ReaderSeed = {
  schema: 1;
  key: string;
  server?: boolean;
  page?: [route: string, version: string];
  stages: Stage[];
  sources: string[];
  days: [day: string, title: string, current: number, versions: Revision[], counts: number[][]][];
  repeats: [source: number, observations: [day: number, stage: number][]][];
  topicBatch: string;
  directory?: DirectoryIndex;
  searchCount: number;
};
export type Publication = {
  seed: ReaderSeed;
  catalog: Catalog;
  headlines: Map<string, string>;
  days: string[];
};
export type Counts = { total: number; n: (stage: Stage) => number };
export type Summary = { total: Counts; up: Counts; down: Counts; daily: (Counts & { date: string })[] };

export function decodeSeed(seed: ReaderSeed): Publication {
  if (seed.schema !== 1 || !/^[a-f0-9]{64}$/.test(seed.key)) throw Error("不支持的日报快照。");
  const catalog: Catalog = { schemaVersion: 1, days: {} };
  const headlines = new Map<string, string>();
  const days = seed.days.map(([day, title, current, revisions]) => {
    const versions = revisions.map(([sha256, upstream, ascend, papers, path]) => ({
      sha256, counts: { upstream, ascend, papers }, path: path ?? `${day}/${sha256}/report.json`,
    }));
    catalog.days[day] = { current: versions[current].sha256, versions };
    headlines.set(day, title);
    return day;
  });
  return { seed, catalog, headlines, days };
}

// Add per-day histograms. Only PRs spanning multiple days can change
// classification in the selected interval. No PR identities are needed here.
export function summarize(seed: ReaderSeed, days: string[], source: string): Summary {
  const { stages, sources } = seed;
  const selected = new Set(days);
  const blank = () => stages.map(() => 0);
  const upstream = blank(), ascend = blank();
  const side = sources.map(name => name.endsWith("-ascend") ? ascend : upstream);
  const counts = (values: number[]): Counts => ({
    total: values.reduce((sum, value) => sum + value, 0),
    n: key => values[stages.indexOf(key)] ?? 0,
  });
  const daily = [];
  for (const [date, , , , buckets] of seed.days) {
    if (!selected.has(date)) continue;
    const values = blank();
    buckets.forEach((bucket, i) => {
      if (source && sources[i] !== source) return;
      bucket.forEach((n, j) => {
        values[j] += n;
        side[i][j] += n;
      });
    });
    daily.push({ date, ...counts(values) });
  }
  const conflict = stages.indexOf("classification_conflict");
  for (const [repo, repeats] of seed.repeats) {
    if (source && sources[repo] !== source) continue;
    let common: number | undefined;
    for (const [index, stage] of repeats) {
      if (!selected.has(seed.days[index][0])) continue;
      side[repo][stage]--;
      common = common === undefined || common === stage ? stage : conflict;
    }
    if (common !== undefined) side[repo][common]++;
  }
  return { daily, up: counts(upstream), down: counts(ascend), total: counts(upstream.map((n, i) => n + ascend[i])) };
}

const element = typeof document !== "undefined" ? document.getElementById("reader-seed") : null;
let current = element?.textContent ? decodeSeed(JSON.parse(element.textContent)) : undefined;
let checking: Promise<void> | undefined;
let last = Date.now();
const listeners = new Set<() => void>();
export const publication = () => current;
export const usePublication = () => useSyncExternalStore(subscribe, publication, publication);

function subscribe(callback: () => void) {
  listeners.add(callback);
  if (current?.seed.server && listeners.size === 1) {
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("focus", onFocus);
  }
  return () => {
    listeners.delete(callback);
    if (!listeners.size) {
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("focus", onFocus);
    }
  };
}
function onFocus() {
  if (!document.hidden) void revalidateReader();
}
export function revalidateReader(force = false) {
  const previous = current?.seed;
  if (!previous?.server || (!force && Date.now() - last < 60_000)) return;
  if (checking) return checking;
  const signal = AbortSignal.timeout(8000);
  const refresh = fetch("/api/reader/snapshot", {
    headers: { "If-None-Match": '"' + previous.key + '"' }, credentials: "omit", signal,
  }).then(async response => {
    if (response.ok) {
      const data = decodeSeed(await response.json());
      signal.throwIfAborted();
      if (data.seed.key !== current?.seed.key) {
        current = data;
        listeners.forEach(callback => callback());
      }
    }
    if (!signal.aborted && (response.ok || response.status === 304)) last = Date.now();
  });
  return checking = abortable(refresh, signal)
    .catch(() => { /* A transient refresh failure preserves this verified snapshot. */ })
    .finally(() => { checking = undefined; });
}
