import { afterEach, describe, expect, it, vi } from "vitest";
import catalog from "../../public/word-reports/catalog.json";
import full from "../../public/word-reports/flow-index.json";
import summary from "../../public/word-reports/flow-summary.json";
import november from "../../public/word-reports/flow-shards/2026-11.json";
import { createFlowDetailLoader, decodeFlowSummary, uniquePRs, type FlowObservation } from "./flow-summary";
import type { Catalog } from "./report-preview-data";

const days = Object.keys(catalog.days).sort().reverse();
const published = catalog as Catalog;
const observe = ({ day, stage, workId }: FlowObservation) => ({ day, stage, workId });
afterEach(() => vi.unstubAllGlobals());

describe("monthly report projection", () => {
  it("reproduces the existing counts and representative records for default and filtered ranges", () => {
    const decoded = decodeFlowSummary(summary, published, days)!;
    for (const filter of [
      () => true,
      (row: FlowObservation) => row.day.startsWith("2026-11-"),
      (row: FlowObservation) => row.workId.startsWith("github:vllm-project/vllm-ascend#"),
      (row: FlowObservation) => row.day === days[0],
    ]) {
      expect(uniquePRs(decoded.observations.filter(filter))).toEqual(uniquePRs(full.entries.filter(filter)).map(observe));
    }
  });

  it("rejects projections for another catalog or with invalid row coordinates", () => {
    expect(decodeFlowSummary({ ...summary, versions: { ...summary.versions, [days[0]]: "stale" } }, published, days)).toBeUndefined();
    expect(decodeFlowSummary({ ...summary, rows: [[-1, 0, 0]] }, published, days)).toBeUndefined();
  });

  it("shares a monthly read between detail panels and falls back on a mismatched revision", async () => {
    const decoded = decodeFlowSummary(summary, published, days)!;
    const reply = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data)));
    const fetcher = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith("/2026-11.json")) return reply(november);
      if (url.endsWith("/2026-12.json")) return reply({ ...november, revision: "different" });
      if (url.endsWith("/flow-index.json")) return reply(full);
      throw new Error("Unexpected report request");
    });
    vi.stubGlobal("fetch", fetcher);
    const load = createFlowDetailLoader(decoded);
    const [a, b] = await Promise.all([load(["2026-11"]), load(["2026-11"])]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(a.entries).toEqual(b.entries);
    expect(a.entries).toEqual(full.entries.filter((row) => row.day.startsWith("2026-11-")));
    expect((await load(["2026-12"])).entries).toEqual(full.entries);
    expect(fetcher.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual([
      "2026-11.json", "2026-12.json", "flow-index.json",
    ]);
  });
});
