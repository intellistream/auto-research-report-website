import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
  if (!material && !located) return;
  return { number: material?.number ?? target?.number ?? 1,
    displayName: material?.displayName ?? target?.displayName ?? target!.label,
    page: material?.noFixedPage ? undefined : page, noFixedPage: material?.noFixedPage, anchor: located ? anchor : undefined };
}

// One controller per Markdown body, rather than listeners for every occurrence.
function SkillMarkdown({ markdown, context }: { markdown: string; context: CitationContext }) {
  const id = useId(), popup = useRef<HTMLDivElement>(null), suppressFocus = useRef(false);
  const [active, setActive] = useState<{ token: string; trigger: HTMLButtonElement; reason: "hover" | "focus" | "click" }>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const info = active && citationInfo(active.token, context);
  const cancelClose = () => clearTimeout(timer.current);
  const close = (restore = false) => {
    cancelClose(); setActive(undefined);
    if (restore && active?.trigger.isConnected && !active.trigger.closest("[hidden], [inert]")) {
      suppressFocus.current = true; active.trigger.focus({ preventScroll: true }); suppressFocus.current = false;
    }
  };
  const later = () => { cancelClose(); timer.current = setTimeout(() => {
    if (!popup.current?.contains(document.activeElement) && document.activeElement !== active?.trigger) setActive(undefined);
  }, 160); };
  function open(token: string, trigger: HTMLButtonElement, reason: "hover" | "focus" | "click") {
    if (suppressFocus.current) return;
    cancelClose();
    const root = trigger.closest(".wb-agent-reader") ?? trigger.closest(".wb-research-artifacts") ?? trigger.closest(".wb-skill-runs");
    root?.querySelectorAll<HTMLDetailsElement>(".wb-reading-tools details[open]").forEach(menu => { menu.open = false; });
    root?.querySelectorAll<HTMLElement>('.wb-details-toggle[aria-expanded="true"]').forEach(toggle => toggle.click());
    document.dispatchEvent(new CustomEvent("wb-citation-open", { detail: id }));
    setActive({ token, trigger, reason });
  }
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!active || !info) return;
    const position = () => {
      const node = popup.current;
      if (!node || !active.trigger.isConnected || active.trigger.closest("[hidden], [inert]")) { setActive(undefined); return; }
      // The top layer avoids clipping/containing blocks from the reader's scroll containers.
      if (node.showPopover && !node.matches(":popover-open")) node.showPopover();
      const box = active.trigger.getBoundingClientRect();
      const bounds = active.trigger.closest(".wb-research-markdown")?.getBoundingClientRect();
      const left = Math.max(12, bounds?.left ?? 12), right = Math.min(window.innerWidth - 12, bounds?.right ?? window.innerWidth - 12);
      node.style.width = Math.max(1, Math.min(320, right - left)) + "px";
      node.style.maxHeight = Math.max(1, window.innerHeight - 24) + "px";
      const size = node.getBoundingClientRect();
      node.style.left = Math.max(left, Math.min(box.left, right - size.width)) + "px";
      node.style.top = Math.max(12, Math.min(box.bottom + 8 + size.height <= window.innerHeight - 12
        ? box.bottom + 8 : box.top - size.height - 8, window.innerHeight - size.height - 12)) + "px";
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !active.trigger.contains(event.target) && !popup.current?.contains(event.target)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); close(true);
    };
    const other = (event: Event) => { if ((event as CustomEvent<string>).detail !== id) close(); };
    const toggle = (event: Event) => { if (event.target instanceof HTMLDetailsElement && event.target.open && event.target.closest(".wb-reading-tools")) close(); };
    position();
    document.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("click", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("wb-citation-open", other);
    document.addEventListener("toggle", toggle, true);
    window.addEventListener("resize", position); window.addEventListener("scroll", position, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("click", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("wb-citation-open", other);
      document.removeEventListener("toggle", toggle, true);
      window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true);
    };
  });
  let occurrence = 0;
  const citation = (token: string, key: number) => {
    const triggerId = id + "-" + occurrence++;
    const value = citationInfo(token, context);
    if (!value) return <sup className="wb-citation-ref" key={key}><span className="wb-citation" aria-label="来源不可用">[?]</span></sup>;
    const label = `[${value.number}${value.page ? ", p." + value.page : ""}]`;
    const location = value.noFixedPage || !value.page ? "无固定页码" : "第 " + value.page + " 页";
    return <sup className="wb-citation-ref" key={key}><button type="button" className="wb-citation"
      aria-label={`${value.displayName} · ${location}，查看来源`} aria-haspopup="dialog"
      aria-expanded={active?.trigger.dataset.citationId === triggerId}
      aria-controls={active?.trigger.dataset.citationId === triggerId ? id : undefined}
      onMouseEnter={event => open(token, event.currentTarget, "hover")} onMouseLeave={later}
      onFocus={event => open(token, event.currentTarget, "focus")}
      onClick={event => active?.trigger === event.currentTarget && active.reason === "click" ? close() : open(token, event.currentTarget, "click")}
      data-citation-id={triggerId}>{label}</button></sup>;
  };
  return <>{renderBlocks(markdown, { ...context, citation })}{active && info && <div ref={popup} id={id}
    className="wb-citation-popover" popover="manual" role="dialog" aria-label={`来源 [${info.number}]`}
    onMouseEnter={cancelClose} onMouseLeave={later}>
    <strong>[{info.number}] {info.displayName}</strong>
    <p>{info.noFixedPage || !info.page ? "无固定页码" : `第 ${info.page} 页`}{!info.anchor && " · 定位暂不可用"}</p>
    {info.anchor && context.onOriginal && <button type="button" onClick={() => { close(); context.onOriginal?.(info.anchor!); }}>打开原文</button>}
  </div>}</>;
}

function pageKey(text: string) {
  const match = /^\[材料[:：]([\w.-]+) p\.(\d+)\]$/.exec(text);
  return match && match[1] + ":" + match[2];
}

// Deliberately small dialect. No URL handling, HTML parsing or resource loading.
function inline(text: string, context: InlineContext): ReactNode {
  // Pre-index equal-width closers so an unmatched opener never rescans the tail.
  const tokens = Array.from(text.matchAll(/`+|\*\*/g));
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
    return part;
  });
}

function cells(line: string) {
  // Only equal-width, matched code spans protect pipes. Unmatched runs stay prose.
  const runs = Array.from(line.matchAll(/`+/g)), next = new Map<number, number>(), ends = new Map<number, number>();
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
    } else if (line.includes("|") && lines[i]?.includes("|") && cells(lines[i]).every(cell => /^:?-{3,}:?$/.test(cell))) {
      const start = ++i;
      while (i < lines.length && lines[i].includes("|")) i++;
      blocks.push(<div key={key} className="wb-paper-table" tabIndex={0}><table>
        <thead><tr>{cells(line).map((cell, n) => <th key={n}>{inline(cell, context)}</th>)}</tr></thead>
        <tbody>{lines.slice(start, i).map((row, r) => <tr key={r}>{cells(row).map((cell, n) => <td key={n}>{inline(cell, context)}</td>)}</tr>)}</tbody>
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
