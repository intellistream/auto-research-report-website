import { AgentWorkspace as Workspace } from "../pages/navigation-pages";
import ResearchAssistant, { Mascot } from "./ResearchAssistant";
import LoadingSkeleton from "./LoadingSkeleton";
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AgentSelectionProvider, SelectionExcerpts, selectionKey, selectionQuestion, type AgentSelectionDraft } from "../pages/AgentSelectionContext";
import { sessionActionsBlocked } from "../pages/workbench-session-access";
import { useWorkbenchSession } from "../pages/WorkbenchSession";
import { loginRouteFor, researchPath } from "../pages/workbench-navigation";
import { WorkbenchApi } from "../pages/workbench-api";
import type { StructuredReferenceChip } from "../pages/workbench-agent-contracts";
import { ArrowUpRight, Quote, MoveDiagonal2, X } from "lucide-react";
import { resizePanel, viewportSize, type Point, type Size } from "./assistant-position";
import { useFloatingDrag } from "./useFloatingDrag";
import "../pages/workbench-base.css";
import "./workbench-selection-assistant.css";

const resizeKeys: Partial<Record<string, Point>> = {
  ArrowLeft: { x: -16, y: 0 }, ArrowRight: { x: 16, y: 0 },
  ArrowUp: { x: 0, y: -16 }, ArrowDown: { x: 0, y: 16 },
};

/** Only a floating host for the existing Agent workspace; no second chat transport. */
export default function WorkbenchSelectionAssistant({ children, hidden = false, reportChat = false, showLauncher = true }: {
  children: ReactNode; hidden?: boolean; reportChat?: boolean; showLauncher?: boolean;
}) {
  const state = useWorkbenchSession(), location = useLocation(), navigate = useNavigate();
  const enabled = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const identity = state?.session ? `${state.session.member.user_id}:${state.session.member.authz_version}` : "anonymous";
  // Share authentication, but never the main reader's request cancellation scope.
  const pendingSessionCheck = state?.api?.pendingSessionCheck;
  const api = useMemo(() => new WorkbenchApi(pendingSessionCheck), [identity, pendingSessionCheck]);
  useLayoutEffect(() => {
    if (state?.session) api.adoptSession(state.session);
    api.onSessionRejected = state?.notifyAuthRejected;
  }, [api, state?.session, state?.notifyAuthRejected]);
  useEffect(() => () => { api.clear(); api.onSessionRejected = undefined; }, [api]);
  const scope = `${identity}:${location.pathname}${location.search}`;
  const latestScope = useRef(scope); latestScope.current = scope;
  const [panel, setPanel] = useState<{ scope: string; draft?: AgentSelectionDraft; excerpts?: ReadonlyMap<string, string> } | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  const trigger = useRef<HTMLButtonElement>(null);
  const panelElement = useRef<HTMLElement>(null);
  const [panelSize, setPanelSize] = useState<Size>();
  const [quoteContainer, setQuoteContainer] = useState<HTMLDivElement | null>(null);
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const quoteToggle = useRef<HTMLButtonElement>(null);
  const [quoteLayout, setQuoteLayout] = useState({ width: 0, panelWidth: 640, height: 720, top: 0 });
  const quoteDocked = quoteLayout.width >= 240;
  function changeSize(start: Size, delta: Point) {
    const anchor = trigger.current ?? panelElement.current?.parentElement;
    const bounds = anchor?.getBoundingClientRect();
    if (!bounds) return;
    const next = resizePanel(start, delta, bounds, { above: true, right: true }, viewportSize(), true);
    // CSS caps both dimensions if the viewport shrinks after resizing.
    setPanelSize({ width: Math.max(360, next.width), height: Math.max(400, next.height) });
  }
  const dragResize = useFloatingDrag(panelElement, changeSize);
  const open = !hidden && panel?.scope === scope && !reportOpen;
  const expanded = open || reportOpen;
  useLayoutEffect(() => {
    if (!open || !panelElement.current) return;
    const element = panelElement.current;
    const measure = () => {
      const bounds = element.getBoundingClientRect();
      const next = { width: Math.min(320, Math.max(0, bounds.left - 24)), panelWidth: element.offsetWidth, height: element.offsetHeight, top: element.offsetTop };
      setQuoteLayout(old => old.width === next.width && old.panelWidth === next.panelWidth && old.height === next.height && old.top === next.top ? old : next);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element); window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [open]);
  const available = !sessionActionsBlocked(state);
  const close = () => { setReportOpen(false); setPanel(null); setSearch(""); trigger.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!open || state?.session) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !panelElement.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setPanel(null);
        setSearch("");
      }
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open, state?.session]);
  useLayoutEffect(() => { setReportOpen(false); setPanel(null); setSearch(""); setDeleted(new Set()); }, [scope]);
  useEffect(() => state?.onClearMemory?.(() => { api.clear(); setPanel(null); setSearch(""); setDeleted(new Set()); }), [api, state?.onClearMemory]);
  function openSelection(reference: StructuredReferenceChip, quote: string, question?: string) {
    if (!enabled || latestScope.current !== scope) return false;
    const previous = panel?.draft?.question;
    if (previous && previous.status !== "accepted") return false;
    if (reference.studyId) setSearch(`?${new URLSearchParams({ project: reference.studyId })}`);
    setReportOpen(false);
    setQuoteExpanded(false);
    const excerpts = new Map(panel?.scope === scope ? panel.excerpts : undefined);
    if (reference.kind === "public_selection") {
      const text = Array.from(quote.trim().replace(/\s+/g, " "));
      excerpts.set(selectionKey(reference), text.length > 160 ? text.slice(0, 160).join("") + "…" : text.join(""));
    }
    setPanel({ scope, excerpts, draft: { id: crypto.randomUUID(), reference: { ...reference }, quote,
      question: question ? selectionQuestion(question) : undefined } });
    return true;
  }
  const bridge = enabled ? { openSelection } : null;
  function launch() {
    document.dispatchEvent(new Event("workbench-close-comments"));
    if (reportChat) setReportOpen(true);
    else setPanel({ scope });
  }
  return <AgentSelectionProvider value={bridge}>{children}
    {enabled && <div hidden={hidden} className="wb-selection-assistant" data-selection-ignore="true" data-quote-docked={quoteDocked} data-quote-expanded={quoteExpanded}>
      {panel?.scope === scope && <section hidden={reportOpen} ref={panelElement} style={panelSize} className="workbench wb-selection-assistant-panel" role="dialog" aria-label="小马 AI 检索" onKeyDown={event => {
        // Escape belongs to the IME or an inner menu/drawer before the host.
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) { event.stopPropagation(); close(); }
      }}>
        <button type="button" className="wb-selection-assistant-resize" aria-label="调整小马 AI 窗口大小"
          title="拖动左上角或用方向键调整大小；Home 恢复默认" onKeyDown={event => {
            if (event.key === "Home") { event.preventDefault(); setPanelSize(undefined); return; }
            const delta = resizeKeys[event.key], bounds = panelElement.current?.getBoundingClientRect();
            if (!delta || !bounds) return;
            event.preventDefault(); changeSize(bounds, delta);
          }} {...dragResize}><MoveDiagonal2 size={16} aria-hidden="true" /></button>
        <header>
          <strong><Mascot />小马 AI</strong>
          {reportChat && <button type="button" className="assistant-mode-link" onClick={() => setReportOpen(true)}>问本页</button>}
          <button ref={quoteToggle} type="button" className="wb-selection-quote-toggle" aria-label="查看选文原文" title="查看选文原文"
            aria-controls="wb-assistant-selection-quote" aria-expanded={quoteExpanded} disabled={!available}
            onClick={() => { if (available) setQuoteExpanded(value => !value); }}><Quote size={16} aria-hidden="true" /></button>
          {state?.session && <Link className="wb-selection-assistant-workbench" to={researchPath(search)} onClick={close}
            aria-label="打开研究助手" title="打开研究助手"><span>研究助手</span><ArrowUpRight size={16} aria-hidden="true" /></Link>}
          <button className="wb-selection-assistant-close" type="button" onClick={close} aria-label="关闭 AI 检索" title="关闭"><X size={18} aria-hidden="true" /></button>
        </header>
        {!state?.session ? <div className="wb-selection-assistant-notice"><p>仅搜索你的资料。</p><Link to={loginRouteFor(location.pathname, location.search)}>登录并返回此处</Link></div>
          : <SelectionExcerpts.Provider value={panel.excerpts}><Suspense fallback={<LoadingSkeleton layout="inline" label="正在加载助手…" />}><Workspace key={identity} api={api} session={state.session} available={available}
            routineRevalidating={state.routineRevalidating} sessionValidation={state.sessionValidation}
            floating initialSelection={panel?.draft} selectionPreviewContainer={quoteContainer} researchSearch={search}
            onNavigate={path => { const next = new URL(path, "https://workbench.invalid"); if (next.searchParams.has("job")) { close(); navigate(path); } else setSearch(next.search); }}
            onArchives={() => { close(); navigate("/research/archives"); }} deletedReports={deleted} onReportDeleted={id => setDeleted(old => new Set([...old, id]))}
            onClearMemory={state.onClearMemory} notifyAuthRejected={state.notifyAuthRejected} /></Suspense></SelectionExcerpts.Provider>}
      </section>}
      {open && <aside id="wb-assistant-selection-quote" className="workbench wb-selection-quote-panel" aria-label="小马选文原文"
        style={quoteDocked ? { top: quoteLayout.top, bottom: "auto", right: quoteLayout.panelWidth + 12, width: quoteLayout.width, maxHeight: quoteLayout.height }
          : { right: 12, width: Math.min(320, Math.max(0, quoteLayout.panelWidth - 24)), maxHeight: Math.max(120, quoteLayout.height - 72) }}>
        <button type="button" className="wb-selection-quote-close" aria-label="收起选文原文" onClick={() => { setQuoteExpanded(false); quoteToggle.current?.focus(); }}><X size={16} aria-hidden="true" />收起原文</button>
        <div className="wb-selection-quote-content" ref={setQuoteContainer} />
      </aside>}
    </div>}
    {enabled && <ResearchAssistant hidden={hidden || !showLauncher} control={{
      trigger, expanded, open: reportOpen, launch, close,
      label: "打开小马 AI",
      switchMode: () => {
        setReportOpen(false);
        setPanel(current => current ?? { scope });
      },
    }} />}
  </AgentSelectionProvider>;
}
