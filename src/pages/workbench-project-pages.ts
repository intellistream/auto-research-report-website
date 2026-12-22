import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentApiError, isAgentAbortError } from "./workbench-agent-contracts";
import { accessLoss } from "./workbench-library-preview";
import type { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import type { JudgmentPage, MatrixPage, WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem } from "./workbench-research-contracts";
import type { SkillRunInvalidation } from "./workbench-skill-runs-api";

type Kind = ProjectEvidenceItem["kind"] | "all";
type More = "cards" | "matrix" | "evidence";
type Clients = { evidence: WorkbenchProjectEvidenceApi; judgments: WorkbenchProjectJudgmentsApi };
type Page = {
  identity: string;
  evidence: ProjectEvidenceItem[];
  cursors: Partial<Record<Kind, string | null>>;
  judgments: FalsifiableJudgmentCard[];
  nextCard: string | null;
  matrix?: MatrixPage;
};
type Focus = { evidenceId?: string; judgmentId?: string };
type Intent = { part?: More; kind: Kind; focus?: Focus };
type Options = {
  clients: Clients;
  selected: readonly string[];
  projectId?: string | null;
  identity: string;
  available: boolean;
  onInvalidated: (notice: SkillRunInvalidation) => void;
  request: <T>(read: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  onEvidence: (items: readonly ProjectEvidenceItem[], complete: boolean) => void;
};
const limit = 24;
function merge<T extends { id: string }>(current: T[], incoming: T[]) {
  const values = new Map(current.map(item => [item.id, item]));
  for (const item of incoming) values.set(item.id, item);
  return [...values.values()];
}

// A write may invalidate dependencies on other rows. Restore only the part of
// the collection the user has opened, so an edit on page two keeps its peers.
async function windowOf<T>(count: number, read: (limit: number, cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>) {
  const items: T[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await read(Math.min(100, Math.max(limit, count - items.length)), cursor);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("Repeated project cursor");
    if (cursor) seen.add(cursor);
    if (!page.items.length) break;
  } while (cursor && items.length < count);
  return { items, nextCursor: cursor ?? null };
}

async function firstPage({ clients: { evidence, judgments }, identity, selected }: Options, project: string, signal: AbortSignal,
  previous?: Page, focus?: Focus): Promise<Page> {
  const [pins, cards, matrix] = await Promise.all([
    windowOf(previous?.evidence.length ?? 0, (limit, cursor) => evidence.list(project, { limit, cursor }, signal)),
    windowOf(previous?.judgments.length ?? 0, (limit, cursor) => judgments.list(project, { limit, cursor }, signal)),
    previous?.matrix && judgments.matrix(project, { includeHistory: true, limit }, signal),
  ]);
  // UUID order is unrelated to creation time. Check just-written and selected
  // pins outside the loaded window before reconciling the draft.
  if (pins.nextCursor) {
    const missing = new Set(selected);
    if (focus?.evidenceId) missing.add(focus.evidenceId);
    for (const pin of pins.items) missing.delete(pin.id);
    if (missing.size) pins.items.unshift(...await evidence.byIds(project, [...missing], signal));
  }
  if (focus?.judgmentId && cards.nextCursor && !cards.items.some(card => card.id === focus.judgmentId)) {
    cards.items.unshift(...(await judgments.list(project, { judgmentId: focus.judgmentId }, signal)).items);
  }
  return { identity, evidence: pins.items, cursors: { all: pins.nextCursor }, judgments: cards.items, nextCard: cards.nextCursor, matrix };
}

/** A collection read is local to one project, session and authorization generation. */
export function useProjectPages(options: Options) {
  const { clients, projectId, identity, available, request, onInvalidated } = options;
  const [page, setPage] = useState<Page>();
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<Intent>();
  const owner = useMemo(() => Symbol(), [identity, clients]);
  const active = useRef<Intent | null>(null);
  const current = page?.identity === identity ? page : undefined;
  const visible = useRef({ owner, available, current, options });
  useLayoutEffect(() => { visible.current = { owner, available, current, options }; });
  useLayoutEffect(() => {
    setPage(undefined); setFailure(undefined); setLoading(false);
    return () => { active.current = null; };
  }, [owner]);
  // A routine login check can pause reads without invalidating this view.
  // Resume the exact page once and ignore even a successful late response.
  useEffect(() => {
    const intent = active.current;
    if (!intent) return;
    if (!available) active.current = { ...intent };
    else {
      active.current = null;
      void load(intent.part, intent.kind, intent.focus);
    }
  }, [owner, available]);

  function deny(error: unknown) {
    const reason = accessLoss(error);
    if (reason || error instanceof AgentApiError && [403, 404, 410].includes(error.status)) {
      onInvalidated({ reason: reason ?? "not_found" });
      return true;
    }
    return false;
  }

  async function load(part?: More, kind: Kind = "all", focus?: Focus) {
    if (!projectId || visible.current.owner !== owner || (!focus && active.current)) return;
    const { current, options } = visible.current;
    if (part && !current) return;
    const token = { part, kind, focus };
    active.current = token; setLoading(true); setFailure(undefined);
    if (!visible.current.available) return;
    try {
      const result = await request(async signal => {
        if (!part || !current) return firstPage(options, projectId, signal, current, focus);
        if (part === "evidence") {
          const cursor = current.cursors[kind];
          if (cursor === null || !current.cursors.all) return current;
          const pins = await clients.evidence.list(projectId, { limit, cursor, kind: kind === "all" ? undefined : kind }, signal);
          if (cursor && pins.nextCursor === cursor) throw new Error("Repeated evidence cursor");
          return { ...current, evidence: merge(current.evidence, pins.items), cursors: { ...current.cursors, [kind]: pins.nextCursor } };
        }
        if (part === "cards") {
          if (!current.nextCard) return current;
          const cards = await clients.judgments.list(projectId, { limit, cursor: current.nextCard }, signal);
          if (cards.nextCursor === current.nextCard) throw new Error("Repeated card cursor");
          return { ...current, judgments: merge(current.judgments, cards.items), nextCard: cards.nextCursor };
        }
        const previous = current.matrix;
        if (previous?.nextCursor === null) return current;
        const matrix = await clients.judgments.matrix(projectId, { limit, includeHistory: true, cursor: previous?.nextCursor }, signal);
        if (previous && matrix.nextCursor === previous.nextCursor) throw new Error("Repeated comparison cursor");
        return { ...current, matrix: previous ? { ...matrix, items: [...previous.items, ...matrix.items],
          evidenceSections: { ...previous.evidenceSections, ...matrix.evidenceSections } } : matrix };
      });
      if (token !== active.current || visible.current.owner !== owner || !visible.current.available) return;
      setPage(result);
      if (!part || part === "evidence") options.onEvidence(result.evidence, !result.cursors.all);
    } catch (error) {
      if (token !== active.current || visible.current.owner !== owner || !visible.current.available || isAgentAbortError(error) || deny(error)) return;
      if (focus) setPage(undefined);
      setFailure(token);
    } finally {
      if (token === active.current && visible.current.available) { active.current = null; setLoading(false); }
    }
  }

  async function detail<T>(load: (project: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!projectId || !visible.current.available || visible.current.owner !== owner) throw new DOMException("Aborted", "AbortError");
    try {
      const result = await request(signal => load(projectId, signal));
      if (!visible.current.available || visible.current.owner !== owner) throw new DOMException("Aborted", "AbortError");
      return result;
    } catch (error) {
      if (visible.current.owner === owner && !isAgentAbortError(error)) deny(error);
      throw error;
    }
  }
  const history = (id: string, cursor?: string): Promise<JudgmentPage> =>
    detail(async (project, signal) => {
      const page = await clients.judgments.list(project, { judgmentId: id, limit, cursor, includeHistory: true }, signal);
      // An authorized listing hides revoked cards instead of disclosing their existence.
      if (!page.items.length) throw new AgentApiError("Unavailable revision", "not_found", 404);
      return page;
    });
  const resolveEvidence = (ids: readonly string[]) => detail((project, signal) => clients.evidence.byIds(project, ids, signal));
  const retry = failure && (() => { void load(failure.part, failure.kind, failure.focus); });
  return { current, loading, load, history, resolveEvidence, retry };
}
