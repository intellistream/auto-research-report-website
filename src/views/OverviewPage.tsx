import LoadingSkeleton from "../shell/LoadingSkeleton";
import "./report-controls.css";
import { useMemo } from "react";
import ResearchIndex from "./ResearchIndex";
import { useSearchParams } from "react-router-dom";
import InferencePanorama from "./InferencePanorama";
import { uniquePRs } from "../pages/ReportTrends";
import { selectChapterIntros, type FlowIndex } from "../pages/chapter-intros";
import { localReports, type Catalog } from "../pages/report-preview-data";
import "./overview.css";

export default function OverviewPage({
  catalog,
  days,
  result,
}: {
  catalog: Catalog;
  days: string[];
  result?: { data?: FlowIndex; error?: string };
}) {
  const [query] = useSearchParams();
  const source = query.get("source") ?? "";
  const from = query.get("from") ?? "";
  const to = query.get("to") ?? "";
  const chartDay = query.get("chartDay");
  const data = result?.data;

  const scopedDays = useMemo(
    () => days.filter((day) => (!from || day >= from) && (!to || day <= to)),
    [days, from, to],
  );

  const { observations, entries, intros, papers } = useMemo(() => {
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

  return (
    <div className="docx-overview overview-v3">
      {result?.error ? (
        <div className="overview-status-card error" role="alert">
          无法读取 PR 索引。{localReports && "请检查本地日报导入结果。"}
        </div>
      ) : !data ? (
        <LoadingSkeleton label="日报与推理环节索引" layout="grid" />
      ) : data.schemaVersion !== 1 || !Array.isArray(data.entries) ? (
        <div className="overview-status-card error" role="alert">
          PR 索引版本或格式不受支持。
        </div>
      ) : (
        <InferencePanorama
          days={days}
          scopedDays={scopedDays}
          entries={entries}
          observations={observations}
          intros={intros}
          papers={papers}
        >
          <ResearchIndex catalog={catalog} days={days} data={data} />
        </InferencePanorama>
      )}
    </div>
  );
}
