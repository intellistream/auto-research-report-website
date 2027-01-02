import { ResearchQuery } from "./navigation-pages";
import { revalidateReader, usePublication, type Publication } from "../features/reader/snapshot";
import { useInteractive } from "../shell/useInteractive";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Link, Route, Routes, useLocation, useMatch, useNavigationType, useSearchParams } from "react-router-dom";
import { loadCatalog, loadFlowIndex } from "./report-index";
import type { FlowIndex } from "./chapter-intros";
import { canPrefetch, localReports, useJson, type Catalog, type Report } from "./report-preview-data";
import TopicPages, { preloadTopicReader, topicReaderKey } from "./BrowserTopicPages";
import type { TopicIndex } from "./TopicPages";
import { loadTopicIndex, topicKey, topicLanding } from "./topic-index";
import TopicSkeleton from "./TopicSkeleton";
import { RoutePending } from "../shell/LoadingSkeleton";
import { ArchiveSkeleton, DailySkeleton } from "../views/ReportFrame";
import { ArchivePage, Contributors, DailyReportReader, GroupMods, OverviewPage, RsiSupport, TopicDirectoryRoute, TopicLanding, WorkloadAnalysis } from "./reader-pages";
import { Recovery } from "../shell/Controls";
import SiteLayout from "../shell/SiteLayout";
import { AsyncLoadBoundary, PageLoadError } from "../shell/AsyncLoadBoundary";
import "../views/report-controls.css";

const ContentFeedback = lazy(() => import("./ContentFeedback"));
const PageContentFeedback = lazy(() => import("./PageContentFeedback").then(m=>({default:m.PageContentFeedback})));
const PinnedPublicPage = lazy(() => import("./PinnedPublicPage"));
const AuthLoginPage = lazy(() => import("./AuthLoginPage"));
const AuthRegisterPage = lazy(() => import("./AuthRegisterPage"));

function ReaderRoute({ catalog, days, day, initial }: { catalog: Catalog; days: string[]; day: string; initial?: Report }) {
  const [query] = useSearchParams();
  const record = catalog.days[day];
  const requested = query.get("version") ?? record?.current;
  const version = record?.versions.find((item) => item.sha256 === requested);
  const [attempt, retry] = useState(0);
  const embedded = initial?.day === day && initial.sha256 === version?.sha256 ? initial : undefined;
  const loaded = useJson<Report>(embedded ? undefined : version?.path, { transition: true, attempt });
  const result = embedded && version ? { path: version.path, attempt, data: embedded } : loaded;

  if (!version) {
    return (
      <Recovery message="没有找到该日期或版本的日报"><Link to="/reports">返回日报档案</Link></Recovery>
    );
  }

  return (
    <Suspense key={version.sha256} fallback={<DailySkeleton day={day} days={days} />}>
      <DailyReportReader catalog={catalog} days={days} day={day} version={version} result={result} onRetry={() => retry(n => n + 1)} />
    </Suspense>
  );
}

export default function DocxPreview({ publication, report }: { publication?: Publication; report?: Report } = {}) {
  const interactive = useInteractive();
  const { pathname, search } = useLocation();
  const daily = useMatch("/reports/:day");
  const rsiSupport = !!useMatch("/rsi-support");
  const archive = !!useMatch("/reports");
  // Fetch route code alongside its catalog, while containing failures at the route.
  useEffect(() => {
    if (pathname === "/") OverviewPage.preload();
    else if (archive) ArchivePage.preload();
    else if (daily) DailyReportReader.preload();
  }, [pathname, archive, daily]);
  const sourceRoute = /^\/feedback-source\/[a-z0-9-]+$/.test(pathname);
  const authRoute = pathname === "/login" || pathname === "/register";
  // A rejected lazy import stays rejected for this document. Only replace it
  // when the user explicitly navigates to sign in after a page failure.
  const navigation = useNavigationType();
  const [failedPage, setFailedPage] = useState<string>();
  useEffect(() => {
    if (!failedPage) return;
    if (authRoute) window.location.reload();
    else if (failedPage !== pathname) setFailedPage(undefined);
  }, [authRoute, failedPage, pathname]);
  function pageFailed() {
    if (!authRoute) setFailedPage(pathname);
    // A document load is always POP. A broken login bundle gets one fresh
    // document on an in-app login click, then a manual recovery action.
    else if (navigation === "PUSH") window.location.reload();
  }
  const workloadRoute = !!useMatch("/workloads/*");
  const groupRoute = /^\/group-mods(?:\/|$)/.test(pathname);
  const topicRoute = /^\/topics(?:\/|$)/.test(pathname);
  const topicDirectoryRoute = /^\/topics\/?$/.test(pathname);
  const feedbackRoute = pathname === "/feedback" && import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const overview = pathname === "/";
  const [attempt, retry] = useState(0);
  const current = usePublication();
  const reader = publication ?? current;
  useEffect(() => {
    // Warm the archive from the overview. Only a report link should warm an issue.
    if (!overview || !reader?.seed.server || !canPrefetch()) return;
    const warm = () => {
      if (canPrefetch()) ArchivePage.preload();
    };
    if (!window.requestIdleCallback) {
      const timer = window.setTimeout(warm, 450);
      return () => window.clearTimeout(timer);
    }
    const idle = window.requestIdleCallback(warm, { timeout: 1200 });
    return () => window.cancelIdleCallback(idle);
  }, [overview, reader]);
  const needsCatalog = overview || archive || !!daily;
  useEffect(() => { if (needsCatalog || topicRoute) void revalidateReader(); }, [pathname, needsCatalog, topicRoute]);
  const result = useJson<Catalog>(!reader && needsCatalog ? "catalog.json" : undefined, { attempt, load: loadCatalog });
  const catalog = reader?.catalog ?? result?.data;
  const days = useMemo(
    () => (catalog?.schemaVersion === 1 ? Object.keys(catalog.days).sort().reverse() : []),
    [catalog],
  );
  const research = useMatch("/research");
  const workbenchRoute = !!research || pathname === "/research/admin" || pathname === "/research/archives";
  const [flowAttempt, retryFlow] = useState(0);
  const flow = useJson<FlowIndex>(import.meta.env.DEV && !reader && overview ? "flow-index.json" : undefined, { attempt: flowAttempt, load: loadFlowIndex });
  // Start the reader alongside its own index, even on a deep link.
  useEffect(() => { preloadTopicReader(pathname, search); }, [pathname, search]);
  const topicId = useMatch("/topics/:topicId")?.params.topicId;
  const landing = topicLanding(topicId, search, reader?.seed.server);
  const needsTopicIndex = topicRoute && !landing && topicId !== "pipeline-reordering" && (import.meta.env.DEV || !!topicId);
  const topics = useJson<TopicIndex>(needsTopicIndex ? (import.meta.env.DEV ? "topics.json" : topicKey(topicId!)) : undefined, {
    transition: true, load: import.meta.env.DEV ? undefined : loadTopicIndex,
  });
  const awaitingIndex = needsTopicIndex && !topics?.data && !topics?.error;
  // Route imports and their data dependencies must show the same frame.
  const requestedDay = daily?.params.day;
  const day = requestedDay === "latest" ? days[0] : requestedDay;
  const title = sourceRoute ? "固定版本原文" : authRoute ? (pathname === "/login" ? "登录" : "注册")
    : feedbackRoute ? "内容反馈" : workloadRoute ? "负载分析" : groupRoute ? "组内 MOD"
    : rsiSupport ? "RSI Support" : pathname === "/contributors" ? "贡献者" : workbenchRoute ? "研究助手" : overview ? "推理优化全景" : "研报";
  const fallback = topicRoute ? <TopicSkeleton directory={topicDirectoryRoute} />
    : archive ? <ArchiveSkeleton />
    : daily ? <DailySkeleton day={day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined} days={days} />
    : <RoutePending label={`正在打开${title}…`} />;

  function renderPage() {
    if (sourceRoute) return (
      <Routes>
        <Route path="/feedback-source/:id" element={<PinnedPublicPage key={pathname + search} />} />
      </Routes>
    );
    if (authRoute && failedPage) return fallback;
    if (authRoute) return pathname === "/login" ? <AuthLoginPage /> : <AuthRegisterPage />;
    if (feedbackRoute) return <ContentFeedback />;
    if (workloadRoute) return <Routes><Route path="/workloads/*" element={<WorkloadAnalysis />} /></Routes>;
    if (groupRoute) return <Routes><Route path="/group-mods/*" element={<GroupMods />} /></Routes>;
    if (rsiSupport) return <RsiSupport />;
    if (pathname === "/contributors") return <Contributors />;
    if (workbenchRoute) return <ResearchQuery />;
    if (topicRoute) {
      if (awaitingIndex) return fallback;
      if (topicDirectoryRoute) return <TopicDirectoryRoute index={reader?.seed.directory ?? topics?.data} error={topics?.error} />;
      if (landing) return <Routes><Route path="/topics/:topicId" element={<TopicLanding directory={reader?.seed.directory} />} /></Routes>;
      return <Routes><Route path="/topics/:topicId" element={<TopicPages index={topics?.data} error={topics?.error} />} /></Routes>;
    }
    if (!overview && !archive && !daily) {
      return <Recovery message="页面不存在">
        <Link to="/">返回优化总览</Link>
        <Link to="/reports">返回日报档案</Link>
      </Recovery>;
    }
    if (result?.error) return (
      <Recovery message={localReports ? "请先导入本地日报。" : "日报目录暂时无法加载"}
        detail={result.error} onRetry={() => retry(n => n + 1)}>
        <Link to="/topics">浏览技术专题</Link>
      </Recovery>
    );
    if (catalog && !days.length) return <Recovery message="暂无可用日报" onRetry={() => retry(n => n + 1)} />;
    // Start the real cover as soon as its code is ready, independently of both indexes.
    if (overview) return <OverviewPage reader={reader} catalog={catalog} days={days} result={flow}
      onRetry={() => retryFlow(n => n + 1)} />;
    if (!catalog) return fallback;
    if (archive) return <ArchivePage reader={reader} catalog={catalog} days={days} />;
    return <ReaderRoute catalog={catalog} days={days} day={day ?? days[0]} initial={report} />;
  }

  const routeKey = topicRoute ? topicReaderKey(pathname, search) : workbenchRoute ? "research" : workloadRoute ? "workloads" : pathname;
  const selectable = (topicRoute || groupRoute || pathname === "/contributors" || (daily && days.length > 0))
    && (import.meta.env.VITE_WORKBENCH_MODE === "enabled" || import.meta.env.VITE_PUBLIC_SELECTION_PREVIEW === "true" || import.meta.env.VITE_WORKBENCH_ORIGIN);
  return (
    <SiteLayout catalog={catalog} days={days} wide={overview || workbenchRoute || workloadRoute}>
      <Suspense key={routeKey} fallback={fallback}>
        <AsyncLoadBoundary fallback={<PageLoadError />} onError={pageFailed}>
          {renderPage()}
          {selectable && interactive && (
            <AsyncLoadBoundary fallback={<Recovery compact message="选文批注暂时不可用"
              description="重新加载前，请先保存未发送的内容。" retryLabel="重新加载网页" onRetry={() => window.location.reload()} />}>
              <Suspense fallback={null}><PageContentFeedback /></Suspense>
            </AsyncLoadBoundary>
          )}
        </AsyncLoadBoundary>
      </Suspense>
    </SiteLayout>
  );
}
