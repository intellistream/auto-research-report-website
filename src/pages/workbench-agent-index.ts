import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { localizedRequestMessage } from "./WorkbenchContentState";
import { isAgentAbortError } from "./workbench-agent-contracts";
import type { WorkbenchAgentApi, WorkspacePage } from "./workbench-agent-api";
import type { AgentWorkspaceAction, AgentWorkspaceState } from "./workbench-agent-state";

type Read = <T>(fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, contextual?: boolean) => Promise<T>;
export interface WorkspacePagination {
  hasMore: boolean;
  busy: boolean;
  error: string;
  more: () => void;
}

function mergeRows<T>(existing: T[], incoming: T[], key: (row: T) => string) {
  const rows = new Map(existing.map(item => [key(item), item]));
  for (const item of incoming) rows.set(key(item), item);
  return [...rows.values()];
}

// Keep one authorized set of projects for the sidebar, dialogs, drafts and
// composer. A search has an independent position and never advances the main
// cursor. A fresh index, login change or query invalidates outstanding pages.
export function useWorkspacePages(state: AgentWorkspaceState, current: RefObject<AgentWorkspaceState>,
  dispatch: (action: AgentWorkspaceAction) => void, api: WorkbenchAgentApi, available: boolean,
  version: number, login: unknown, request: Read): WorkspacePagination {
  const query = state.searchQuery.trim();
  const [search, setSearch] = useState<{ query: string; cursor: string | null }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const flight = useRef<AbortController | null>(null);
  const ready = available && !state.projectsLoading && !state.sessionsLoading && !state.projectsError && !state.sessionsError;
  const pageable = ready && !!state.indexCursor;
  const load = useCallback(async (term: string, after?: string) => {
    if (flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    const active = () => !controller.signal.aborted && current.current.searchQuery.trim() === term
      && !current.current.projectsLoading && !current.current.sessionsLoading;
    setBusy(true); setError("");
    try {
      let cursor = after, page: WorkspacePage, remaining = 4;
      // Bounded read-ahead for sparse matches. Each batch is independently
      // authorized and cancellable, including an entirely empty first page.
      do {
        const params = { ...(term && { search: term }), ...(cursor && { cursor }) };
        page = await request(signal => api.workspace(params, signal), controller.signal, false);
        if (!active()) return;
        if (page.nextCursor && page.nextCursor === cursor) throw new Error("Unchanged workspace cursor");
        cursor = page.nextCursor || undefined;
      } while (term && cursor && !page.projects.length && !page.sessions.length && --remaining > 0);
      const live = current.current;
      dispatch({ type: "PATCH", patch: {
        projects: mergeRows(live.projects, page.projects, p => p.id),
        sessions: mergeRows(live.sessions, page.sessions, s => s.sessionId),
        ...(!term && { indexCursor: page.nextCursor }),
      } });
      if (term) setSearch({ query: term, cursor: page.nextCursor });
    } catch (cause) {
      if (active() && !isAgentAbortError(cause)) setError(localizedRequestMessage(cause));
    } finally {
      if (flight.current === controller) { flight.current = null; setBusy(false); }
    }
  }, [api, current, dispatch, request]);

  useEffect(() => {
    setError(""); setSearch(undefined);
    const pending = !!query && pageable;
    setBusy(pending);
    const timeout = pending ? setTimeout(() => void load(query), 180) : undefined;
    return () => {
      clearTimeout(timeout);
      flight.current?.abort();
      flight.current = null;
    };
  }, [query, version, login, pageable, load]);

  const cursor = query ? (search?.query === query ? search.cursor : undefined) : state.indexCursor;
  return { busy, error, hasMore: pageable && (!!cursor || !!error), more: () => {
    if (pageable && !busy && (cursor || error)) void load(query, cursor || undefined);
  } };
}
