import { publicJson, publicResource, readyResource } from "../features/reader/public-resource";
import { startTransition, useEffect, useState } from "react";

export type Part = { text: string; url?: string };
export type StructuredProse = { problem: string; method: string; effect_and_boundary: string };
export type Supplement = {
  kind: "paper_title" | "authors" | "affiliations" | "attribution_note" | "beginner_guide" | "experiment_setup";
  text: string; position: "before" | "after";
};
export type Entry = { kind: "entry"; number: string; title: string; workId?: string; paragraphs: Part[][];
  structured?: StructuredProse; supplements?: Supplement[]; source_links?: { label: string; url: string }[];
  needsReview?: boolean; provisionalLocation?: boolean; titlePending?: boolean; brief?: boolean;
  sourceReview?: SourceReview };
export type V2Entry = Entry & { workId: string; structured: StructuredProse; supplements: Supplement[];
  source_links: { label: string; url: string }[] };
export type Counts = { upstream: number; ascend: number; papers: number };
export type SourceReview = {
  reviewer: string; reviewedAt: string; status: "passed" | "corrected" | "unverified";
  summary: string; sources: string[]; headSha?: string;
};
type Block =
  | { kind: "paragraph"; parts: Part[]; chapterIntro?: boolean }
  | { kind: "group"; title: string }
  | Entry;
export const pipelineStatuses = {
  completed_program_checks: "程序检查通过",
  complete_with_pending: "含待核对条目",
  partial_draft: "部分完成",
  no_cards: "无入稿条目",
} as const;
type ReportBody = {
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
};
type Section<B> = { key: string; title: string; figure?: string; intro?: string; blocks: B[] };
export type LegacyReport = ReportBody & { schemaVersion?: 1; sections: Section<Block>[] };
export type StructuredReport = ReportBody & { schemaVersion: 2; sections: Section<Exclude<Block, Entry> | V2Entry>[] };
export type Report = LegacyReport | StructuredReport;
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
    if (parts[1] === "topic-index" && parts.length === 4) return hash.test(parts[2]) && /^[a-z0-9-]+\.json$/.test(parts[3]);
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

export async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const url = reportAsset(path);
  const cache = staticJsonFetchCache(url);
  // Use the page's HTTP/2 connection for sealed daily articles. Chrome otherwise
  // opens a separate anonymous connection on the first click into a report.
  const daily = cache === "default" && /^\d{4}-\d{2}-\d{2}\/[a-f0-9]{64}\/report\.json$/.test(path);
  return publicResource(url, signal, worker => publicJson<T>(url, worker, cache, daily ? "same-origin" : "omit"),
    cache === "default" ? 600_000 : 0);
}

export function canPrefetch() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !document.hidden && !connection?.saveData && !/2g$/.test(connection?.effectiveType ?? "");
}

export function useJson<T>(path: string | undefined, { attempt = 0, transition = false, load = readJson<T> } = {}) {
  const [state, setState] = useState<{ path: string; attempt: number; data?: T; error?: string }>();
  useEffect(() => {
    if (!path) {
      // Do not replay a previous failure while returning from the login route.
      setState(previous => previous?.error ? undefined : previous);
      return;
    }
    const controller = new AbortController();
    load(path, controller.signal)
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
  }, [path, attempt, transition, load]);
  if (state?.path === path && state?.attempt === attempt) return state;
  if (path && !attempt && load === readJson) {
    const data = readyResource<T>(reportAsset(path));
    if (data !== undefined) return { path, attempt, data, error: undefined };
  }
  return undefined;
}
