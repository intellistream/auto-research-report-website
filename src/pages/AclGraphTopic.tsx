import { ACLGRAPH_PROBLEMS } from "./aclgraph-problems";
import { resolveAclGraphSearch } from "./analysis-search";
import { useEffect } from "react";
import TopicDetailLayout from "./TopicDetailLayout";
import relatedMods from "virtual:topic-related-mods/aclgraph";
import { useLocation, useSearchParams } from "react-router-dom";
import AclGraphGuide from "./AclGraphGuide";
import AclGraphAnalysis from "./AclGraphAnalysis";
import { renderAclGraphReading } from "./AclGraphReading";

const title = "ACL Graph";
const subtitle = "昇腾推理图执行：捕获、重放与动态状态";
const path = "/topics/aclgraph";
const description = "从导引理解捕获、重放与动态状态，再按问题查看已有方案、证据边界与待验证判断。";
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;

export { resolveAclGraphSearch };
export { AclGraphTopicCard } from "./TopicDirectoryCards";

export default function AclGraphTopic() {
  const [query, setQuery] = useSearchParams();
  const location = useLocation();
  const resolved = resolveAclGraphSearch(query, ACLGRAPH_PROBLEMS);
  const section = resolved.section;
  const hasAnalysisTarget = Boolean(resolved.problemId || resolved.cardId);
  useEffect(() => {
    if (typeof window !== "undefined" && !hasAnalysisTarget) window.scrollTo(0, 0);
  }, [section, hasAnalysisTarget]);
  useEffect(() => {
    if (resolved.needsNormalize) setQuery(resolved.normalizedParams, { replace: true, state: location.state });
  }, [resolved.needsNormalize, resolved.normalizedParams, setQuery, location.state]);

  return <TopicDetailLayout relatedMods={relatedMods} title={title} subtitle={subtitle} sections={sections.map(({ id, label, search }) => ({
    label,
    to: { pathname: path, search },
    current: section === id ? "page" : undefined,
  }))}>
    {section === "guide" && <AclGraphGuide />}
    {section === "analysis" && <AclGraphAnalysis problems={ACLGRAPH_PROBLEMS} topic="aclgraph" paginateProblems renderProblemReading={renderAclGraphReading} heading="先看问题与已有方案，再看哪些判断需要验证" />}
  </TopicDetailLayout>;
}
