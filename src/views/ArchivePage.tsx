import { useReaderQuery } from "../features/reader/query";
import type { Publication } from "../features/reader/snapshot";
import { ActiveFilters, DirectoryHeading, Recovery, SearchField } from "../shell/Controls";
import inferenceStages from "../inference-stages.json";
import { normalizeTerms } from "../navigation-terms";
import { useReaderIntent } from "../pages/useReaderIntent";
import { warmLinkedReport } from "../pages/report-intent";
import { startTransition, useMemo, useOptimistic, useRef, useState } from "react";
import { ArrowRight, BookOpen, ChevronDown, ChevronLeft, ChevronRight, CodeXml, Download, Layers, SlidersHorizontal, X } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { loadFlowIndex } from "../pages/report-index";
import type { FlowIndex } from "../pages/chapter-intros";
import type { IndexedPR } from "../pages/InferenceMap";
import { historyArchive, useJson, type Catalog, type Report } from "../pages/report-preview-data";
import { ArchiveMcp, useArchiveMcp } from "./ArchiveMcp";
import "./archive.css";

const stageOptions = Object.entries(inferenceStages);
const sources: Record<string, string> = { vllm: "vLLM", ascend: "vLLM Ascend", papers: "含论文" };

const stageMap: Record<string, string> = Object.fromEntries(stageOptions);
const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function getWeekday(day: string) {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? "" : weekdays[d.getUTCDay()];
}

function ArchiveSearch({ query, onSearch }: { query: string; onSearch: (value: string) => void }) {
  // Keep keystrokes synchronous while the router updates the result list.
  const [value, setValue] = useOptimistic(query);

  function search(next: string) {
    startTransition(() => {
      setValue(next);
      onSearch(next);
    });
  }
  return <SearchField label="搜索日报" placeholder="搜日期、关键词或 PR 编号" value={value} onValue={search} maxLength={512} />;
}

export default function ArchivePage({ reader, catalog, days }: { reader?: Publication; catalog: Catalog; days: string[] }) {
  const intent = useReaderIntent(warmLinkedReport);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const mcp = useArchiveMcp();
  function setParams(next: URLSearchParams, { replace = false } = {}) {
    navigate({ search: next.toString(), hash: mcp.hash }, { replace });
  }
  const [attempt, retry] = useState(0);
  const preview = useJson<FlowIndex>(import.meta.env.DEV && !reader ? "flow-index.json" : undefined, { attempt, load: loadFlowIndex });
  const [sheet, setSheet] = useState<"stats" | "filter" | { day: string; path: string }>();
  const dialog = useRef<HTMLDialogElement>(null);
  function show(value: NonNullable<typeof sheet>) {
    setSheet(value);
    dialog.current?.showModal();
  }

  const q = params.get("q") ?? "";
  const repo = params.get("repo") ?? "";
  const stage = params.get("stage") ?? "";
  const month = params.get("month") ?? "";
  const needle = normalizeTerms(q.trim()).replace(/^#\s*/, "");
  const isEntryFiltering = Boolean(needle || stage);
  const size = 80;
  const [cursor, setCursor] = useState({ key: "", offset: 0 });
  const key = JSON.stringify([reader?.seed.key, q, stage, repo, month]);
  if (cursor.key !== key) setCursor({ key, offset: 0 });
  const offset = cursor.key === key ? cursor.offset : 0;
  const page = useReaderQuery(reader && isEntryFiltering ? {
    kind: "archive", query: q, stage, month, repo, offset, limit: size,
  } : undefined, attempt);
  const effectiveOffset = page?.data?.offset ?? offset;
  const flowResult = reader ? page : preview;
  const turnPage = (offset: number) => {
    setCursor({ key, offset });
    document.querySelector(".archive-tools")?.scrollIntoView({ block: "start" });
  };

  function updateParam(key: string, val: string) {
    const next = new URLSearchParams(params);
    if (val) next.set(key, val);
    else next.delete(key);
    setParams(next, { replace: true });
  }

  const months = useMemo(() => [...new Set(days.map((d) => d.slice(0, 7)))], [days]);

  const archiveTotals = useMemo(() => {
    let upstream = 0;
    let ascend = 0;
    let papers = 0;
    for (const day of days) {
      const rec = catalog.days[day];
      const ver = rec.versions.find((v) => v.sha256 === rec.current);
      if (ver) {
        upstream += ver.counts.upstream;
        ascend += ver.counts.ascend;
        papers += ver.counts.papers;
      }
    }
    return { upstream, ascend, papers };
  }, [catalog, days]);

  const entriesByDay = useMemo(() => {
    const map = new Map<string, IndexedPR[]>();
    const raw = flowResult?.data?.entries;
    if (!Array.isArray(raw)) return map;
    for (const item of raw) {
      const list = map.get(item.day) ?? [];
      list.push(item);
      map.set(item.day, list);
    }
    return map;
  }, [flowResult?.data]);

  const pageDaySet = useMemo(
    () => (page?.data?.days ? new Set(page.data.days) : undefined),
    [page?.data],
  );

  const matchingPaperOnlyDays = useMemo(() => new Set(days.filter(day => {
    if (!needle || stage || !day.includes(needle) || (month && !day.startsWith(month))
      || repo === "vllm" || repo === "ascend") return false;
    const record = catalog.days[day];
    const version = record.versions.find(version => version.sha256 === record.current);
    return version && version.counts.papers > 0 && !version.counts.upstream && !version.counts.ascend;
  })), [catalog, days, month, needle, repo, stage]);

  const filteredIssues = useMemo(() => {
    return days.flatMap((day) => {
      if (month && !day.startsWith(month)) return [];
      const rec = catalog.days[day];
      const ver = rec.versions.find((v) => v.sha256 === rec.current);
      if (!ver) return [];

      if (repo === "papers" && ver.counts.papers === 0) return [];
      if (repo === "vllm" && ver.counts.upstream === 0) return [];
      if (repo === "ascend" && ver.counts.ascend === 0) return [];

      const dayPRs = entriesByDay.get(day) ?? [];
      const matchedPRs = reader ? dayPRs : dayPRs.filter((pr) => {
        if (repo === "vllm" && pr.workId.includes("vllm-ascend")) return false;
        if (repo === "ascend" && !pr.workId.includes("vllm-ascend")) return false;
        if (stage && pr.stage !== stage) return false;
        const hay = normalizeTerms([pr.title, pr.originalTitle, pr.searchText, pr.workId.split("#").at(-1), pr.number, stageMap[pr.stage]].join(" "));
        return !needle || hay.includes(needle) || day.includes(needle);
      });

      if (isEntryFiltering) {
        const dateMatchesDirectly = effectiveOffset === 0 && needle && day.includes(needle) && !stage;
        if (pageDaySet) {
          const paperOnlyDate = effectiveOffset === 0 && matchingPaperOnlyDays.has(day);
          if (!pageDaySet.has(day) && !paperOnlyDate) return [];
        } else {
          if (!matchedPRs.length && !dateMatchesDirectly) return [];
        }
      }

      return [{ day, record: rec, version: ver, matchedPRs }];
    });
  }, [catalog, days, effectiveOffset, entriesByDay, isEntryFiltering, matchingPaperOnlyDays, month, needle, pageDaySet, repo, stage, reader]);

  const groupedByMonth = useMemo(() => {
    const groups = new Map<string, typeof filteredIssues>();
    for (const issue of filteredIssues) {
      const ym = issue.day.slice(0, 7);
      const list = groups.get(ym) ?? [];
      list.push(issue);
      groups.set(ym, list);
    }
    return [...groups.entries()];
  }, [filteredIssues]);

  const previewTotal = useMemo(
    () => (isEntryFiltering ? filteredIssues.reduce((sum, item) => sum + item.matchedPRs.length, 0) : 0),
    [filteredIssues, isEntryFiltering],
  );

  const totalMatchedPRs = page?.data?.total ?? previewTotal;
  const issueCount = page?.data
    ? new Set([...Object.keys(page.data.totals), ...matchingPaperOnlyDays]).size
    : filteredIssues.length;
  const archivePages = useMemo(() => {
    if (!page?.data) return undefined;
    const matchedDays = Object.keys(page.data.totals);
    const pageDays = page.data.days ?? [...new Set(page.data.entries.map(entry => entry.day))];
    const firstDay = pageDays[0];
    const lastDay = pageDays.at(-1);
    const start = firstDay ? matchedDays.indexOf(firstDay) : -1;
    const end = lastDay ? matchedDays.indexOf(lastDay) : -1;
    const range = matchingPaperOnlyDays.size
      ? `本页 ${filteredIssues.length} 期 · 共 ${issueCount} 期`
      : start >= 0 && end >= start
        ? `${start + 1}${end > start ? `–${end + 1}` : ""} / ${matchedDays.length} 期`
        : `${matchedDays.length} 期`;
    return {
      range,
      hasPrev: effectiveOffset > 0,
      hasNext: effectiveOffset + page.data.entries.length < page.data.total,
      prev: Math.max(0, effectiveOffset - (page.data.days ? 1 : size)),
      next: effectiveOffset + page.data.entries.length,
    };
  }, [page?.data, effectiveOffset, filteredIssues.length, issueCount, matchingPaperOnlyDays]);
  const filters = ([["month", month], ["repo", sources[repo]], ["stage", stageMap[stage]]] as [string, string][]).filter(([, value]) => value);
  const waiting = (!reader || isEntryFiltering) && !flowResult?.data && !flowResult?.error;
  return (
    <div className="archive-v3" data-directory-pending={waiting || undefined}>
      <DirectoryHeading className="archive-heading" title="日报档案" count={`${days.length} 期`}>
        <div className="archive-actions">
          {import.meta.env.VITE_WORKBENCH_MODE === "enabled" && (
            <button type="button" ref={mcp.trigger} aria-controls="archive-mcp" aria-expanded={mcp.open}
              onClick={() => mcp.select(mcp.open ? "" : "#mcp")}
              onKeyDown={mcp.onKeyDown}>
              <CodeXml size={17} aria-hidden />MCP 接入<ChevronDown size={14} aria-hidden />
            </button>
          )}
          <button type="button" onClick={() => show("stats")}><Download size={16} aria-hidden />统计与下载</button>
        </div>
      </DirectoryHeading>
      {import.meta.env.VITE_WORKBENCH_MODE === "enabled" && <ArchiveMcp {...mcp} />}
      <div className="archive-layout">
        <div>
          <div className="archive-tools">
            <ArchiveSearch query={q} onSearch={value => updateParam("q", value)} />
            <button className="field-button" type="button" aria-label="筛选" onClick={() => show("filter")}>
              <SlidersHorizontal size={17} /><span>筛选</span>{filters.length || null}
            </button>
          </div>
          <ActiveFilters items={filters} remove={key => updateParam(key, "")} reset={() => setParams(new URLSearchParams())} />
          {flowResult?.error && <Recovery compact message="工程索引暂不可用" detail={flowResult.error} onRetry={() => retry(attempt + 1)} />}
          {isEntryFiltering && waiting ? <div className="archive-pending" role="status" aria-label="检索日报" /> :
            isEntryFiltering && flowResult?.error ? null : !filteredIssues.length ?
            <div className="archive-reset"><p role="status">0 期 · 没有匹配的日报</p>
              <button type="button" onClick={() => setParams(new URLSearchParams(), { replace: true })}>查看全部日报</button></div> :
            <>
              {(isEntryFiltering || filters.length > 0) && <p className="archive-found" role="status">
                {issueCount} 期{isEntryFiltering && ` · ${totalMatchedPRs} 条工程更新`}
              </p>}
              {groupedByMonth.map(([ym, issues]) => (
                <section key={ym} className="archive-month">
                  <h2>{monthName(ym)}<span>{issues.length} 期</span></h2>
                  <ul>
                    {issues.map(({ day, version, record, matchedPRs }) => {
                      const counts = version.counts;
                      const headline = matchedPRs[0]?.title ?? reader?.headlines.get(day);
                      const matches = isEntryFiltering && matchedPRs.length > 0;
                      return <li key={day}>
                        <Link {...intent} className="archive-story" data-directory-item={day} to={`/reports/${day}`}>
                          <time dateTime={day}>{day.slice(8)}<small>{getWeekday(day)}</small></time>
                          <span>
                            <strong>
                              {day === days[0] && <em>最新</em>}
                              {record.versions.length > 1 && <em>修订 v{record.versions.length}</em>}
                              {matches ? `${page?.data?.totals[day] ?? matchedPRs.length} 条匹配` : headline || (waiting ? <span className="archive-pending" /> :
                                counts.upstream + counts.ascend ? "工程更新" : "论文选读")}
                            </strong>
                            <span className="archive-tallies">
                              {counts.upstream > 0 && <span>vLLM {counts.upstream}</span>}
                              {counts.ascend > 0 && <span className="ascend">Ascend {counts.ascend}</span>}
                              {counts.papers > 0 && <span className="papers">论文 {counts.papers}</span>}
                            </span>
                          </span>
                          <ChevronRight size={16} aria-hidden />
                        </Link>
                        <button type="button" className="archive-preview" aria-label={`预览 ${day}`}
                          onClick={() => show({ day, path: version.path })}>预览</button>
                        {matches && <ul className="archive-hits">{matchedPRs.map(pr =>
                          <li key={pr.number}>
                            <Link {...intent} data-directory-item={day + "/" + pr.number} to={{ pathname: `/reports/${day}`, search: new URLSearchParams({ section: pr.number, version: pr.version }).toString() }}>
                              {pr.title}
                              <small>{pr.workId.includes("vllm-ascend") ? "Ascend" : "vLLM"} #{pr.workId.split("#").at(-1)} · {stageMap[pr.stage] ?? pr.stage}</small>
                            </Link>
                          </li>
                        )}</ul>}
                      </li>;
                    })}
                  </ul>
                </section>
              ))}
              {archivePages && (archivePages.hasPrev || archivePages.hasNext) && (
                <nav className="archive-pages" aria-label="检索结果分页">
                  <button type="button" disabled={!archivePages.hasPrev} onClick={() => turnPage(archivePages.prev)}>上一页</button>
                  <span>{archivePages.range}</span>
                  <button type="button" disabled={!archivePages.hasNext} onClick={() => turnPage(archivePages.next)}>下一页</button>
                </nav>
              )}
            </>}
        </div>
        {days[0] && <aside className="archive-aside" aria-label="按日期浏览">
          {!(isEntryFiltering || filters.length) && <Link {...intent} to="/reports/latest" className="archive-feature" data-directory-item="latest">
            <BookOpen size={17} /> 最新一期
            <strong>{Number(days[0].slice(5, 7))} 月 {Number(days[0].slice(8))} 日</strong>
            阅读日报 <ArrowRight size={17} /><Layers aria-hidden />
          </Link>}
          <ArchiveCalendar key={month} days={days} months={months} initial={month} />
        </aside>}
      </div>
      <dialog ref={dialog} className="archive-sheet" aria-labelledby="archive-title" onClose={() => setSheet(undefined)}
        onClick={event => { if (event.target === dialog.current) dialog.current.close(); }}>
        <div>
          <header><h2 id="archive-title">{sheet === "stats" ? "统计与下载" : sheet === "filter" ? "筛选日报" : sheet?.day}</h2>
            <button type="button" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={20} /></button>
          </header>
          {sheet === "stats" && <>
            <p>{days.at(-1)} 至 {days[0]} · 北京时间</p>
            <dl>
              <dt>日报</dt><dd>{days.length} 期</dd>
              <dt>vLLM</dt><dd>{archiveTotals.upstream} 条</dd>
              <dt>vLLM Ascend</dt><dd>{archiveTotals.ascend} 条</dd>
              <dt>论文</dt><dd>{archiveTotals.papers} 篇</dd>
            </dl>
            <p>工程更新按期累计，同一 PR 可能跨期出现。</p>
            <a href={historyArchive}><Download size={16} />Word 原件 · 2026.10.23 – 11.08</a>
          </>}
          {sheet === "filter" && <form onSubmit={event => {
            event.preventDefault();
            const next = new URLSearchParams(params);
            new FormData(event.currentTarget).forEach((value, key) => value ? next.set(key, String(value)) : next.delete(key));
            setParams(next);
            dialog.current?.close();
          }}>
            <label>月份<select className="site-field" name="month" defaultValue={month}><option value="">全部月份</option>
              {months.map(m => <option key={m} value={m}>{monthName(m)}</option>)}</select></label>
            <label>来源<select className="site-field" name="repo" defaultValue={repo}><option value="">全部来源</option>
              {Object.entries(sources).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label>环节<select className="site-field" name="stage" defaultValue={stage}><option value="">全部环节</option>
              {stageOptions.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <button type="button" onClick={() => dialog.current?.close()}>取消</button>
            <button type="submit">应用筛选</button>
          </form>}
          {sheet && typeof sheet === "object" && <QuickRead {...sheet} />}
        </div>
      </dialog>
    </div>
  );
}

function monthName(ym: string) {
  return `${ym.slice(0, 4)} 年 ${Number(ym.slice(5))} 月`;
}

function ArchiveCalendar({ days, months, initial }: { days: string[]; months: string[]; initial: string }) {
  const intent = useReaderIntent(warmLinkedReport);
  const [index, setIndex] = useState(Math.max(0, months.indexOf(initial)));
  const ym = months[index] ?? months[0];
  const [year, month] = ym.split("-").map(Number);
  const start = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return <section className="archive-calendar">
    <header><h2>{monthName(ym)}</h2>
      <button type="button" aria-label="上个月" disabled={!months[index + 1]} onClick={() => setIndex(index + 1)}><ChevronLeft size={17} /></button>
      <button type="button" aria-label="下个月" disabled={!index} onClick={() => setIndex(index - 1)}><ChevronRight size={17} /></button>
    </header>
    <div>
      {Array.from("一二三四五六日", d => <span key={d}>{d}</span>)}
      {Array.from({ length: start }, (_, i) => <span key={i} />)}
      {Array.from({ length: count }, (_, i) => {
        const day = `${ym}-${String(i + 1).padStart(2, "0")}`;
        return days.includes(day) ? <Link {...intent} key={day} data-directory-item={"date/" + day} aria-label={day} className={day === days[0] ? "latest" : ""}
          to={`/reports/${day}`}>{i + 1}</Link> : <span key={day}>{i + 1}</span>;
      })}
    </div>
  </section>;
}

function QuickRead({ day, path }: { day: string; path: string }) {
  const intent = useReaderIntent(warmLinkedReport);
  const report = useJson<Report>(path);
  const first = report?.data?.sections.flatMap(s => s.blocks).find(b => b.kind === "entry");
  const excerpt = report?.data?.sections.find(s => s.key === "summary")?.blocks.flatMap(block =>
    block.kind === "paragraph" ? [block.parts.map(part => part.text).join("")] : []
  ).find(text => !/^本期收录/.test(text));
  const preview = excerpt || first?.paragraphs[0]?.map(part => part.text).join("");
  return <>
    {!excerpt && first && <strong>{first.title}</strong>}
    {preview ? <p>{preview}</p> : !report?.data && !report?.error && <div className="archive-pending" />}
    <Link {...intent} data-directory-item={day} to={`/reports/${day}`}>阅读完整日报 <ArrowRight size={17} /></Link>
  </>;
}
