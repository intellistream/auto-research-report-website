import { ArrowLeft, ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { useDirectoryLink } from "../shell/DirectoryHistory";
import { BackLink, DirectoryHeading } from "../shell/Controls";
import { RoutePending, SkeletonLines } from "../shell/LoadingSkeleton";
import "./report-frame.css";

export function IssueNavigation({ prevDay, nextDay }: { prevDay?: string; nextDay?: string }) {
  return (
    <div className="reader-masthead-top">
      <BackLink className="reader-back-link" {...useDirectoryLink("/reports")}>日报档案</BackLink>

      <nav className="reader-issue-stepper" aria-label="相邻期次切换">
        {prevDay && (
          <Link className="stepper-btn" to={`/reports/${prevDay}`} title={`上一期：${prevDay}`}>
            <ArrowLeft size={14} aria-hidden /> 上一期 · {prevDay.slice(5)}
          </Link>
        )}
        {nextDay && (
          <Link className="stepper-btn" to={`/reports/${nextDay}`} title={`下一期：${nextDay}`}>
            下一期 · {nextDay.slice(5)} <ArrowRight size={14} aria-hidden />
          </Link>
        )}
      </nav>
    </div>
  );
}

export function ArchiveSkeleton() {
  return (
    <div className="archive-v3" data-selection-ignore="true">
      <DirectoryHeading className="archive-heading" title="日报档案" />
      <RoutePending label="正在加载日报档案…" />
    </div>
  );
}

export function DailySkeleton({ day, days = [] }: { day?: string; days?: string[] }) {
  const index = day ? days.indexOf(day) : -1;
  return (
    <div className="reader-v3" data-selection-ignore="true">
      <header className="docx-heading reader-masthead">
        <IssueNavigation prevDay={index >= 0 ? days[index + 1] : undefined} nextDay={days[index - 1]} />
        <div className="reader-meta-badges">
          {day ? <time className="reader-date-pill" dateTime={day}>{day}</time>
            : <span className="report-frame-date" aria-hidden="true" />}
        </div>
        <SkeletonLines />
      </header>
      <div className="report-frame-columns" role="status" aria-busy="true" aria-label="日报正文">
        <SkeletonLines />
        <div className="report-frame-body"><SkeletonLines /><SkeletonLines /></div>
      </div>
    </div>
  );
}
