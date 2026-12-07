import { resolveTopicAnalysisSearch } from "./topic-analysis-model";
import { useEffect } from "react";
import { Link, useSearchParams } from "react-router-dom";
import AclGraphAnalysis from "./AclGraphAnalysis";
import PdDisaggregationGuide from "./PdDisaggregationGuide";
import TopicDetailLayout from "./TopicDetailLayout";
import type { Topic } from "./TopicPages";
import { type AclGraphProblem } from "./topic-analysis-model";
import { pdProblems } from "./pd-disaggregation-data";

const path = "/topics/pd-disaggregation";
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;


const relatedProblems: Partial<Record<string, readonly string[]>> = {
  routing: ["capacity", "cache-reuse", "network-tail"],
  handoff: ["routing", "failure-recovery"],
  "cache-reuse": ["handoff", "flexible-execution"],
  "network-tail": ["handoff", "cache-reuse"],
  "flexible-execution": ["capacity", "cache-reuse"],
};

function ProgressLinks({ id, papers, prs }: AclGraphProblem) {
  return <ul className="pd-evidence-links" aria-label="相关证据">
    {[...papers, ...prs].map(card => <li key={card.id}>
      <Link replace to={`${path}?view=analysis&problem=${id}&card=${card.id}`}>
        {card.kind === "paper" ? card.paperId : `#${card.number} ${card.displayTitle}`}
      </Link>
    </li>)}
    {pdProblems.filter(problem => relatedProblems[id]?.includes(problem.id)).map(problem => <li key={problem.id}>
      <Link to={`${path}?view=analysis&problem=${problem.id}`}>参阅「{problem.shortTitle}」</Link>
    </li>)}
    {id === "failure-recovery" && <li>
      <a href="https://github.com/vllm-project/vllm/pull/66795/files" target="_blank" rel="noreferrer">
        NIXL Push 在途写与源页保留补丁
      </a>
    </li>}
  </ul>;
}

export default function PdDisaggregationTopic({ topic }: { topic: Topic }) {
  const [query, setQuery] = useSearchParams();
  const { section, problemId, cardId, normalizedParams, needsNormalize } = resolveTopicAnalysisSearch(query, pdProblems);
  const hasTarget = Boolean(problemId || cardId);

  useEffect(() => {
    if (!hasTarget) window.scrollTo(0, 0);
  }, [section, hasTarget]);
  useEffect(() => {
    if (needsNormalize) setQuery(normalizedParams, { replace: true });
  }, [needsNormalize, normalizedParams, setQuery]);

  return <TopicDetailLayout
    title={topic.title}
    className="pd-topic"
    subtitle="从一次在线请求理解阶段隔离、KV 交接与服务性能"
    navLabel="PD 分离专题分区"
    sections={sections.map(({ id, label, search }) => ({
      label,
      to: { pathname: path, search },
      current: section === id ? "page" : undefined,
    }))}
  >
    {section === "guide" ? <PdDisaggregationGuide /> : <AclGraphAnalysis
      problems={pdProblems}
      testId="pd-disaggregation-analysis"
      problemLabels={{ count: "个技术问题", papers: "论文解读" }}
      copy={{
        eyebrow: "",
        title: "从阶段隔离到请求完成，需要解决哪些问题？",
        scope: "按部署与调度、KV 交接与复用、执行边界与可靠性展开。范围限定在 P/D 分离直接改变的机制，卡片按原始证据记录实验条件与工程状态。",
        background: "背景与场景",
        progress: "现有工作与进展",
        opportunity: "研究机会",
        showStepTags: false,
      }}
      renderProgressLinks={ProgressLinks}
    />}
  </TopicDetailLayout>;
}
