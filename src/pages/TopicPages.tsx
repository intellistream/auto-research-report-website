import { BookOpen } from "lucide-react";
import { lazy, Suspense } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import "./topics.css";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import TopicCard, { PipelineReorderingTopicCard, topicCardEntry, topicDirectoryPRs, type TopicCardEntry } from "./TopicCards";
import type { ResearchReport } from "./topic-report";
import type { AcademicPaper } from "./academic-paper";
import type { TopicSurvey } from "./topic-survey";

const PipelineReorderingTopic = lazy(() => import("./PipelineReorderingTopic"));
const RelatedGroupMods = lazy(() => import("../features/group-mods/RelatedGroupMods"));
const TopicResearchReport = lazy(() => import("./TopicResearchReport"));
const TopicAcademicPaper = lazy(() => import("./TopicAcademicPaper"));
const EngineeringTopicWorkbench = lazy(() => import("./EngineeringTopicWorkbench"));
const topicViews = {
  "distributed-parallel-optimization": lazy(() => import("./DistributedParallelTopic")),
  "inference-diagnosis": lazy(() => import("./InferenceDiagnosisTopic")),
  "distributed-inference-control-plane": lazy(() => import("./ControlPlaneTopic")),
  aclgraph: lazy(() => import("./AclGraphTopic")),
  "speculative-decoding": lazy(() => import("./SpecDecTopic")),
  "slo-inference-execution": lazy(() => import("./SloExecutionTopic")),
  "kv-quantization": lazy(() => import("./KvQuantizationTopic")),
  "pd-disaggregation": lazy(() => import("./PdDisaggregationTopic")),
};
const loading = <div className="overview-status-card" role="status">正在加载专题…</div>;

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
  report?: ResearchReport;
  academicPaper?: AcademicPaper;
  survey?: TopicSurvey;
};

export type TopicIndex = { schemaVersion: 1 | 2; topics: Topic[] };
export type TopicDirectoryIndex = { schemaVersion: 1 | 2; topics: (TopicCardEntry & { revision: string })[] };

export default function TopicPages({ index, directory, error }: { index?: TopicIndex; directory?: TopicDirectoryIndex; error?: string }) {
  const { topicId } = useParams();
  const [query] = useSearchParams();
  const view = query.get("view");

  if (topicId === "pipeline-reordering") return <div className="topic-page">
    <AsyncLoadBoundary key={topicId} fallback={<PageLoadError />}>
      <Suspense fallback={loading}><PipelineReorderingTopic /></Suspense>
    </AsyncLoadBoundary>
  </div>;
  const validIndex = index && [1, 2].includes(index.schemaVersion) && Array.isArray(index.topics);
  if (topicId && error) return <div className="overview-status-card error" role="alert">暂无可用的专题索引。<Link to="/reports">查看日报档案</Link></div>;
  if (topicId && !index) return <div className="overview-status-card" role="status">正在加载专题…</div>;
  if (topicId && !validIndex) return <div className="overview-status-card error" role="alert">专题索引格式不受支持。</div>;
  const topic = validIndex ? index.topics.find((row) => row.id === topicId) : undefined;
  if (topicId && !topic) {
    return (
      <div className="overview-status-card">
        没有找到该专题。<Link to="/topics">查看全部专题</Link>
      </div>
    );
  }

  if (topic) {
    const TopicView = Object.hasOwn(topicViews, topic.id) ? topicViews[topic.id as keyof typeof topicViews] : undefined;
    return <div className="topic-page">
      <AsyncLoadBoundary key={topic.id} fallback={<PageLoadError />}>
        <Suspense fallback={null}><RelatedGroupMods topicId={topic.id} /></Suspense>
        <Suspense fallback={loading}>
          {TopicView ? <TopicView topic={topic} />
            : topic.academicPaper && (view !== "report" || !topic.report) ? (
              <TopicAcademicPaper key={topic.academicPaper.version} topic={topic} paper={topic.academicPaper} reportAvailable={index?.schemaVersion === 2 && Boolean(topic.report)} />
            ) : index?.schemaVersion === 2 && topic.report ? (
              <TopicResearchReport key={topic.report.version} topic={topic} report={topic.report} />
            ) : <EngineeringTopicWorkbench key={topic.id} topic={topic} />}
        </Suspense>
      </AsyncLoadBoundary>
    </div>;
  }
  const publishedTopics = directory?.topics ?? (validIndex ? index.topics.map(topicCardEntry) : []);
  const totalTopicPRs = topicDirectoryPRs(publishedTopics);

  return (
    <div className="topic-page">
      <header className="topic-heading topic-dir-hero">
        <div>
          <span className="docx-eyebrow">
            <BookOpen size={14} aria-hidden /> TECHNICAL TOPICS
          </span>
          <h1>技术专题</h1>
          <p>综合前沿论文与多期社区工程证据，深入理解关键推理技术机制、优化路线与适用边界。</p>
        </div>
        <div className="topic-dir-summary">
          <div>
            <strong>{publishedTopics.length + 1}</strong>
            <span>核心专题</span>
          </div>
          <div>
            <strong>{totalTopicPRs}</strong>
            <span>专题工程证据</span>
          </div>
        </div>
      </header>

      <ul className="topic-directory">
        {publishedTopics.map((row) => <TopicCard key={row.id} topic={row} schemaVersion={directory?.schemaVersion ?? index?.schemaVersion} />)}
        <PipelineReorderingTopicCard />
      </ul>
      {error && <p className="overview-status-card error" role="alert">专题索引暂不可用。</p>}
      {!error && !index && !directory && <p className="overview-status-card" role="status">正在加载专题…</p>}
      {!error && !directory && index && !validIndex && <p className="overview-status-card error" role="alert">专题索引格式不受支持。</p>}
    </div>
  );
}
