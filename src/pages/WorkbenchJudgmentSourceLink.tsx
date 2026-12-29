import type { JudgmentNote } from "./workbench-judgment-notes";
import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import type { LocalFileAnchor } from "./workbench-local-files-types";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";

export function judgmentFileAnchor(item: ProjectEvidenceItem): LocalFileAnchor | undefined {
  const { locator, pinnedRevision } = item;
  if (item.kind === "local_file" && item.sourceKey.startsWith("local_file:") && locator.locationId
    && locator.parseVersion === pinnedRevision) {
    return { fileId: item.sourceKey.slice(11), parseVersion: pinnedRevision, locationId: locator.locationId,
      ...(locator.page ? { useSegmentBounds: true as const, location: { kind: "pdf", page: locator.page } as const } : {}) };
  }
}
export function judgmentSourceHref(item: ProjectEvidenceItem): string | undefined {
  const { locator, pinnedRevision } = item;
  const identity = item.paperIdentity;
  if (item.kind === "arxiv" && identity.arxivId && /^(?:[0-9]{4}\.[0-9]{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/[0-9]{7})$/.test(identity.arxivId)
    && identity.version && pinnedRevision === "v" + identity.version) {
    return `https://arxiv.org/pdf/${identity.arxivId}v${identity.version}${locator.page ? "#page=" + locator.page : ""}`;
  }
}
export type VerifySource = (item: ProjectEvidenceItem | JudgmentNote, id: string, revision: number) => Promise<void>;
export const SourceVerification = createContext<VerifySource | undefined>(undefined);

export function JudgmentSourceLink({ item, onOriginal, judgmentId, revision }: {
  item: ProjectEvidenceItem; onOriginal?: (anchor: LocalFileAnchor) => void; judgmentId: string; revision: number;
}) {
  const page = item.locator.page ? `第 ${item.locator.page} 页` : "";
  const position = [page, item.locator.section || item.locator.locationId].filter(Boolean).join(" · ");
  const anchor = judgmentFileAnchor(item), href = judgmentSourceHref(item);
  const suffix = position ? " · " + position : "";
  if (!judgmentId || !revision || !(href || anchor && onOriginal)) return <small>原文回跳暂不可用{suffix}</small>;
  return <VerifiedSourceButton item={item} judgmentId={judgmentId} revision={revision} href={href}
    label={(href ? "打开固定版本原文" : "打开原文") + suffix} onOpen={anchor ? () => onOriginal?.(anchor) : undefined} />;
}

export function VerifiedSourceButton({ item, judgmentId, revision, href, label, onOpen }: {
  item: ProjectEvidenceItem | JudgmentNote; judgmentId: string; revision: number;
  label: string; href?: string; onOpen?: () => void;
}) {
  const verify = useContext(SourceVerification);
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setPending(false); setError("");
    return () => { request.current?.abort(); request.current = null; };
  }, [item, judgmentId, revision]);
  async function open() {
    if (!verify || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true); setError("");
    // Reserve a blank tab while the keyboard/click activation is still live.
    let tab: Window | null = null;
    const close = () => tab?.close();
    try {
      if (href) {
        tab = window.open("about:blank", "_blank");
        if (!tab) { setError("浏览器已阻止打开新标签页，请允许后重试。"); return; }
        tab.opener = null;
        controller.signal.addEventListener("abort", close);
      }
      await verify(item, judgmentId, revision);
      if (controller.signal.aborted) return;
      if (onOpen) onOpen();
      else if (href && tab && !tab.closed) {
        const link = tab.document.createElement("a");
        link.href = href;
        link.rel = "noopener noreferrer";
        link.click();
      }
    } catch {
      close();
      if (!controller.signal.aborted) setError("无法核实原文权限或版本，请刷新判断关系。");
    } finally {
      controller.signal.removeEventListener("abort", close);
      if (!controller.signal.aborted) { request.current = null; setPending(false); }
    }
  }
  return <><button type="button" disabled={!verify || pending} onClick={open}>{label}</button>
    {error && <small role="status">{error}</small>}</>;
}
