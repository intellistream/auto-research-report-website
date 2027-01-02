import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { LocalFileAnchor } from "./workbench-local-files-types";

export type CitationContext = {
  anchors?: ReadonlyMap<string, { anchor: LocalFileAnchor; label: string; shortLabel?: string; number?: number; displayName?: string }>;
  materials?: ReadonlyMap<string, { number: number; displayName: string; noFixedPage?: boolean }>;
  onOriginal?: (anchor: LocalFileAnchor) => void;
};
type InlineContext = CitationContext & { citation?: (token: string, key: number) => ReactNode };
const materialMarker = /^\[材料[:：]([^\]\n]+?)(?: p\.(\d+))?\]$/;

function citationInfo(token: string, context: CitationContext) {
  const match = materialMarker.exec(token);
  if (!match) return;
  const material = context.materials?.get(match[1]), target = context.anchors?.get(token);
  const page = match[2] ? Number(match[2]) : undefined;
  const anchor = target?.anchor;
  const located = !material?.noFixedPage && anchor?.location?.kind === "pdf" && anchor.location.page === page
    && Number.isSafeInteger(page) && page! > 0 && !!anchor.locationId && !!anchor.parseVersion;
  const segment = material?.noFixedPage && page === undefined && anchor?.location?.kind === "text"
    && !!anchor.locationId && !!anchor.parseVersion;
  if (!material && !located) return;
  return { number: material?.number ?? target?.number ?? 1,
    displayName: material?.displayName ?? target?.displayName ?? target!.label,
    page: material?.noFixedPage ? undefined : page, noFixedPage: material?.noFixedPage, anchor: located || segment ? anchor : undefined };
}

// Account for every scrolling/clipping ancestor, not just the viewport.
function visibleAnchor(trigger: HTMLElement) {
  const box = trigger.getBoundingClientRect();
  // jsdom has no layout; real browsers always measure the inline trigger.
  if (!box.width && !box.height) return box;
  let left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
  let top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
  for (let parent = trigger.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
    if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
      left = Math.max(left, bounds.left + parent.clientLeft); right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
    }
    if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
      top = Math.max(top, bounds.top + parent.clientTop); bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
    }
  }
  return right > left && bottom > top ? box : undefined;
}

function visibleOverlay(node: HTMLElement) {
  const style = getComputedStyle(node);
  return !node.closest('[hidden], [inert], [aria-hidden="true"]') && style.display !== "none" && style.visibility !== "hidden";
}
// Weak keys do not retain detached layers; capture beforetoggle for synchronous
// activation order and use toggle only as a fallback on older implementations.
const nativeLayerOrder = new WeakMap<HTMLElement, number>();
let nextLayerOrder = 0;
function nativeLayerOpen(node: HTMLElement) {
  try { return node.matches(":popover-open"); } catch { return false; }
}
function trackNativeLayers() {
  document.querySelectorAll<HTMLElement>("[popover]").forEach(node => {
    if (nativeLayerOpen(node) && !nativeLayerOrder.has(node)) nativeLayerOrder.set(node, ++nextLayerOrder);
  });
  const track = (event: Event) => {
    const node = event.target;
    if (!(node instanceof HTMLElement) || !node.hasAttribute("popover")) return;
    const state = (event as ToggleEvent).newState;
    if (state === "open" && (event.type === "beforetoggle" || nativeLayerOpen(node))) {
      if (event.type === "beforetoggle" || !nativeLayerOrder.has(node)) nativeLayerOrder.set(node, ++nextLayerOrder);
    } else if (state === "closed" && (event.type === "beforetoggle" || !nativeLayerOpen(node))) nativeLayerOrder.delete(node);
  };
  document.addEventListener("beforetoggle", track, true); document.addEventListener("toggle", track, true);
  return () => { document.removeEventListener("beforetoggle", track, true); document.removeEventListener("toggle", track, true); };
}
function upperOverlay(popup: HTMLElement, trigger: HTMLElement) {
  return [...document.querySelectorAll<HTMLElement>('[role="menu"], [role="dialog"], dialog[open], [popover]')].some(node => {
    if (node === popup || popup.contains(node) || node.contains(trigger) || node.contains(popup) || !visibleOverlay(node)) return false;
    if (node instanceof HTMLDialogElement && node.open) return true;
    if (nativeLayerOpen(node)) {
      // An untracked open native layer is conservatively above us when an engine
      // omits toggle events. Known layers use activation order, never DOM order.
      return !nativeLayerOpen(popup) || !nativeLayerOrder.has(node)
        || nativeLayerOrder.get(node)! > (nativeLayerOrder.get(popup) ?? -1);
    }
    return node.contains(document.activeElement) || Number(getComputedStyle(node).zIndex) > Number(getComputedStyle(popup).zIndex)
      || !!(popup.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
}

// One controller and a memoized body: opening a citation never rebuilds all N references.
function nativePopoverAvailable() {
  try { return typeof HTMLElement.prototype.showPopover === "function" && typeof HTMLElement.prototype.hidePopover === "function"; }
  catch { return false; }
}
function SkillMarkdown({ markdown, context }: { markdown: string; context: CitationContext }) {
  const id = useId(), popup = useRef<HTMLDivElement>(null), passiveReturn = useRef<HTMLButtonElement | null>(null);
  const [active, setActive] = useState<{ token: string; trigger: HTMLButtonElement; reason: "hover" | "focus" | "click" }>();
  const live = useRef(active); live.current = active;
  const [fallback, setFallback] = useState(false);
  const native = !fallback && nativePopoverAvailable();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const info = active && citationInfo(active.token, context);
  const cancelClose = useCallback(() => clearTimeout(timer.current), []);
  const close = useCallback((restore = false) => {
    cancelClose();
    const previous = live.current;
    if (previous) {
      passiveReturn.current = previous.trigger;
      previous.trigger.setAttribute("aria-expanded", "false"); previous.trigger.removeAttribute("aria-controls");
      if (restore && previous.trigger.isConnected && !previous.trigger.closest("[hidden], [inert]")) previous.trigger.focus({ preventScroll: true });
    }
    const node = popup.current;
    if (node?.hasAttribute("popover")) {
      try { node.hidePopover(); } catch { node.removeAttribute("popover"); setFallback(true); }
    }
    live.current = undefined; setActive(undefined);
  }, [cancelClose]);
  const open = useCallback((token: string, trigger: HTMLButtonElement, reason: "hover" | "focus" | "click") => {
    if (reason === "focus" && passiveReturn.current === trigger) return;
    if (reason === "hover" && document.activeElement?.closest(".wb-citation-popover")) return;
    passiveReturn.current = null; cancelClose();
    if (live.current?.trigger === trigger && live.current.reason === "click" && reason === "click") { close(); return; }
    if (live.current?.trigger === trigger && live.current.reason === "click") return;
    if (live.current?.trigger === trigger && live.current.reason === reason) return;
    const root = trigger.closest(".wb-agent-reader") ?? trigger.closest(".wb-research-artifacts") ?? trigger.closest(".wb-skill-runs");
    root?.querySelectorAll<HTMLDetailsElement>(".wb-reading-tools details[open]").forEach(menu => { menu.open = false; });
    root?.querySelectorAll<HTMLElement>('.wb-details-toggle[aria-expanded="true"]').forEach(toggle => toggle.click());
    document.dispatchEvent(new CustomEvent("wb-citation-open", { detail: id }));
    const next = { token, trigger, reason }; live.current = next; setActive(next);
  }, [cancelClose, close, id]);
  const later = useCallback(() => {
    cancelClose(); timer.current = setTimeout(() => {
      if (!popup.current?.contains(document.activeElement) && document.activeElement !== live.current?.trigger) close();
    }, 160);
  }, [cancelClose, close]);
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!active || !info) return;
    const node = popup.current!;
    const stopTrackingLayers = trackNativeLayers();
    const position = () => {
      const box = visibleAnchor(active.trigger);
      if (!active.trigger.isConnected || active.trigger.closest("[hidden], [inert]") || !box) {
        close(node.contains(document.activeElement)); return;
      }
      const bounds = active.trigger.closest(".wb-research-markdown")?.getBoundingClientRect();
      const left = Math.max(12, bounds?.left ?? 12), right = Math.min(innerWidth - 12, bounds?.right ?? innerWidth - 12);
      node.style.width = Math.max(1, Math.min(320, right - left)) + "px";
      node.style.maxHeight = Math.max(1, innerHeight - 24) + "px";
      const size = node.getBoundingClientRect();
      node.style.left = Math.max(left, Math.min(box.left, right - size.width)) + "px";
      node.style.top = Math.max(12, Math.min(box.bottom + 8 + size.height <= innerHeight - 12
        ? box.bottom + 8 : box.top - size.height - 8, innerHeight - size.height - 12)) + "px";
    };
    if (native) {
      try { node.showPopover(); } catch { node.removeAttribute("popover"); setFallback(true); }
      if (nativeLayerOpen(node) && !nativeLayerOrder.has(node)) nativeLayerOrder.set(node, ++nextLayerOrder);
    }
    active.trigger.setAttribute("aria-expanded", "true"); active.trigger.setAttribute("aria-controls", id);
    position();
    if (active.reason === "click" && live.current === active) node.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    let internalPointer = false;
    const outside = (event: Event) => {
      if (event.type === "pointerdown") internalPointer = event.target instanceof Node && (node.contains(event.target) || active.trigger.contains(event.target));
      if (event.type === "focusin" && internalPointer) return;
      if (event.target instanceof Node && !active.trigger.contains(event.target) && !node.contains(event.target)) close();
    };
    const pointerUp = () => { internalPointer = false; };
    const focusOut = (event: FocusEvent) => {
      if (internalPointer || (event.relatedTarget instanceof Node && (node.contains(event.relatedTarget) || active.trigger.contains(event.relatedTarget)))) return;
      close();
    };
    const windowBlur = () => close();
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented || upperOverlay(node, active.trigger)) return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); close(true);
    };
    const other = (event: Event) => { if ((event as CustomEvent<string>).detail !== id) close(); };
    const toggle = (event: Event) => { if (event.target instanceof HTMLDetailsElement && event.target.open && event.target.closest(".wb-reading-tools")) close(); };
    const modal = new MutationObserver(() => {
      if ([...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].some(dialog => !dialog.contains(active.trigger) && visibleOverlay(dialog))) close();
    });
    modal.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] });
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    for (let parent = active.trigger.parentElement; parent; parent = parent.parentElement) resize?.observe(parent);
    document.addEventListener("keydown", key, true); document.addEventListener("pointerdown", outside, true);
    document.addEventListener("pointerup", pointerUp, true); document.addEventListener("pointercancel", pointerUp, true);
    document.addEventListener("click", outside, true); document.addEventListener("focusin", outside, true);
    node.addEventListener("focusout", focusOut); window.addEventListener("blur", windowBlur);
    document.addEventListener("wb-citation-open", other); document.addEventListener("toggle", toggle, true);
    window.addEventListener("resize", position); window.addEventListener("scroll", position, true);
    return () => {
      active.trigger.setAttribute("aria-expanded", "false"); active.trigger.removeAttribute("aria-controls");
      passiveReturn.current = active.trigger;
      if (node.hasAttribute("popover")) { try { node.hidePopover(); } catch { node.removeAttribute("popover"); setFallback(true); } }
      modal.disconnect(); resize?.disconnect();
      stopTrackingLayers(); nativeLayerOrder.delete(node);
      document.removeEventListener("keydown", key, true); document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("pointerup", pointerUp, true); document.removeEventListener("pointercancel", pointerUp, true);
      document.removeEventListener("click", outside, true); document.removeEventListener("focusin", outside, true);
      node.removeEventListener("focusout", focusOut); window.removeEventListener("blur", windowBlur);
      document.removeEventListener("wb-citation-open", other); document.removeEventListener("toggle", toggle, true);
      window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true);
    };
  }, [active, context, native, close, id]);
  const blocks = useMemo(() => renderBlocks(markdown, { ...context, citation: (token, key) => {
    const value = citationInfo(token, context);
    if (!value) return <sup className="wb-citation-ref" key={key}><span className="wb-citation wb-citation-unavailable"
      role="note" title="来源待核：无法对应到已授权材料或页码，请核对原文或重新生成" aria-label="来源待核：无法对应到已授权材料或页码，请核对原文或重新生成">[来源待核]</span></sup>;
    const label = `[${value.number}${value.page ? ", p." + value.page : ""}]`;
    const location = value.anchor?.location?.kind === "text" ? "原文段落" : value.noFixedPage || !value.page ? "无固定页码" : "第 " + value.page + " 页";
    return <sup className="wb-citation-ref" key={key}><button type="button" className="wb-citation"
      aria-label={`${value.displayName} · ${location}，查看来源`} aria-haspopup="dialog" aria-expanded="false"
      onMouseEnter={cancelClose} onMouseMove={event => open(token, event.currentTarget, "hover")} onMouseLeave={later}
      onFocus={event => open(token, event.currentTarget, "focus")}
      onBlur={event => { if (passiveReturn.current === event.currentTarget) passiveReturn.current = null; }}
      onKeyDown={event => {
        if ((event.key === "Enter" || event.key === " ") && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault(); open(token, event.currentTarget, "click");
        }
      }}
      onClick={event => open(token, event.currentTarget, "click")}>{label}</button></sup>;
  } }), [markdown, context, open, later]);
  return <>{blocks}{active && info && createPortal(<div ref={popup} id={id}
    className="wb-citation-popover" popover={native ? "manual" : undefined} data-native={native} role="dialog" aria-label={`来源 [${info.number}]`}
    onMouseEnter={cancelClose} onMouseLeave={later}>
    <strong>[{info.number}] {info.displayName}</strong>
    <p>{info.anchor?.location?.kind === "text" ? "原文段落" : info.noFixedPage || !info.page ? "无固定页码" : `第 ${info.page} 页`}{!info.anchor && " · 定位暂不可用"}</p>
    {info.anchor && context.onOriginal && <button type="button" onClick={() => { close(); context.onOriginal?.(info.anchor!); }}>打开原文</button>}
    <button type="button" aria-label="关闭来源" onClick={() => close(true)}>关闭</button>
  </div>, document.body)}</>;
}

function pageKey(text: string) {
  const match = /^\[材料[:：]([\w.-]+) p\.(\d+)\]$/.exec(text);
  return match && match[1] + ":" + match[2];
}

// Deliberately small dialect. No URL handling, HTML parsing or resource loading.
function inlineTokens(text: string) {
  return Array.from(text.matchAll(/`+|\*\*/g)).filter(token => {
    let slashes = 0;
    for (let i = token.index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
    return slashes % 2 === 0;
  });
}
function inline(text: string, context: InlineContext): ReactNode {
  // Pre-index equal-width closers so an unmatched opener never rescans the tail.
  const tokens = inlineTokens(text);
  const next = new Map<number, number>();
  const ends: (number | undefined)[] = [];
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (tokens[i][0] === "**") continue;
    const width = tokens[i][0].length;
    ends[i] = next.get(width);
    next.set(width, i);
  }

  const nodes: ReactNode[] = [];
  let bold: ReactNode[] | undefined;
  let start = 0;
  // A code span is one node, even when it contains stars or citation syntax.
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const close = ends[i];
    if (close === undefined && token[0] !== "**") continue;
    const target = bold ?? nodes;
    if (start < token.index) target.push(prose(text.slice(start, token.index), context));
    start = token.index + token[0].length;
    if (close !== undefined) {
      target.push(<code key={i}>{text.slice(start, tokens[close].index)}</code>);
      start = tokens[close].index + token[0].length;
      i = close;
    } else if (bold) {
      nodes.push(bold.length ? <strong key={i}>{bold}</strong> : "****");
      bold = undefined;
    } else {
      bold = [];
    }
  }
  if (bold) nodes.push("**", bold);
  if (start < text.length) nodes.push(prose(text.slice(start), context));
  return nodes;
}

function prose(text: string, context: InlineContext): ReactNode {
  return text.split(/(\[[^\]\n]{1,100}\]|→)/g).map((part, i, parts) => {
    if (part === "→") return <b key={i} className="wb-arrow">{part}</b>;
    const page = pageKey(part);
    if (page && i >= 2 && parts[i - 1] === "" && pageKey(parts[i - 2]) === page) return null;
    if (part.startsWith("[") && /材料[:：]|p\.\s*\d|#|§|第\d+页/i.test(part)) return context.citation?.(part, i);
    return part.replace(/(\\+)`/g, (_, slashes: string) => (slashes.length % 2 ? slashes.slice(1) : slashes) + "`");
  });
}

function cells(line: string) {
  // Only equal-width, matched code spans protect pipes. Unmatched runs stay prose.
  const runs = inlineTokens(line).filter(token => token[0][0] === "`"), next = new Map<number, number>(), ends = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const end = next.get(runs[i][0].length);
    if (end !== undefined) ends.set(runs[i].index, end);
    next.set(runs[i][0].length, runs[i].index);
  }
  const result: string[] = []; let cell = "", codeEnd = -1;
  for (let i = 0; i < line.length; i++) {
    if (i > codeEnd && ends.has(i)) codeEnd = ends.get(i)!;
    if (line[i] === "\\" && i > codeEnd) {
      let end = i;
      while (line[end] === "\\") end++;
      const count = end - i, escapedPipe = line[end] === "|" && count % 2 === 1;
      cell += "\\".repeat(count - (escapedPipe ? 1 : 0)) + (escapedPipe ? "|" : "");
      i = escapedPipe ? end : end - 1;
    }
    else if (line[i] === "|" && i > codeEnd) { result.push(cell.trim()); cell = ""; }
    else cell += line[i];
  }
  result.push(cell.trim());
  if (line.trimStart().startsWith("|")) result.shift();
  if (line.trimEnd().endsWith("|") && result.at(-1) === "") result.pop();
  return result;
}
const bullet = /^\s*(?:(\d+)[.)、]|[-*+])\s+(.+)/;
export function renderSafeSkillMarkdown(markdown: string, context: CitationContext = {}): ReactNode {
  return <SkillMarkdown markdown={markdown} context={context} />;
}
function renderBlocks(markdown: string, context: InlineContext): ReactNode {
  const lines = markdown.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const key = i, line = lines[i++];
    if (!line.trim()) continue;
    const heading = /^(#{1,3})\s+(.+)/.exec(line);
    const point = bullet.exec(line);
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && (fence[1][0] !== "`" || !fence[2].includes("`"))) {
      const start = i;
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
        if (close && close[1].startsWith(fence[1])) break;
        i++;
      }
      blocks.push(<pre key={key}><code>{lines.slice(start, i++).join("\n")}</code></pre>);
    } else if (heading) {
      const Tag = heading[1].length === 3 ? "h5" : "h4";
      blocks.push(<Tag key={key} data-section={heading[1].length > 1 ? heading[1].length : undefined}>{inline(heading[2], context)}</Tag>);
    } else if (line.includes("|") && lines[i]?.includes("|") && cells(lines[i]).length > 0 && cells(lines[i]).every(cell => /^:?-{3,}:?$/.test(cell))) {
      const headers = cells(line), separator = cells(lines[i]);
      const start = ++i;
      while (i < lines.length && lines[i].includes("|")) i++;
      const rows = lines.slice(start, i).map(cells);
      // Preserve the entire block verbatim when a row cannot be aligned without loss.
      if (headers.length !== separator.length || rows.some(row => row.length > headers.length)) {
        blocks.push(<p key={key} className="wb-table-literal">{lines.slice(key, i).map((row, n) =>
          <span key={n}>{n > 0 && "\n"}{inline(row, context)}</span>)}</p>);
        continue;
      }
      blocks.push(<div key={key} className="wb-paper-table" tabIndex={0}><table>
        <thead><tr>{headers.map((cell, n) => <th key={n}>{inline(cell, context)}</th>)}</tr></thead>
        <tbody>{rows.map((row, r) => <tr key={r}>{headers.map((_, n) => <td key={n}>{inline(row[n] ?? "", context)}</td>)}</tr>)}</tbody>
      </table></div>);
    } else if (point) {
      const Tag = point[1] ? "ol" : "ul";
      const items = [point[2]];
      while (i < lines.length) {
        const next = bullet.exec(lines[i]);
        if (!next || !!next[1] !== !!point[1]) break;
        items.push(next[2]); i++;
      }
      blocks.push(<Tag key={key} start={point[1] ? Number(point[1]) : undefined}>{items.map((item, n) => <li key={n}>{inline(item, context)}</li>)}</Tag>);
    } else {
      const tone = /视觉未核查|诚实边界/.test(line) ? "wb-research-warning" : /撤回判据|撤回条件/.test(line) ? "wb-decision" : undefined;
      blocks.push(<p key={key} className={tone}>{inline(line, context)}</p>);
    }
  }
  return blocks;
}
