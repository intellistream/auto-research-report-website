import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Link, Route, Routes, useLocation, useMatch, useSearchParams } from "react-router-dom";
import type { FlowIndex } from "./chapter-intros";
import { localReports, useJson, type Catalog, type Report } from "./report-preview-data";
import TopicPages, { preloadTopicReader, topicReaderKey } from "./BrowserTopicPages";
import type { TopicIndex } from "./TopicPages";
import { loadTopicIndex } from "./topic-index";
import TopicSkeleton from "./TopicSkeleton";
import LoadingSkeleton from "../shell/LoadingSkeleton";
import { ArchiveSkeleton, DailySkeleton } from "../views/ReportFrame";
import { ArchivePage, DailyReportReader, OverviewPage, TopicDirectoryRoute } from "./reader-pages";
import { Recovery } from "../shell/Controls";
import SiteLayout from "../shell/SiteLayout";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import "../views/report-controls.css";

const Contributors = lazy(() => import("./Contributors"));
const ResearchQuery = lazy(() => import("./ResearchQuery"));
const ContentFeedback = lazy(() => import("./ContentFeedback"));
const PageContentFeedback = lazy(() => import("./PageContentFeedback").then(m=>({default:m.PageContentFeedback})));
const PinnedPublicPage = lazy(() => import("./PageContentFeedback").then(m=>({default:m.PinnedPublicPage})));
const WorkloadAnalysis = lazy(() => import("./WorkloadAnalysis"));
const GroupMods = lazy(() => import("./GroupMods"));
const AuthLoginPage = lazy(() => import("./AuthLoginPage"));
const AuthRegisterPage = lazy(() => import("./AuthRegisterPage"));

function ReaderRoute({ catalog, days, day }: { catalog: Catalog; days: string[]; day: string }) {
  const [query] = useSearchParams();
  const record = catalog.days[day];
  const requested = query.get("version") ?? record?.current;
  const version = record?.versions.find((item) => item.sha256 === requested);
  const result = useJson<Report>(version?.path, { transition: true });

  if (!version) {
    return (
      <div className="overview-status-card error" role="alert">
        没有找到该日期或版本的日报。<Link to="/reports">返回日报档案</Link>
      </div>
    );
  }

  return (
    <Suspense key={version.sha256} fallback={<DailySkeleton day={day} days={days} />}>
      <DailyReportReader catalog={catalog} days={days} day={day} version={version} result={result} />
    </Suspense>
  );
}

export default function DocxPreview() {
  const { pathname, search } = useLocation();
  const daily = useMatch("/reports/:day");
  const archive = !!useMatch("/reports");
  // Fetch route code alongside its catalog, while containing failures at the route.
  useEffect(() => {
    if (pathname === "/") OverviewPage.preload();
    else if (archive) ArchivePage.preload();
    else if (daily) DailyReportReader.preload();
  }, [pathname, archive, daily]);
  const sourceRoute = /^\/feedback-source\/[a-z0-9-]+$/.test(pathname);
  const authRoute = pathname === "/login" || pathname === "/register";
  const workloadRoute = !!useMatch("/workloads/:slug?");
  const groupRoute = /^\/group-mods(?:\/|$)/.test(pathname);
  const topicRoute = /^\/topics(?:\/|$)/.test(pathname);
  const topicDirectoryRoute = /^\/topics\/?$/.test(pathname);
  const feedbackRoute = pathname === "/feedback" && import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const overview = pathname === "/";
  const [attempt, retry] = useState(0);
  const result = useJson<Catalog>(sourceRoute || authRoute || topicRoute || groupRoute || feedbackRoute || workloadRoute ? undefined : "catalog.json", { attempt });
  const catalog = result?.data;
  const days = useMemo(
    () => (catalog?.schemaVersion === 1 ? Object.keys(catalog.days).sort().reverse() : []),
    [catalog],
  );
  const research = useMatch("/research");
  const workbenchRoute = !!research || pathname === "/research/admin" || pathname === "/research/archives";
  const flow = useJson<FlowIndex>(overview ? "flow-index.json" : undefined);
  // Start the reader alongside its own index, even on a deep link.
  useEffect(() => { preloadTopicReader(pathname, search); }, [pathname, search]);
  const topicId = useMatch("/topics/:topicId")?.params.topicId;
  const needsTopicIndex = topicRoute && topicId !== "pipeline-reordering" && (import.meta.env.DEV || !!topicId);
  const topics = useJson<TopicIndex>(needsTopicIndex ? (import.meta.env.DEV ? "topics.json" : topicId) : undefined, {
    transition: true, load: import.meta.env.DEV ? undefined : loadTopicIndex,
  });
  const awaitingIndex = needsTopicIndex && !topics?.data && !topics?.error;
  // Route imports and their data dependencies must show the same frame.
  const requestedDay = daily?.params.day;
  const day = requestedDay === "latest" ? days[0] : requestedDay;
  const title = sourceRoute ? "固定版本原文" : authRoute ? (pathname === "/login" ? "登录" : "注册")
    : feedbackRoute ? "内容反馈" : workloadRoute ? "负载分析" : groupRoute ? "组内 MOD"
    : pathname === "/contributors" ? "贡献者" : workbenchRoute ? "研究助手" : "推理性能研报";
  const fallback = topicRoute ? <TopicSkeleton directory={topicDirectoryRoute} />
    : archive ? <ArchiveSkeleton />
    : daily ? <DailySkeleton day={day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined} days={days} />
    : <LoadingSkeleton title={title} label={`正在打开${title}…`}
        layout={authRoute ? "form" : workloadRoute || groupRoute || overview ? "grid" : "page"} />;

  function renderPage() {
    if (sourceRoute) return <Routes><Route path="/feedback-source/:id" element={<PinnedPublicPage />} /></Routes>;
    if (authRoute) return pathname === "/login" ? <AuthLoginPage /> : <AuthRegisterPage />;
    if (feedbackRoute) return <ContentFeedback />;
    if (workloadRoute) return <Routes><Route path="/workloads/:slug?" element={<WorkloadAnalysis />} /></Routes>;
    if (groupRoute) return <Routes><Route path="/group-mods/*" element={<GroupMods />} /></Routes>;
    if (pathname === "/contributors") return <Contributors />;
    if (workbenchRoute) return <ResearchQuery />;
    if (topicRoute) {
      if (awaitingIndex) return fallback;
      if (topicDirectoryRoute) return <TopicDirectoryRoute index={topics?.data} error={topics?.error} />;
      return <Routes><Route path="/topics/:topicId" element={<TopicPages index={topics?.data} error={topics?.error} />} /></Routes>;
    }
    if (!overview && !archive && !daily) {
      return <Recovery message="页面不存在"><Link to="/">返回优化总览</Link></Recovery>;
    }
    if (result?.error) return (
      <Recovery message={localReports ? "请先导入本地日报。" : "日报目录加载失败。"} detail={result.error}>
        <button type="button" className="field-button" onClick={() => retry(n => n + 1)}>重试</button>
      </Recovery>
    );
    if (!catalog) return fallback;
    if (!days.length) return <Recovery message="索引为空或版本不支持。"><button onClick={() => retry(n => n + 1)}>重试</button></Recovery>;
    if (overview) return <OverviewPage catalog={catalog} days={days} result={flow} />;
    if (archive) return <ArchivePage catalog={catalog} days={days} />;
    return <ReaderRoute catalog={catalog} days={days} day={day ?? days[0]} />;
  }

  const routeKey = topicRoute ? topicReaderKey(pathname, search) : workbenchRoute ? "research" : pathname;
  return (
    <SiteLayout catalog={catalog} days={days} wide={overview || workbenchRoute || workloadRoute}>
      <Suspense key={routeKey} fallback={fallback}>
        <AsyncLoadBoundary fallback={<PageLoadError />}>{renderPage()}</AsyncLoadBoundary>
      </Suspense>
      {!sourceRoute && !authRoute && !workbenchRoute && !feedbackRoute && (import.meta.env.VITE_WORKBENCH_MODE === "enabled" || import.meta.env.VITE_PUBLIC_SELECTION_PREVIEW === "true" || import.meta.env.VITE_WORKBENCH_ORIGIN) && (
        <AsyncLoadBoundary fallback={<p role="status" data-selection-ignore="true">
          选文功能暂时不可用，请先保存未发送的内容。<button type="button" onClick={() => window.location.reload()}>刷新后重试</button>
        </p>}>
          <Suspense fallback={null}><PageContentFeedback /></Suspense>
        </AsyncLoadBoundary>
      )}
    </SiteLayout>
  );
}
