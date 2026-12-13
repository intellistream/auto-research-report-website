import { memo } from "react";
import { AsyncLoadBoundary } from "../shell/AsyncLoadBoundary";
import ResearchAssistantMarkdown from "../shell/ResearchAssistantMarkdown";
import type { AgentParagraph } from "./workbench-agent-contracts";

// Keep literal line breaks for plain replies, including the persisted draft warning.
// Only parse the already accumulated text. Never write formatted content to state.
export const WorkbenchAnswerMarkdown = memo(function WorkbenchAnswerMarkdown({ text }: { text: string }) {
  const plain = <span style={{ whiteSpace: "pre-wrap" }}>{text}</span>;
  const formatted = /[#*`~|\[>\\]|(?:^|\W)_|^ {0,3}(?:[-+]|\d+[.)])\s|^ {4}|^\t|^={2,}|^-{3,}|https?:\/\/|www\./im.test(text);
  return <div className="wb-agent-message-body">
    {formatted ? <AsyncLoadBoundary fallback={plain}><ResearchAssistantMarkdown text={text} literalHtml /></AsyncLoadBoundary> : plain}
  </div>;
});

const listMarker = /^\s*(?:[-+*]|\d+[.)])\s/;
const tableDivider = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

type Part = { index: number; key: number; paragraph: AgentParagraph };
type Group = { text: string; parts: Part[] };

// Paragraph boundaries represent blank lines. Keep a single syntax block intact
// when the producer splits it, and place the original source lists after it.
export function markdownGroups(paragraphs: AgentParagraph[]) {
  const groups: Group[] = [];
  let fence = "", list = false, table = false, lastLine = "";
  paragraphs.forEach((paragraph, index) => {
    const { text } = paragraph;
    if (!text.trim() && !fence) return;
    const key = (paragraph as AgentParagraph & { paragraphIndex?: number }).paragraphIndex ?? index;
    const part = { index, key, paragraph };
    const lines = text.split(/\r?\n/);
    const row = !fence && lastLine.includes("|") && lines[0].includes("|")
      && (table || tableDivider.test(lines[0]));
    const continuation = list && (listMarker.test(text) || /^(?: {2}|\t)/.test(text));
    if (fence || row || continuation) {
      const group = groups[groups.length - 1];
      group.text += (row ? "\n" : "\n\n") + text;
      group.parts.push(part);
    } else {
      groups.push({ text, parts: [part] });
      list = table = false;
    }
    for (const line of lines) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (match) {
        if (!fence) fence = match[1];
        else if (match[1].startsWith(fence) && !match[2].trim()) fence = "";
      }
      if (!fence && listMarker.test(line)) list = true;
      table = !fence && line.includes("|") && (table || (lastLine.includes("|") && tableDivider.test(line)));
      lastLine = line;
    }
  });
  return groups;
}
