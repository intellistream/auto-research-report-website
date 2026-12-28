import { readerUrl } from "../features/reader/links";
import { Recovery } from "../shell/Recovery";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  Link2,
  ListTree,
  RotateCcw,

} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { useDirectoryLink } from "../shell/DirectoryHistory";
import { SearchField, BackLink } from "../shell/Controls";
import ChapterIntro from "./ChapterIntro";
import { hasChapterIntro } from "./chapter-intros";
import { cleanReaderNote } from "./public-reader-notes";
import InferenceFlow, { type FlowEntry } from "./InferenceFlow";
import { normalizeTerms, sources } from "../navigation-terms";
import {
  historyArchive,
  pipelineStatuses,
  reportAsset,
  type Catalog,
  type Report,
  type Version,
} from "./report-preview-data";
import { DailySkeleton, IssueNavigation } from "../views/ReportFrame";
import "../views/reader.css";

import PublicContentSelection from "./PublicContentSelection";
import PublicNotesDrawer from "./PublicNotesDrawer";
import type { PublicSelection } from "./public-content-source";
import { prepareDaily } from "./daily-report-projection";
import PublicProjectEvidenceEntry from "./PublicProjectEvidenceEntry";

type Part = Report["intro"][number][number];

function RichParts({ parts }: { parts: Part[] }) {
  return (
    <>
      {parts.map((part, index) =>
        part.url ? (
          <a key={index} className="reader-inline-link" href={part.url} target="_blank" rel="noreferrer">
            {part.text}
            <span data-selection-ignore="true"><ExternalLink size={12} aria-hidden /></span>
          </a>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

function Paragraph({ parts, className = "docx-paragraph", pointer }: { parts: Part[]; className?: string; pointer?: string }) {
  return (
    <p className={className} data-report-pointer={pointer}>
      <RichParts parts={parts} />
    </p>
  );
}

function isCountSummary(parts: Part[]) {
  const text = parts.map(part => part.text).join("").trim();
  // Only a whole count sentence, optionally followed by source counts, is metadata.
  const sentence = /^本期收录[ \t]*\d+[ \t]*条(?:工程)?更新(?:[：:]([^。.!?！？\r\n\u2028\u2029]+))?[。.]?$/u.exec(text);
  if (!sentence) return false;
  return !sentence[1] || sentence[1].split(/[、，,]/u).every(count =>
    /^(?:vLLM(?:[ -]Ascend)?[ \t]*\d+[ \t]*条|论文[ \t]*\d+[ \t]*篇)$/u.test(count.trim()),
  );
}

function entrySourceKind(number: string, workId?: string): "vllm" | "ascend" | "paper" {
  if (number.startsWith("P") || workId?.startsWith("arxiv:")) return "paper";
  if (number.startsWith("A") || workId?.includes("vllm-ascend")) return "ascend";
  return "vllm";
}

function stripLeadingIndex(title: string) {
  return title.replace(/^[一二三四五六七八九十百]+[、\s]+/, "");
}

function reportFlow(report: Report, version?: string): FlowEntry[] {
  return report.sections.flatMap((section) =>
    section.key === "papers"
      ? []
      : section.blocks.flatMap((block) => {
        if (block.kind !== "entry" || !block.workId) return [];
        const source = block.number.startsWith("A") ? "vLLM Ascend" : "vLLM";
        const query = new URLSearchParams({ section: block.number });
        if (version) query.set("version", version);
        return [
          {
            stage: section.key,
            id: block.workId,
            label: `${source} #${block.workId.split("#").at(-1)}`,
            title: block.title,
            to: { pathname: `/reports/${report.day}`, search: query.toString() },
          },
        ];
      }),
  );
}

export default function DailyReportReader({
  catalog,
  days,
  day,
  version,
  result,
  onRetry,
}: {
  catalog: Catalog;
  days: string[];
  day: string;
  version: Version;
  result?: { data?: Report; error?: string };
  onRetry?: () => void;
}) {
  const directory = useDirectoryLink("/reports");
  const [query, setQuery] = useSearchParams();
  const record = catalog.days[day];
  const { prepared, structureError } = useMemo(() => {
    if (!result?.data) return {};
    try { return { prepared: prepareDaily(result.data) }; }
    catch (error) { return { structureError: error instanceof Error ? error.message : "结构化字段无效" }; }
  }, [result?.data]);
  const report = prepared?.report;
  const readerIntro = prepared?.intro ?? [];
  const publicWarnings = useMemo(() => report?.warnings.filter(warning => cleanReaderNote(warning)) ?? [], [report]);
  const flow = useMemo(() => (report ? reportFlow(report, version.sha256) : []), [report, version.sha256]);
  const section = query.get("section");

  const source = query.get("readerSource");
  const sourceFilter = source === "vllm" || source === "ascend" || source === "paper" ? source : "";
  const searchTerm = query.get("readerQuery") ?? "";
  function updateFilters(source: string, term: string) {
    const next = new URLSearchParams(query);
    if (source) next.set("readerSource", source); else next.delete("readerSource");
    if (term) next.set("readerQuery", term); else next.delete("readerQuery");
    setQuery(next, { replace: true });
  }
  const [activeSection, setActiveSection] = useState<string>("");
  const [tocMobileOpen, setTocMobileOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string>("");
  const [scrollProgress, setScrollProgress] = useState(0);
  const articleRef = useRef<HTMLElement>(null);
  const [noteSelection, setNoteSelection] = useState<PublicSelection | null>(null);
  const [requestedNotes, setRequestedNotes] = useState<string[] | null>(null);
  const needle = normalizeTerms(searchTerm.trim()).replace(/^#\s*/, "");
  const isFiltering = Boolean(sourceFilter || needle);
  // Preserve original indexes for chapter numbers, feedback and note pointers.
  const { sections, totalEntries, matchedEntryCount } = useMemo(() => {
    let totalEntries = 0;
    let matchedEntryCount = 0;
    const sections = (report?.sections ?? []).flatMap((item, sectionIndex) => {
      const matches = new Set<number>();
      item.blocks.forEach((block, index) => {
        if (block.kind !== "entry") return;
        totalEntries++;
        if (sourceFilter && entrySourceKind(block.number, block.workId) !== sourceFilter) return;
        if (needle && !prepared!.entries.get(block)!.searchText.includes(needle)) return;
        matches.add(index);
      });
      matchedEntryCount += matches.size;
      if (isFiltering && !matches.size && item.key !== "summary" && item.key !== "flow") return [];
      return [{ item, sectionIndex, matches }];
    });
    return { sections, totalEntries, matchedEntryCount };
  }, [report, prepared, isFiltering, sourceFilter, needle]);
  const filteredAnchor = isFiltering && section && !sections.some(({ item, matches }) =>
    item.key === section || item.blocks.some((block, i) => matches.has(i) && block.kind === "entry" && block.number === section),
  );

  useEffect(() => {
    setTocMobileOpen(false);
  }, [day, version.sha256]);

  useEffect(() => {
    if (!report) return;
    const frame = requestAnimationFrame(() => {
      const target = section ? document.getElementById(section) : null;
      if (target) {
        target.scrollIntoView({ block: "start" });
        target.querySelector<HTMLElement>("h2, h4")?.focus({ preventScroll: true });
      } else {
        window.scrollTo(0, 0);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [report, section]);

  // ScrollSpy & Reading Progress
  useEffect(() => {
    if (!report) return;
    const onScroll = () => {
      const docHeight = document.documentElement.scrollHeight - window.innerHeight;
      setScrollProgress(docHeight > 0 ? Math.min(100, Math.max(0, (window.scrollY / docHeight) * 100)) : 0);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    if (typeof IntersectionObserver === "undefined") {
      return () => window.removeEventListener("scroll", onScroll);
    }

    const elements = sections
      .map(({ item }) => document.getElementById(item.key))
      .filter((el): el is HTMLElement => Boolean(el));

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActiveSection(visible[0].target.id);
      },
      { rootMargin: "-80px 0px -68% 0px", threshold: 0 },
    );
    for (const el of elements) observer.observe(el);

    return () => {
      window.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [report, sections]);

  if (result?.error || structureError) {
    return (
      <Recovery message={structureError ? "日报结构错误，暂时无法显示" : "日报暂时无法加载"} detail={structureError ?? result?.error ?? ""} onRetry={onRetry}>
        <Link {...directory}>返回日报档案</Link>
      </Recovery>
    );
  }
  if (!prepared || !report) return <DailySkeleton day={day} days={days} />;
  if (report.day !== day || report.sha256 !== version.sha256) {
    return <Recovery message="日报日期或版本与目录不一致" onRetry={onRetry}><Link {...directory}>返回日报档案</Link></Recovery>;
  }

  const entries = report.sections.flatMap(item => item.blocks).filter(block => block.kind === "entry");
  const pending = entries.filter(block => block.needsReview).length;
  const lead = entries[0];
  const position = days.indexOf(day);
  const prevDay = days[position + 1];
  const nextDay = days[position - 1];

  const reportLink = (anchor: string) => {
    const next = new URLSearchParams(query);
    next.set("section", anchor);
    return { pathname: `/reports/${day}`, search: next.toString() };
  };

  function copyAnchorLink(anchor: string) {
    const path = `/reports/${day}`;
    const sp = new URLSearchParams(query);
    sp.set("section", anchor);
    const url = readerUrl(`${path}?${sp.toString()}`);
    navigator.clipboard?.writeText(url.toString()).then(() => {
      setCopiedId(anchor);
      window.setTimeout(() => setCopiedId((curr) => (curr === anchor ? "" : curr)), 1800);
    });
  }

  const currentHighlightedSection = activeSection || section || report.sections[0]?.key;


  return (
    <PublicContentSelection source={{ kind: "daily", id: day, version: version.sha256 }} blocks={prepared.blocks}
      onAddNote={setNoteSelection} onOpenNotes={setRequestedNotes}>
    <div className="reader-v3">
      <div className="reader-progress-track" aria-hidden="true">
        <span style={{ width: `${scrollProgress}%` }} />
      </div>

      {/* Issue Masthead */}
      <header className="docx-heading reader-masthead">
        <IssueNavigation prevDay={prevDay} nextDay={nextDay} />

        <div className="reader-title-block">
          <div className="reader-meta-badges">
            <time className="reader-date-pill" dateTime={day}>
              {day}
            </time>
            {report.pipelineStatus && report.publicationStatus !== "reviewed" && <span className="reader-status-pill">预览</span>}
            {pending > 0 ? <span className="reader-status-pill">{pending} 条未核实</span> :
              report.pipelineStatus && report.pipelineStatus !== "completed_program_checks" &&
              !(report.sourceReview && report.pipelineStatus === "complete_with_pending") &&
              <span className="reader-status-pill">{pipelineStatuses[report.pipelineStatus]}</span>}
            {record.current !== report.sha256 && <span className="reader-status-pill">历史版本</span>}
          </div>

          <h1>{report.title}</h1>
          {lead && !isFiltering && <Link className="reader-lead" to={reportLink(lead.number)} data-selection-ignore="true">
            {stripLeadingIndex(lead.title)}
          </Link>}

          <div className="reader-counts-and-downloads">
            <span>{report.counts.upstream + report.counts.ascend} 条工程更新 · {report.counts.papers} 篇论文</span>
            <div className="docx-actions reader-download-group">
              {report.original && (
                <a className="docx-secondary" href={reportAsset(report.original)} download={report.originalName}>
                  <Download size={15} aria-hidden /> 下载 Word 原件
                </a>
              )}
              {!report.pipelineStatus && !report.original && day >= "2026-10-23" && day <= "2026-11-08" && (
                <a className="docx-secondary" href={historyArchive}>
                  <Download size={15} aria-hidden /> 下载历史 Word 原件 ZIP
                </a>
              )}
              {(record.versions.length > 1 || readerIntro.length > 0 || report.pipelineStatus) && (
                <details className="reader-version-dropdown">
                  <summary className="docx-secondary">
                    版本与来源 <ChevronDown size={14} aria-hidden />
                  </summary>
                  <ul>
                    {report.pipelineStatus && <li>{report.publicationStatus === "reviewed" ? "已发布" : "预览"} · {
                      report.sourceReview && !pending ? "已核实" : pipelineStatuses[report.pipelineStatus]}</li>}
                    {readerIntro.length > 0 && <li className="reader-intro-deck">{readerIntro.map(({ parts, index }) =>
                      <Paragraph key={index} parts={parts} pointer={`/intro/${index}`} className="reader-deck-line" />
                    )}</li>}
                    {record.versions.map((item, index) => (
                      <li key={item.sha256}>
                        <Link to={`/reports/${day}?version=${item.sha256}`}>
                          第 {index + 1} 版 {item.sha256 === record.current ? "（当前版本）" : ""}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* In-Report Entry Filter & Search Bar */}
      <div className="reader-filter-bar" role="region" aria-label="本期条目快速筛选">
        <div className="segmented-pills" role="group" aria-label="按来源筛选本期条目">
          {(
            [
              ["", `全部 (${totalEntries})`],
              ["vllm", `${sources.vllm.short} (${report.counts.upstream})`],
              ["ascend", `${sources.ascend.short} (${report.counts.ascend})`],
              ...(report.counts.papers > 0 ? ([["paper", `论文 (${report.counts.papers})`]] as const) : []),
            ] as const
          ).map(([key, label]) => (
            <button
              key={key || "all"}
              type="button"
              aria-label={key === "ascend" ? `${sources.ascend.name} (${report.counts.ascend})` : undefined}
              aria-pressed={sourceFilter === key}
              className={sourceFilter === key ? "pill-btn active" : "pill-btn"}
              onClick={() => updateFilters(key, searchTerm)}
            >
              {label}
            </button>
          ))}
        </div>

        <SearchField label="在本期正文中检索" placeholder="搜索本期" clearLabel="清空页内搜索"
          value={searchTerm} onValue={value => updateFilters(sourceFilter, value)} />

        {isFiltering && (
          <div className="reader-filter-status" role="status">
            <span>
              命中 <strong>{matchedEntryCount}</strong> / {totalEntries} 条
            </span>
            <button
              type="button"
              className="filter-reset-btn"
              onClick={() => {
                updateFilters("", "");
                if (filteredAnchor) requestAnimationFrame(() => document.getElementById(section)?.scrollIntoView({ block: "start" }));
              }}
            >
              <RotateCcw size={12} aria-hidden /> {filteredAnchor ? "清除筛选并跳转" : "重置"}
            </button>
          </div>
        )}
      </div>

      {/* Main 2-Column Reader Workspace */}
      <div className="docx-columns reader-columns">
        <aside className="reader-toc-wrap" onKeyDown={event => {
          if (event.key === "Escape") {
            setTocMobileOpen(false);
            event.currentTarget.querySelector("button")?.focus();
          }
        }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setTocMobileOpen(false); }}>
          <button
            type="button"
            className="reader-toc-mobile-btn"
            aria-expanded={tocMobileOpen}
            onClick={() => setTocMobileOpen((v) => !v)}
          >
            <ListTree size={16} aria-hidden />
            <span>本期目录</span>
            <ChevronDown size={15} aria-hidden />
          </button>

          <nav
            className={tocMobileOpen ? "docx-toc reader-toc open" : "docx-toc reader-toc"}
            aria-label="日报目录"
          >
            <div className="reader-toc-header">
              <BookOpen size={14} aria-hidden />
              <strong>本期目录</strong>
            </div>

            {sections.map(({ item, sectionIndex: idx, matches }) => {
              const sectionEntries = matches.size;
              const isCurrent = currentHighlightedSection === item.key;
              return (
                <Link
                  key={item.key}
                  to={reportLink(item.key)}
                  aria-current={isCurrent ? "location" : undefined}
                  onClick={() => {
                    setTocMobileOpen(false);
                    if (section === item.key) document.getElementById(item.key)?.scrollIntoView({ block: "start" });
                  }}
                >
                  <span className="toc-index">{String(idx + 1).padStart(2, "0")}</span>
                  <span className="toc-text">{stripLeadingIndex(item.title)}</span>
                  {sectionEntries > 0 && <small className="toc-count">{sectionEntries}</small>}
                </Link>
              );
            })}
          </nav>
        </aside>

        <article className="docx-article reader-article" ref={articleRef}>
          {sections.map(({ item, sectionIndex, matches }) => {
            const isSummary = item.key === "summary";
            const introBlock = item.blocks.find(block => block.kind === "paragraph" && block.chapterIntro);
            const introText = introBlock?.kind === "paragraph" ? introBlock.parts.map(part => part.text).join("") : item.intro;

            return (
              <section
                key={item.key}
                id={item.key}
                className={isSummary ? "reader-section reader-summary-section" : "reader-section"}
              >
                <div className="reader-section-head">
                  <h2 tabIndex={-1}>{item.title}</h2>
                </div>

                {hasChapterIntro(item.intro) && (
                  <div className="reader-chapter-focus">
                    <ChapterIntro
                      pointer={(() => {
                        const index = item.blocks.findIndex(block => block.kind === "paragraph" && block.chapterIntro);
                        return index >= 0 ? `/sections/${sectionIndex}/blocks/${index}/parts` : undefined;
                      })()}
                      chapter={{
                        day,
                        version: version.sha256,
                        stage: item.key,
                        title: item.title,
                        intro: introText ?? "",
                        sources: [
                          ...new Set(
                            item.blocks.flatMap((block) =>
                              block.kind === "entry" ? [block.workId?.split("#")[0] ?? "unknown"] : [],
                            ),
                          ),
                        ],
                      }}
                    />
                  </div>
                )}

                {item.key === "flow" && <InferenceFlow key={version.sha256} entries={flow} />}

                {item.figure && (
                  <details className="docx-original-figure reader-figure-drawer">
                    <summary>{report.pipelineStatus ? "查看系统生成的流程图" : "查看 Word 流程原图"}</summary>
                    <a className="docx-figure" href={reportAsset(item.figure)} target="_blank" rel="noreferrer">
                      <img src={reportAsset(item.figure)} alt="单个请求的推理主线与优化位置" loading="lazy" />
                    </a>
                  </details>
                )}

                {isSummary ? (
                  <div className="reader-summary-callout">
                    {item.blocks.map((block, index) => {
                      if (block.kind !== "paragraph") return null;
                      const paragraph = <Paragraph key={index} parts={block.parts} pointer={`/sections/${sectionIndex}/blocks/${index}/parts`} />;
                      return index === 0 && isCountSummary(block.parts)
                        ? <details className="reader-count-details" key={index}><summary>工程统计</summary>{paragraph}</details>
                        : paragraph;
                    })}
                  </div>
                ) : (
                  item.blocks.map((block, index) => {
                    if (block.kind === "paragraph") {
                      if (isFiltering) return null;
                      return block.chapterIntro && hasChapterIntro(item.intro) ? null : (
                        <Paragraph key={index} parts={block.parts} pointer={`/sections/${sectionIndex}/blocks/${index}/parts`} className="docx-paragraph reader-lead-para" />
                      );
                    }
                    if (block.kind === "group") {
                      if (isFiltering) return null;
                      const next = item.blocks[index + 1];
                      const after = item.blocks[index + 2];
                      if (next?.kind === "entry" && (!after || after.kind === "group")) {
                        const title = next.title.replace(/\s/g, "");
                        const group = block.title.replace(/\s/g, "");
                        // Single-entry headings sometimes omit a short qualifier in the entry title.
                        let prefix = 0;
                        while (prefix < group.length && group[prefix] === title[prefix]) prefix++;
                        if (group === title || (group.length >= 14 && prefix >= 10 && title.length - group.length <= 3
                          && title.length > group.length && title.endsWith(group.slice(prefix)))) return null;
                      }
                      return (
                        <h3 key={index} className="reader-group-heading">
                          {block.title}
                        </h3>
                      );
                    }

                    if (!matches.has(index)) return null;

                    const sourceTone = entrySourceKind(block.number, block.workId);
                    const { bodyRows, sourceRows } = prepared.entries.get(block)!;
                    const flags = [
                      block.needsReview && "未核实",
                      block.provisionalLocation && "分类待确认",
                      block.titlePending && "暂无中文标题",
                    ].filter(Boolean) as string[];

                    return (
                      <section
                        className={`docx-entry reader-entry-card tone-${sourceTone}`}
                        key={block.number}
                        id={block.number}
                      >
                        <header className="reader-entry-header">
                          <span className={`entry-num-badge tone-${sourceTone}`}>{block.number}</span>
                          {block.brief && <span className="entry-brief-pill">短讯</span>}
                          <h4 tabIndex={-1}>
                            <Link to={reportLink(block.number)}>{block.title}</Link>
                          </h4>
                          <button
                            type="button"
                            className="entry-copy-anchor"
                            onClick={() => copyAnchorLink(block.number)}
                            aria-label={`复制条目 ${block.number} 链接`}
                            title="复制此条目直达链接"
                          >
                            {copiedId === block.number ? <Check size={14} aria-hidden /> : <Link2 size={14} aria-hidden />}
                          </button>
                        </header>

                        <PublicProjectEvidenceEntry target={{ kind: "daily", day, version: version.sha256, number: block.number }} />
                        {flags.length > 0 && (
                          <div className="entry-warning-chips">
                            {flags.map((flag) => (
                              <span key={flag} className="entry-warn-chip">
                                {flag}
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="reader-entry-body">
                          {bodyRows.map((row, rIdx) =>
                            row.kind === "labeled" ? (
                              <div key={rIdx} className="entry-anatomy-row">
                                <span className={`anatomy-tag tone-${row.tone}`}>{row.tag}</span>
                                <p className="docx-paragraph anatomy-text" data-report-pointer={`/sections/${sectionIndex}/blocks/${index}/paragraphs/${row.paragraphIndex}`}>
                                  <RichParts parts={row.parts} />
                                </p>
                              </div>
                            ) : (
                              <Paragraph key={rIdx} parts={row.parts} pointer={`/sections/${sectionIndex}/blocks/${index}/paragraphs/${row.paragraphIndex}`} />
                            ),
                          )}
                        </div>

                        {block.sourceReview && (
                          <details className="reader-source-review">
                            <summary>
                              {block.sourceReview.status === "corrected" ? "已更正" :
                                block.sourceReview.status === "passed" ? "已核实" : "查看核实记录"}
                              {" · "}{block.sourceReview.reviewedAt.slice(0, 10)}
                            </summary>
                            <p>{block.sourceReview.summary}</p>
                            <p>审核：{block.sourceReview.reviewer}</p>
                            <div className="source-foot-links">
                              {block.sourceReview.sources.map((url, index) => (
                                <RichParts key={url} parts={[{ text: `原文 ${index + 1}`, url }]} />
                              ))}
                            </div>
                          </details>
                        )}

                        {sourceRows.length > 0 && (
                          <footer className="reader-entry-sources">
                            <span className="source-foot-label">原始来源</span>
                            <div className="source-foot-links">
                              {sourceRows.map((row, sIdx) => (
                                <span key={sIdx} data-report-pointer={`/sections/${sectionIndex}/blocks/${index}/paragraphs/${row.paragraphIndex}`}>
                                  <RichParts parts={row.parts} />
                                </span>
                              ))}
                            </div>
                          </footer>
                        )}
                      </section>
                    );
                  })
                )}
              </section>
            );
          })}

          {isFiltering && matchedEntryCount === 0 && (
            <div className="reader-state-box">
              <p>本期日报中没有匹配当前筛选条件的条目。</p>
              <button
                type="button"
                className="docx-secondary"
                onClick={() => {
                  updateFilters("", "");
                }}
              >
                显示本期全部内容
              </button>
            </div>
          )}

          {publicWarnings.length > 0 && (
            <details className="reader-warnings-drawer">
              <summary>需留意（{publicWarnings.length}）</summary>
              <ul>
                {publicWarnings.map((warning, i) => (
                  <li key={i}>{warning}</li>
                ))}
              </ul>
            </details>
          )}

          {/* Bottom Issue Pagination */}
          <footer className="reader-bottom-nav" aria-label="报告底部翻页">
            <div className="reader-bottom-cards">
              {prevDay ? (
                <Link className="bottom-nav-card" to={`/reports/${prevDay}`}>
                  <span>← 上一期日报</span>
                  <strong>{prevDay}</strong>
                </Link>
              ) : (
                <Link className="bottom-nav-card" {...directory}>
                  <span>← 返回列表</span>
                  <strong>日报档案</strong>
                </Link>
              )}

              {nextDay ? (
                <Link className="bottom-nav-card align-end" to={`/reports/${nextDay}`}>
                  <span>下一期日报 →</span>
                  <strong>{nextDay}</strong>
                </Link>
              ) : (
                <Link className="bottom-nav-card align-end" to="/">
                  <span>已是最新一期 →</span>
                  <strong>返回优化总览</strong>
                </Link>
              )}
            </div>

            {prevDay && <BackLink {...directory}>返回日报档案</BackLink>}
            <button
              type="button"
              className="reader-back-top"
              onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
            >
              <ArrowUp size={14} aria-hidden /> 回到页面顶部
            </button>
          </footer>
        </article>
      </div>
    </div>
    <PublicNotesDrawer source={{ kind: "daily", id: day, version: version.sha256 }} selection={noteSelection}
      onSelectionHandled={() => setNoteSelection(null)}
      requestedNotes={requestedNotes} onRequestedNotesHandled={() => setRequestedNotes(null)} />
    </PublicContentSelection>
  );
}
