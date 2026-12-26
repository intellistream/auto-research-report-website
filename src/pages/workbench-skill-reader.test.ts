import { expect, it } from "vitest";
import { materialNames, readerMarkdown } from "./workbench-skill-reader";
import { projectEvidenceFixture } from "./workbench-project-evidence-fixtures";
import cases from "../../server/tests/fixtures/skill_reader_cases.json";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { unified } from "unified";

it("keeps literal examples, quotes and exact block numbers while rendering system labels", () => {
  const lines = ["evidenceCoverage scannedPagesBySource directoryTruncated", "已扫描 17 页 local_file:f", "[材料:e1 p.3]",
    "`evidenceCoverage`", "“directoryTruncated”", "> local_file:f", "```json", "scannedPagesBySource", "```", "https://example.org/evidenceCoverage"];
  const input = lines.join("\n");
  const file = { ...projectEvidenceFixture, kind: "local_file" as const, sourceKey: "local_file:f", displayName: "paper.pdf" };
  const names = materialNames("p1", [file.id], [file]);
  const shown = readerMarkdown(input, names).split("\n");
  expect(shown.slice(0, 3)).toEqual(["证据覆盖范围 各来源已扫描页码 目录已截断", "已扫描 17 页 paper.pdf", "[材料:paper.pdf p.3]"]);
  expect(shown.slice(3)).toEqual(lines.slice(3));
  expect(readerMarkdown(lines[2], names, new Map([[lines[2], true]]))).toBe(lines[2]);
  expect(readerMarkdown(input, materialNames("other", [file.id], [file]))).not.toContain(file.displayName);
});

it("resolves only known material UUIDs and does not turn filenames into links", () => {
  const id = "acf099a8-e214-42cc-92aa-000000000001";
  const file = { ...projectEvidenceFixture, id, kind: "local_file" as const, sourceKey: "local_file:a", displayName: "[a](b)|c.pdf" };
  const labels = materialNames("p1", [id], [file]);
  expect(readerMarkdown(id, labels)).toBe("［a］（b）｜c.pdf");
  expect(readerMarkdown(id, new Map())).toBe(id);
});

it.each(cases)("preserves Markdown structure in %s", (raw, expected) => {
  const item = { ...projectEvidenceFixture, kind: "local_file" as const, sourceKey: "local_file:a", displayName: "# 备注.pdf" };
  const labels = materialNames("p1", [item.id], [item]);
  const shown = readerMarkdown(raw, labels);
  expect(shown).toBe(expected);
  function structure(node: Nodes): string[] {
    return [...(node.type === "heading" ? ["heading"] : node.type === "link" ? [node.url]
      : node.type === "inlineCode" ? [`code:${node.value}`]
      : node.type === "tableRow" ? [`columns:${node.children.length}`] : []),
      ...("children" in node ? node.children.flatMap(structure) : [])];
  }
  function cellText(node: Nodes): string {
    return "value" in node ? node.value : "children" in node ? node.children.map(cellText).join("") : "";
  }
  function tableCells(node: Nodes): string[][] {
    return node.type === "tableRow" ? [node.children.map(cellText)]
      : "children" in node ? node.children.flatMap(tableCells) : [];
  }
  const parser = unified().use(remarkParse).use(remarkGfm);
  expect(structure(parser.parse(shown))).toEqual(structure(parser.parse(raw)));
  expect(tableCells(parser.parse(shown))).toEqual(tableCells(parser.parse(expected)));
});

it.each([["---", "－－－"], ["__a_b__.pdf", "＿＿a_b＿＿.pdf"]])("escapes filename delimiters in %s", (displayName, expected) => {
  const item = { ...projectEvidenceFixture, displayName };
  expect(materialNames("p1", [item.id], [item]).get(item.id)).toBe(expected);
});
