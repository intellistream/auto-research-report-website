import { execFileSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import labels from "../../inference-stages.json";
import { decodeSeed, summarize, type ReaderSeed } from "./snapshot";
import type { IndexedPR } from "../../pages/InferenceMap";

it("matches observation-level deduplication in every published contiguous date range and community", () => {
  const { seed, observations }: {seed: ReaderSeed; observations: IndexedPR[]} = JSON.parse(
    execFileSync("python3", ["-I", "scripts/compile_reader.py"], {
      input: JSON.stringify({ labels, related: [] }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    }),
  );
  const { days } = decodeSeed(seed);
  // The opening payload scales with dates and exceptions, not titles of all PRs.
  expect(gzipSync(JSON.stringify(seed)).length).toBeLessThan(2048 + days.length * 150);
  const byDay = new Map<string, IndexedPR[]>();
  for (const row of observations) {
    if (!byDay.has(row.day)) byDay.set(row.day, []);
    byDay.get(row.day)!.push(row);
  }
  for (const source of ["", ...seed.sources]) {
    for (let i = 0; i < days.length; ++i) {
      const selected = new Map<string, string>();
      for (let j = i; j < days.length; ++j) {
        for (const pr of byDay.get(days[j]) ?? []) {
          if (source && !pr.workId.startsWith(source + "#")) continue;
          const before = selected.get(pr.workId);
          selected.set(pr.workId, !before || before === pr.stage ? pr.stage : "classification_conflict");
        }
        const actual = summarize(seed, days.slice(i, j + 1), source);
        const counts: Record<string, number> = {};
        for (const stage of selected.values()) counts[stage] = (counts[stage] ?? 0) + 1;
        if (actual.total.total !== selected.size || actual.up.total + actual.down.total !== selected.size
          || seed.stages.some(stage => actual.total.n(stage) !== (counts[stage] ?? 0))) {
          throw Error("Inconsistent published counts for " + [source, days[i], days[j]].join("/"));
        }
      }
    }
  }
}, 30000);
