import type { Topic, TopicIndex } from "./TopicPages";

export type DirectoryTopic = Pick<Topic, "id" | "title" | "description" | "labels" | "coverage" | "counts" | "report" | "academicPaper"> & { entryCount: number };
export type DirectoryIndex = { schemaVersion: TopicIndex["schemaVersion"]; topics: DirectoryTopic[] };

// Dedicated cards do not render archived reports, manuscript assets or evidence entries.
export const topicGuides = {
  aclgraph: "AclGraphGuide",
  "speculative-decoding": "SpecDecGuide",
  "distributed-inference-control-plane": "ControlPlaneTopic",
  "inference-diagnosis": "InferenceDiagnosisTopic",
  "slo-inference-execution": "SloExecutionTopic",
  "kv-quantization": "KvQuantizationTopic",
  "distributed-parallel-optimization": "DistributedParallelTopic",
  "pd-disaggregation": "PdDisaggregationTopic",
  rsi: "RsiTopic",
  "sparse-kv": "SparseKvTopic",
  "kv-eviction": "KvEvictionTopic",
  "operator-optimization": "OperatorOptimizationTopic",
  "kv-reuse": "KvReuseTopic",
} satisfies Record<keyof typeof import("./TopicPages").readers.topics, string>;
export const dedicatedCards = new Set(Object.keys(topicGuides));

export function projectTopicDirectoryIndex(index: TopicIndex): DirectoryIndex {
  if (![1, 2].includes(index.schemaVersion) || !Array.isArray(index.topics)) throw new Error("Unsupported topic index format");
  return {
    schemaVersion: index.schemaVersion,
    topics: index.topics.map(({ id, title, description, labels, coverage, counts, entries, report, academicPaper }) => ({
      id, title, description, labels, coverage, counts, entryCount: entries.length,
      ...(!dedicatedCards.has(id) ? { report, academicPaper } : {}),
    })),
  };
}
