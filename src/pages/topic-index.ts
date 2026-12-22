import builtBatch from "virtual:topic-index-batch";
import { publicJson, publicResource } from "../features/reader/public-resource";
import { publication } from "../features/reader/snapshot";
import { queryReader } from "../features/reader/query";
import type { TopicIndex } from "./TopicPages";
import { canPrefetch, readJson, reportAsset } from "./report-preview-data";

export function topicKey(id: string) {
  return (publication()?.seed.topicBatch ?? builtBatch) + "/" + id;
}

async function readShard(key: string, signal: AbortSignal) {
  const [batch, id] = key.split("/");
  const url = reportAsset(`topic-index/${batch}/${id}.json`);
  return publicResource(url, signal, async signal => {
    const index = await publicJson<TopicIndex>(url, signal);
    if (![1, 2].includes(index.schemaVersion) || !Array.isArray(index.topics)
      || index.topics.length !== 1 || index.topics[0]?.id !== id) throw new Error("专题数据不匹配。");
    return index;
  }, 600_000);
}

let intent: AbortController | undefined;
export function prefetchTopicIndex(path: string) {
  const id = /^\/topics\/([a-z0-9][a-z0-9-]*)\/?$/.exec(path)?.[1];
  if (!builtBatch || !id || id === "pipeline-reordering" || !canPrefetch()) return;
  intent?.abort();
  intent = new AbortController();
  void readShard(topicKey(id), intent.signal).catch(() => {});
}

export async function loadTopicIndex(key: string, signal: AbortSignal): Promise<TopicIndex> {
  if (!/^[0-9a-f]{64}\/[a-z0-9][a-z0-9-]*$/.test(key)) return { schemaVersion: 2, topics: [] };
  try {
    return await readShard(key, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    const current = publication()?.seed;
    if (current?.server) {
      const [batch, id] = key.split("/");
      if (batch !== current.topicBatch) throw error;
      return queryReader({ kind: "topic", id }, signal, current.key);
    }
    // Unversioned offline mirrors and older releases can lack split topics.
    return readJson<TopicIndex>("topics.json", signal);
  }
}
