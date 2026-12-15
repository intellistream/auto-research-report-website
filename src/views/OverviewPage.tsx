import "./report-controls.css";
import { useMemo } from "react";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import InferencePanorama from "./InferencePanorama";
import { uniquePRs } from "../pages/ReportTrends";
import { selectChapterIntros, type FlowIndex } from "../pages/chapter-intros";
import { localReports, type Catalog } from "../pages/report-preview-data";
import spotlight from "virtual:topic-spotlight";
import "./overview.css";
const { acl: aclStats } = spotlight;

const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
function formatWeekday(day: string) {
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? "" : weekdays[parsed.getUTCDay()];
}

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
        <div className="overview-status-card" role="status">
          正在读取日报与推理环节索引…
        </div>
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
          <div className="research-index">
            <section aria-labelledby="recent-reports-title">
              <header>
                <h2 id="recent-reports-title">近期日报速览</h2>
                <Link to="/reports">
                  全部 {days.length} 期 <ArrowUpRight size={14} aria-hidden />
                </Link>
              </header>
              {scopedDays.length ? (
                <div className="research-days">
                  <div className="research-day labels">
                    <span>日报日期</span>
                    <span>
                      <i className="vllm" />
                      vLLM
                    </span>
                    <span>
                      <i className="ascend" />
                      Ascend
                    </span>
                    <span>论文</span>
                  </div>
                  {scopedDays.slice(0, 6).map((day) => {
                    const record = catalog.days[day];
                    const counts = record.versions.find((v) => v.sha256 === record.current)?.counts;
                    return (
                      <Link key={day} className="research-day" to={"/reports/" + day}>
                        <span>
                          <time dateTime={day}>{day}</time>
                          <small>{formatWeekday(day)}</small>
                        </span>
                        <span>{counts?.upstream ?? "—"}</span>
                        <span>{counts?.ascend ?? "—"}</span>
                        <span>{counts?.papers || "—"}</span>
                        <ArrowUpRight size={14} aria-hidden />
                      </Link>
                    );
                  })}
                </div>
              ) : (
                <p>所选日期范围内没有日报。</p>
              )}
            </section>

            <section aria-labelledby="spotlight-topic-title">
              <header>
                <h2 id="spotlight-topic-title">核心推理技术专题</h2>
                <Link to="/topics">
                  全部专题 <ArrowUpRight size={14} aria-hidden />
                </Link>
              </header>
              <ol className="research-topics">
                <li>
                  <Link to="/topics/aclgraph">
                    ACL Graph：昇腾推理图执行
                    <ArrowRight size={16} aria-hidden />
                  </Link>
                  <small>
                    {aclStats.problems > 0
                      ? `${aclStats.problems} 个问题 · ${aclStats.papers} 篇论文 · ${aclStats.prs} 条 PR`
                      : "导引 · 专题剖析"}
                  </small>
                </li>
                <li>
                  <Link to="/topics/speculative-decoding">
                    推测解码：草稿生成与并行验证
                    <ArrowRight size={16} aria-hidden />
                  </Link>
                  <small>
                    <Link to="/topics/speculative-decoding?view=analysis">
                      剖析引用 {spotlight.citations} 条 PR
                    </Link>
                    {spotlight.leads !== undefined && (
                      <>
                        {" "}
                        ·{" "}
                        <Link to="/topics/speculative-decoding?view=evidence">社区线索 {spotlight.leads} 条</Link>
                      </>
                    )}
                  </small>
                </li>
                <li>
                  <Link to="/topics/distributed-inference-control-plane">
                    分布式推理控制面：调度、KV 与实例池
                    <ArrowRight size={16} aria-hidden />
                  </Link>
                  <small>请求限流 · KV 驻留 · 弹性扩缩与真机回执</small>
                </li>
              </ol>
            </section>
          </div>
        </InferencePanorama>
      )}
    </div>
  );
}
