import { useEffect, useRef } from "react";
import { canPrefetch, readJson } from "./report-preview-data";
import { publication } from "../features/reader/snapshot";
import { DailyReportReader } from "./reader-pages";

// One speculative report per tab. A reader that already subscribed to this
// revision keeps its own request alive when the cursor moves to another story.
let warming: { path: string; controller: AbortController } | undefined;
export function warmReport(day: string, revision?: string | null) {
  const reader = publication();
  if (!reader || !canPrefetch()) return;
  DailyReportReader.preload();
  const issue = reader.catalog.days[day === "latest" ? reader.days[0] : day];
  const path = issue?.versions.find(v => v.sha256 === (revision ?? issue.current))?.path;
  if (!path || warming?.path === path) return;
  warming?.controller.abort();
  const controller = new AbortController();
  warming = { path, controller };
  void readJson(path, controller.signal).catch(() => {}).finally(() => {
    if (warming?.controller === controller) warming = undefined;
  });
}

export function warmLinkedReport(target: HTMLElement) {
  if (!(target instanceof HTMLAnchorElement)) return;
  const location = target.hash.startsWith("#/") ? new URL(target.hash.slice(1), target.origin) : target;
  const day = /^\/reports\/(latest|\d{4}-\d\d-\d\d)$/.exec(location.pathname)?.[1];
  if (day) warmReport(day, new URLSearchParams(location.search).get("version"));
}

// Avoid downloading readers while the pointer just passes over a list.
export function useReaderIntent(load: (target: HTMLElement) => void) {
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, [load]);
  const preload = (event: React.SyntheticEvent<HTMLElement>) => {
    cancel();
    if (canPrefetch()) load(event.currentTarget);
  };
  return {
    onFocus: preload,
    onPointerDown: preload,
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse" || !canPrefetch()) return;
      cancel();
      const target = event.currentTarget;
      timer.current = window.setTimeout(() => load(target), 85);
    },
    onPointerLeave: cancel,
    onBlur: cancel,
  };
}
