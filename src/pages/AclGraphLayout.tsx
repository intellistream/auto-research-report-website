import type { AclGraphProblem } from "./aclgraph-analysis";
import { resolveAclGraphSearch } from "./analysis-search";
import { useEffect, type ReactNode } from "react";
import TopicDetailLayout from "./TopicDetailLayout";
import relatedMods from "virtual:topic-related-mods/aclgraph";
import { useLocation, useSearchParams } from "react-router-dom";

const title = "ACL Graph";
const subtitle = "昇腾推理图执行：捕获、重放与动态状态";
const path = "/topics/aclgraph";
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;

export default function AclGraphLayout({ children, problems = [] }: {
  children: ReactNode;
  problems?: readonly AclGraphProblem[];
}) {
  const [query, setQuery] = useSearchParams();
  const location = useLocation();
  const resolved = resolveAclGraphSearch(query, problems);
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
    {children}
  </TopicDetailLayout>;
}
