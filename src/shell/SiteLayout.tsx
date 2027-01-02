import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  ChartColumn,
  ArrowUpRight,
  BookOpen,
  Boxes,
  Workflow,
  CalendarDays,
  Compass,
  Github,
  Menu,
  Moon,
  MessageSquare,
  Search,
  Sun,
  X,
} from "lucide-react";
import { sources } from "../navigation-terms";
import { clearHomeQuestion } from "../pages/research-prefill";
import { Link, NavLink, useLocation, useNavigationType } from "react-router-dom";
import type { Catalog } from "../pages/report-preview-data";
import { preloadSection } from "../pages/navigation-pages";
import { useReaderIntent } from "../pages/useReaderIntent";
import { workbenchEntry } from "../pages/workbench-api";
import DeferredCommandSearch from "./DeferredCommandSearch";
import { ReaderTools } from "./ReaderTools";
import ResearchAssistant from "./ResearchAssistant";
import WorkbenchSelectionAssistant from "./WorkbenchSelectionAssistant";
import "./shell.css";
import "../styles/edition.css";
import "../styles/directories.css";
import WorkbenchAccount from "./WorkbenchAccount";
import { DirectoryOrigin, useDirectoryHistory } from "./DirectoryHistory";
import { ExternalLink } from "./Controls";
import SiteToast from "./SiteToast";
import { useInteractive } from "./useInteractive";

function getPublicMirrorOrigin(): { href: string; host: string } | undefined {
  if (import.meta.env.VITE_WORKBENCH_MODE === "enabled") return undefined;
  const entry = workbenchEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);
  if (!entry) return undefined;
  const url = new URL(entry);
  return { href: `${url.origin}/`, host: url.host };
}

function getInitialTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  try {
    const saved = localStorage.getItem("sage-research-theme");
    if (saved === "dark" || saved === "light") return saved;
  } catch { /* fall back to the document when storage is unavailable */ }
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

const searchShortcut = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";

const sections = [
  { to: "/", title: "优化总览", icon: Compass },
  { to: "/reports", title: "日报档案", icon: CalendarDays },
  { to: "/topics", title: "技术专题", icon: BookOpen },
  { to: "/workloads", title: "负载分析", icon: ChartColumn },
  { to: "/group-mods", title: "组内 MOD", icon: Boxes },
  { to: "/rsi-support", title: "RSI Support", icon: Workflow },
  { to: "/research", title: "研究助手", icon: MessageSquare },
];

const pageTitles: Record<string, string> = {
  ...Object.fromEntries(sections.map(item => [item.to, item.title])),
  "/contributors": "贡献者", "/login": "登录", "/register": "注册",
  "/feedback": "内容反馈", "/research/admin": "管理后台", "/research/archives": "已归档报告",
};

function warmSection(target: HTMLElement) {
  preloadSection(target.dataset.section ?? "");
}

function NavigationLinks({ workload }: { workload: string }) {
  const intent = useReaderIntent(warmSection);
  return <>
    {sections.map(({ to, title, icon: Icon }) =>
       <NavLink key={to} to={to === "/workloads" ? workload : to} end={to === "/"} className={to === "/research" ? "primary-research" : undefined}
          data-section={to} {...intent}>
          <Icon size={15} aria-hidden />{title}
        </NavLink>)}
    <ExternalLink className="site-inference-lab nav-overflow" href="https://ws.sage.org.ai/">推理实验室</ExternalLink>
  </>;
}

export default function SiteLayout({
  catalog,
  days,
  wide = false,
  children,
}: {
  catalog?: Catalog;
  days: string[];
  wide?: boolean;
  children: ReactNode;
}) {
  const mainRef = useRef<HTMLElement>(null);
  const { pathname, search } = useLocation();
  const inWorkloads = /^\/workloads(?:\/|$)/.test(pathname);
  const lastWorkspace = useRef("/workloads");
  useLayoutEffect(() => {
    if (inWorkloads) lastWorkspace.current = pathname + search;
  }, [inWorkloads, pathname, search]);
  const workload = inWorkloads ? "/workloads" : lastWorkspace.current;
  const latestDay = /^\/reports\/latest\/?$/.test(pathname) ? days.find(day =>
    /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day,
  ) : undefined;
  useEffect(() => {
    const params = new URLSearchParams(search);
    const day = pathname.match(/^\/reports\/\d{4}-(\d{2})-(\d{2})$/)
      ?? latestDay?.match(/^\d{4}-(\d{2})-(\d{2})$/);
    const views: Record<string,string> = { analysis: "专题剖析", evidence: "PR 与趋势", report: "研究报告" };
    const update = () => {
      let title = pageTitles[pathname];
      if (inWorkloads) title = pageTitles["/workloads"];
      if (pathname.startsWith("/feedback-source/")) title = "固定版本原文";
      if (pathname.startsWith("/research/") && !title) title = pageTitles["/research"];
      if (day) title = Number(day[1]) + " 月 " + Number(day[2]) + " 日日报";
      if (pathname.startsWith("/topics/")) {
        const name = pathname.endsWith("/speculative-decoding") ? "推测解码" : mainRef.current?.querySelector("h1")?.textContent?.trim();
        title = [name || "技术专题", views[params.get("view") ?? ""]].filter(Boolean).join(" · ");
      }
      if (pathname.startsWith("/group-mods")) {
        const name = mainRef.current?.querySelector("h1")?.textContent?.trim();
        title = name && name !== "组内 MOD" ? name + " · 组内 MOD" : "组内 MOD";
      }
      const next = title ? title + " · 推理性能研报" : "推理性能研报";
      if (document.title !== next) document.title = next;
    };
    update();
    if (!mainRef.current || !/^\/(topics|group-mods)/.test(pathname)) return;
    const observer = new MutationObserver(update);
    observer.observe(mainRef.current, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [pathname, search, latestDay]);
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = header.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const owner = node.parentElement!;
    const observer = new ResizeObserver(() => {
      owner.style.setProperty("--header-height", Math.ceil(node.getBoundingClientRect().height) + "px");
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const navigation = useNavigationType();
  const previousPath = useRef(pathname);
  const [searchOpen, setSearchOpen] = useState(false);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const interactive = useInteractive();
  const [preference, setTheme] = useState<"light" | "dark">(getInitialTheme);
  const theme = interactive ? preference : "light";
  useEffect(() => { document.documentElement.setAttribute("data-theme", preference); }, [preference]);

  const legacyWorkbenchChat = import.meta.env.VITE_WORKBENCH_MODE === "enabled" && import.meta.env.VITE_CHAT_API_URL?.trim() === "/api/chat";
  const workbenchAssistant = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const privateResearch = /^\/research(?:\/|$)/.test(pathname) && import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const authPage = pathname === "/login" || pathname === "/register";
  const showLauncher = !privateResearch && !authPage;
  const mirrorOrigin = getPublicMirrorOrigin();

  useLayoutEffect(() => {
    if (!["/research", "/login", "/register"].includes(pathname)) clearHomeQuestion();
    setMobileMenuOpen(false);
    if (previousPath.current === pathname) return;
    const previous = previousPath.current;
    previousPath.current = pathname;
    // Workload pickers reflect the active filter in place, even on each keystroke.
    if (navigation === "REPLACE" && ["/workloads/library", "/workloads/catalog/mods"].some(
      base => (previous === base || previous.startsWith(base + "/")) && pathname.startsWith(base + "/")
    )) return;
    // The overview restores its position after the asynchronous index loads.
    if (pathname !== "/" || navigation !== "POP") {
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    }
    const main = mainRef.current;
    if (main) {
      // A route change moves the reading cursor. Explicit skip-link focus keeps its indicator.
      main.dataset.routeFocus = "true";
      main.focus({ preventScroll: true });
    }
  }, [pathname, navigation]);

  const { origin, capture } = useDirectoryHistory(mainRef);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((prev) => !prev);
        return;
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !(event.target instanceof HTMLElement && event.target.isContentEditable) &&
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement) &&
        !(event.target instanceof HTMLSelectElement)
      ) {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(".site-nav-mobile, .site-mobile-toggle")) setMobileMenuOpen(false);
    };
    const largeScreen = window.matchMedia?.("(min-width: 88em)");
    const closeOnResize = () => { if (largeScreen.matches) setMobileMenuOpen(false); };
    document.addEventListener("pointerdown", outside);
    largeScreen?.addEventListener?.("change", closeOnResize);
    return () => {
      document.removeEventListener("pointerdown", outside);
      largeScreen?.removeEventListener?.("change", closeOnResize);
    };
  }, [mobileMenuOpen]);

  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("sage-research-theme", next);
    } catch {
      /* ignore storage errors */
    }
  }

  return (
    <WorkbenchSelectionAssistant
      showLauncher={showLauncher}
      reportChat={legacyWorkbenchChat}
      hidden={authPage || searchOpen || mobileMenuOpen}
    >
    <div className="docx-preview site-shell-root">
      <a
        className="docx-skip"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          if (mainRef.current) delete mainRef.current.dataset.routeFocus;
          mainRef.current?.focus();
        }}
      >
        跳到正文
      </a>

      {mirrorOrigin && <SiteToast label="公开档案镜像提示">
        公开档案镜像 · <a href={mirrorOrigin.href} target="_blank" rel="noopener noreferrer">
          {mirrorOrigin.host}<ArrowUpRight size={13} aria-hidden />
        </a>
      </SiteToast>}

      <header ref={header} className="site-header" onKeyDown={event => {
        if (event.key === "Escape" && mobileMenuOpen) {
          setMobileMenuOpen(false);
          menuToggle.current?.focus({ preventScroll: true });
        }
      }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMobileMenuOpen(false); }}>
        <div className="site-header-inner">
          <Link className="site-brand" to="/" aria-label="社区研报首页">
            <span className="site-brand-emblem" aria-hidden="true">
              <BrandMark size={19} />
            </span>
            <span className="site-brand-text">
              <strong>推理<span className="brand-detail">性能</span>研报</strong>
              <small translate="no">SAGE · INFERENCE RESEARCH</small>
            </span>
          </Link>

          <nav className="site-nav-desktop" aria-label="主导航">
            <NavigationLinks workload={workload} />
          </nav>

          <div className="site-header-actions">
            <button
              type="button"
              className="site-search-trigger"
              onClick={event => {
                // WebKit can activate a button without focusing it. Remember this
                // trigger just as we do for keyboard-initiated searches.
                event.currentTarget.focus({ preventScroll: true });
                setSearchOpen(true);
              }}
              aria-label="全站搜索"
            >
              <Search size={15} aria-hidden />
              <span className="site-search-placeholder">全站搜索</span>
              <kbd aria-hidden="true">{interactive ? searchShortcut : "Ctrl K"}</kbd>
            </button>

            <button
              type="button"
              className="site-icon-btn"
              onClick={toggleTheme}
              aria-label={theme === "light" ? "切换至深色模式" : "切换至浅色模式"}
              title={theme === "light" ? "切换至深色控制台主题" : "切换至浅色阅读主题"}
            >
              {theme === "light" ? <Moon size={17} aria-hidden /> : <Sun size={17} aria-hidden />}
            </button>

            <button
              type="button"
              ref={menuToggle}
              className="site-icon-btn site-mobile-toggle"
              aria-controls={mobileMenuOpen ? "site-nav-menu" : undefined}
              aria-expanded={mobileMenuOpen}
              aria-label={mobileMenuOpen ? "收起导航菜单" : "展开导航菜单"}
              onClick={() => setMobileMenuOpen((v) => !v)}
            >
              <span className="more-label">更多</span>{mobileMenuOpen ? <X size={19} aria-hidden /> : <Menu size={19} aria-hidden />}
            </button>
            <WorkbenchAccount />
          </div>
        </div>

        {mobileMenuOpen && (
          <nav id="site-nav-menu" onClick={() => setMobileMenuOpen(false)} className="site-nav-mobile" aria-label="移动端主导航">
            <NavigationLinks workload={workload} />
          </nav>
        )}
      </header>

      <div className="docx-workspace site-workspace">
        <DirectoryOrigin.Provider value={origin}>
        <ReaderTools>
          <main
            className={wide ? "docx-main docx-main-wide" : "docx-main"}
            data-workload={inWorkloads ? "" : undefined}
            id="main-content"
            ref={mainRef}
            onClickCapture={capture}
            onBlur={event => { delete event.currentTarget.dataset.routeFocus; }}
            tabIndex={-1}
          >
            {children}
          </main>
        </ReaderTools>
        </DirectoryOrigin.Provider>
      </div>

      <footer className="site-footer">
        <div className="site-footer-inner">
          <div className="site-footer-brand">
            <div className="site-footer-logo">
              <span className="site-brand-emblem small" aria-hidden="true">
                <BrandMark size={15} />
              </span>
              <strong>SAGE · 推理性能研报</strong>
            </div>
            <div className="site-footer-communities" aria-label="覆盖来源">
              {Object.values(sources).map(source =>
                <span key={source.dot}><i className={source.dot} /> {source.name}</span>)}
            </div>
          </div>

          <div className="site-footer-links">
            <div>
              <h3>核心板块</h3>
              <ul>
                <li>
                  <Link to="/">优化总览</Link>
                </li>
                <li>
                  <Link to="/reports">日报档案</Link>
                </li>
                <li>
                  <Link to="/reports/latest">最新一期</Link>
                </li>
                <li>
                  <Link to="/topics">技术专题</Link>
                </li>
                <li>
                  <Link to="/group-mods">组内 MOD</Link>
                </li>
                <li>
                  <Link to="/rsi-support">RSI Support</Link>
                </li>
              </ul>
            </div>
            <div>
              <h3>生态与源码</h3>
              <ul>
                <li>
                  <ExternalLink href="https://lab.sage.org.ai/">SAGE Lab 主站</ExternalLink>
                </li>
                <li>
                  <ExternalLink href="https://github.com/intellistream/auto-research-report-website"><Github size={13} aria-hidden /> 网站源码仓库</ExternalLink>
                </li>
                <li>
                  <ExternalLink href="https://github.com/vllm-project/vllm">vLLM GitHub</ExternalLink>
                </li>
                <li>
                  <ExternalLink href="https://github.com/vllm-project/vllm-ascend">vLLM Ascend GitHub</ExternalLink>
                </li>
                <li>
                  <Link to="/contributors">贡献者</Link>
                </li>
              </ul>
            </div>
          </div>
        </div>

      </footer>

      <DeferredCommandSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        days={days}
        catalog={catalog}
      />
      {!workbenchAssistant && <ResearchAssistant hidden={!showLauncher || searchOpen || mobileMenuOpen} />}
    </div>
    </WorkbenchSelectionAssistant>
  );
}

function BrandMark({ size }: { size: number }) {
  if (import.meta.env.VITE_WORKBENCH_MODE !== "enabled") return <Activity size={size} strokeWidth={2.3} />;
  return <svg viewBox="0 0 36 36" width="100%" height="100%" focusable="false">
    <path fill="#577bff" d="M1 10 18 1l17 9-17 9z"/>
    <path fill="currentColor" d="m1 18 6-3 11 6 11-6 6 3-17 9zm0 8 6-3 11 6 11-6 6 3-17 9z"/>
  </svg>;
}
