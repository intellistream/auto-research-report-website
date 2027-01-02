// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter } from "react-router-dom";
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

function archiveFixture() {
  const version = "c".repeat(64);
  const days = ["2026-12-05", "2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"];
  const catalog: Catalog = {
    schemaVersion: 1,
    days: Object.fromEntries(days.map(day => [day, {
      current: version,
      versions: [{ sha256: version, counts: { upstream: 21, ascend: 0, papers: 0 }, path: `${day}/${version}/report.json` }],
    }])),
  };
  const entries = days.flatMap((day, dayIndex) => Array.from({ length: 21 }, (_, index) => ({
    day, version, stage: "decode", number: `V${index + 1}`,
    workId: `github:vllm-project/vllm#${dayIndex * 100 + index}`, title: "KV match",
  })));
  const totals = Object.fromEntries(days.map(day => [day, 21]));
  const reader = { seed: { key: "paging-boundary" }, catalog, headlines: new Map(), days } as unknown as Publication;
  return { reader, catalog, days, entries, totals };
}

it("keeps old cached archive responses without days or offset usable in both directions", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const { reader, catalog, days, entries, totals } = archiveFixture();
  queryReader.mockImplementation((query?: { offset: number }) => query ? {
    data: { entries: entries.slice(query.offset, query.offset + 80), total: entries.length, totals },
    error: undefined,
  } : undefined);
  render(<MemoryRouter initialEntries={["/reports?q=KV"]}>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>);
  expect(document.querySelectorAll(".archive-hits li")).toHaveLength(80);
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 80 }));
  expect(document.querySelectorAll(".archive-hits li")).toHaveLength(25);
  expect((screen.getByRole("button", { name: "下一页" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "上一页" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 0 }));
  expect(document.querySelectorAll(".archive-hits li")).toHaveLength(80);
});

it.each(["2026-12-04", "2026-12", "2026-12&repo=papers"])("keeps paper-only dates when a page day set exists for %s", async search => {
  const { reader, catalog, days, entries } = archiveFixture();
  const paperDay = days[1];
  catalog.days[paperDay].versions[0].counts = { upstream: 0, ascend: 0, papers: 2 };
  const matchingEntries = search.startsWith("2026-12-04") || search.includes("repo=papers") ? [] : entries.slice(0, 21);
  queryReader.mockReturnValue({ data: {
    entries: matchingEntries, days: matchingEntries.length ? [days[0]] : [],
    total: matchingEntries.length, totals: matchingEntries.length ? { [days[0]]: 21 } : {}, offset: 0,
  }, error: undefined });
  render(<MemoryRouter initialEntries={["/reports?q=" + search]}>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>);
  const expected = matchingEntries.length ? [days[0], paperDay] : [paperDay];
  expect([...document.querySelectorAll(".archive-story")].map(element => element.getAttribute("data-directory-item"))).toEqual(expected);
  expect(screen.getByRole("status").textContent).toContain(`${expected.length} 期`);
  expect(document.querySelector(".archive-pages")).toBeNull();
});

it.each(["stage=decode", "repo=vllm"])("does not add paper-only dates that fail %s", filter => {
  const { reader, catalog, days } = archiveFixture();
  catalog.days[days[1]].versions[0].counts = { upstream: 0, ascend: 0, papers: 2 };
  queryReader.mockReturnValue({ data: { entries: [], days: [], total: 0, totals: {}, offset: 0 }, error: undefined });
  render(<MemoryRouter initialEntries={["/reports?q=2026-12-04&" + filter]}>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>);
  expect(document.querySelectorAll(".archive-story")).toHaveLength(0);
});

it.each(["q=Other", "q=KV&stage=decode", "q=KV&repo=vllm", "q=KV&month=2026-12"])("resets paging when filters change to %s", async search => {
  Element.prototype.scrollIntoView = vi.fn();
  const { reader, catalog, days, entries, totals } = archiveFixture();
  queryReader.mockImplementation((query?: { offset: number }) => query ? { data: {
    entries: query.offset < 63 ? entries.slice(0, 63) : entries.slice(63),
    days: query.offset < 63 ? days.slice(0, 3) : days.slice(3),
    total: entries.length, totals, offset: query.offset < 63 ? 0 : 63,
  }, error: undefined } : undefined);
  render(<MemoryRouter initialEntries={["/reports?q=KV"]}>
    <Link to={"/reports?" + search}>更改筛选</Link>
    <Link to="/reports?q=KV">恢复筛选</Link>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 63 }));
  fireEvent.click(screen.getByRole("link", { name: "更改筛选" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 0 }));
  const latest = queryReader.mock.calls.at(-1)?.[0];
  const params = new URLSearchParams(search);
  expect(latest).toMatchObject({ query: params.get("q"), stage: params.get("stage") ?? "", repo: params.get("repo") ?? "", month: params.get("month") ?? "" });
  fireEvent.click(screen.getByRole("link", { name: "恢复筛选" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ query: "KV", stage: "", repo: "", month: "", offset: 0 }));
});

function mixedArchiveFixture() {
  const fixture = archiveFixture();
  const paperDay = "2026-12-06";
  const version = fixture.catalog.days[fixture.days[0]].current;
  fixture.catalog.days[paperDay] = {
    current: version,
    versions: [{ sha256: version, counts: { upstream: 0, ascend: 0, papers: 2 }, path: `${paperDay}/${version}/report.json` }],
  };
  fixture.days.unshift(paperDay);
  return { ...fixture, paperDay };
}

const visibleDays = () => [...document.querySelectorAll(".archive-story")]
  .map(element => element.getAttribute("data-directory-item"));
const resultStatus = () => document.querySelector(".archive-found")?.textContent;
const pagination = () => document.querySelector(".archive-pages")?.textContent ?? "";

it("restores paper-only dates after a whole-date page round trip and keeps all issue counts stable", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const { reader, catalog, days, entries, totals, paperDay } = mixedArchiveFixture();
  const engineeringDays = Object.keys(totals);
  queryReader.mockImplementation((query?: { offset: number }) => query ? { data: {
    entries: query.offset < 63 ? entries.slice(0, 63) : entries.slice(63),
    days: query.offset < 63 ? engineeringDays.slice(0, 3) : engineeringDays.slice(3),
    total: 105, totals, offset: query.offset < 63 ? 0 : 63,
  }, error: undefined } : undefined);
  render(<MemoryRouter initialEntries={["/reports?q=2026-12"]}>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>);
  expect(visibleDays()).toEqual([paperDay, ...engineeringDays.slice(0, 3)]);
  expect(resultStatus()).toContain("6 期");
  expect(pagination()).toContain("本页 4 期 · 共 6 期");
  expect(document.querySelectorAll(".archive-hits li")).toHaveLength(63);

  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(visibleDays()).toEqual(engineeringDays.slice(3)));
  expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 63 });
  expect(resultStatus()).toContain("6 期");
  expect(pagination()).toContain("本页 2 期 · 共 6 期");
  expect(document.querySelectorAll(".archive-hits li")).toHaveLength(42);

  fireEvent.click(screen.getByRole("button", { name: "上一页" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 62 }));
  expect(visibleDays()).toEqual([paperDay, ...engineeringDays.slice(0, 3)]);
  expect(resultStatus()).toContain("6 期");
  expect(pagination()).toContain("本页 4 期 · 共 6 期");
  expect((screen.getByRole("button", { name: "上一页" }) as HTMLButtonElement).disabled).toBe(true);
});

it.each(["q=KV", "q=2026-12&stage=decode", "q=2026-12&repo=vllm", "q=2026-12&month=2026-11"])("combines legacy responses, paper-only dates and filter resets for %s", async search => {
  Element.prototype.scrollIntoView = vi.fn();
  const { reader, catalog, days, entries, totals, paperDay } = mixedArchiveFixture();
  queryReader.mockImplementation((query?: { offset: number; month: string }) => query ? {
    data: {
      entries: query.month === "2026-11" ? [] : entries.slice(query.offset, query.offset + 80),
      total: query.month === "2026-11" ? 0 : 105,
      totals: query.month === "2026-11" ? {} : totals,
    }, error: undefined,
  } : undefined);
  render(<MemoryRouter initialEntries={["/reports?q=2026-12"]}>
    <Link to={"/reports?" + search}>更改筛选</Link>
    <Link to="/reports?q=2026-12">恢复筛选</Link>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>);
  expect(visibleDays()).toContain(paperDay);
  expect(resultStatus()).toContain("6 期");
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 80 }));
  expect(visibleDays()).not.toContain(paperDay);
  expect(resultStatus()).toContain("6 期");
  expect(document.querySelectorAll(".archive-hits li")).toHaveLength(25);
  fireEvent.click(screen.getByRole("button", { name: "上一页" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 0 }));
  expect(visibleDays()).toContain(paperDay);
  expect(resultStatus()).toContain("6 期");
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  fireEvent.click(screen.getByRole("link", { name: "更改筛选" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 0 }));
  expect(visibleDays()).not.toContain(paperDay);
  expect(screen.getByRole("status").textContent).toContain(search.includes("month=") ? "0 期" : "5 期");
  fireEvent.click(screen.getByRole("link", { name: "恢复筛选" }));
  await waitFor(() => expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ query: "2026-12", offset: 0 }));
  expect(visibleDays()).toContain(paperDay);
  expect(resultStatus()).toContain("6 期");
});

it("restores the paper-only first page when its normalized response arrives after loading", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const { reader, catalog, days, entries, totals, paperDay } = mixedArchiveFixture();
  const engineeringDays = Object.keys(totals);
  let pending = false;
  queryReader.mockImplementation((query?: { offset: number }) => !query || pending ? undefined : { data: {
    entries: query.offset < 63 ? entries.slice(0, 63) : entries.slice(63),
    days: query.offset < 63 ? engineeringDays.slice(0, 3) : engineeringDays.slice(3),
    total: 105, totals, offset: query.offset < 63 ? 0 : 63,
  }, error: undefined });
  const tree = () => <MemoryRouter initialEntries={["/reports?q=2026-12"]}>
    <ArchivePage reader={reader} catalog={catalog} days={days} />
  </MemoryRouter>;
  const view = render(tree());
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(visibleDays()).not.toContain(paperDay);
  pending = true;
  fireEvent.click(screen.getByRole("button", { name: "上一页" }));
  expect(queryReader.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 62 });
  expect(screen.getByRole("status", { name: "检索日报" })).toBeDefined();
  pending = false;
  view.rerender(tree());
  await waitFor(() => expect(visibleDays()).toEqual([paperDay, ...engineeringDays.slice(0, 3)]));
  expect(resultStatus()).toContain("6 期");
  expect(pagination()).toContain("本页 4 期 · 共 6 期");
  expect((screen.getByRole("button", { name: "上一页" }) as HTMLButtonElement).disabled).toBe(true);
});
