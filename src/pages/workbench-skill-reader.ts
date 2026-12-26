import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Nodes } from "mdast";
import { skillFieldLabels, type ProjectEvidenceItem } from "./workbench-research-contracts";

const parser = unified().use(remarkParse).use(remarkGfm);
const fields = new Map(Object.entries(skillFieldLabels));
const token = new RegExp(
  "\\[材料[:：]([\\w.-]+)( p\\.\\d+)?\\]|(?<![a-zA-Z0-9_])(?:[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|local_file:[a-zA-Z0-9_-]+|"
  + [...fields.keys()].join("|") + ")(?![a-zA-Z0-9_])", "g",
);

export function materialNames(projectId: string, ids: readonly string[], evidence: readonly ProjectEvidenceItem[]) {
  const names = new Map<string, string>();
  ids.forEach((id, index) => {
    const source = evidence.find(item => item.projectId === projectId && item.id === id);
    const name = source?.displayName?.trim().replace(/[\\\[\]()<>|\x60*#~\r\n\t]/g, c =>
      "＼［］（）＜＞｜｀＊＃～   "["\\[]()<>|\x60*#~\r\n\t".indexOf(c)])
      .replace(/(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, s => "＿".repeat(s.length))
      .replace(/^(?:[-=]\s*)+$/, s => s.replace(/-/g, "－").replace(/=/g, "＝"))
      .replace(/^[-+=](?=\s|$)/, c => "－＋＝"["-+=".indexOf(c)])
      .replace(/^([0-9]{1,9})\.(?=\s|$)/, "$1．") || `材料 ${index + 1}`;
    names.set(id, name);
    if (source?.kind === "local_file") names.set(source.sourceKey, name);
  });
  return names;
}

// Keep line numbers, verbatim examples and the original IDs of clickable anchors.
export function readerMarkdown(markdown: string, names: ReadonlyMap<string, string>, anchors?: ReadonlyMap<string, unknown>) {
  const replace = (text: string, id?: string, page?: string) => {
    if (id) {
      if (anchors?.has(text) || (!names.has(id) && !/^[\da-f-]{24,}$/i.test(id))) return text;
      return "[材料:" + (names.get(id) ?? "未命名") + (page || "") + "]";
    }
    if (text.startsWith("local_file:")) return names.get(text) ?? "本地文件";
    return fields.get(text) ?? names.get(text) ?? names.get("local_file:" + text) ?? text;
  };
  if (markdown.search(token) < 0) return markdown;
  const pieces: string[] = [];
  let cursor = 0;
  function visit(node: Nodes) {
    if (node.type === "text") {
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const raw = markdown.slice(start, end);
      const updated = raw.split(/(“[^”\n]*”|https?:\/\/\S+)/g)
        .map((part, i) => i % 2 ? part : part.replace(token, replace)).join("");
      if (updated !== raw) {
        pieces.push(markdown.slice(cursor, start), updated);
        cursor = end;
      }
    } else if ("children" in node && node.type !== "blockquote" && node.type !== "link" && node.type !== "linkReference") {
      node.children.forEach(visit);
    }
  }
  visit(parser.parse(markdown));
  return pieces.join("") + markdown.slice(cursor);
}
