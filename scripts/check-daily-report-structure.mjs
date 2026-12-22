import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { validateDailyStructure } from "../src/pages/daily-report-v2.mjs";
import legacy from "../server/src/research_workbench/legacy_daily_v1.json" with { type: "json" };
const locked = new Map(legacy.reports.map(row => [`${row.day}/${row.version}`, row.reportSha256]));

export async function checkDailyReportStructure(root = new URL("../public/word-reports/", import.meta.url)) {
  let reports = 0;
  // Include old, unselected revisions. Publication cannot hide invalid v2 data
  // merely by leaving it out of catalog.current (or out of the catalog entirely).
  for (const day of await readdir(root)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    for (const version of await readdir(new URL(day + "/", root))) {
      if (!/^[a-f0-9]{64}$/.test(version)) continue;
      const raw = await readFile(new URL(`${day}/${version}/report.json`, root));
      const report = JSON.parse(raw);
      if (![1, 2].includes(report.schemaVersion) || report.day !== day || report.sha256 !== version)
        throw Error("Daily report identity disagrees with archive path");
      validateDailyStructure(report);
      if (report.schemaVersion === 1 && locked.get(`${day}/${version}`) !== createHash("sha256").update(raw).digest("hex"))
        throw Error("legacy_v1: snapshot is outside the immutable history registry");
      reports++;
    }
  }
  return { reports };
}
