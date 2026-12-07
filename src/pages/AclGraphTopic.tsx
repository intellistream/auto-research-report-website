import { useEffect } from "react";
import { resolveTopicAnalysisSearch } from "./topic-analysis-model";
import TopicDetailLayout from "./TopicDetailLayout";
import { useSearchParams } from "react-router-dom";
import AclGraphGuide from "./AclGraphGuide";
import AclGraphAnalysis from "./AclGraphAnalysis";
import { ACLGRAPH_PROBLEMS, type AclGraphProblem } from "./aclgraph-analysis";

const title = "ACL Graph";
const subtitle = "昇腾推理图执行：捕获、重放与动态状态";
const path = "/topics/aclgraph";
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;

export function resolveAclGraphSearch(query: URLSearchParams, problems = ACLGRAPH_PROBLEMS) {
  return resolveTopicAnalysisSearch(query, problems);
}

export default function AclGraphTopic() {
  const [query, setQuery] = useSearchParams();
  const resolved = resolveAclGraphSearch(query);
  const section = resolved.section;
  const hasAnalysisTarget = Boolean(resolved.problemId || resolved.cardId);
  useEffect(() => {
    if (typeof window !== "undefined" && !hasAnalysisTarget) window.scrollTo(0, 0);
  }, [section, hasAnalysisTarget]);
  useEffect(() => {
    if (resolved.needsNormalize) setQuery(resolved.normalizedParams, { replace: true });
  }, [resolved.needsNormalize, resolved.normalizedParams, setQuery]);

  return <TopicDetailLayout title={title} subtitle={subtitle} sections={sections.map(({ id, label, search }) => ({
    label,
    to: { pathname: path, search },
    current: section === id ? "page" : undefined,
  }))}>
    {section === "guide" && <AclGraphGuide />}
    {section === "analysis" && <AclGraphAnalysis problems={ACLGRAPH_PROBLEMS} />}
  </TopicDetailLayout>;
}
