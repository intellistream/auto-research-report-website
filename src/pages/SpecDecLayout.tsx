import { useEffect, type ReactNode } from "react";
import TopicDetailLayout from "./TopicDetailLayout";
import relatedMods from "virtual:topic-related-mods/speculative-decoding";
import { useSearchParams } from "react-router-dom";
import { specDecSection } from "./analysis-section";

const title = "Speculative Decoding";
const path = "/topics/speculative-decoding";
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
  { id: "evidence", label: "PR 与趋势", search: "view=evidence" },
] as const;

export default function SpecDecLayout({ children }: { children: ReactNode }) {
  const [query] = useSearchParams();
  const section = specDecSection(query);
  const part = query.get("part");
  const hasAnalysisTarget = section === "analysis" && Boolean(query.get("problem") || query.get("card"));
  useEffect(() => { if (!part && !hasAnalysisTarget) window.scrollTo(0, 0); }, [section, part, hasAnalysisTarget]);

  return <TopicDetailLayout relatedMods={relatedMods}
    className="specdec-topic"
    title={title}
    subtitle="推测解码"
    navLabel="推测解码专题分区"
    sections={sections.map(({ id, label, search }) => ({
      label,
      to: { pathname: path, search },
      current: section === id ? "page" : undefined,
    }))}
  >
    {children}
  </TopicDetailLayout>;
}
