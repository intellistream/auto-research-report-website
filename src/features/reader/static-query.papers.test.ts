import { afterEach, expect, it, vi } from "vitest";
import type { Publication } from "./snapshot";
import type { Report } from "../../pages/report-preview-data";
import { dailyPaperRecords } from "./paper-lookup";
import { offline } from "./static-query";

afterEach(() => vi.unstubAllGlobals());

it("loads static daily paper results with their fixed report/section and respects requested versions", async () => {
  const version = "a".repeat(64);
  const report = { day: "2026-12-29", sha256: version, sections: [{ blocks: [
    { kind: "entry", number: "P1", title: "FreeToken fixture", workId: "paper:2608.16157v1", paragraphs: [] },
  ] }] } as unknown as Report;
  const papers = dailyPaperRecords(report);
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    requests.push(input);
    const name = input.split("/").at(-1);
    if (!["topic.json", "pr.json", "papers.json"].includes(name!)) throw Error("Unexpected reader asset: " + input);
    return new Response(JSON.stringify(name === "papers.json" ? papers : {}), { headers: { "Content-Type": "application/json" } });
  }));
  const reader = { seed: { key: "paper-lookup-static-test", server: false } } as unknown as Publication;
  const query = (value: string) => offline(reader, { kind: "command", category: "topic", query: value, limit: 18 }, new AbortController().signal);
  expect(await query("https://arxiv.org/html/2608.16157v1#S4")).toMatchObject({ entries: [], papers });
  expect(await query("2608.16157v2")).toMatchObject({ papers: [] });
  expect(await query("2608.99999")).toMatchObject({ papers: [] });
  expect(requests.some(path => path.endsWith("papers.json"))).toBe(true);
});
