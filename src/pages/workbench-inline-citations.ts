import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Nodes, Root, Text, Link } from "mdast";

const textParser = unified().use(remarkParse);
const proseParser = unified().use(remarkParse).use(remarkGfm);
function decodedText(raw: string) {
  // Sentinels preserve leading/trailing whitespace when the existing CommonMark
  // parser decodes escapes and entities. This operates only on a prose text node.
  const tree = textParser.parse("a" + raw + "a");
  function content(node: Nodes): string {
    if ("value" in node) return node.value;
    return "children" in node ? node.children.map(content).join("") : "";
  }
  return content(tree).slice(1, -1);
}

export const MARKDOWN_CITATIONS = "markdown-citations-v1" as const;
const marker = /\{\{cite:([A-Za-z0-9_-]+)\}\}/g;
export const citationMatches = (text: string) => text.matchAll(marker);
const pending = /\{(?:\{(?:c(?:i(?:t(?:e(?::[A-Za-z0-9_-]*\}?)?)?)?)?)?)?$/;

// State and storage retain raw text. Only the live view withholds a token prefix.
export function visibleCitationText(text: string, streaming: boolean) {
  return streaming ? text.replace(pending, "") : text;
}
type Range = [number, number];
const protectedTypes = new Set(["code", "inlineCode", "html", "link", "linkReference", "image", "imageReference", "definition"]);
function escaped(text: string, offset: number) {
  let count = 0;
  while (offset > 0 && text[--offset] === "\\") count++;
  return count % 2 === 1;
}
function syntaxRanges(tree: Root): Range[] {
  const ranges: Range[] = [];
  function visit(node: Nodes) {
    if (protectedTypes.has(node.type)) {
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ranges.push([start, end]);
    } else if ("children" in node) node.children.forEach(visit);
  }
  visit(tree);
  return ranges.sort((a, b) => a[0] - b[0]);
}
function mathRanges(text: string, syntax: Range[], streaming = false): Range[] {
  const ranges: Range[] = [];
  let protectedIndex = 0;
  for (let i = 0; i < text.length; i++) {
    while (syntax[protectedIndex]?.[1] <= i) protectedIndex++;
    if (syntax[protectedIndex] && i >= syntax[protectedIndex][0]) { i = syntax[protectedIndex][1] - 1; continue; }
    if (escaped(text, i)) continue;
    const open = text.startsWith("\\(", i) ? "\\(" : text.startsWith("\\[", i) ? "\\[" : text.startsWith("$$", i) ? "$$" : text[i] === "$" ? "$" : "";
    if (!open) continue;
    const close = open === "\\(" ? "\\)" : open === "\\[" ? "\\]" : open;
    let end = text.indexOf(close, i + open.length);
    while (end >= 0 && escaped(text, end)) end = text.indexOf(close, end + close.length);
    if (end < 0 && !streaming) continue;
    const stop = end < 0 ? text.length : end + close.length;
    ranges.push([i, stop]); i = stop - 1;
  }
  return ranges;
}

/** Keep formula bytes outside Markdown parsing so underscores, escapes and pipes
 * keep their meaning. The tokens are internal to one render and restored as
 * escaped React text after parsing; neither state nor storage sees them.
 */
export function prepareCitationMarkdown(text: string, streaming = false) {
  if (!/[\\$`]/.test(text)) return { text, restore: () => (_tree: Root) => {} };
  const syntax = syntaxRanges(proseParser.parse(text));
  const ranges = mathRanges(text, syntax, streaming);
  if (streaming) {
    // CommonMark treats an unfinished inline-code opener as plain text. Hold
    // its interpretation until a closing run or the terminal event arrives.
    const protectedRanges = [...syntax, ...ranges].sort((a,b) => a[0]-b[0]);
    let protectedIndex = 0;
    for (let i = 0; i < text.length; i++) {
      while (protectedRanges[protectedIndex]?.[1] <= i) protectedIndex++;
      if (protectedRanges[protectedIndex] && i >= protectedRanges[protectedIndex][0]) { i = protectedRanges[protectedIndex][1]-1; continue; }
      if (text[i] === "`" && !escaped(text, i)) { ranges.push([i, text.length]); break; }
    }
  }
  ranges.sort((a,b) => a[0]-b[0]);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged[merged.length-1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  let prefix = "QACITATIONMATH";
  while (text.includes(prefix)) prefix += "Q";
  const formulas = new Map<string, string>();
  let previous = 0, prepared = "";
  merged.forEach(([start, end], index) => {
    const key = prefix + index + "ENDQ";
    formulas.set(key, text.slice(start, end));
    prepared += text.slice(previous, start) + key;
    previous = end;
  });
  prepared += text.slice(previous);
  const tokens = new RegExp(prefix + "[0-9]+ENDQ", "g");
  return { text: prepared, restore: () => (tree: Root) => {
    function visit(node: Nodes) {
      if (!("children" in node)) return;
      const result: Nodes[] = [];
      for (const child of node.children) {
        if (child.type !== "text") { visit(child); result.push(child); continue; }
        let last = 0;
        for (const match of child.value.matchAll(tokens)) {
          if (match.index > last) result.push({type:"text",value:child.value.slice(last,match.index)});
          result.push({type:"text", value:"", data:{hName:"span", hProperties:{className:["wb-agent-formula"]}, hChildren:[{type:"text",value:formulas.get(match[0])!}]}});
          last = match.index + match[0].length;
        }
        if (last === 0) result.push(child);
        else if (last < child.value.length) result.push({type:"text",value:child.value.slice(last)});
      }
      node.children = result as typeof node.children;
    }
    visit(tree);
  } };
}

/** Replace only explicit raw tokens in prose text nodes, never parsed link/code syntax.
 * CommonMark's own decoder maps raw offsets to displayed text without changing escapes
 * or entities. Tokens manufactured by entity decoding are deliberately not a protocol.
 */
export function inlineCitationPlugin(text: string, numberFor: (source: string) => number | undefined) {
  return () => (tree: Root) => {
    const protectedMath = mathRanges(text, syntaxRanges(tree));
    function split(node: Text): (Text | Link)[] {
      const offset = node.position?.start.offset, end = node.position?.end.offset;
      if (offset === undefined || end === undefined) return [node];
      const raw = text.slice(offset, end), parts: (Text | Link)[] = [];
      if (!raw.includes("{{cite:")) return [node];
      const decode = (value: string) => decodedText(value.replace(/\r\n?/g, "\n"));
      // A parser extension with different text semantics must keep the original node.
      if (decode(raw) !== node.value) return [node];
      let previous = 0, rawCursor = 0, valueCursor = 0;
      for (const match of raw.matchAll(marker)) {
        const start = offset + match.index;
        const index = valueCursor + decode(raw.slice(rawCursor, match.index + match[0].length)).length - match[0].length;
        rawCursor = match.index + match[0].length;
        valueCursor = index + match[0].length;
        if (escaped(text, start) || protectedMath.some(([a, b]) => start >= a && start < b)) continue;
        if (node.value.slice(index, index + match[0].length) !== match[0]) continue;
        if (index > previous) parts.push({ type: "text", value: node.value.slice(previous, index) });
        const number = numberFor(match[1]);
        parts.push({ type: "link", url: "#answer-citation", children: [{ type: "text", value: number === undefined ? "引用不可用" : `〔${number}〕` }],
          data: { hProperties: { "data-citation-source": match[1], "data-citation-number": number } } });
        previous = index + match[0].length;
      }
      if (!parts.length) return [node];
      if (previous < node.value.length) parts.push({ type: "text", value: node.value.slice(previous) });
      return parts;
    }
    function visit(node: Nodes) {
      if (protectedTypes.has(node.type) || !("children" in node)) return;
      // The replacements are phrasing nodes and remain inside their existing parent.
      const children = node.children as Nodes[];
      const next: Nodes[] = [];
      for (const child of children) {
        if (child.type === "text") next.push(...split(child));
        else { visit(child); next.push(child); }
      }
      node.children = next as typeof node.children;
    }
    visit(tree);
  };
}
