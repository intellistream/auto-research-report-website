import { usePublication } from "../features/reader/snapshot";
import { queryReader } from "../features/reader/query";
import { publicJson, publicResource } from "../features/reader/public-resource";
import { lazy, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import { useWorkbenchSession } from "./WorkbenchSession";
import { workbenchLoginEntry } from "./workbench-api";
import {
  encodePublicAnchor,
  resolvePublicSelection,
  sourceIdentity,
  type PublicSelection,
} from "./public-content-source";
import {
  graphicFingerprint,
  feedbackGraphicAt,
  matchPageRange,
  pageBlocks,
  publicPageRoot,
  publicPageRoute,
  usesReportSelection,
  type RenderedBlock,
} from "./public-page-dom";
import "./content-feedback.css";

import type { PageNotesDocument } from "./PublicPageNotes";
import { AnnotationBoundary, WorkbenchTopicSelection } from "./ReaderAnnotations";
import { base, loadDocument, pointer, projection } from "./public-page-document";

// Keep selection capture and keyboard navigation live without transferring
// the notes editor, local file tools and submission controls on every page.
const PublicPageNotes = lazy(() => import("./PublicPageNotes"));
const PublicContentSelection = lazy(() => import("./PublicContentSelection"));
const workbench = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
const mirrorLogin = workbenchLoginEntry(import.meta.env.VITE_WORKBENCH_ORIGIN);

function boundary(blocks: RenderedBlock[], node: Node, offset: number, end: boolean) {
  let textNode = node,
    units = offset;
  if (node.nodeType !== Node.TEXT_NODE) {
    const child = node.childNodes[end ? offset - 1 : offset];
    if (!child) return;
    const within = blocks.flatMap((b) => b.nodes).filter((n) => child.contains(n));
    const n = end ? within.at(-1) : within[0];
    if (!n) return;
    textNode = n;
    units = end ? n.length : 0;
  }
  const index = blocks.findIndex((b) => b.nodes.includes(textNode as Text));
  if (index < 0) return;
  const nodes = blocks[index].nodes;
  const prefix =
    nodes
      .slice(0, nodes.indexOf(textNode as Text))
      .map((n) => n.data)
      .join("") + (textNode.textContent ?? "").slice(0, units);
  return { index, offset: Array.from(prefix).length };
}

const emptySource = {kind: "page" as const, id: "pending", version: "0".repeat(64)};
const emptyBlocks = new Map<string, string>();
type Candidate = { feedbackOnly?: boolean; cardRange?: Range; selection: PublicSelection; blocks: Map<string, string>; container: HTMLElement; context: string; media?: string; imageUrl?: string };
export function PageContentFeedback() {
  const publication = usePublication();
  const location = useLocation();
  // Keep native text selection on the overview and archive, including filtered views.
  const route = /^\/(?:reports\/*)?$/.test(location.pathname) ? null : publicPageRoute(location.pathname + location.search);
  const reader = workbench && /^\/(?:topics|reports)(?:[/?]|$)/.test(route ?? "");
  const state = useWorkbenchSession();
  const owner = state?.session?.member.user_id;
  const cancelCapture = useRef(() => {});
  const [notePage,setNotePage]=useState<(PageNotesDocument & {route:string;owner?:string})>();
  const [noteSelection,setNoteSelection]=useState<PublicSelection|null>(null);
  const [locating, setLocating] = useState<Range>();
  const [candidate, setCandidate] = useState<Candidate>();
  const [notice, setNotice] = useState("");
  const [host, setHost] = useState<Element>();
  const [pageChoice, setPageChoice] = useState<Candidate>();
  useEffect(() => {
    setCandidate(undefined);
    setLocating(undefined);
    setNotePage(undefined); setNoteSelection(null);
    setNotice("");
    setHost(undefined);
    setPageChoice(undefined);
    if (!route || (!workbench && !mirrorLogin && import.meta.env.VITE_PUBLIC_SELECTION_PREVIEW !== "true"))
      return;
    const controller = new AbortController();
    document.documentElement.setAttribute("data-page-feedback-enabled", "");
    let generation = 0,
      timer = 0,
      draggedButton: Element | null = null;
    let activeRange = "";
    let completedRange = "";
    cancelCapture.current = () => { ++generation; window.clearTimeout(timer); activeRange = ""; completedRange = ""; };
    async function versionFor(root: Element) {
      const daily = root.querySelector<HTMLElement>("[data-feedback-day][data-feedback-version]")?.dataset;
      const key = daily ? "/reports/" + daily.feedbackDay + "?version=" + daily.feedbackVersion : route!;
      const signal = controller.signal;
      const version = publication
        ? (await queryReader({ kind: "page", route: key }, signal, publication.seed.key)).version
        : (await publicResource<Record<string, string>>(base + "index.json", signal, s => publicJson(base + "index.json", s, "no-cache")))[key];
      if (!version || !/^[a-f0-9]{64}$/.test(version)) throw Error("此页面状态尚无可核验的公开版本。");
      return version;
    }
    async function published(root: Element) {
      const version = await versionFor(root);
      return { version, doc: await loadDocument(version, controller.signal) };
    }
    // Reuse the adapter's verified publication; restore notes without requiring a new selection.
    const preload=requestAnimationFrame(()=>{
      const root=publicPageRoot();
      // DailyReportReader owns the versioned notes and comments. Its lazy fallback
      // has no report pointers yet, so DOM detection alone can mount a second tab.
      if(reader && !route?.startsWith("/reports/") && root instanceof HTMLElement && !root.querySelector("[data-reader-tools=native],[data-report-pointer]")){
        // Guests only need a return-to-page sign-in link. Defer the body
        // and its byte verification until a selection needs coordinates.
        void versionFor(root).then(async version => {
          const doc = owner ? await loadDocument(version, controller.signal) : undefined;
          if (!controller.signal.aborted) {
            const content = doc ? {source: {kind:"page" as const, id:doc.page, version}, doc} : undefined;
            setNotePage({content, container:root, route, owner, version});
            setHost(root.matches("dialog,[role=dialog]") ? root : document.body);
          }
        }).catch(()=>{/* Capture keeps the existing, actionable publication error message. */});
      }
    });
    async function capture(graphic?: Element) {
      const root = publicPageRoot(),
        s = window.getSelection();
      if (!root || (!graphic && (!s?.rangeCount || s.isCollapsed))) return;
      const range = !graphic && s?.rangeCount ? s.getRangeAt(0) : undefined;
      if (range && (!root.contains(range.startContainer) || !root.contains(range.endContainer))) return;
      const el = (n: Node) => (n.nodeType === 1 ? (n as Element) : n.parentElement);
      if (
        range &&
        (el(range.startContainer)?.closest("[data-page-feedback],[data-selection-ignore=true],input,textarea,[contenteditable=true]") ||
          el(range.endContainer)?.closest("[data-page-feedback],[data-selection-ignore=true]"))
      )
        return;
      // Only a single card's description is annotatable in the topic directory.
      // Keep other text in the published document so historical links stay valid.
      if (location.pathname === "/topics") {
        const description = range && el(range.startContainer)?.closest(".topic-directory-description");
        if (!range || !description || !description.contains(range.endContainer)) {
          cancelCapture.current();
          setCandidate(undefined);
          setLocating(undefined);
          setNotice("");
          setPageChoice(undefined);
          return;
        }
      }
      if (range && usesReportSelection(range, root)) {
        ++generation;
        setLocating(undefined);
        setCandidate(undefined);
        setNotice("");
        return;
      }
      const serial = ++generation;
      const rendered = pageBlocks(root);
      const imageIndex = graphic ? rendered.findIndex((b) => b.graphic === graphic) : -1;
      const first = range
        ? boundary(rendered, range.startContainer, range.startOffset, false)
        : { index: imageIndex, offset: 0 };
      const last = range
        ? boundary(rendered, range.endContainer, range.endOffset, true)
        : { index: imageIndex, offset: Array.from(rendered[imageIndex]?.text ?? "").length };
      if (!first || !last || first.index < 0 || last.index < first.index) {
        setLocating(undefined);
        return;
      }
      const rangeId = [
        first.index,
        first.offset,
        last.index,
        last.offset,
        rendered[first.index].text,
        rendered[last.index].text,
      ].join("|");
      if (!graphic && completedRange === rangeId) return;
      completedRange = "";
      if (activeRange !== rangeId) {
        activeRange = rangeId;
        setCandidate(undefined);
        setNotice("");
        setPageChoice(undefined);
      }
      setHost(root.matches("dialog,[role=dialog]") ? root : document.body);
      const cardRange = workbench ? range?.cloneRange() ?? document.createRange() : undefined;
      if (cardRange && graphic) cardRange.selectNode(graphic);
      setNotice("");
      setLocating(cardRange);
      let fallback: Candidate | undefined;
      try {
        const { version, doc } = await published(root);
        if (controller.signal.aborted || generation !== serial) return;
        const source = { kind: "page" as const, id: doc.page, version };
        const blocks = projection(doc);
        if (reader && owner && route && root instanceof HTMLElement && !root.querySelector('[data-reader-tools=native],[data-report-pointer]'))
          setNotePage({content: {source, doc}, version, container:root, route, owner});
        const heading = doc.blocks.findIndex((b) => b.text.trim() === doc.title);
        if (heading >= 0) {
          const title = doc.blocks[heading].text;
          const target = {
            dailyReportId: sourceIdentity(source),
            anchor: encodePublicAnchor(pointer(heading), 0, Array.from(title).length),
          };
          fallback = {
            feedbackOnly: true, cardRange,
            selection: resolvePublicSelection(source, blocks, target, title),
            blocks, container: root as HTMLElement,
            context: "整页反馈 · " + doc.title,
          };
        }
        if (rendered.slice(first.index, last.index + 1).some((b) => b.element.checkVisibility?.() === false))
          throw Error("选区中有隐藏段落，请展开后重新选取。");
        const start = matchPageRange(rendered, first.index, last.index, doc.blocks);
        if (start < 0) throw Error(workbench ? "这段内容暂时无法定位，请重新选取正文。" : "当前选区与已发布原文不一致，请刷新或缩短选区后重试。");
        const end = start + last.index - first.index,
          block = doc.blocks[start];
        for (let i = first.index; i <= last.index; i++) {
          const figure = rendered[i].graphic,
            publishedBlock = doc.blocks[start + i - first.index];
          if (
            figure &&
            ((!publishedBlock.media && !publishedBlock.imageUrl) ||
              (await graphicFingerprint(figure)) !== publishedBlock.fingerprint)
          )
            throw Error("图片当前状态与已归档的版本不同。");
        }
        const anchor = encodePublicAnchor(pointer(start), first.offset, last.offset, pointer(end));
        const selection = resolvePublicSelection(source, blocks, {
          dailyReportId: sourceIdentity(source),
          anchor,
        });
        if (controller.signal.aborted || generation !== serial) return;
        setPageChoice(undefined);
        setNotice("");
        completedRange = rangeId;
        setLocating(undefined);
        setCandidate({
          selection, blocks, container: root as HTMLElement,
          feedbackOnly: Boolean(graphic), cardRange,
          context: block.context,
          media: graphic ? block.media : undefined,
          imageUrl: graphic ? block.imageUrl : undefined,
        });
      } catch (e) {
        if (!controller.signal.aborted && generation === serial) {
          setCandidate(undefined);
          setPageChoice(fallback);
          if (cardRange) completedRange = rangeId;
          setNotice(e instanceof Error ? e.message : "原文暂不可用。");
        }
      }
    }
    function finish(event: Event) {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest("[data-page-feedback],[data-selection-ignore=true],.public-selection-rail,input,textarea,select"))
        return;
      const root = publicPageRoot();
      if (!root?.contains(target)) return;
      window.clearTimeout(timer);
      const s = window.getSelection(),
        range = s?.rangeCount ? s.getRangeAt(0) : undefined;
      const image = feedbackGraphicAt(target, event);
      if (s && !s.isCollapsed && range && root.contains(range.commonAncestorContainer)) {
        const card = target.closest("button.acl-summary-card");
        if (card && card.contains(range.commonAncestorContainer)) draggedButton = card;
        if (!s.toString().trim() && image) void capture(image);
        else void capture();
        return;
      }
      if (
        image &&
        !target.closest("button,a,[role=button],nav") &&
        pointerStart && event instanceof MouseEvent &&
        Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) < 6 &&
        pageBlocks(root).some((b) => b.graphic === image)
      ) {
        void capture(image);
        return;
      }
      ++generation;
      setLocating(undefined);
    }
    function click(e: MouseEvent) {
      if (draggedButton && e.target instanceof Node && draggedButton.contains(e.target)) {
        e.stopPropagation();
        e.preventDefault();
      }
      draggedButton = null;
    }
    let pointerStart: {x: number; y: number} | undefined;
    function down(event: Event) {
      draggedButton = null;
      pointerStart = event instanceof MouseEvent ? {x: event.clientX, y: event.clientY} : undefined;
      if (event.target instanceof Element && !event.target.closest("[data-selection-ignore=true]")) {
        ++generation;
        setLocating(undefined);
      }
    }
    const graphics = "img, svg[role=img], figure svg, canvas";
    function makeFocusable(image: Element) {
      if (image.hasAttribute("tabindex") ||
        image.closest("button,a,[data-page-feedback],[data-selection-ignore=true],[aria-hidden=true]")) return;
      image.setAttribute("tabindex", "0");
      image.setAttribute("aria-keyshortcuts", "Enter");
      image.setAttribute("data-feedback-focusable", "");
    }
    function focusImages(root: Element) {
      if (root.matches(graphics)) makeFocusable(root);
      root.querySelectorAll(graphics).forEach(makeFocusable);
    }
    const main = document.getElementById("main-content");
    if (main) focusImages(main);
    // Streaming and changing a filter must not rescan the full article.
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof Element && node.isConnected) focusImages(node);
      }
    });
    if (main) observer.observe(main, { childList: true, subtree: true });
    function change() {
      window.clearTimeout(timer);
      if (document.activeElement?.closest("[data-page-feedback],[data-selection-ignore=true],input,textarea,select")) return;
      if (!window.getSelection()?.isCollapsed) timer = window.setTimeout(() => void capture(), 150);
    }
    function keyboard(e: KeyboardEvent) {
      const image = e.target instanceof Element ? e.target.closest("[data-feedback-focusable]") : null;
      if (image && image === e.target && e.key === "Enter") {
        e.preventDefault();
        void capture(image);
        return;
      }
    }
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", finish);
    document.addEventListener("selectionchange", change);
    document.addEventListener("click", click, true);
    document.addEventListener("keydown", keyboard, true);
    const unregister = state?.onClearMemory?.(() => {
      ++generation;
      setCandidate(undefined);
      setLocating(undefined);
      setNoteSelection(null);
      setPageChoice(undefined);
      setNotice("");
    });
    return () => {
      cancelAnimationFrame(preload);
      observer.disconnect();
      main?.querySelectorAll("[data-feedback-focusable]").forEach((el) => {
        el.removeAttribute("tabindex");
        el.removeAttribute("aria-keyshortcuts");
        el.removeAttribute("data-feedback-focusable");
      });
      unregister?.();
      document.documentElement.removeAttribute("data-page-feedback-enabled");
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("selectionchange", change);
      document.removeEventListener("click", click, true);
      document.removeEventListener("keydown", keyboard, true);
    };
  }, [publication, reader, route, owner, location.key, state?.onClearMemory]);
  const notes = notePage?.route === route && notePage.owner === owner ? (
    <AnnotationBoundary key={route}>
      <PublicPageNotes key={route} document={notePage} selection={noteSelection} onSelectionHandled={() => setNoteSelection(null)} />
    </AnnotationBoundary>
  ) : null;
  if (!host || !(candidate || pageChoice || locating || notice)) return notes;
  const selected = candidate ?? pageChoice;
  const container = selected?.container ?? publicPageRoot();
  if (!(container instanceof HTMLElement)) return notes;
  return <>{notes}
    <AnnotationBoundary pending={<span role="status" className="site-toast" data-selection-ignore="true">正在核对选文…</span>}>
    {locating && <WorkbenchTopicSelection range={locating} selection={null} message={notice}
      onPageFeedback={pageChoice ? () => { setLocating(undefined); setCandidate(pageChoice); setPageChoice(undefined); setNotice(""); } : undefined}
      onDismiss={() => { cancelCapture.current(); setLocating(undefined); setNotice(""); setPageChoice(undefined); }} onCopy={() => {}} />}
    {createPortal(<PublicContentSelection
    onAddNote={reader && candidate && !candidate.feedbackOnly && !container.querySelector('[data-reader-tools=native],[data-report-pointer]') ? setNoteSelection : undefined}
    source={selected?.selection.source ?? (notePage?.route===route && notePage.owner===owner ? notePage.content?.source ?? emptySource : emptySource)}
    blocks={selected?.blocks ?? emptyBlocks}
    external={{container, selection: candidate?.selection ?? null, message: notice,
      range: candidate?.cardRange,
      context: candidate?.context, media: candidate?.media, imageUrl: candidate?.imageUrl,
      feedbackOnly: !reader || candidate?.feedbackOnly,
      onMessage: setNotice,
      onDismiss: () => { cancelCapture.current(); setCandidate(undefined); setNotice(""); setPageChoice(undefined); },
      additionalActions: !workbench && !candidate && pageChoice ? <button type="button" onClick={() => {
        setCandidate(pageChoice); setPageChoice(undefined); setNotice("");
      }}>改为反馈整页（引用页面标题）</button> : undefined,
    }}
  >{null}</PublicContentSelection>, host)}
    </AnnotationBoundary>
  </>;
}
