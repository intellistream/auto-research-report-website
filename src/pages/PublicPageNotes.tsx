import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import PublicNotesDrawer, { GuestNotesDrawer } from "./PublicNotesDrawer";
import type { PublicSelection, PublicSource } from "./public-content-source";
import type { PageDocument } from "./public-page-dom";
import { pageNoteSegments } from "./public-page-notes-range";

import { AnnotationBoundary, PublicNotesMarks } from "./ReaderAnnotations";
const nativeReader = "[data-reader-tools=native],[data-report-pointer]";

export type PageNotesDocument = {
  version: string;
  container: HTMLElement;
  content?: { source: PublicSource; doc: PageDocument };
};

export default function PublicPageNotes({ document: page, selection, onSelectionHandled }: {
  document: PageNotesDocument;
  selection: PublicSelection | null;
  onSelectionHandled: () => void;
}) {
  const { container, content, version } = page;
  const [requested, setRequested] = useState<string[] | null>(null);
  const [native, setNative] = useState(() => Boolean(container.querySelector(nativeReader)));
  const blocks = useMemo(() => new Map(content?.doc.blocks.map((block, i) => [`/blocks/${i}`, block.text])), [content?.doc]);
  const resolve = useCallback((selection: PublicSelection) =>
    content ? pageNoteSegments(container, content.doc, selection) : [], [container, content?.doc]);
  useEffect(() => {
    container.classList.add("public-page-notes-root");
    const detect = () => setNative(Boolean(container.querySelector(nativeReader)));
    detect();
    const observer = new MutationObserver(detect);
    observer.observe(container, {childList: true, subtree: true});
    return () => { observer.disconnect(); container.classList.remove("public-page-notes-root"); };
  }, [container]);

  if (native) return null;
  const host = container.matches("dialog,[role=dialog]") ? container : document.body;
  if (!content) return createPortal(<GuestNotesDrawer key={version} />, host);
  return <>
    {createPortal(<AnnotationBoundary>
      <PublicNotesMarks source={content.source} blocks={blocks} container={container} resolveSegments={resolve} onOpenNotes={setRequested} />
    </AnnotationBoundary>, container)}
    {createPortal(<PublicNotesDrawer key={version} source={content.source} selection={selection} onSelectionHandled={onSelectionHandled}
      requestedNotes={requested} onRequestedNotesHandled={() => setRequested(null)} />, host)}
  </>;
}
