import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NotebookPen } from "lucide-react";
import { sourceIdentity, resolvePublicSelection, type PublicSource, type PublicProjection, type PublicSelection } from "./public-content-source";
import { textNodesRange, type NoteMarkSegment } from "./public-selection-range";
import { useWorkbenchSession } from "./WorkbenchSession";
import WorkbenchTopicSelection, { type NoteDrafts } from "./WorkbenchTopicSelection";
import WorkbenchCommentPanel from "./WorkbenchCommentPanel";
import { useTopicThreads } from "./workbench-topic-discussions";
import type { CommentDraft } from "./WorkbenchTopicCommentForm";
import type { PublicNoteView } from "./public-notes-model";

type Props = {
  notes: PublicNoteView[];
  container: HTMLElement;
  source: PublicSource;
  blocks: PublicProjection;
  segmentsFor: (selection: PublicSelection) => NoteMarkSegment[];
};

export default function WorkbenchTopicCommentMarks({ container, source, blocks, segmentsFor, notes }: Props) {
  const identity = sourceIdentity(source);
  const dialog = container.closest('dialog[open], [role="dialog"][aria-modal="true"]');
  const [panel, setPanel] = useState(false);
  const [discussion, setDiscussion] = useState<PublicSelection>();
  const [sending, setSending] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [hidden, setHidden] = useState(false);
  const comments = useTopicThreads(identity, !hidden);
  const threads = comments.items;
  const drafts = useRef(new Map<string, CommentDraft>()).current;
  const [active, setActive] = useState<string>();
  const [savingNote, setSavingNote] = useState(false);
  // PublicNotesMarks keys this instance by document version, user and authz version.
  const noteDrafts = useRef<NoteDrafts>(new Map()).current;
  const onClearMemory = useWorkbenchSession()?.onClearMemory;
  useLayoutEffect(() => onClearMemory?.(() => {
    drafts.clear();
    setDiscussion(undefined);
    setPanel(false);
    noteDrafts.clear();
    setActive(undefined);
  }), [onClearMemory, noteDrafts, drafts]);

  function closePanel() {
    setPanel(false);
    setDiscussion(undefined);
    setUnavailable(false);
  }

  function discuss(selection: PublicSelection) {
    if (savingNote || sending) return;
    setHidden(false);
    // Each activation must reposition the reader, even if this thread is already open.
    setDiscussion({ ...selection });
  }

  // Re-measure after the rail has taken its space. Never select arbitrary matching
  // text or change the browser selection (which would reopen the authoring toolbar).
  useLayoutEffect(() => {
    if (!discussion) return;
    const frame = requestAnimationFrame(() => {
      try {
        const parts = segmentsFor(discussion);
        if (!parts.length) throw Error();
        let expanded = false;
        for (const { block } of parts) {
          for (let node: HTMLElement | null = block; node && node !== container; node = node.parentElement) {
            if (node instanceof HTMLDetailsElement && !node.open) { node.open = true; expanded = true; }
          }
        }
        const first = parts[0];
        const range = textNodesRange(first.nodes, first.start, first.end);
        if (!range || !range.getClientRects().length) throw Error();
        first.block.scrollIntoView({ block: "center", behavior: "instant" });
        const line = range.getClientRects()[0];
        if (!dialog) {
          const mobile = window.matchMedia("(max-width: 900px)").matches;
          const target = (mobile ? window.innerHeight * .46 : window.innerHeight) / 2 + 28;
          window.scrollBy({ top: line.top - target, behavior: "instant" });
        }
        setUnavailable(false);
        if (expanded) setRevision(n => n + 1);
      } catch { setUnavailable(true); }
    });
    return () => cancelAnimationFrame(frame);
  }, [discussion, container, dialog, segmentsFor]);
  const annotations = useMemo(() => {
    const groups = new Map<string, PublicNoteView[]>();
    for (const note of notes) {
      if (note.dailyReportId !== identity) continue;
      const group = groups.get(note.anchor) ?? [];
      group.push(note);
      groups.set(note.anchor, group);
    }
    const privateNotes = [...groups].map(([anchor, group]) => ({
      key: "note:" + anchor, anchor, notes: group, count: group.length,
    }));
    const comments = hidden ? [] : threads.map(thread => ({
      ...thread, key: "comment:" + thread.anchor, notes: null,
    }));
    return [...privateNotes, ...comments];
  }, [notes, threads, hidden, identity]);
  const layer = useRef<HTMLDivElement>(null);
  const [revision, setRevision] = useState(0);

  useLayoutEffect(() => {
    if (!annotations.length) return;
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; setRevision(n => n + 1); });
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    observer?.observe(container);
    const mutations = new MutationObserver(records => {
      if (records.some(({ target }) => !layer.current?.contains(target) &&
        !(target instanceof Element ? target : target.parentElement)?.closest('[data-selection-ignore="true"]'))) schedule();
    });
    mutations.observe(container, { childList: true, subtree: true, characterData: true, attributeFilter: ["hidden"] });
    document.addEventListener('toggle', schedule, true);
    window.addEventListener("resize", schedule);
    container.addEventListener("scroll", schedule, true);
    document.fonts?.addEventListener("loadingdone", schedule);
    return () => {
      observer?.disconnect();
      mutations.disconnect();
      document.removeEventListener('toggle', schedule, true);
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      container.removeEventListener("scroll", schedule, true);
      document.fonts?.removeEventListener("loadingdone", schedule);
    };
  }, [container, annotations.length]);

  // Replay only a verified quote from this exact version. Overlay rectangles
  // keep the original text nodes intact for selection and private-note anchors.
  const marks = useMemo(() => {
    if (!layer.current || typeof Range.prototype.getClientRects !== "function") return [];
    const base = layer.current.getBoundingClientRect();
    // Only adjacent 16px bands can overlap. Keep dense documents from
    // re-scanning the entire article for every badge placement.
    type Badge = { left: number; top: number; width: number };
    const bands = new Map<number, Badge[]>();
    return annotations.flatMap(thread => {
      try {
        const selection = resolvePublicSelection(source, blocks, {dailyReportId: identity, anchor: thread.anchor});
        const matching = thread.notes?.filter(note => note.highlightText === selection.highlightText);
        if (thread.notes && !matching?.length) return [];
        const parts = segmentsFor(selection);
        const ranges = parts.map(p => textNodesRange(p.nodes, p.start, p.end));
        const first = ranges[0], last = ranges.at(-1);
        if (!first || !last || ranges.some(r => !r)) return [];
        const rects = ranges.flatMap(r => Array.from(r!.getClientRects())).filter(r => r.height && r.width);
        if (!rects.length) return [];
        const range = first.cloneRange();
        range.setEnd(last.endContainer, last.endOffset);
        const line = rects.at(-1)!;
        const block = parts.at(-1)!.block;
        const count = matching?.length ?? thread.count;
        const width = matching ? (count > 1 ? 32 : 17) : count < 10 ? 16 : count < 100 ? 22 : 29;
        // Anchor at the last glyph, including when a quote wraps across lines.
        const top = line.top - base.top - 16;
        const maxLeft = Math.min(window.innerWidth - 4, base.right) - base.left - width;
        const end = Math.min(line.right - base.left - 2, maxLeft);
        let left = Math.max(0, end);
        const band = Math.floor(top / 16);
        const badges = [band - 1,band,band + 1].flatMap(key => bands.get(key) ?? [])
          .filter(badge => Math.abs(badge.top - top) < 16);
        const gap = badges.reduce((size, b) => Math.max(size, b.width + 2), Math.max(20, width + 2));
        const steps = 2 * Math.min(badges.length, Math.ceil(Math.max(0, maxLeft) / gap));
        for (let step = 1; step <= steps; step++) {
          if (!badges.some(b => left < b.left + b.width + 2 && left + width + 2 > b.left)) break;
          const offset = Math.ceil(step / 2) * gap;
          const next = end + (step % 2 ? offset : -offset);
          if (next >= 0 && next <= maxLeft) left = next;
        }
        const bucket = bands.get(band) ?? [];
        bucket.push({ left, top, width });
        bands.set(band, bucket);
        return [{ thread, matching, count, selection, range, block, top, left, width, lines: rects.map(rect => ({
          left: rect.left - base.left, top: rect.top - base.top, width: rect.width, height: rect.height,
        })) }];
      } catch { return []; }
    });
  }, [annotations, identity, blocks, segmentsFor, revision, source.kind, source.id, source.version]);

  // Leave enough leading for a small superscript without inserting nodes
  // into the text or changing character offsets used by selection replay.
  useLayoutEffect(() => {
    if (!marks.length) return;
    const blocks = new Set(marks.map(mark => mark.block));
    for (const block of blocks) block.classList.add("topic-annotated");
    return () => { for (const block of blocks) block.classList.remove("topic-annotated"); };
  }, [marks]);

  useLayoutEffect(() => {
    if (!marks.length) return;
    function openAt(event: MouseEvent) {
      if (event.target instanceof Element && event.target.closest("button,a,input,textarea,[data-selection-ignore=true]")) return;
      if (!window.getSelection()?.isCollapsed) return;
      // A note and a discussion can share a quote. The yellow line opens
      // the public thread, and the separate notebook badge opens the note.
      const rect = layer.current?.getBoundingClientRect();
      if (!rect) return;
      const x = event.clientX - rect.left, y = event.clientY - rect.top;
      const hits = marks.filter(m => m.lines.some(r =>
        x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height + 3));
      const match = hits.find(m => !m.matching) ?? hits[0];
      if (!match || savingNote || sending) return;
      closePanel();
      setActive(match.thread.key);
    }
    container.addEventListener("click", openAt);
    return () => container.removeEventListener("click", openAt);
  }, [container, marks, savingNote, sending]);

  const selected = marks.find(m => m.thread.key === active);
  const current = discussion?.target.anchor;
  return <>
    <div ref={layer} className="topic-comment-marks" data-selection-ignore="true" data-topic-comment="">
      {marks.map(({thread, matching, count, selection, lines, top, left, width}) => <div key={thread.key}
        data-current={!matching && thread.anchor === current}>
        {!matching && lines.map((rect, i) => <span className="topic-comment-line" key={i} style={rect} />)}
        <button type="button" className={matching ? "topic-comment-count topic-note-badge" : "topic-comment-count"}
          disabled={savingNote || sending} aria-expanded={thread.key === active || (!matching && thread.anchor === current)}
          aria-label={`查看 ${count} 条${matching ? "笔记" : "评论"}：${selection.highlightText.slice(0, 32)}`} style={{ left, top, width }}
          onClick={() => {
            closePanel();
            setActive(thread.key === active ? undefined : thread.key);
          }}>
          {matching && <NotebookPen size={12} aria-hidden />}
          {(!matching || count > 1) && (count > 99 ? "99+" : count)}
        </button>
      </div>)}
    </div>
    {createPortal(<WorkbenchCommentPanel open={panel} dialog={dialog} source={source} blocks={blocks} comments={comments}
      discussion={discussion} drafts={drafts} sending={sending} onSaving={setSending} unavailable={unavailable}
      hidden={hidden} disabled={savingNote} onToggleMarks={() => { setHidden(!hidden); setDiscussion(undefined); }}
      onOpen={() => { setActive(undefined); setPanel(true); }} onClose={closePanel}
      onActivate={discuss} />, dialog ?? document.body)}
    {selected && <WorkbenchTopicSelection key={selected.thread.key} notes={selected.matching}
      range={selected.range} selection={selected.selection} message="" threadOnly={!selected.matching}
      commentDrafts={drafts} onSending={setSending}
      noteDrafts={noteDrafts} savingNote={savingNote} onSavingNote={setSavingNote}
      onDismiss={() => { if (!savingNote && !sending) setActive(undefined); }} onCopy={() => {}} />}
  </>;
}
