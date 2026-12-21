import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { BackLink } from "../shell/Controls";
import "./analysis-controls.css";

type Kind = "all" | "paper" | "pr";

export function EvidenceTypes({ value, onValue, label, children }: {
  value: Kind | "experiment"; onValue: (kind: Kind) => void; label: string; children?: ReactNode;
}) {
  return <div role="group" className="acl-filter-types" aria-label={label}>
    {([["all", "全部"], ["paper", "论文"], ["pr", "工程 PR"]] as const).map(([key, text]) =>
      <button key={key} type="button" aria-pressed={key === value} onClick={() => onValue(key)}>{text}</button>)}
    {children}
  </div>;
}

export function EvidenceCount({ problems, resources }: { problems: number; resources: string[] }) {
  return <p role="status" className="evidence-count">
    显示 {problems} 个问题 · {new Set(resources).size} 项独立资源 · {resources.length} 次资源关联
  </p>;
}

export function ChapterSteps<T>({ items, current, onJump, label = "问题" }: {
  items: T[]; current: T; onJump: (item: T) => void; label?: string;
}) {
  const index = items.indexOf(current);
  if (items.length < 2 || index < 0) return null;
  return <nav className="chapter-steps" aria-label={`相邻${label}`} data-selection-ignore="true">
    <button type="button" disabled={!index} onClick={() => onJump(items[index - 1])}>
      <ChevronLeft size={16} aria-hidden />上一个
    </button>
    <span>{label} {index + 1} / {items.length}</span>
    <button type="button" disabled={index === items.length - 1} onClick={() => onJump(items[index + 1])}>
      下一个<ChevronRight size={16} aria-hidden />
    </button>
  </nav>;
}

export function PinnedSource({ version, date, back, label }: {
  version: string; date?: string; back: string; label: string;
}) {
  return <div className="pinned-source" data-selection-ignore="true">
    <BackLink to={back}>{label}</BackLink>
    <span>固定版本 <code title={version}>{version.slice(0, 8)}</code></span>
    {date && <time dateTime={date}>研究截至 {date}</time>}
  </div>;
}
