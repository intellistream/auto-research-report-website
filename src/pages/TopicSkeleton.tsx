import { ArrowLeft } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { DirectoryHeading } from "../shell/Controls";
import { RoutePending, SkeletonLines } from "../shell/LoadingSkeleton";
import "./topic-frame.css";
import "./topic-skeleton.css";

export function TopicDirectoryHeading({ topics, prs }: { topics?: number; prs?: number }) {
  return (
    <DirectoryHeading className="topic-heading topic-dir-hero" title="技术专题">
      <div className="topic-dir-summary directory-summary" aria-hidden={topics === undefined || undefined}>
        <div><strong>{topics}</strong><span>专题</span></div>
        <div><strong>{prs}</strong><span>相关 PR</span></div>
      </div>
    </DirectoryHeading>
  );
}

export default function TopicSkeleton({ directory = false }: { directory?: boolean }) {
  const { pathname, state } = useLocation();
  // A card title is safe to show immediately. Only the live index can authorize the reader.
  const title = state?.topicPath === pathname && typeof state.topicTitle === "string" ? state.topicTitle : null;
  if (directory) return (
    <div className="topic-page" data-selection-ignore="true">
      <TopicDirectoryHeading />
      <RoutePending label="正在加载专题目录…" />
    </div>
  );
  return (
    <div className="topic-detail topic-skeleton" data-selection-ignore="true">
      <Link className="topic-back" to="/topics"><ArrowLeft size={16} aria-hidden="true" /> 专题目录</Link>
      <div aria-busy="true" aria-label="专题内容" role="status">
        <header className="topic-skeleton-header">
          {title ? <h1>{title}</h1> : <div className="topic-skeleton-heading" aria-hidden="true"><span className="topic-skeleton-title" /></div>}
          <p className="topic-detail-subtitle"><span className="topic-skeleton-description" /></p>
        </header>
        <div className="topic-skeleton-tabs" aria-hidden="true"><span /><span /><span /></div>
        <SkeletonLines /><SkeletonLines />
      </div>
    </div>
  );
}
