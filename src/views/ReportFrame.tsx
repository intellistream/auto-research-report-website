import { ArrowLeft, ArrowRight, CalendarDays, Download } from "lucide-react";
import { Link } from "react-router-dom";
import { historyArchive } from "../pages/report-preview-data";
import LoadingSkeleton, { SkeletonLines } from "../shell/LoadingSkeleton";
import "./report-frame.css";

export function ArchiveHeading() {
  return (
    <header className="archive-hero">
      <div className="archive-hero-copy">
        <span className="docx-eyebrow">
          <CalendarDays size={14} aria-hidden /> REPORT ARCHIVE
        </span>
        <h1>日报档案</h1>
        <p>按北京时间自然日归档每一期社区推理性能研报，支持跨期检索工程 PR 与推理环节。</p>
      </div>

      <a className="docx-secondary archive-zip-btn" href={historyArchive}>
        <Download size={16} aria-hidden />
        <span>历史 Word 原件归档 ZIP（10-23 至 11-08）</span>
      </a>
    </header>
  );
}

export function IssueNavigation({ prevDay, nextDay }: { prevDay?: string; nextDay?: string }) {
  return (
    <div className="reader-masthead-top">
      <Link className="reader-back-link" to="/reports">
        <ArrowLeft size={15} aria-hidden /> 日报档案
      </Link>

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
      <ArchiveHeading />
      <div className="report-frame-stats" aria-hidden="true"><span /><span /><span /><span /></div>
      <LoadingSkeleton layout="page" label="正在加载日报档案…" />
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
