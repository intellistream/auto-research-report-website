import { useEffect } from "react";
import TopicDetailLayout from "./TopicDetailLayout";
import TopicDirectoryCard from "./TopicDirectoryCard";
import { useSearchParams } from "react-router-dom";
import type { Topic } from "./TopicPages";
import SpecDecGuide from "./SpecDecGuide";
import SpecDecCommunity from "./SpecDecCommunity";
import SpecDecAnalysis from "./SpecDecAnalysis";
import { specDecProblems } from "./specdec-analysis";
import { specDecEvidence } from "./specdec-evidence";

const title = "Speculative Decoding";
const path = "/topics/speculative-decoding";
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
  { id: "evidence", label: "PR 与趋势", search: "view=evidence" },
] as const;

export function SpecDecTopicCard({ topic }: { topic: Topic }) {
  return (
    <TopicDirectoryCard
      title={title}
      description="从导引理解推测解码与真实运行时，再按技术问题梳理已有方法、工程进展及适用边界。"
      path={path}
      summary={`${specDecProblems.length} 个技术问题 · ${Object.values(specDecEvidence).filter(card=>card.kind==="pr").length} 条工程 PR`}
      detail={`${Object.values(specDecEvidence).filter(card=>card.kind==="paper").length} 篇论文 · ${topic.entries.length} 条社区 PR 线索`}
      repositories={topic.counts.byRepository}
      sections={sections}
    />
  );
}

export default function SpecDecTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const view = query.get("view");
  const part = query.get("part");
  // Retired report/paper URLs resolve to active sections without exposing frozen readers.
  const legacyReport = view === "report" || (!view && (query.has("read") || part?.startsWith("survey-")));
  const section = view === "analysis" ? "analysis" : view === "evidence" || legacyReport ? "evidence" : "guide";
  const hasAnalysisTarget = section === "analysis" && Boolean(query.get("problem") || query.get("card"));
  useEffect(() => { if (!part && !hasAnalysisTarget) window.scrollTo(0, 0); }, [section, part, hasAnalysisTarget]);

  return <TopicDetailLayout
    className="specdec-topic"
    title={title}
    subtitle="大语言模型推测解码：候选生成、验证、状态管理与 Serving"
    navLabel="推测解码专题分区"
    sections={sections.map(({ id, label, search }) => ({
      label,
      to: { pathname: path, search },
      current: section === id ? "page" : undefined,
    }))}
  >
    {section === "guide" && <SpecDecGuide />}
    {section === "analysis" && <SpecDecAnalysis /> }
    {section === "evidence" && <SpecDecCommunity topic={topic}/>}
  </TopicDetailLayout>;
}
