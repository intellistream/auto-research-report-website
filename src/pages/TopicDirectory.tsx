import { DirectoryHeading, Recovery } from "../shell/Controls";
import TopicSkeleton from "./TopicSkeleton";
import type { TopicIndex } from "./TopicPages";
import type { DirectoryIndex } from "./topic-directory-model";
import { KvReuseTopicCard, OperatorOptimizationCard, PipelineReorderingTopicCard, AclGraphTopicCard, SpecDecTopicCard, ControlPlaneCard, SloExecutionCard, KvQuantizationTopicCard, KvEvictionTopicCard, PdDisaggregationTopicCard, SparseKvTopicCard, DistributedParallelTopicCard, InferenceDiagnosisTopicCard, RsiTopicCard, EngineeringTopicCard, TopicReportCard, AcademicPaperCard } from "./TopicDirectoryCards";
import data from "virtual:topic-directory-stats";
import "./topics.css";

export default function TopicDirectory({ index, error }: { index?: TopicIndex | DirectoryIndex; error?: string }) {
  // Directory and statistics form one snapshot, never a partially loaded list.
  if (error) return <Recovery message="专题目录暂时无法加载" detail={error} onRetry={() => window.location.reload()} retryLabel="重新加载网页" />;
  if (!index) return <TopicSkeleton directory />;
  if (![1, 2].includes(index.schemaVersion) || !Array.isArray(index.topics)) return <Recovery message="专题索引格式不受支持" onRetry={() => window.location.reload()} retryLabel="重新加载网页" />;
  const publishedTopics = index.topics;
  const kvReuse = publishedTopics.find(row => row.id === "kv-reuse");
  const operator = publishedTopics.find(row => row.id === "operator-optimization");
  const totalTopicPRs = publishedTopics.reduce((sum, t) => {
    if (t.id === "operator-optimization") return sum + data.operator.prs;
    if (t.id === "aclgraph") return sum + data.acl.prs;
    if (t.id === "kv-quantization") return sum + data.kvQuantization.prs;
    if (t.id === "kv-eviction") return sum + data.kvEviction.stats.prs;
    if (t.id === "pd-disaggregation") return sum + data.pd.prs;
    if (t.id === "sparse-kv") return sum + data.sparseKv.stats.prs;
    return sum + (t.counts?.total ?? 0);
  }, data.pipeline.stats.prs);

  return (
    <div className="topic-page">
      <DirectoryHeading className="topic-heading topic-dir-hero" title="技术专题">
        <div className="topic-dir-summary directory-summary">
          <div>
            <strong>{publishedTopics.length + 1}</strong>
            <span>专题</span>
          </div>
          <div>
            <strong>{totalTopicPRs}</strong>
            <span>相关 PR</span>
          </div>
        </div>
      </DirectoryHeading>

      <ul className="topic-directory">
        {publishedTopics.filter(row => row !== operator && row !== kvReuse).map((row) =>
          row.id === "distributed-parallel-optimization" ? (
            <DistributedParallelTopicCard key={row.id} />
          ) : row.id === "inference-diagnosis" ? (
            <InferenceDiagnosisTopicCard key={row.id} />
          ) : row.id === "distributed-inference-control-plane" ? (
            <ControlPlaneCard key={row.id} topic={row} />
          ) : row.id === "aclgraph" ? (
            <AclGraphTopicCard key={row.id} />
          ) : row.id === "speculative-decoding" ? (
            <SpecDecTopicCard key={row.id} topic={row} />
          ) : row.id === "slo-inference-execution" ? (
            <SloExecutionCard key={row.id} topic={row} />
          ) : row.id === "kv-quantization" ? (
            <KvQuantizationTopicCard key={row.id} topic={row} />
          ) : row.id === "kv-eviction" ? (
            <KvEvictionTopicCard key={row.id} />
          ) : row.id === "pd-disaggregation" ? (
            <PdDisaggregationTopicCard key={row.id} topic={row} />
          ) : row.id === "rsi" ? (
            <RsiTopicCard key={row.id} topic={row} />
          ) : row.id === "sparse-kv" ? (
            <SparseKvTopicCard key={row.id} topic={row} />
          ) : row.academicPaper ? (
            <AcademicPaperCard key={row.id} topic={row} paper={row.academicPaper} />
          ) : row.report && index?.schemaVersion === 2 ? (
            <TopicReportCard key={row.id} topic={row} report={row.report} />
          ) : (
            <EngineeringTopicCard key={row.id} topic={row} />
          ),
        )}
        <PipelineReorderingTopicCard />
        {operator && <OperatorOptimizationCard topic={operator} />}
        {kvReuse && <KvReuseTopicCard topic={kvReuse} />}
      </ul>
    </div>
  );
}
