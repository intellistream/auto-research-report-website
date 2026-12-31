// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { Publication } from "../features/reader/snapshot";
import type { Catalog } from "../pages/report-preview-data";
import ArchivePage from "./ArchivePage";

const queryReader = vi.hoisted(() => vi.fn());
vi.mock("../features/reader/query", () => ({ useReaderQuery: queryReader }));

afterEach(() => {
  cleanup();
  queryReader.mockReset();
});

it("pages archive results by whole dates without repeating dates or breaking issue totals", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const version = "a".repeat(64);
  const days = ["2026-12-05", "2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"];
  const catalog: Catalog = {
    schemaVersion: 1,
    days: Object.fromEntries(days.map(day => [day, {
      current: version,
      versions: [{ sha256: version, counts: { upstream: 21, ascend: 0, papers: 0 }, path: `${day}/${version}/report.json` }],
    }])),
  };
  const totals = Object.fromEntries(days.map(day => [day, 21]));
  const entriesFor = (selected: string[]) => selected.flatMap((day, dayIndex) =>
    Array.from({ length: 21 }, (_, index) => ({
      day,
      version,
      stage: "decode",
      number: `V${index + 1}`,
      workId: `github:vllm-project/vllm#${dayIndex}${String(index).padStart(2, "0")}`,
      title: `KV hit ${day} ${index + 1}`,
    })),
  );
  const first = { entries: entriesFor(days.slice(0, 3)), days: days.slice(0, 3), totals, total: 105, offset: 0 };
  const second = { entries: entriesFor(days.slice(3)), days: days.slice(3), totals, total: 105, offset: 63 };
  queryReader.mockImplementation((query?: { offset: number }) =>
    query ? { data: query.offset < 63 ? first : second, error: undefined } : undefined);
  const reader = {
    seed: { key: "b".repeat(64) }, catalog, headlines: new Map(), days,
  } as unknown as Publication;

  render(<MemoryRouter initialEntries={["/reports?q=KV"]}>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>);
  await screen.findByText("5 期 · 105 条工程更新");
  const stories = () => [...document.querySelectorAll(".archive-story")]
    .map(element => element.getAttribute("data-directory-item"));
  const pager = () => document.querySelector(".archive-pages")?.textContent ?? "";
  const matchLabels = () => [...document.querySelectorAll(".archive-story strong")]
    .map(element => element.textContent ?? "");
  expect(stories()).toEqual(days.slice(0, 3));
  expect(matchLabels().every(label => label.includes("21 条匹配"))).toBe(true);
  expect(pager()).toContain("1–3 / 5 期");

  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(stories()).toEqual(days.slice(3)));
  expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "archive", offset: 63, limit: 80 });
  expect(matchLabels().every(label => label.includes("21 条匹配"))).toBe(true);
  expect(pager()).toContain("4–5 / 5 期");
  expect(new Set(stories()).size).toBe(2);

  fireEvent.click(screen.getByRole("button", { name: "上一页" }));
  await waitFor(() => expect(stories()).toEqual(days.slice(0, 3)));
  expect(pager()).toContain("1–3 / 5 期");
});
