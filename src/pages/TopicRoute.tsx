import { Recovery } from "../shell/Controls";
import TopicSkeleton from "./TopicSkeleton";
import type { ComponentProps, ComponentType } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { Topic, TopicIndex, readers } from "./TopicPages";

type Reader = ComponentType<{ topic: Topic; entries: Topic["entries"] }>;
type Special = Omit<typeof readers, "topics">;
type Readers = { [K in keyof Special]: ComponentType<ComponentProps<Special[K]>> } & {
  topics: Record<keyof typeof readers.topics, Reader>;
};

export type TopicPageProps = { index?: TopicIndex; error?: string };

// Both the synchronous publication renderer and the browser use the same
// publication checks, pinned-version precedence and fallback readers.
export function createTopicRoute(views: Readers) {
  const { TopicDirectory, PipelineReorderingTopic, ArchivedRelatedGroupMods, PinnedAnalysis,
    PublicTopicVersion, TopicAcademicPaper, TopicResearchReport, EngineeringTopicWorkbench } = views;

  return function TopicPages({ index, error }: TopicPageProps) {
    const { topicId } = useParams();
    const [query] = useSearchParams();
    const view = query.get("view");
    if (!topicId) return <TopicDirectory index={index} error={error} />;
    if (topicId === "pipeline-reordering") return <div className="topic-page"><PipelineReorderingTopic /></div>;
    if (error) return <Recovery message="暂无可用的专题索引。" detail={error}><Link to="/topics">返回技术专题</Link></Recovery>;
    if (!index) return <TopicSkeleton />;
    if (![1, 2].includes(index.schemaVersion) || !Array.isArray(index.topics))
      return <div className="overview-status-card error" role="alert">专题索引格式不受支持。</div>;

    const topic = index.topics.find(row => row.id === topicId);
    if (!topic) return <Recovery message="没有找到该专题。"><Link to="/topics">返回技术专题</Link></Recovery>;
    const Dedicated = Object.hasOwn(views.topics, topicId) ? views.topics[topicId as keyof typeof views.topics] : undefined;
    const pinned = view === "report" && query.has("version");
    return (
      <div className="topic-page">
        {view === "analysis-source" ? (
          <PinnedAnalysis title={topic.title} topic={topic.id} version={query.get("version") ?? ""} />
        ) : pinned ? (
          <PublicTopicVersion topic={topic} version={query.get("version")!} />
        ) : Dedicated ? (
          <Dedicated topic={topic} entries={topic.entries} />
        ) : topic.academicPaper && (view !== "report" || !topic.report) ? (
          <TopicAcademicPaper key={topic.academicPaper.version} topic={topic} paper={topic.academicPaper} reportAvailable={index.schemaVersion === 2 && Boolean(topic.report)} />
        ) : index.schemaVersion === 2 && topic.report ? (
          <TopicResearchReport key={topic.report.version} topic={topic} report={topic.report} />
        ) : (
          <EngineeringTopicWorkbench key={topic.id} topic={topic} />
        )}
        {(view === "analysis-source" || pinned) &&
          <ArchivedRelatedGroupMods topicId={topic.id} hideEmpty={topic.id === "rsi" || topic.id === "operator-optimization"} />}
      </div>
    );
  };
}
