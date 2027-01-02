import { afterEach, expect, it, vi } from "vitest";
import type { Publication } from "./snapshot";
import { offline } from "./static-query";

afterEach(() => vi.unstubAllGlobals());

type ArchiveResult = {
  entries: { day: string; workId: string }[];
  days: string[];
  total: number;
  totals: Record<string, number>;
  offset: number;
};

it("groups offline archive pages by whole dates and keeps issue totals consistent", async () => {
  const version = "a".repeat(64);
  const days = ["2026-12-05", "2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"];
  const rows = days.flatMap((day, dayIndex) =>
    Array.from({ length: 21 }, (_, index) => ({
      day,
      version,
      stage: "decode",
      number: `V${index + 1}`,
      workId: `github:vllm-project/vllm#${dayIndex}${String(index).padStart(2, "0")}`,
      title: "KV match",
    })),
  );
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (!input.endsWith("/observations.json")) throw Error("Unexpected reader asset: " + input);
    return Response.json(rows);
  }));
  const catalog = {
    schemaVersion: 1,
    days: Object.fromEntries(days.map(day => [day, {
      current: version,
      versions: [{ sha256: version, counts: { upstream: 21, ascend: 0, papers: 0 }, path: `${day}/${version}/report.json` }],
    }])),
  };
  const reader = {
    seed: { key: "archive-static-pagination-test", server: false },
    catalog,
    headlines: new Map(),
    days,
  } as unknown as Publication;
  const query = async (offset: number) => await offline(reader, {
    kind: "archive", repo: "", stage: "", month: "", query: "KV", offset, limit: 80,
  }, new AbortController().signal) as ArchiveResult;

  const totals = Object.fromEntries(days.map(day => [day, 21]));
  const first = await query(0);
  expect(first).toMatchObject({ total: 105, totals, days: days.slice(0, 3), offset: 0 });
  expect(first.entries).toHaveLength(63);
  expect(new Set(first.entries.map(entry => entry.day))).toEqual(new Set(days.slice(0, 3)));

  const second = await query(first.offset + first.entries.length);
  expect(second).toMatchObject({ total: 105, totals, days: days.slice(3), offset: 63 });
  expect(second.entries).toHaveLength(42);
  expect(second.days.filter(day => first.days.includes(day))).toEqual([]);
  expect(new Set([...first.days, ...second.days])).toEqual(new Set(Object.keys(totals)));
  expect((await query(second.offset + second.entries.length)).entries).toEqual([]);
});

it("keeps an oversized date on one offline page and normalizes offsets inside it", async () => {
  const day = "2026-12-29", version = "d".repeat(64);
  const rows = Array.from({ length: 128 }, (_, index) => ({
    day, version, stage: "decode", number: `V${index + 1}`,
    workId: `github:vllm-project/vllm#${index}`, title: "oversized match",
  }));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(rows)));
  const reader = {
    seed: { key: "archive-oversized-date", server: false },
    catalog: { schemaVersion: 1, days: { [day]: { current: version, versions: [{ sha256: version, counts: { upstream: 128, ascend: 0, papers: 0 } }] } } },
    headlines: new Map(), days: [day],
  } as unknown as Publication;
  const query = async (offset: number) => await offline(reader, {
    kind: "archive", repo: "", stage: "", month: "", query: "oversized", offset, limit: 80,
  }, new AbortController().signal) as ArchiveResult;
  const first = await query(0);
  expect(first).toMatchObject({ days: [day], offset: 0, total: 128, totals: { [day]: 128 } });
  expect(first.entries).toHaveLength(128);
  expect(await query(80)).toEqual(first);
  expect(await query(128)).toMatchObject({ days: [], entries: [], offset: 128, total: 128 });
});

it("returns a safe empty engineering page for a paper-only catalog date", async () => {
  const day = "2026-12-29", version = "e".repeat(64);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  const reader = {
    seed: { key: "archive-paper-only-date", server: false },
    catalog: { schemaVersion: 1, days: { [day]: { current: version, versions: [{ sha256: version, counts: { upstream: 0, ascend: 0, papers: 2 } }] } } },
    headlines: new Map(), days: [day],
  } as unknown as Publication;
  const result = await offline(reader, {
    kind: "archive", repo: "papers", stage: "", month: "", query: day, offset: 0, limit: 80,
  }, new AbortController().signal);
  expect(result).toEqual({ entries: [], days: [], total: 0, totals: {}, offset: 0 });
});
