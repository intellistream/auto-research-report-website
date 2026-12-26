import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { checkDailyReportStructure } from "../check-daily-report-structure.mjs";

test("the public page gate scans old v2 revisions, including snapshots absent from the catalog", async t => {
  const root = await mkdtemp(join(tmpdir(), "daily-v2-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = JSON.parse(await readFile(new URL("./fixtures/daily-report-v05/sample.website.json", import.meta.url), "utf8"));
  const day = original.day, snapshot = join(root, day, original.sha256);
  await mkdir(snapshot, { recursive: true });
  await writeFile(join(snapshot, "report.json"), JSON.stringify(original));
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

test("stripping every v2 field cannot create a new v1 snapshot or reuse a locked identity", async t => {
  const root = await mkdtemp(join(tmpdir(), "daily-v1-forgery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = JSON.parse(await readFile(new URL("./fixtures/daily-report-v05/sample.website.json", import.meta.url), "utf8"));
  source.schemaVersion = 1;
  for (const entry of source.sections.flatMap(s => s.blocks).filter(b => b.kind === "entry")) {
    for (const key of ["structured", "supplements", "source_links"]) delete entry[key];
  }
  const lock = JSON.parse(await readFile(new URL("../../server/src/research_workbench/legacy_daily_v1.json", import.meta.url), "utf8"));
  for (const version of [source.sha256, lock.reports.find(row => row.day === source.day).version]) {
    source.sha256 = version;
    const folder = join(root, source.day, version);
    await mkdir(folder, { recursive: true }); await writeFile(join(folder, "report.json"), JSON.stringify(source));
    await assert.rejects(checkDailyReportStructure(pathToFileURL(root + "/")), /legacy_v1/);
    await rm(folder, { recursive: true });
  }
});
