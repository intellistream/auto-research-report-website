import { summarize, type Publication } from "../features/reader/snapshot";
import { Recovery } from "../shell/Recovery";
import "./report-controls.css";
import { useMemo, useState } from "react";
import ResearchIndex from "./ResearchIndex";
import { useSearchParams } from "react-router-dom";
import InferencePanorama from "./InferencePanorama";
import { uniquePRs } from "../pages/ReportTrends";
import { selectChapterIntros, type FlowIndex } from "../pages/chapter-intros";
import { localReports, type Catalog } from "../pages/report-preview-data";
import "./overview.css";

export default function OverviewPage({
  reader,
  catalog,
  days,
  result,
  onRetry,
}: {
  reader?: Publication;
  catalog?: Catalog;
  days: string[];
  result?: { data?: FlowIndex; error?: string };
  onRetry?: () => void;
}) {
  const [query] = useSearchParams();
  const source = query.get("source") ?? "";
  const from = query.get("from") ?? "";
  const to = query.get("to") ?? "";
  const chartDay = query.get("chartDay");
  const data = catalog && result?.data;
  // Only a retry in this visit should keep the recovery panel and draft mounted.
  const [retried, setRetried] = useState(false);
  const loading = !catalog || (!reader && !result && !retried);

  const scopedDays = useMemo(
    () => days.filter((day) => (!from || day >= from) && (!to || day <= to)),
    [days, from, to],
  );

  const summary = useMemo(() => reader && summarize(reader.seed, scopedDays, source), [reader, scopedDays, source]);
  const { observations, entries, intros, papers } = useMemo(() => {
    if (!catalog) return { observations: [], entries: [], intros: {}, papers: 0 };
    const activeDays = new Set(scopedDays);
    const indexedEntries = Array.isArray(data?.entries) ? data.entries : [];
    const observations = indexedEntries.filter(
      (entry) => activeDays.has(entry.day) && (!source || entry.workId.split("#")[0] === source),
    );
    const entries = uniquePRs(observations);
    const intros = selectChapterIntros(
      data?.chapters,
      indexedEntries,
      Object.fromEntries(days.map((day) => [day, catalog.days[day].current])),
      chartDay && scopedDays.includes(chartDay) ? [chartDay] : scopedDays,
      source,
    );
    const papers = scopedDays.reduce((sum, day) => {
      const record = catalog.days[day];
      return sum + (record.versions.find(({ sha256 }) => sha256 === record.current)?.counts.papers ?? 0);
    }, 0);

    return { observations, entries, intros, papers };
  }, [catalog, data, days, scopedDays, source, chartDay]);

  const unavailable = !loading && !data && !reader ? (
    <Recovery compact message="推理优化图暂时无法加载" busy={!result}
      onRetry={onRetry && (() => { setRetried(true); onRetry(); })}
      description={localReports ? "请检查本地日报导入结果。" : "你仍可阅读下方的日报和技术专题。"}
      detail={result?.error} />
  ) : undefined;

  return (
    <div className="docx-overview overview-v3">
      <InferencePanorama
        days={days}
        scopedDays={scopedDays}
        summary={summary}
        entries={entries}
        observations={observations}
        intros={intros}
        papers={papers}
        loading={loading}
        unavailable={unavailable}
      >
        {catalog && <ResearchIndex catalog={catalog} days={days} data={data} leads={reader?.headlines} />}
      </InferencePanorama>
    </div>
  );
}
