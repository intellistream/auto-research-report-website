import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { checkDailyReportStructure } from "../check-daily-report-structure.mjs";

test("the public page gate scans old v2 revisions, including snapshots absent from the catalog", async t => {
  const root = await mkdtemp(join(tmpdir(), "daily-v2-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync(process.env.RESEARCH_WORKBENCH_PYTHON || "python3", ["scripts/import-pipeline-report.py", "scripts/tests/fixtures/daily-report-v05/sample", "--output", root]);
  const catalog = JSON.parse(await readFile(join(root, "catalog.json"), "utf8"));
  const [day, record] = Object.entries(catalog.days)[0];
  const original = JSON.parse(await readFile(join(root, record.versions[0].path), "utf8"));
  assert.deepEqual(await checkDailyReportStructure(pathToFileURL(root + "/")), { reports: 1 });
  const old = structuredClone(original);
  old.sha256 = "e".repeat(64);
  old.sections.flatMap(s => s.blocks).find(b => b.kind === "entry").structured.method = "";
  const folder = join(root, day, old.sha256);
  await mkdir(folder);
  await writeFile(join(folder, "report.json"), JSON.stringify(old));
  await assert.rejects(checkDailyReportStructure(pathToFileURL(root + "/")), /structured.method/);
});

test("all current and historic v1 daily snapshots retain their original bytes", async () => {
  const result = await checkDailyReportStructure();
  assert.ok(result.reports >= 61);
});
