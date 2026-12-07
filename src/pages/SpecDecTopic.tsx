import { useEffect } from "react";
import TopicDetailLayout from "./TopicDetailLayout";
import { useSearchParams } from "react-router-dom";
import type { Topic } from "./TopicPages";
import SpecDecGuide from "./SpecDecGuide";
import TopicAcademicPaper from "./TopicAcademicPaper";
import SpecDecCommunity from "./SpecDecCommunity";
import SpecDecAnalysis from "./SpecDecAnalysis";

const title = "Speculative Decoding";
const path = "/topics/speculative-decoding";
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;

export default function SpecDecTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const view = query.get("view");
  const part = query.get("part");
  const reportView = view === "evidence" || view === "report" || (!view && (query.has("read") || part?.startsWith("survey-")));
  const section = view === "analysis" ? "analysis" : view === "paper" ? "paper" : reportView ? "report" : "guide";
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
      current: (section === "guide" ? id === "guide" : id === "analysis") ? "page" : undefined,
    }))}
  >
    {section === "guide" && <SpecDecGuide topic={topic} />}
    {section === "analysis" && <SpecDecAnalysis /> }
    {section === "paper" && (topic.academicPaper
      ? <TopicAcademicPaper key={topic.academicPaper.version} topic={topic} paper={topic.academicPaper} embedded />
      : <p role="status">综述全文准备中。</p>)}
    {section === "report" && <SpecDecCommunity topic={topic}/> }
  </TopicDetailLayout>;
}
