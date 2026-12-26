import type { ComponentType } from "react";
import { useSearchParams } from "react-router-dom";
import { analysisSection, operatorSection, specDecSection } from "./analysis-section";
import type { Topic } from "./TopicPages";
import { lazyReader } from "./lazy-reader";
import { createTopicRoute } from "./TopicRoute";

// Vite remembers CSS URLs even when the network request fails. Keep the
// original rejection for React.lazy so it cannot render an unstyled reader.
let styles: Promise<unknown> | undefined;
function reader<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return lazyReader(() => Promise.all([load(), styles ??= import("./topics.css")]).then(([module]) => module));
}

const aclGraph = {
  guide: reader(() => import("./AclGraphGuide")),
  analysis: reader(() => import("./AclGraphAnalysisPage")),
};

function BrowserAclGraphTopic() {
  const [query] = useSearchParams();
  const Page = aclGraph[analysisSection(query)];
  return <Page />;
}

const operator = {
  guide: reader(() => import("./OperatorGuide")),
  analysis: reader(() => import("./OperatorAnalysis")),
};

function BrowserOperatorTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const Page = operator[operatorSection(query)];
  return <Page topic={topic} />;
}

const specDec = {
  guide: reader(() => import("./SpecDecGuide").then(m => ({ default: m.SpecDecGuidePage }))),
  analysis: reader(() => import("./SpecDecAnalysis").then(m => ({ default: m.SpecDecAnalysisPage }))),
  evidence: reader(() => import("./SpecDecCommunity").then(m => ({ default: m.SpecDecCommunityPage }))),
};

function BrowserSpecDecTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const Page = specDec[specDecSection(query)];
  return <Page topic={topic} />;
}

const topics = {
  "distributed-parallel-optimization": reader(() => import("./DistributedParallelTopic")),
  "inference-diagnosis": reader(() => import("./InferenceDiagnosisTopic")),
  "distributed-inference-control-plane": reader(() => import("./ControlPlaneTopic")),
  "slo-inference-execution": reader(() => import("./SloExecutionTopic")),
  "kv-quantization": reader(() => import("./KvQuantizationTopic")),
  "kv-eviction": reader(() => import("./KvEvictionTopic")),
  "pd-disaggregation": reader(() => import("./PdDisaggregationTopic")),
  "rsi": reader(() => import("./RsiTopic")),
  "sparse-kv": reader(() => import("./SparseKvTopic")),
  "kv-reuse": reader(() => import("./KvReuseTopic")),
};
const views = {
  topics: {
    ...topics,
    aclgraph: BrowserAclGraphTopic,
    "operator-optimization": BrowserOperatorTopic,
    "speculative-decoding": BrowserSpecDecTopic,
  },
  TopicDirectory: reader(() => import("./TopicDirectory")),
  PipelineReorderingTopic: reader(() => import("./PipelineReorderingTopic")),
  PinnedAnalysis: reader(() => import("./AnalysisSelection").then(m => ({ default: m.PinnedAnalysis }))),
  ArchivedRelatedGroupMods: reader(() => import("../features/group-mods/RelatedGroupMods").then(m => ({ default: m.ArchivedRelatedGroupMods }))),
  PublicTopicVersion: reader(() => import("./PublicTopicVersion")),
  TopicAcademicPaper: reader(() => import("./TopicAcademicPaper")),
  TopicResearchReport: reader(() => import("./TopicResearchReport")),
  EngineeringTopicWorkbench: reader(() => import("./EngineeringTopicWorkbench")),
};

function topicTarget(pathname: string, search: string) {
  const id = /^\/topics\/([^/]+)\/?$/.exec(pathname)?.[1];
  if (!id) return;
  if (id === "pipeline-reordering") return { key: id, reader: views.PipelineReorderingTopic };
  const query = new URLSearchParams(search);
  const view = query.get("view");
  if (view === "analysis-source" || (view === "report" && query.has("version"))) {
    return {
      key: [id, view, query.get("version")].join(":"),
      reader: view === "analysis-source" ? views.PinnedAnalysis : views.PublicTopicVersion,
    };
  }
  if (id === "aclgraph") {
    const section = analysisSection(query);
    return { key: id + ":" + section, reader: aclGraph[section] };
  }
  if (id === "operator-optimization") {
    const section = operatorSection(query);
    return { key: id + ":" + section, reader: operator[section] };
  }
  if (id === "speculative-decoding") {
    const section = specDecSection(query);
    return { key: id + ":" + section, reader: specDec[section] };
  }
  return { key: id, reader: Object.hasOwn(topics, id) ? topics[id as keyof typeof topics] : undefined };
}

export function topicReaderKey(pathname: string, search: string) {
  return topicTarget(pathname, search)?.key ?? "topic-directory";
}

export function preloadTopicReader(pathname: string, search = "") {
  return topicTarget(pathname, search)?.reader?.preload();
}

export default createTopicRoute(views);
