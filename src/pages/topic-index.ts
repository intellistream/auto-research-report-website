import batch from "virtual:topic-index-batch";
import type { TopicIndex } from "./TopicPages";
import { canPrefetch, readJson } from "./report-preview-data";

async function readShard(id: string, signal: AbortSignal) {
  const index = await readJson<TopicIndex>(`topic-index/${batch}/${id}.json`, signal);
  if (![1, 2].includes(index.schemaVersion) || !Array.isArray(index.topics)
    || index.topics.length !== 1 || index.topics[0]?.id !== id) throw new Error("Invalid topic shard");
  return index;
}

// Only the last directory intent can be consumed. Never prefetch the full fallback.
let prepared: { id: string; controller: AbortController; request: Promise<TopicIndex>; timer: number } | undefined;

function discard() {
  if (!prepared) return;
  window.clearTimeout(prepared.timer);
  prepared.controller.abort();
  prepared = undefined;
}

export function prefetchTopicIndex(path: string) {
  const id = /^\/topics\/([a-z0-9][a-z0-9-]*)\/?$/.exec(path)?.[1];
  if (!batch || !id || id === "pipeline-reordering" || prepared?.id === id || !canPrefetch()) return;
  discard();
  const controller = new AbortController();
  const request = readShard(id, controller.signal);
  prepared = { id, controller, request, timer: window.setTimeout(discard, 15000) };
  void request.catch(() => { if (prepared?.request === request) discard(); });
}

export async function loadTopicIndex(id: string, signal: AbortSignal): Promise<TopicIndex> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return { schemaVersion: 2, topics: [] };
  try {
    if (prepared?.id !== id) return await readShard(id, signal);
    const warm = prepared;
    prepared = undefined;
    window.clearTimeout(warm.timer);
    signal.addEventListener("abort", () => warm.controller.abort(), { once: true });
    return await warm.request;
  } catch (error) {
    if (signal.aborted) throw error;
    // Older snapshots and independent live updates may not have this build's batch.
    return readJson<TopicIndex>("topics.json", signal);
  }
}
