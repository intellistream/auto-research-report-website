import { BookOpen, FileText, GitPullRequest, Newspaper } from "lucide-react";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";
import ProjectEvidenceSourceLink from "./ProjectEvidenceSourceLink";

export function ResearchSource({ source, item, number }: { source: string; item?: ProjectEvidenceItem; number?: number }) {
  const pr = item?.paperIdentity.prKey;
  const name = pr || item?.displayName || source.replace(/^[^:]+:/, "");
  const opaque = /^(?:[a-f0-9-]{24,}|(?:file|local|evidence)[_-][a-z0-9_-]{12,})$/i.test(name);
  const [label, Icon, tone] = pr ? ["工程 PR", GitPullRequest, "pr"] as const
    : source.startsWith("arxiv:") ? ["论文", BookOpen, "paper"] as const
    : source.startsWith("local_file:") ? [/\.pdf$/i.test(name) ? "本地 PDF" : "本地文件", FileText, "local"] as const
    : ["资料", Newspaper, "daily"] as const;
  const content = <span className="wb-source" data-tone={tone}><Icon size={15} aria-hidden="true" />{label} <b>{item?.displayName || (source.startsWith("local_file:") ? (number ? "材料 " + number : "文件名暂不可用") : opaque ? item?.locator.section || "已固定版本" : name)}</b></span>;
  return item ? <ProjectEvidenceSourceLink item={item}>{content}</ProjectEvidenceSourceLink> : content;
}
