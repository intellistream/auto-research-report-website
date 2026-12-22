import { readFile, readdir } from "node:fs/promises";
import { validateDailyStructure } from "../src/pages/daily-report-v2.mjs";

export async function checkDailyReportStructure(root = new URL("../public/word-reports/", import.meta.url)) {
  let reports = 0;
  // Include old, unselected revisions. Publication cannot hide invalid v2 data
  // merely by leaving it out of catalog.current (or out of the catalog entirely).
  for (const day of await readdir(root)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    for (const version of await readdir(new URL(day + "/", root))) {
      if (!/^[a-f0-9]{64}$/.test(version)) continue;
      const report = JSON.parse(await readFile(new URL(`${day}/${version}/report.json`, root), "utf8"));
      if (![1, 2].includes(report.schemaVersion) || report.day !== day || report.sha256 !== version)
        throw Error("Daily report identity disagrees with archive path");
      validateDailyStructure(report);
      reports++;
    }
  }
  return { reports };
}
