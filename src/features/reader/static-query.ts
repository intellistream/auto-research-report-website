// The static mirror has no API. These files are not requested by the main site.
import type { IndexedPR } from "../../pages/InferenceMap";
import type { IndexedChapter } from "../../pages/chapter-intros";
import { uniquePRs } from "../../pages/ReportTrends";
import { normalizeTerms, sources } from "../../navigation-terms";
import labels from "../../inference-stages.json";
import type { Publication } from "./snapshot";
import type { ReaderQuery } from "./query";
import { publicJson, publicResource } from "./public-resource";
import { matchCommandPR } from "./search";
import { matchTerms, termGroups } from "./command-terms";
import { lookupPapers, type PaperLookupRecord } from "./paper-lookup";

export async function offline(reader: Publication, query: ReaderQuery, signal: AbortSignal) {
  const base = import.meta.env.BASE_URL;
  const read = <T>(name: string) => publicResource<T>(name, signal, s => publicJson(base + name, s), 600_000);
  const folder = "reader/" + reader.seed.key + "/";
  if (query.kind === "page") {
    const pages = await read<Record<string, string>>("feedback-pages/index.json");
    return { version: Object.hasOwn(pages, query.route) ? pages[query.route] : undefined };
  }
  if (query.kind === "topic") return read("word-reports/topic-index/" + reader.seed.topicBatch + "/" + query.id + ".json");
  const text = normalizeTerms(query.query.trim()).replace(/^#\s*/, "");
  if (query.kind === "command") {
    const wantPR = query.category === "all" || query.category === "pr";
    const limit = Math.min(40, query.limit);
    if (!query.query.trim()) {
      const recent = wantPR ? await read<IndexedPR[]>(folder + "recent.json") : [];
      return { matches: [], entries: recent.slice(0, limit) };
    }
    const [terms, rows, paperRows] = await Promise.all([
      Promise.all(termGroups(query.category).map(async group =>
        [group, await read<Record<string, string>>(folder + group + ".json")] as const)),
      wantPR ? read<IndexedPR[]>(folder + "observations.json") : undefined,
      query.category === "all" || query.category === "topic" ? read<PaperLookupRecord[]>(folder + "papers.json") : undefined,
    ]);
    const papers = paperRows ? lookupPapers(paperRows, query.query).slice(0, limit) : [];
    const matches = matchTerms(Object.fromEntries(terms), query.query, query.category);
    if (!rows) return { matches, entries: [], papers };
    const aliases = new Map<string, IndexedPR[]>();
    for (const row of rows) {
      const group = aliases.get(row.workId);
      if (group) group.push(row);
      else aliases.set(row.workId, [row]);
    }
    return { matches, entries: uniquePRs(rows).filter(e => matchCommandPR(e, text, aliases.get(e.workId))).slice(0, limit), papers };
  }
  const rows = await read<IndexedPR[]>(folder + "observations.json");
  const { offset, limit } = query;
  if (query.kind === "evidence") {
    const { day, start, end, source, stage } = query.scope;
    const within = (date: string) => (!day || date === day) && (!start || date >= start) && (!end || date <= end);
    const entries = uniquePRs(rows.filter(e => within(e.day) && (!source || e.workId.startsWith(source + "#"))))
      .filter(e => (!stage || e.stage === stage) && normalizeTerms(e.title + " " + e.workId).includes(text));
    const chapters = stage ? await read<Omit<IndexedChapter, "workIds">[]>(folder + "chapters.json") : [];
    const chapter = chapters.find(c => c.stage === stage && within(c.day) &&
      (!source || (c.sources.length === 1 && c.sources[0] === source)));
    return { entries: entries.slice(offset, offset + limit), total: entries.length, chapter };
  }
  const totals: Record<string, number> = {};
  const byDay = new Map<string, IndexedPR[]>();
  const repo = query.repo === "vllm" || query.repo === "ascend" ? sources[query.repo].workId : "";
  for (const e of rows) {
    if (query.month && !e.day.startsWith(query.month)) continue;
    if (repo && !e.workId.startsWith(repo + "#")) continue;
    const record = reader.catalog.days[e.day];
    if (query.repo === "papers" && !record.versions.find(v => v.sha256 === record.current)?.counts.papers) continue;
    if (query.stage && query.stage !== e.stage) continue;
    if (text && !e.day.includes(text) && !normalizeTerms(
      [e.title, e.originalTitle, e.searchText, e.workId.split("#").at(-1), e.number, labels[e.stage as keyof typeof labels]].join(" "),
    ).includes(text)) continue;
    const group = byDay.get(e.day) ?? [];
    group.push(e);
    byDay.set(e.day, group);
  }
  const groups = [...byDay.entries()].sort(([a], [b]) => b.localeCompare(a));
  let total = 0;
  for (const [day, group] of groups) {
    totals[day] = group.length;
    total += group.length;
  }
  // Pages keep every date's matches together so a date never repeats on the next page.
  let start = 0, index = 0;
  let pageDays: string[] = [], pageEntries: IndexedPR[] = [], pageOffset = total;
  while (index < groups.length) {
    const pickedDays: string[] = [], pickedEntries: IndexedPR[] = [];
    while (index < groups.length && (!pickedDays.length || pickedEntries.length + groups[index][1].length <= limit)) {
      const [day, group] = groups[index];
      pickedDays.push(day);
      pickedEntries.push(...group);
      index++;
    }
    if (offset < start + pickedEntries.length) {
      pageDays = pickedDays;
      pageEntries = pickedEntries;
      pageOffset = start;
      break;
    }
    start += pickedEntries.length;
  }
  return { entries: pageEntries, days: pageDays, total, totals, offset: pageOffset };
}
