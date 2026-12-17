import KvReuseTopic from "./KvReuseTopic";
import TopicDirectory from "./TopicDirectory";
import PipelineReorderingTopic from "./PipelineReorderingTopic";
import { createTopicRoute } from "./TopicRoute";
import "./topics.css";
import { ArchivedRelatedGroupMods } from "../features/group-mods/RelatedGroupMods";
import TopicResearchReport from "./TopicResearchReport";
import { PinnedAnalysis } from "./AnalysisSelection";
import PublicTopicVersion from "./PublicTopicVersion";
import type { ResearchReport } from "./topic-report";
import TopicAcademicPaper from "./TopicAcademicPaper";
import type { AcademicPaper } from "./academic-paper";
import type { TopicSurvey } from "./topic-survey";
import ControlPlaneTopic from "./ControlPlaneTopic";
import AclGraphTopic from "./AclGraphTopic";
import SloExecutionTopic from "./SloExecutionTopic";
import SpecDecTopic from "./SpecDecTopic";
import KvQuantizationTopic from "./KvQuantizationTopic";
import KvEvictionTopic from "./KvEvictionTopic";
import EngineeringTopicWorkbench from "./EngineeringTopicWorkbench";
import PdDisaggregationTopic from "./PdDisaggregationTopic";
import InferenceDiagnosisTopic from "./InferenceDiagnosisTopic";
import DistributedParallelTopic from "./DistributedParallelTopic";
import RsiTopic from "./RsiTopic";
import SparseKvTopic from "./SparseKvTopic";
import OperatorOptimizationTopic from "./OperatorOptimizationTopic";

export type Entry = {
  workId: string;
  title: string;
  repository: "vllm" | "vllm-ascend";
  url: string;
  day: string;
  version: string;
  number: string;
  label: string;
  reason: string;
  method: "manual" | "rule";
  summary: string;
  stage?: string;
};

export type Topic = {
  id: string;
  title: string;
  description: string;
  labels: Record<string, string>;
  coverage: { firstDay: string; lastDay: string; days: number; prs: number };
  counts: { total: number; byRepository: Record<string, number> };
  entries: Entry[];
  candidateBaseline?: string[];
  /** Editorial context for an explicitly pinned retired report, not a live publication. */
  archivedSurvey?: TopicSurvey;
  report?: ResearchReport;
  academicPaper?: AcademicPaper;
  survey?: TopicSurvey;
};

export type TopicIndex = { schemaVersion: 1 | 2; topics: Topic[] };

// Synchronous entry for static rendering and publication checks.
export const readers = {
  TopicDirectory, PipelineReorderingTopic, ArchivedRelatedGroupMods, PinnedAnalysis,
  PublicTopicVersion, TopicAcademicPaper, TopicResearchReport, EngineeringTopicWorkbench,
  topics: {
    "distributed-parallel-optimization": DistributedParallelTopic,
    "inference-diagnosis": InferenceDiagnosisTopic,
    "distributed-inference-control-plane": ControlPlaneTopic,
    "aclgraph": AclGraphTopic,
    "speculative-decoding": SpecDecTopic,
    "slo-inference-execution": SloExecutionTopic,
    "kv-quantization": KvQuantizationTopic,
    "kv-eviction": KvEvictionTopic,
    "pd-disaggregation": PdDisaggregationTopic,
    "rsi": RsiTopic,
    "sparse-kv": SparseKvTopic,
    "kv-reuse": KvReuseTopic,
    "operator-optimization": OperatorOptimizationTopic,
  },
};
export default createTopicRoute(readers);
