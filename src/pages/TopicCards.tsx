import facts from "virtual:topic-directory-metrics";
import TopicDirectoryCard from "./TopicDirectoryCard";
import { academicPaperHrefs } from "./academic-paper";
import type { Topic } from "./TopicPages";
import type { ResearchReport } from "./topic-report";
import { controlPlaneDirections, distributedParallelDescription, distributedParallelTitle, inferenceDiagnosisDescription, inferenceDiagnosisTitle, topicAnalysisSections } from "./topic-navigation";

type ReportSummary = Pick<ResearchReport, "title" | "abstract" | "asOf" | "revision"> & {
  papers: number;
  directions: number;
  question?: string;
};

export type TopicCardEntry = Pick<Topic, "id" | "title" | "description" | "labels" | "coverage" | "counts" | "academicPaper"> & {
  entryCount: number;
  reportSummary?: ReportSummary;
};

export function topicCardEntry(topic: Topic): TopicCardEntry {
  const { id, title, description, labels, coverage, counts, academicPaper, report } = topic;
  return {
    id, title, description, labels, coverage, counts, academicPaper, entryCount: topic.entries.length,
    reportSummary: report && {
      title: report.title, abstract: report.abstract, asOf: report.asOf, revision: report.revision,
      papers: report.references.filter((reference) => reference.kind === "paper").length,
      directions: report.gaps.length, question: report.researchQuestions[0],
    },
  };
}

export function topicDirectoryPRs(topics: TopicCardEntry[]) {
  const overrides = new Map([
    ["aclgraph", facts.aclgraph.prs], ["kv-quantization", facts.kv.prs], ["pd-disaggregation", facts.pd.prs],
  ]);
  return topics.reduce((sum, topic) => sum + (overrides.get(topic.id) ?? topic.counts?.total ?? 0), facts.pipeline.prs);
}

export function PipelineReorderingTopicCard() {
  const stats = facts.pipeline;
  return <TopicDirectoryCard
    title={stats.title} description={stats.description} path={stats.path} status="技术专题 · 持续整理"
    summary={`${stats.problems} 个问题 · ${stats.totalCards} 份材料`}
    detail={`${stats.papers} 篇论文 · ${stats.prs} 条 PR · 连续导引与问题剖析`}
    repositories={{ vllm: stats.upstreamPrs, "vllm-ascend": stats.ascendPrs }} sections={stats.sections}
  />;
}

export function AclGraphTopicCard() {
  const stats = facts.aclgraph;
  return <TopicDirectoryCard
    title="ACL Graph" path="/topics/aclgraph" status="技术专题 · 问题驱动剖析"
    description="从导引理解捕获、重放与动态状态，再在专题剖析中按核心问题辨析 Research Gap、论文方法与社区 PR。"
    summary={`${stats.problems} 大核心问题 · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文 · ${stats.fulltextPapers} 篇全文精读`}
    repositories={{ vllm: stats.upstreamPrs, "vllm-ascend": stats.ascendPrs }} sections={topicAnalysisSections}
  />;
}

const evidenceTopics = {
  "slo-inference-execution": { stats: facts.slo, question: "个问题", suffix: "" },
  "kv-quantization": { stats: facts.kv, question: "个技术问题", suffix: "" },
  "pd-disaggregation": { stats: facts.pd, question: "个技术问题", suffix: " · 含 SGLang 工程实现" },
};

export default function TopicCard({ topic, schemaVersion }: { topic: TopicCardEntry; schemaVersion?: number }) {
  const path = "/topics/" + topic.id;
  const { title, description, counts } = topic;
  if (topic.id === "aclgraph") return <AclGraphTopicCard />;
  if (topic.id === "distributed-parallel-optimization" || topic.id === "inference-diagnosis") {
    const distributed = topic.id === "distributed-parallel-optimization";
    const stats = distributed ? facts.distributed : facts.diagnosis;
    return <TopicDirectoryCard title={distributed ? distributedParallelTitle : inferenceDiagnosisTitle} path={path}
      description={distributed ? distributedParallelDescription : inferenceDiagnosisDescription}
      status={distributed ? "技术专题 · 多设备推理执行" : "技术专题 · 性能分析与优化决策"}
      summary={`${stats.problems} 个问题 · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文 · 正文重点核读`}
      repositories={distributed ? facts.distributedRepositories : { vllm: stats.upstreamPrs }} sections={topicAnalysisSections} />;
  }
  const evidence = evidenceTopics[topic.id as keyof typeof evidenceTopics];
  if (Object.hasOwn(evidenceTopics, topic.id) && evidence) {
    const { stats, question, suffix } = evidence;
    return <TopicDirectoryCard title={title} description={description} path={path}
      summary={`${stats.problems} ${question} · ${stats.prs} 条工程 PR`} detail={`${stats.papers} 篇论文${suffix}`}
      repositories={{ vllm: stats.upstreamPrs, "vllm-ascend": stats.ascendPrs }} sections={topicAnalysisSections} />;
  }
  if (topic.id === "distributed-inference-control-plane") {
    return <TopicDirectoryCard title={title} description={description} path={path} summary={`${counts.total} 条工程 PR`}
      repositories={counts.byRepository}
      sections={controlPlaneDirections.map(([id, label]) => ({ label, search: "view=" + id }))} />;
  }
  if (topic.id === "speculative-decoding") {
    const stats = facts.speculative;
    return <TopicDirectoryCard title="Speculative Decoding" path={path}
      description="从导引理解推测解码与真实运行时，再按技术问题梳理已有方法、工程进展及适用边界。"
      summary={`${stats.problems} 个技术问题 · ${stats.prs} 条工程 PR`}
      detail={`${stats.papers} 篇论文 · ${topic.entryCount} 条历史社区 PR 线索`}
      repositories={counts.byRepository} sections={topicAnalysisSections} />;
  }
  if (topic.academicPaper) {
    const paper = topic.academicPaper;
    if (!academicPaperHrefs(topic.id, paper)) {
      return <TopicDirectoryCard title={title} status="学术综述稿" description="论文版本元数据无效，等待修正。" />;
    }
    return <TopicDirectoryCard title={paper.title} description={paper.abstract} path={path} status="学术综述稿"
      summary={<time dateTime={paper.literatureCutoff}>{paper.literatureCutoff}</time>}
      detail={`关键词：${paper.keywords.join("；")}`} repositories={counts.byRepository} sections={[{ label: "阅读论文全文" }]} />;
  }
  if (topic.reportSummary && schemaVersion === 2) {
    const report = topic.reportSummary;
    return <TopicDirectoryCard title={report.title} description={report.abstract} path={path} status="动态综述"
      summary={<time dateTime={report.asOf}>{report.asOf}</time>}
      detail={<>{report.papers} 篇论文 · {report.directions} 个研究方向 · 修订 {report.revision}
        {report.question && <span>核心研究问题：{report.question}</span>}</>}
      repositories={counts.byRepository} sections={[{ label: "阅读报告" }]} />;
  }
  return <TopicDirectoryCard title={title} description={description} path={path}
    summary={<>{counts.total} 条工程证据 · 截至 <time dateTime={topic.coverage.lastDay}>{topic.coverage.lastDay}</time></>}
    detail={`${Object.keys(topic.labels).length} 个子方向`} repositories={counts.byRepository}
    sections={[{ label: "原理导引" }, { label: "技术路线", search: "focus=routes" }, { label: "工程证据", search: "focus=evidence" }]} />;
}
