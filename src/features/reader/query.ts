import { useEffect, useState } from "react";
import type { IndexedPR } from "../../pages/InferenceMap";
import type { IndexedChapter } from "../../pages/chapter-intros";
import type { TopicIndex } from "../../pages/TopicPages";
import type { CommandScope } from "./command-terms";
import { useJson } from "../../pages/report-preview-data";
import { publicResource, readyResource } from "./public-resource";
import { publication, revalidateReader, usePublication } from "./snapshot";
import type { PaperLookupRecord } from "./paper-lookup";

export type Scope = { source?: string; start?: string; end?: string; stage?: string; day?: string };
export type ReaderQuery = (
  | { kind: "evidence"; scope: Scope; query: string; offset: number; limit: number }
  | { kind: "archive"; repo: string; stage: string; month: string; query: string; offset: number; limit: number }
  | { kind: "command"; category: CommandScope; query: string; limit: number }
  | { kind: "topic"; id: string }
  | { kind: "page"; route: string }
);
export type Evidence = { entries: IndexedPR[]; total: number; chapter?: Omit<IndexedChapter, "workIds"> };
export type Archive = { entries: IndexedPR[]; days?: string[]; total: number; totals: Record<string, number>; offset?: number };
type Results = { evidence: Evidence; archive: Archive; command: { entries: IndexedPR[]; matches: string[]; papers?: PaperLookupRecord[] }; topic: TopicIndex; page: { version?: string } };
type Result<Q extends ReaderQuery> = Results[Q["kind"]];

const resourceKey = (key: string, query: ReaderQuery) => "reader:" + key + JSON.stringify(query);

export async function queryReader<Q extends ReaderQuery>(query: Q, signal: AbortSignal, key = publication()?.seed.key): Promise<Result<Q>> {
  const reader = publication();
  if (!reader || key !== reader.seed.key) throw Error("日报已更新，请重新加载。");
  if (query.kind === "page" && reader.seed.page?.[0] === query.route) {
    signal.throwIfAborted();
    return { version: reader.seed.page[1] } as Result<Q>;
  }
  return publicResource(resourceKey(key, query), signal, async signal => {
    if (!reader.seed.server) {
      const { offline } = await import("./static-query");
      return await offline(reader, query, signal) as Result<Q>;
    }
    const body = query.kind === "evidence" ? { ...query, scope: undefined, ...query.scope } : query;
    const response = await fetch("/api/reader/query", {
      signal, credentials: "omit", method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key, ...body }),
    });
    if (response.status === 409) {
      await revalidateReader(true);
      throw Error("日报已更新，请重新加载。");
    }
    if (!response.ok) throw Error(`检索暂不可用（HTTP ${response.status}）`);
    return response.json();
  });
}

function load<Q extends ReaderQuery>(path: string, signal: AbortSignal): Promise<Result<Q>> {
  const [key, query] = JSON.parse(path);
  return queryReader(query as Q, signal, key);
}

export function useReaderQuery<Q extends ReaderQuery>(query: Q | undefined, attempt = 0) {
  const reader = usePublication();
  const key = query && reader ? JSON.stringify([reader.seed.key, query]) : undefined;
  const cached = query && reader && !attempt ? readyResource<Result<Q>>(resourceKey(reader.seed.key, query)) : undefined;
  const typing = !cached && query && "query" in query && query.query.length > 0;
  const [ready, setReady] = useState(key);
  useEffect(() => {
    if (!typing) { setReady(key); return; }
    const timer = setTimeout(() => setReady(key), 120);
    return () => clearTimeout(timer);
  }, [key, typing]);
  const state = useJson<Result<Q>>(!typing || key === ready ? key : undefined, { attempt, load: load<Q> });
  return state ?? (cached ? { data: cached, error: undefined } : undefined);
}
