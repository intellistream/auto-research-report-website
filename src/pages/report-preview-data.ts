import { startTransition, useEffect, useRef, useState } from "react";

type Part = { text: string; url?: string };
export type Counts = { upstream: number; ascend: number; papers: number };
export type SourceReview = {
  reviewer: string; reviewedAt: string; status: "passed" | "corrected" | "unverified";
  summary: string; sources: string[]; headSha?: string;
};
type Block =
  | { kind: "paragraph"; parts: Part[]; chapterIntro?: boolean }
  | { kind: "group"; title: string }
  | { kind: "entry"; number: string; title: string; workId?: string; paragraphs: Part[][];
      needsReview?: boolean; provisionalLocation?: boolean; titlePending?: boolean; brief?: boolean;
      sourceReview?: SourceReview };
export const pipelineStatuses = {
  completed_program_checks: "程序检查通过",
  complete_with_pending: "含待核对条目",
  partial_draft: "部分完成",
  no_cards: "无入稿条目",
} as const;
export type Report = {
  title: string;
  day: string;
  sha256: string;
  intro: Part[][];
  original?: string;
  originalName?: string;
  pipelineStatus?: keyof typeof pipelineStatuses;
  publicationStatus?: "preview" | "reviewed";
  sourceReview?: { parentVersion: string; reviewer: string; reviewedAt: string;
    counts: Partial<Record<SourceReview["status"], number>> };
  counts: Counts;
  warnings: string[];
  sections: { key: string; title: string; figure?: string; intro?: string; blocks: Block[] }[];
};
export type Version = { sha256: string; path: string; counts: Counts };
export type Catalog = {
  schemaVersion: 1;
  days: Record<string, { current: string; versions: Version[] }>;
};

export const localReports = import.meta.env.DEV && ["docx", "pipeline"].includes(import.meta.env.MODE);
export const historyArchive = "https://github.com/intellistream/auto-research-report-website/releases/download/word-report-preview-20261023-20261108/20261023-20261108.zip";

export function reportAsset(path: string) {
  return import.meta.env.BASE_URL + (localReports ? "" : "word-reports/") + path;
}

export function isImmutableReportOrBundlePath(input: string, baseUrl: string = import.meta.env.BASE_URL): boolean {
  if (typeof input !== "string" || !input || /[\\?#\u0000-\u0020\u007f]/.test(input)
    || input.includes("..") || /%(?:2e|2f|5c)/i.test(input) || /(?:^|\/)\.(?:\/|$)/.test(input)) return false;

  let pathname = input;
  if (/^https?:\/\//i.test(input)) {
    try {
      const url = new URL(input);
      if (url.search || url.hash) return false;
      pathname = url.pathname;
    } catch { return false; }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(input)) return false;

  const base = "/" + (baseUrl || "/").replace(/^\/+|\/+$/g, "");
  const normalizedBase = base.endsWith("/") ? base : base + "/";
  let relative = pathname;
  if (pathname.startsWith("/")) {
    if (!pathname.startsWith(normalizedBase)) return false;
    relative = pathname.slice(normalizedBase.length);
  }
  const parts = relative.split("/");
  if (parts.some(part => !part || part.startsWith(".") || !/^[A-Za-z0-9._-]+$/.test(part))) return false;
  const hash = /^[a-f0-9]{64}$/;
  if (parts[0] === "word-reports") {
    if (parts.length >= 4 && /^\d{4}-\d{2}-\d{2}$/.test(parts[1]) && hash.test(parts[2])) {
      const date = new Date(`${parts[1]}T00:00:00.000Z`);
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === parts[1];
    }
    return parts.length >= 5 && ["topic-papers", "topic-reports"].includes(parts[1])
      && /^[a-z0-9][a-z0-9-]*$/.test(parts[2]) && hash.test(parts[3]);
  }
  return parts.length >= 4 && parts[0] === "group-research" && parts[1] === "versions" && hash.test(parts[2]);
}

export function staticJsonFetchCache(input: string, baseUrl: string = import.meta.env.BASE_URL): RequestCache {
  return isImmutableReportOrBundlePath(input, baseUrl) ? "default" : "no-cache";
}

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const url = reportAsset(path);
  const response = await fetch(url, { signal, cache: staticJsonFetchCache(url) });
  if (!response.ok) throw new Error(`无法读取 ${path}（HTTP ${response.status}）`);
  return response.json();
}

export function canPrefetch() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return !document.hidden && !connection?.saveData;
}

export function useJson<T>(path: string | undefined, { attempt = 0, transition = false, prepareOnly = false } = {}) {
  const [state, setState] = useState<{ path: string; attempt: number; data?: T; error?: string }>();
  // Only the next navigation in this hook can consume a speculative request.
  const prepared = useRef<{ request: Promise<T>; controller: AbortController } | undefined>(undefined);
  useEffect(() => () => {
    prepared.current?.controller.abort();
    prepared.current = undefined;
  }, [path]);
  useEffect(() => {
    if (!path) return;
    if (prepareOnly) {
      setState(undefined);
      if (!canPrefetch()) return;
      // Give the directory first paint priority. Never hold a mutable index indefinitely.
      const timer = window.setTimeout(() => {
        const controller = new AbortController();
        const request = readJson<T>(path, controller.signal);
        prepared.current = { request, controller };
        void request.catch(() => {
          if (prepared.current?.request === request) prepared.current = undefined;
        });
      }, 200);
      const expiry = window.setTimeout(() => {
        prepared.current?.controller.abort();
        prepared.current = undefined;
      }, 15000);
      return () => { window.clearTimeout(timer); window.clearTimeout(expiry); };
    }
    const warm = prepared.current;
    prepared.current = undefined;
    const controller = warm?.controller ?? new AbortController();
    const fetchNow = () => readJson<T>(path, controller.signal);
    const request = warm ? warm.request.catch(error => {
      if (controller.signal.aborted) throw error;
      return fetchNow();
    }) : fetchNow();
    request
      .then((data) => {
        if (controller.signal.aborted) return;
        // Only defer the arriving data. Leaving a route must clear its index immediately.
        const publish = () => setState({ path, attempt, data });
        if (transition) startTransition(publish);
        else publish();
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setState({ path, attempt, error: error.message });
      });
    return () => controller.abort();
  }, [path, attempt, transition, prepareOnly]);
  return !prepareOnly && state?.path === path && state?.attempt === attempt ? state : undefined;
}
