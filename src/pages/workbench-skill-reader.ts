import { skillFieldLabels, type ProjectEvidenceItem } from "./workbench-research-contracts";

const fields = new Map(Object.entries(skillFieldLabels));
const token = new RegExp(
  "\\[材料[:：]([\\w.-]+)( p\\.\\d+)?\\]|(?<![a-zA-Z0-9_])(?:[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|local_file:[a-zA-Z0-9_-]+|"
  + [...fields.keys()].join("|") + ")(?![a-zA-Z0-9_])", "g",
);

export function materialNames(projectId: string, ids: readonly string[], evidence: readonly ProjectEvidenceItem[]) {
  const names = new Map<string, string>();
  ids.forEach((id, index) => {
    const source = evidence.find(item => item.projectId === projectId && item.id === id);
    const name = source?.displayName?.replace(/[\\\[\]()<>|`*\r\n]/g, c =>
      "＼［］（）＜＞｜｀＊  "["\\[]()<>|`*\r\n".indexOf(c)]) || `材料 ${index + 1}`;
    names.set(id, name);
    if (source?.kind === "local_file") names.set(source.sourceKey, name);
  });
  return names;
}

// Keep line numbers, verbatim examples and the original IDs of clickable anchors.
export function readerMarkdown(markdown: string, names: ReadonlyMap<string, string>, anchors?: ReadonlyMap<string, unknown>) {
  let fence = "";
  const replace = (text: string, id?: string, page?: string) => {
    if (id) {
      if (anchors?.has(text) || (!names.has(id) && !/^[\da-f-]{24,}$/i.test(id))) return text;
      return "[材料:" + (names.get(id) ?? "未命名") + (page || "") + "]";
    }
    if (text.startsWith("local_file:")) return names.get(text) ?? "本地文件";
    return fields.get(text) ?? names.get(text) ?? names.get("local_file:" + text) ?? text;
  };
  return markdown.split("\n").map(line => {
    const trimmed = line.trimStart();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (trimmed.startsWith(fence) && marker?.[0] === trimmed.trimEnd()) fence = "";
      return line;
    }
    if (marker) { fence = marker[0]; return line; }
    if (trimmed.startsWith(">")) return line;
    return line.split(/(`+[^`\n]*`+|“[^”\n]*”|https?:\/\/\S+)/g)
      .map((part, i) => i % 2 ? part : part.replace(token, replace)).join("");
  }).join("\n");
}
