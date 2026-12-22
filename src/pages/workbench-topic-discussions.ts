import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkbenchSession } from "./WorkbenchSession";
import type { Session } from "./workbench-api";

export type Reaction = { emoji: string; mine: boolean; count: number };
export type ReactionUpdate = { id: string; reactions: Reaction[] };
export type Comment = { id: string; author: string; text: string; createdAt: string; reactions?: Reaction[] };
export type Marker = { anchor: string; count: number; head: string };
export type Thread = Marker & Partial<Comment>;
export type Posted = { id: string; thread: Marker };
type Preview = Comment & { anchor: string };
type Page<T> = { items: T[]; next: string | null; total?: number };
export const previewSize = 20;

const posted = "topic-comments-changed";
const reacted = "topic-comment-reactions";
export function discussionScope(source: string, member?: Session["member"]) {
  return JSON.stringify([source, member?.user_id, member?.authz_version]);
}
export function publishComment(scope: string, result: Posted) {
  window.dispatchEvent(new CustomEvent(posted, { detail: { scope, ...result } }));
}
export function publishReaction(scope: string, anchor: string, result: ReactionUpdate) {
  window.dispatchEvent(new CustomEvent(reacted, { detail: { scope, anchor, ...result } }));
}

function onReaction(scope: string, callback: (update: ReactionUpdate & { anchor: string }) => void) {
  const receive = (event: Event) => {
    const update = (event as CustomEvent<ReactionUpdate & { anchor: string; scope: string }>).detail;
    if (update.scope === scope) callback(update);
  };
  window.addEventListener(reacted, receive);
  return () => window.removeEventListener(reacted, receive);
}

// A source's markers and one discussion page use different cursor directions.
// Keep marker identity stable when reactions and previews change.
type Row = Marker | Comment;
function rowKey(row: Row) { return "anchor" in row ? row.anchor : row.id; }
function mergeRows<T extends Row>(old: T[], page: T[], append: boolean, replies: boolean) {
  if (!old.length) return page;
  const prior = new Map(old.map(item => [rowKey(item), item]));
  if (replies) {
    if (append) return [...new Map([...page, ...old].map(item => [rowKey(item), item])).values()];
    // A focus refresh must not drop older pages unless there is a gap.
    if (!page.some(item => prior.has(rowKey(item)))) return page;
  }
  for (const row of page) {
    const key = rowKey(row);
    const saved = prior.get(key);
    // Comments are append-only within one publication. A delayed marker read
    // (or an older retry receipt) can never undo an acknowledged reply.
    if (saved && "count" in saved && "count" in row && saved.count >= row.count) continue;
    prior.set(key, row);
  }
  return [...prior.values()];
}

function usePage<T extends Row>(source: string, enabled: boolean, anchor?: string) {
  const state = useWorkbenchSession();
  const api = state?.api, member = state?.session?.member;
  const scope = discussionScope(source, member);
  const key = JSON.stringify([scope,anchor]);
  const [page, setPage] = useState<Page<T> & { key: string }>();
  const latest = useRef(page);
  const [error, setError] = useState(false), [loading, setLoading] = useState(false);
  const action = useRef<(append: boolean) => void>(() => {});
  useEffect(() => {
    if (!enabled || !api || !member) return;
    let request: AbortController | undefined;
    let current = latest.current?.key === key ? latest.current : undefined;
    const update = (data: Page<T>) => {
      latest.current = current = { ...data,key };
      setPage(current);
    };
    const reactions = new Map<string,Reaction[]>();
    const read = async (append: boolean, force = false) => {
      const cursor = current?.next;
      if ((request && !force) || (append && !cursor)) return;
      request?.abort();
      const controller = request = new AbortController();
      const before = current;
      reactions.clear();
      const query = new URLSearchParams({ source });
      if (anchor) query.set("anchor", anchor);
      if (append && cursor) query.set(anchor ? "before" : "after", cursor);
      setLoading(true); setError(false);
      try {
        const result = await api.feedback<Page<T>>("topic-comments", "GET", undefined, undefined, query, controller.signal);
        if (controller.signal.aborted) return;
        if (!Array.isArray(result.items) || (result.next && cursor === result.next && append)) throw Error();
        const incoming = result.items.map(row => {
          const id = rowKey(row);
          return reactions.has(id) ? { ...row, reactions: reactions.get(id) } : row;
        });
        const rows = current?.items ?? [];
        const items = mergeRows(rows, incoming, append, !!anchor);
        const overlap = !append && anchor && rows.length && rowKey(rows[0]) === rowKey(items[0]) && items.length > incoming.length;
        const loaded = anchor ? 0 : items.reduce((sum, row) => sum + ("count" in row ? row.count : 0), 0);
        const total = anchor ? undefined : Math.max(loaded, result.total ?? 0, current?.total ?? 0);
        // Only short-circuit pagination if a fresh first page confirms a
        // complete local set. Later pages do not carry a fresh total.
        const complete = !anchor && !append && before === current && loaded === result.total;
        const next = complete ? null : overlap && current ? current.next : result.next;
        update({ items, next, total });
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (request === controller) { request = undefined; setLoading(false); }
      }
    };
    const onPosted = (event: Event) => {
      const change = (event as CustomEvent<Posted & { scope: string }>).detail;
      if (scope !== change.scope) return;
      if (anchor) {
        if (anchor === change.thread.anchor) void read(false, true);
      } else {
        const row = change.thread as T;
        const rows = current?.items ?? [];
        const prior = rows.find(item => rowKey(item) === change.thread.anchor);
        if (prior && "count" in prior && prior.count >= change.thread.count) return;
        const previous = prior && "count" in prior ? prior.count : 0;
        const added = !prior && current?.next ? 1 : change.thread.count - previous;
        const total = (current?.total ?? 0) + added;
        update({ items: mergeRows(rows, [row], true, false), next: current?.next ?? null, total });
      }
    };
    const unsubscribe = anchor ? onReaction(scope, change => {
      if (change.anchor !== anchor) return;
      if (request) reactions.set(change.id, change.reactions);
      if (!current) return;
      update({ ...current, items: current.items.map(row => rowKey(row) === change.id
        ? { ...row, reactions: change.reactions } : row) });
    }) : undefined;
    const focus = () => { if (!document.hidden) void read(false); };
    action.current = append => { void read(append); };
    void read(false);
    window.addEventListener(posted, onPosted);
    window.addEventListener("focus",focus);
    return () => {
      request?.abort();
      action.current = () => {};
      unsubscribe?.();
      window.removeEventListener(posted,onPosted);
      window.removeEventListener("focus",focus);
    };
  }, [source, scope, key, api, enabled, !!member, anchor]);
  const current = page?.key === key && member && enabled ? page : undefined;
  const more = useCallback(() => action.current(true), []);
  const retry = useCallback(() => action.current(false), []);
  return { items: current?.items ?? [], total: current?.total, loading, error,
    retry, more: current?.next ? more : null };
}

export function useTopicThreads(source: string, showMarks = true) {
  const page = usePage<Marker>(source,true);
  const { loading, more, error } = page;
  // Only lightweight anchors are needed for full-document underlines.
  // Yield between batches and stop in a hidden tab or when marks are muted.
  useEffect(() => {
    if (!more || loading || error || !showMarks) return;
    let timer: number | undefined;
    function resume() {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => more?.(), 350);
    }
    resume();
    document.addEventListener("visibilitychange",resume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",resume);
    };
  }, [loading, more, error, showMarks, page.items]);
  return page;
}
export function useReplies(source: string, active: boolean, anchor: string) {
  return usePage<Comment>(source,active,anchor);
}

export function usePreviews(source: string, heads: string[]) {
  const state = useWorkbenchSession();
  const api = state?.api, member = state?.session?.member;
  const scope = discussionScope(source, member);
  const ids = heads.join(",");
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ scope: string; rows: Map<string,Preview> }>();
  const [error, setError] = useState(false), [loading,setLoading] = useState(false);
  const cache = useRef(new Map<string,Preview>());
  useEffect(() => {
    cache.current.clear();
    setSnapshot(undefined);
    setError(false);
    setLoading(false);
  }, [scope, !!ids]);
  useEffect(() => {
    if (!ids || !api || !member) return;
    const wanted = new Set(ids.split(","));
    const rows = cache.current;
    for (const id of rows.keys()) if (!wanted.has(id)) rows.delete(id);
    const publish = () => setSnapshot({scope,rows:new Map(rows)});
    const changes = new Map<string,Reaction[]>();
    let request: AbortController | undefined;
    const unsubscribe = onReaction(scope, update => {
      if (!wanted.has(update.id)) return;
      if (request) changes.set(update.id, update.reactions);
      const row = rows.get(update.id);
      if (row) { rows.set(row.id,{...row,reactions:update.reactions}); publish(); }
    });
    const read = async (refresh: boolean) => {
      if (request) return;
      const missing = [...wanted].filter((id, i) => !rows.has(id) || (refresh && i < previewSize));
      if (!missing.length) { setLoading(false); setError(false); return; }
      const controller = request = new AbortController();
      changes.clear();
      setError(false); setLoading(true);
      try {
        for (let i = 0; i < missing.length; i += previewSize) {
          const batch = missing.slice(i,i + previewSize);
          const query = new URLSearchParams({ source });
          batch.forEach(id => query.append("head",id));
          const result = await api.feedback<Page<Preview>>("topic-comments", "GET", undefined, undefined, query, controller.signal);
          if (controller.signal.aborted) return;
          if (!Array.isArray(result.items) || result.items.length !== batch.length || result.items.some((item,index) => item.id !== batch[index])) throw Error();
          for (const row of result.items) rows.set(row.id, changes.has(row.id) ? { ...row, reactions: changes.get(row.id) } : row);
          publish();
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) { request = undefined; setLoading(false); }
      }
    };
    const focus = () => { if (!document.hidden) void read(true); };
    void read(false);
    window.addEventListener("focus",focus);
    return () => { request?.abort(); unsubscribe(); window.removeEventListener("focus",focus); };
  }, [api, source, ids, scope, !!member, revision]);
  return { rows: snapshot?.scope === scope ? snapshot.rows : undefined, loading, error, retry: () => { cache.current.clear(); setRevision(n => n + 1); } };
}
