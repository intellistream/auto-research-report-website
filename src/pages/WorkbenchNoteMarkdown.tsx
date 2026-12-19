import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Root, Element, ElementContent } from "hast";
import { isSafeHttpUrl } from "../shell/safe-http-url";

// Markdown has no underline delimiter. Translate only matching, attribute-free
// <u> pairs within a single block. Leave all other HTML as escaped text.
function underline() {
  function visit(parent: Root | Element) {
    for (const child of parent.children) {
      if (child.type === "element" && child.tagName !== "code" && child.tagName !== "pre") visit(child);
    }
    if (parent.type !== "element") return;
    let start = -1;
    const output: ElementContent[] = [];
    for (const child of parent.children) {
      if (child.type === "raw") {
        if (child.value === "<u>") start = output.length;
        else if (child.value === "</u>" && start >= 0) {
          const content = output.splice(start + 1);
          output[start] = { type: "element", tagName: "u", properties: {}, children: content };
          start = -1;
          continue;
        }
      }
      output.push(child);
    }
    parent.children = output;
  }
  return visit;
}

const components: Components = {
  a: ({ href, children }) => href && isSafeHttpUrl(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>,
  img: ({alt}) => <>{alt}</>,
  table: ({children}) => <div className="note-table"><table>{children}</table></div>,
};

export default function WorkbenchNoteMarkdown({ text }: { text: string }) {
  return <Markdown components={components} remarkPlugins={[remarkGfm]} rehypePlugins={[underline]}>{text}</Markdown>;
}
