import { expect, it } from "vitest";
import { materialNames, readerMarkdown } from "./workbench-skill-reader";
import { projectEvidenceFixture } from "./workbench-project-evidence-fixtures";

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
