import { representativePaperCount, researchOrder } from "./kv-research-reading";
import TopicDirectoryCard from "./TopicDirectoryCard";
import type { Topic } from "./TopicPages";
import type { DirectoryTopic } from "./topic-directory-model";
import type { ResearchReport } from "./topic-report";
import { academicPaperHrefs, type AcademicPaper } from "./academic-paper";
import { directions } from "./control-plane-directions";
import data from "virtual:topic-directory-stats";

type CardTopic = Topic | DirectoryTopic;
const sections = [{ label: "导引", search: "" }, { label: "专题剖析", search: "view=analysis" }] as const;
type Counts = { upstreamPrs: number; ascendPrs: number };
const repositories = (stats: Counts) => ({ vllm: stats.upstreamPrs, "vllm-ascend": stats.ascendPrs });

export function KvReuseTopicCard({ topic }: { topic: CardTopic }) {
  const labels = { vllm: "vLLM", "vllm-ascend": "昇腾", "vllm-project/router": "vLLM Router",
    "LMCache/LMCache": "LMCache", "sgl-project/sglang": "SGLang", "NVIDIA/TensorRT-LLM": "TensorRT-LLM", "ai-dynamo/dynamo": "Dynamo" };
  return <TopicDirectoryCard title={topic.title} description={topic.description} path="/topics/kv-reuse"
    status="技术专题 · 问题驱动剖析" summary={researchOrder.length + " 类研究问题 · " + topic.counts.total + " 条工程 PR"}
    detail={representativePaperCount + " 篇代表论文 · 6 个剖析案例"} repositories={topic.counts.byRepository}
    repositoryLabels={labels} sections={sections} />;
}

export function OperatorOptimizationCard({ topic }: { topic: CardTopic }) {
  const stats = data.operator;
  return <TopicDirectoryCard title={topic.title} description={topic.description} path={`/topics/${topic.id}`}
    summary={`${stats.problems} 个问题 · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文 · 组内 OPset 实测对照`}
    repositories={repositories(stats)} sections={sections} />;
}

export function PipelineReorderingTopicCard() {
  const { title, description, path, sections, stats } = data.pipeline;
  return <TopicDirectoryCard title={title} description={description} path={path}
    status="技术专题 · 持续整理" summary={stats.problems + " 个问题 · " + stats.totalCards + " 份材料"}
    detail={stats.papers + " 篇论文 · " + stats.prs + " 条 PR · 连续导引与问题剖析"}
    repositories={repositories(stats)} sections={sections} />;
}

export function AclGraphTopicCard() {
  const stats = data.acl;
  return <TopicDirectoryCard title="ACL Graph" description="图重放如何减少主机等待？输入形状变化后，哪些计算还能复用？"
    path="/topics/aclgraph" status="技术专题 · 问题驱动剖析"
    summary={`${stats.problems} 大核心问题 · ${stats.prs} 条工程 PR`}
    detail={`${stats.papers} 篇论文 · ${stats.fulltextPapers} 篇全文精读`} repositories={repositories(stats)} sections={sections} />;
}

export function SpecDecTopicCard({ topic }: { topic: CardTopic }) {
  const stats = data.specDec;
  const entryCount = "entryCount" in topic ? topic.entryCount : topic.entries.length;
  return <TopicDirectoryCard title="Speculative Decoding"
    description="草稿模型多猜几个词就能加速吗？看接受率、验证开销和批量怎样影响吞吐。"
    path="/topics/speculative-decoding" summary={`${stats.problems} 个问题 · ${stats.prs} 条剖析 PR`}
    detail={`${stats.papers} 篇论文 · ${entryCount} 条日报记录`}
    repositories={topic.counts.byRepository} sections={[...sections, { label: "PR 与趋势", search: "view=evidence" }]} />;
}

export function ControlPlaneCard({ topic }: { topic: CardTopic }) {
  return <TopicDirectoryCard title={topic.title} description={topic.description} path="/topics/distributed-inference-control-plane"
    summary={`${topic.counts.total} 条工程 PR`} repositories={topic.counts.byRepository}
    sections={directions.map(([id, label]) => ({ label, search: `view=${id}` }))} />;
}

export function SloExecutionCard({ topic }: { topic: CardTopic }) {
  const stats = data.slo;
  return <TopicDirectoryCard title={topic.title} description={topic.description} path={`/topics/${topic.id}`}
    summary={`${stats.problems} 个问题 · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文`}
    repositories={repositories(stats)} sections={sections} />;
}

export function KvQuantizationTopicCard({ topic }: { topic: CardTopic }) {
  const stats = data.kvQuantization;
  return <TopicDirectoryCard title={topic.title} description={topic.description} path="/topics/kv-quantization"
    summary={`${stats.problems} 个技术问题 · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文`}
    repositories={stats.repositories}
    repositoryLabels={{ "vllm-project/vllm": "vLLM", "vllm-project/vllm-ascend": "vLLM Ascend", "vLLM-HUST/llm-workloads-and-benchmarks": "vLLM-HUST 基准" }}
    sections={sections} />;
}

export function KvEvictionTopicCard() {
  const { title, description, path, stats, repositories: counts } = data.kvEviction;
  return <TopicDirectoryCard title={title} description={description} path={path}
    summary={`${stats.problems} 个问题 · ${stats.papers} 篇论文 · ${stats.prs} 条工程 PR`}
    repositories={{ vllm: counts["vllm-project/vllm"], SGLang: counts["sgl-project/sglang"] }} sections={sections} />;
}

export function PdDisaggregationTopicCard({ topic }: { topic: CardTopic }) {
  const stats = data.pd;
  return <TopicDirectoryCard title={topic.title} description={topic.description} path="/topics/pd-disaggregation"
    summary={`${stats.problems} 个技术问题 · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文 · 含 SGLang 工程实现`}
    repositories={repositories(stats)} sections={sections} />;
}

export function SparseKvTopicCard({ topic }: { topic: CardTopic }) {
  const { stats, repositories } = data.sparseKv;
  return <TopicDirectoryCard title={topic.title} description={topic.description} path="/topics/sparse-kv"
    summary={`${stats.problems} 个技术问题 · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文`}
    repositories={repositories} sections={sections} />;
}

export function DistributedParallelTopicCard() {
  const { stats, repositories } = data.parallel;
  return <TopicDirectoryCard title="分布式并行计算优化" path="/topics/distributed-parallel-optimization"
    description="增加设备后，通信会抵消多少计算收益？如何选择并行策略和分片方式？"
    status="技术专题 · 多设备推理执行" summary={`${stats.problems} 个问题 · ${stats.prs} 条工程 PR`}
    detail={`${stats.papers} 篇论文`} repositories={repositories} sections={sections} />;
}

export function InferenceDiagnosisTopicCard() {
  const stats = data.diagnosis;
  return <TopicDirectoryCard title="推理优化定位" path="/topics/inference-diagnosis"
    description="一次请求慢在哪里？从负载和时间线定位瓶颈，再用对照实验验证。"
    status="技术专题 · 性能分析与优化决策" summary={`${stats.problems} 个问题 · ${stats.prs} 条工程 PR`}
    detail={`${stats.papers} 篇论文`} repositories={{ vllm: stats.upstreamPrs }} sections={sections} />;
}

export function RsiTopicCard({ topic }: { topic: CardTopic }) {
  const { path, groups, stats, repositories } = data.rsi;
  return <TopicDirectoryCard title={topic.title} description={topic.description} path={path}
    summary={`${groups} 部分 · ${stats.problems} 个问题`}
    detail={`${stats.papers} 篇论文与报告 · ${stats.prs} 条工程 PR`}
    repositories={repositories} repositoryLabels={{ "open-agent-infra/RSInfer": "RSInfer", "sgl-project/sglang": "SGLang", "InternLM/lmdeploy": "LMDeploy", "flashinfer-ai/flashinfer": "FlashInfer" }} sections={sections} />;
}

export function EngineeringTopicCard({ topic }: { topic: CardTopic }) {
  return <TopicDirectoryCard title={topic.title} description={topic.description} path={`/topics/${topic.id}`}
    summary={<>{topic.counts.total} 条工程证据 · 截至 <time dateTime={topic.coverage.lastDay}>{topic.coverage.lastDay}</time></>}
    detail={`${Object.keys(topic.labels).length} 个子方向`} repositories={topic.counts.byRepository}
    sections={[{ label: "原理导引" }, { label: "技术路线", search: "focus=routes" }, { label: "工程证据", search: "focus=evidence" }]} />;
}

export function TopicReportCard({ topic, report }: { topic: CardTopic; report: ResearchReport }) {
  const papers = report.references.filter(ref => ref.kind === "paper").length;
  return <TopicDirectoryCard title={report.title} description={report.abstract} path={`/topics/${topic.id}`}
    status="动态综述" summary={<time dateTime={report.asOf}>{report.asOf}</time>}
    detail={<>{papers} 篇论文 · {report.gaps.length} 个研究方向 · 修订 {report.revision}{report.researchQuestions[0] && <span>核心研究问题：{report.researchQuestions[0]}</span>}</>}
    repositories={topic.counts.byRepository} sections={[{ label: "阅读报告" }]} />;
}

export function AcademicPaperCard({ topic, paper }: { topic: CardTopic; paper: AcademicPaper }) {
  if (!academicPaperHrefs(topic.id, paper)) return <TopicDirectoryCard title={topic.title} status="学术综述稿" description="论文版本元数据无效，等待修正。" />;
  return <TopicDirectoryCard title={paper.title} description={paper.abstract} path={`/topics/${topic.id}`}
    status="学术综述稿" summary={<time dateTime={paper.literatureCutoff}>{paper.literatureCutoff}</time>}
    detail={`关键词：${paper.keywords.join("；")}`} repositories={topic.counts.byRepository} sections={[{ label: "阅读论文全文" }]} />;
}
