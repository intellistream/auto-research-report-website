import type { Entry, Report } from "./report-preview-data";
import { structuredRows } from "./daily-report-v2.mjs";
import { publicDailyIntro } from "./public-reader-notes";
import { normalizeTerms } from "../navigation-terms";

type Part = { text: string; url?: string };
type ParsedPublicRow =
  | { kind: "labeled"; tag: string; tone: "problem" | "method" | "effect"; parts: Part[] }
  | { kind: "source"; parts: Part[] }
  | { kind: "plain"; parts: Part[] };

// Keep the explicit whitespace set identical to public_content_source.py.
const SPACE = "[\\u0009-\\u000d\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]*";
const rules = [
  ["问题|背景与问题", "问题", "problem"],
  ["优化方法|核心方法|方法", "方法", "method"],
  ["效果与边界|实验与边界|效果", "边界", "effect"],
  ["来源|参考来源", "", "source"],
] as const;
const patterns = rules.map(([labels, tag, tone]) => ({ pattern: new RegExp(`^(${labels})[：:]${SPACE}`), tag, tone }));

function parsePublicEntryParagraph(parts: Part[]): ParsedPublicRow {
  const first = parts[0];
  if (!first || first.url) return { kind: "plain", parts };
  for (const {pattern, tag, tone} of patterns) {
    const match = pattern.exec(first.text);
    if (!match) continue;
    const text = first.text.slice(match[0].length);
    const rest = text ? [{ ...first, text }, ...parts.slice(1)] : parts.slice(1);
    return tone === "source" ? { kind: "source", parts: rest } : { kind: "labeled", tag, tone, parts: rest };
  }
  return { kind: "plain", parts };
}

export type DailyRow = ParsedPublicRow & { paragraphIndex: number };

function prepareEntry(entry: Entry, rows: DailyRow[]) {
  const bodyRows = rows.filter(row => row.kind !== "source");
  const sourceRows = rows.filter(row => row.kind === "source");
  let terms: string | undefined;
  return {
    bodyRows, sourceRows,
    // Preserve original label and link text for filtering. Opening an
    // unfiltered report does not pay to construct a second copy of it.
    get searchText() {
      if (terms === undefined) {
        const body = entry.paragraphs.flatMap(p => p.map(x => x.text)).join(" ");
        terms = normalizeTerms(`${entry.number} ${entry.title} ${entry.workId ?? ""} ${body}`);
      }
      return terms;
    },
  };
}

export function prepareDaily(report: Report) {
  const structured = structuredRows(report);
  const intro = publicDailyIntro(report);
  const entries = new Map<Entry, ReturnType<typeof prepareEntry>>();
  const blocks = new Map<string, string>();
  intro.forEach(({ parts, index }) => blocks.set(`/intro/${index}`, parts.map(p => p.text).join("")));
  report.sections.forEach((section, s) => section.blocks.forEach((block, b) => {
    const ptr = `/sections/${s}/blocks/${b}`;
    if (block.kind === "paragraph") blocks.set(`${ptr}/parts`, block.parts.map(p => p.text).join(""));
    if (block.kind !== "entry") return;
    const rows = report.schemaVersion === 2
      ? structured.get(block)!
      : block.paragraphs.map((parts, paragraphIndex) => ({ ...parsePublicEntryParagraph(parts), paragraphIndex }));
    const entry = prepareEntry(block, rows);
    entries.set(block, entry);
    for (const row of [...entry.bodyRows, ...entry.sourceRows]) {
      blocks.set(`${ptr}/paragraphs/${row.paragraphIndex}`, row.parts.map(v => v.text).join(""));
    }
  }));
  return { report, intro, entries, blocks };
}
