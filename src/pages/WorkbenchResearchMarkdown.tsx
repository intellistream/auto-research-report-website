import type { ReactNode } from "react";
import type { LocalFileAnchor } from "./workbench-local-files-types";

export type CitationContext = {
  anchors?: ReadonlyMap<string, { anchor: LocalFileAnchor; label: string; shortLabel?: string }>;
  onOriginal?: (anchor: LocalFileAnchor) => void;
};

function pageKey(text: string) {
  const match = /^\[材料[:：]([\w.-]+) p\.(\d+)\]$/.exec(text);
  return match && match[1] + ":" + match[2];
}

// Deliberately small dialect. No URL handling, HTML parsing or resource loading.
function inline(text: string, context: CitationContext): ReactNode {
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

function prose(text: string, context: CitationContext): ReactNode {
  return text.split(/(\[[^\]\n]{1,100}\]|→)/g).map((part, i, parts) => {
    if (part === "→") return <b key={i} className="wb-arrow">{part}</b>;
    const page = pageKey(part);
    if (page && i >= 2 && parts[i - 1] === "" && pageKey(parts[i - 2]) === page) return null;
    const target = context.anchors?.get(part);
    if (target && /^\[材料[:：][^\]\n]+ p\.\d+\]$/.test(part) && context.onOriginal) return <button type="button" className="wb-citation" key={i}
      aria-label={target.label} onClick={() => context.onOriginal?.(target.anchor)}>{target.shortLabel ?? part}</button>;
    if (part.startsWith("[") && /材料[:：]|p\.\s*\d|#|§|第\d+页/i.test(part)) return <span className="wb-citation" key={i}>{part}</span>;
    return part;
  });
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
const bullet = /^\s*(?:(\d+)[.)、]|[-*+])\s+(.+)/;
export function renderSafeSkillMarkdown(markdown: string, context: CitationContext = {}): ReactNode {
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
