import { ArrowLeft } from "lucide-react";
import type { MouseEventHandler, ReactNode } from "react";
import { Link, useParams, useSearchParams, type To } from "react-router-dom";
import RelatedGroupMods from "../features/group-mods/RelatedGroupMods";
import { relatedResearchMods } from "../features/group-mods/research-topics";
import "./topic-frame.css";
import "./topic-detail.css";

type TopicSection = {
  label: string;
  to: To;
  current?: "page" | "location";
  onClick?: MouseEventHandler<HTMLAnchorElement>;
};

export function TopicSectionNav({ label, sections, secondary = false, children }: {
  label: string;
  sections: readonly TopicSection[];
  secondary?: boolean;
  children?: ReactNode;
}) {
  return (
    <nav className={secondary ? "topic-detail-subnav" : "topic-detail-nav"} aria-label={label}>
      {sections.map(({ label, to, current, onClick }) => (
        <Link key={label} to={to} aria-current={current} onClick={onClick}>{label}</Link>
      ))}
      {children}
    </nav>
  );
}

type Props = {
  title: string;
  subtitle: string;
  sections: readonly TopicSection[];
  navLabel?: string;
  className?: string;
  headerId?: string;
  children: ReactNode;
};

export default function TopicDetailLayout({
  title, subtitle, sections, navLabel = `${title} 专题分区`, className, headerId, children,
}: Props) {
  const { topicId } = useParams();
  const [query] = useSearchParams();
  const mods = topicId && !query.has("version") ? relatedResearchMods(topicId) : [];

  return (
    <div className={className ? `topic-detail ${className}` : "topic-detail"}>
      <Link className="topic-back" to="/topics">
        <ArrowLeft size={16} aria-hidden="true" /> 专题目录
      </Link>
      <header className="topic-detail-header" id={headerId} tabIndex={headerId ? -1 : undefined}>
        <p className="topic-detail-kicker">技术专题</p>
        <h1>{title}</h1>
        <p className="topic-detail-subtitle">{subtitle}</p>
      </header>
      <TopicSectionNav label={navLabel} sections={sections}>
        {mods.length > 0 && <button type="button" className="topic-related-mods-jump" aria-controls="topic-related-mods"
          onClick={() => {
            const target = document.getElementById("topic-related-mods");
            target?.focus({ preventScroll: true });
            target?.scrollIntoView({ block: "start" });
          }}>关联 MOD <span aria-hidden="true">（{mods.length}）</span></button>}
      </TopicSectionNav>
      {children}
      {mods.length > 0 && <><RelatedGroupMods mods={mods} />
        <button className="topic-return" type="button" onClick={() => {
          const trigger = document.querySelector<HTMLButtonElement>(".topic-related-mods-jump");
          trigger?.focus({ preventScroll: true });
          trigger?.scrollIntoView({ block: "center" });
        }}>↑ 返回专题导航</button></>}
    </div>
  );
}
