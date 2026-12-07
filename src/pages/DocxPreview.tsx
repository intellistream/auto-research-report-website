import { lazy, Suspense, useEffect, useMemo, useRef } from "react";
import { Link, Route, Routes, useLocation, useMatch, useParams, useSearchParams } from "react-router-dom";
import type { FlowIndex } from "./chapter-intros";
import { decodeFlowSummary, type FlowSummary } from "./flow-summary";
import { localReports, useJson, type Catalog, type OverviewRequests, type Report } from "./report-preview-data";
import { loadArchive, loadDailyReportReader, prefetchedDailyReport } from "./report-route-loaders";
import type { TopicDirectoryIndex, TopicIndex } from "./TopicPages";
import SiteLayout from "../shell/SiteLayout";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import "../views/report-controls.css";

const OverviewPage = lazy(() => import("../views/OverviewPage"));
const ArchivePage = lazy(loadArchive);

const DailyReportReader = lazy(loadDailyReportReader);
const TopicPages = lazy(() => import("./TopicPages"));
const Contributors = lazy(() => import("./Contributors"));
const ResearchQuery = lazy(() => import("./ResearchQuery"));
const WorkloadAnalysis = lazy(() => import("./WorkloadAnalysis"));
const GroupMods = lazy(() => import("./GroupMods"));
const AuthLoginPage = lazy(() => import("./AuthLoginPage"));
const AuthRegisterPage = lazy(() => import("./AuthRegisterPage"));

function ReaderRoute({ catalog, days }: { catalog: Catalog; days: string[] }) {
  const { day: requestedDay } = useParams();
  const day = !requestedDay || requestedDay === "latest" ? days[0] : requestedDay;
  const [query] = useSearchParams();
  const record = catalog.days[day];
  const requested = query.get("version") ?? record?.current;
  const version = record?.versions.find((item) => item.sha256 === requested);
  const result = useJson<Report>(version?.path, prefetchedDailyReport(version?.path));

  if (!version) {
    return (
      <div className="overview-status-card error" role="alert">
        没有找到该日期或版本的日报。<Link to="/reports">返回日报档案</Link>
      </div>
    );
  }

  return (
    <AsyncLoadBoundary fallback={<PageLoadError />}>
      <Suspense fallback={<div className="overview-status-card" role="status">正在打开日报…</div>}>
        <DailyReportReader catalog={catalog} days={days} day={day} version={version} result={result} />
      </Suspense>
    </AsyncLoadBoundary>
  );
}

export default function DocxPreview({ initialOverview }: { initialOverview?: OverviewRequests }) {
  const { pathname } = useLocation();
  const overview = pathname === "/";
  const reading = Boolean(useMatch("/reports/:day"));
  const startup = useRef(initialOverview);
  // Fetch route code alongside its catalog, while containing failures at the route.
  useEffect(() => {
    if (pathname !== "/") startup.current = undefined;
    const load = reading ? loadDailyReportReader : pathname === "/reports" ? loadArchive : undefined;
    if (load) void load().catch(() => { /* The local boundary supplies recovery when rendered. */ });
  }, [pathname, reading]);
  const authRoute = pathname === "/login" || pathname === "/register";
  const workloadRoute = !!useMatch("/workloads/:slug?");
  const groupRoute = /^\/group-mods(?:\/|$)/.test(pathname);
  const topicRoute = /^\/topics(?:\/|$)/.test(pathname);
  const result = useJson<Catalog>(
    authRoute || topicRoute || groupRoute || workloadRoute ? undefined : "catalog.json",
    overview ? startup.current?.catalog : undefined,
  );
  const catalog = result?.data;
  const days = useMemo(
    () => (catalog?.schemaVersion === 1 ? Object.keys(catalog.days).sort().reverse() : []),
    [catalog],
  );
  const research = useMatch("/research");
  const workbenchRoute = !!research || pathname === "/research/admin" || pathname === "/research/archives";
  const summaryResult = useJson<FlowSummary>(
    overview ? "flow-summary.json" : undefined, overview ? startup.current?.summary : undefined,
  );
  const summary = useMemo(() => decodeFlowSummary(summaryResult?.data, catalog, days), [summaryResult, catalog, days]);
  const flow = useJson<FlowIndex>(overview && catalog && summaryResult && !summary ? "flow-index.json" : undefined);
  const topicMatch = useMatch("/topics/:topicId?");
  const topicId = topicMatch?.params.topicId;
  const needsTopicIndex = Boolean(topicMatch && topicId !== "pipeline-reordering");
  const directoryResult = useJson<TopicDirectoryIndex>(needsTopicIndex ? "topics-directory.json" : undefined);
  const listing = directoryResult?.data;
  const directory = listing && [1, 2].includes(listing.schemaVersion) && Array.isArray(listing.topics) ? listing : undefined;
  const topicSummary = directory?.topics.find((topic) => topic?.id === topicId);
  const detailResult = useJson<TopicIndex & { revision: string }>(
    needsTopicIndex && topicId && /^[a-z0-9][a-z0-9-]*$/.test(topicId) && (!directory || topicSummary)
      ? `topic-data/${topicId}.json` : undefined,
  );
  const detail = detailResult?.data;
  const topicDetail = topicSummary && detail && /^[0-9a-f]{64}$/.test(detail.revision) &&
    detail.revision === topicSummary.revision && detail.schemaVersion === directory?.schemaVersion &&
    detail.topics?.length === 1 && detail.topics[0]?.id === topicId ? detail : undefined;
  const fallbackTopics = useJson<TopicIndex>(needsTopicIndex && (
    (directoryResult && !directory) || (topicSummary && detailResult && !topicDetail)
  ) ? "topics.json" : undefined);
  const topicIndex = topicDetail ?? fallbackTopics?.data ?? (topicId && directory && !topicSummary
    ? { schemaVersion: directory.schemaVersion, topics: [] } : undefined);

  return (
    <SiteLayout catalog={catalog} days={days} wide={overview || workbenchRoute || workloadRoute}>
      {overview ? (
        <AsyncLoadBoundary key="overview" fallback={<PageLoadError />}>
          <Suspense fallback={<div className="overview-status-card" role="status">正在打开页面…</div>}>
            <OverviewPage catalog={catalog} catalogError={result?.error} days={days} result={flow} summary={summary} />
          </Suspense>
        </AsyncLoadBoundary>
      ) : authRoute ? (
        <Suspense fallback={<div className="overview-status-card" role="status">正在打开登录页面…</div>}>
          <Routes><Route path="/login" element={<AuthLoginPage />} /><Route path="/register" element={<AuthRegisterPage />} /></Routes>
        </Suspense>
      ) : workloadRoute ? (
        <Suspense fallback={<div role="status">正在打开负载分析…</div>}>
          <Routes><Route path="/workloads/:slug?" element={<WorkloadAnalysis />} /></Routes>
        </Suspense>
      ) : groupRoute ? (
        <Suspense fallback={<div className="overview-status-card" role="status">正在打开组内 MOD…</div>}><Routes><Route path="/group-mods/*" element={<GroupMods />} /></Routes></Suspense>
      ) : pathname === "/contributors" ? (
        <Suspense fallback={<div className="overview-status-card" role="status">正在打开贡献者页面…</div>}>
          <Contributors />
        </Suspense>
      ) : workbenchRoute ? (
        <Suspense fallback={<div className="overview-status-card" role="status">正在打开研究查询…</div>}>
          <ResearchQuery />
        </Suspense>
      ) : topicRoute ? (
        <Suspense fallback={<div className="overview-status-card" role="status">正在打开专题…</div>}>
          <Routes><Route path="/topics/:topicId?" element={<TopicPages index={topicIndex} directory={directory} error={fallbackTopics?.error} />} /></Routes>
        </Suspense>
      ) : result?.error ? (
        <div className="overview-status-card error" role="alert">
          {localReports ? "请先导入本地日报。" : "日报目录加载失败。"}
          {result.error}
        </div>
      ) : !catalog ? (
        <div className="overview-status-card" role="status">
          正在加载日报索引…
        </div>
      ) : !days.length ? (
        <div className="overview-status-card error" role="alert">
          索引为空或版本不支持。
        </div>
      ) : (
        <Suspense fallback={<div className="overview-status-card" role="status">正在打开页面…</div>}>
          <Routes>
            <Route path="/reports" element={<AsyncLoadBoundary key="archive" fallback={<PageLoadError />}><ArchivePage catalog={catalog} days={days} /></AsyncLoadBoundary>} />
            <Route path="/reports/:day" element={<ReaderRoute catalog={catalog} days={days} />} />
            <Route
              path="*"
              element={
                <div className="overview-status-card">
                  页面不存在。<Link to="/reports">查看历史日报</Link>
                </div>
              }
            />
          </Routes>
        </Suspense>
      )}
    </SiteLayout>
  );
}
