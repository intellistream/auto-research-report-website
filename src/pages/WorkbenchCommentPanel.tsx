import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Eye, EyeOff, MessageCircle, X } from "lucide-react";
import { ReaderTool } from "../shell/ReaderTools";
import { resolvePublicSelection, sourceIdentity, type PublicProjection, type PublicSelection, type PublicSource } from "./public-content-source";
import { previewSize, usePreviews, type Thread, type useTopicThreads } from "./workbench-topic-discussions";
import { TopicCommentForm, type CommentDraft } from "./WorkbenchTopicCommentForm";
import { useWorkbenchSession } from "./WorkbenchSession";
import { CommentReactions } from "./WorkbenchCommentReactions";
import "./workbench-comment-panel.css";

type Props = {
  open: boolean;
  dialog?: Element | null;
  source: PublicSource;
  blocks: PublicProjection;
  comments: ReturnType<typeof useTopicThreads>;
  discussion?: PublicSelection;
  drafts: Map<string, CommentDraft>;
  hidden: boolean;
  unavailable: boolean;
  disabled: boolean;
  sending: boolean;
  onSaving: (sending: boolean) => void;
  onOpen: () => void;
  onClose: () => void;
  onToggleMarks: () => void;
  onActivate: (selection: PublicSelection) => void;
};

type Row = { thread: Thread; selection?: PublicSelection; position: number };

export default function WorkbenchCommentPanel({
  open, dialog, source, blocks, comments, discussion, drafts, hidden, unavailable, disabled,
  sending, onSaving, onOpen, onClose, onToggleMarks, onActivate,
}: Props) {
  const id = useId();
  const member = useWorkbenchSession()?.session?.member;
  const canPost = member && member.role !== "viewer" && !member.read_only;
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const selected = useRef<HTMLLIElement>(null);
  const [expanded, setExpanded] = useState<string>();
  useLayoutEffect(() => { if (!open) setExpanded(undefined); }, [open]);
  const active = discussion?.target.anchor;
  const identity = sourceIdentity(source);
  const { items, loading, error, retry } = comments;
  const [visible, setVisible] = useState(previewSize);
  useLayoutEffect(() => { if (!open) setVisible(previewSize); }, [open]);
  const total = comments.total ?? items.reduce((sum, item) => sum + item.count, 0);
  const rows = useMemo(() => {
    if (!open) return [];
    const order = new Map(Array.from(blocks.keys(), (key, n) => [key, n]));
    const result: Row[] = items.map(thread => {
      try {
        const selection = resolvePublicSelection(source, blocks, { dailyReportId: identity, anchor: thread.anchor });
        return { thread, selection, position: order.get(selection.blockPointer)! };
      } catch { return { thread, position: Infinity }; }
    });
    return result.sort((a, b) => a.position - b.position || (a.selection?.start ?? 0) - (b.selection?.start ?? 0));
  }, [open, items, blocks, identity]);
  // Late batches can insert earlier passages. Keep the active editor mounted
  // and request only its own preview if it moves past the visible page.
  const shown = rows.filter(({ thread }, index) =>
    index < visible || thread.anchor === expanded || thread.anchor === active);
  const previews = usePreviews(identity, shown.map(row => row.thread.head));
  const targets = rows.flatMap(row => row.selection ? [row.selection] : []);
  const index = targets.findIndex(row => row.target.anchor === active);
  const previous = targets[index - 1], next = targets[index + 1];

  useLayoutEffect(() => {
    if (!open) return;
    if (!discussion) close.current?.focus({ preventScroll: true });
  }, [open, discussion]);
  useLayoutEffect(() => {
    if (selected.current && list.current) {
      const rail = list.current, item = selected.current;
      const bounds = rail.getBoundingClientRect(), row = item.getBoundingClientRect();
      if (row.top < bounds.top) rail.scrollTop += row.top - bounds.top;
      else if (row.bottom > bounds.bottom) rail.scrollTop += Math.min(row.top - bounds.top, row.bottom - bounds.bottom);
    }
  }, [active, index]);
  function select(selection: PublicSelection) {
    onActivate(selection);
  }
  function dismiss() {
    if (sending) return;
    onClose();
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  useLayoutEffect(() => {
    if (!open) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (dialog && event.target instanceof Element && !dialog.contains(event.target)) return;
      event.preventDefault();
      dismiss();
    }
    function collapse() {
      if (!sending) onClose();
    }
    // Dismiss the drawer before the enclosing card handles Escape.
    document.addEventListener("keydown", escape, !!dialog);
    document.addEventListener("workbench-close-comments", collapse);
    document.addEventListener("public-feedback-open", collapse);
    return () => {
      document.removeEventListener("keydown", escape, !!dialog);
      document.removeEventListener("workbench-close-comments", collapse);
      document.removeEventListener("public-feedback-open", collapse);
    };
  }, [open, sending, onClose, dialog]);

  const tab = <button type="button" ref={trigger} data-selection-ignore="true" className="public-notes-tab topic-comments-toggle"
    aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled || sending}
    onClick={open ? dismiss : onOpen}>评论{total > 0 && <span className="public-notes-count">{total > 99 ? "99+" : total}</span>}</button>;
  return <>
    <ReaderTool dialog={dialog}>{tab}</ReaderTool>
    {open && <aside className="wb-comments" id={id} aria-label="本页评论" data-selection-ignore="true" data-topic-comment="">
      <header>
        <h2>评论 <span>{total}</span></h2>
        <button type="button" disabled={!previous || sending} title="上一处评论" aria-label="上一处评论" onClick={() => select(previous)}><ChevronUp /></button>
        <button type="button" disabled={!next || sending} title="下一处评论" aria-label="下一处评论" onClick={() => select(next)}><ChevronDown /></button>
        <button type="button" disabled={sending} title={hidden ? "显示评论划线" : "隐藏评论划线"}
          aria-label={hidden ? "显示评论划线" : "隐藏评论划线"} onClick={onToggleMarks}>{hidden ? <EyeOff /> : <Eye />}</button>
        <button type="button" ref={close} disabled={sending} aria-label="关闭评论面板" onClick={dismiss}><X /></button>
      </header>
      {error && <p role="alert">评论列表加载失败 <button type="button" onClick={retry}>重试</button></p>}
      {previews.error && <p role="alert">评论预览加载失败 <button type="button" onClick={previews.retry}>重试</button></p>}
      {!rows.length && !error && (loading ? <div className="wb-comments-loading" role="status" aria-label="读取评论" /> :
        <div className="wb-comments-empty"><MessageCircle aria-hidden /><strong>本页还没有评论</strong>
          {canPost && <p>选中正文即可评论。</p>}</div>)}
      <ol className="wb-comments-list" ref={list} aria-label="按原文顺序排列的讨论">
        {shown.map(({ thread: marker, selection }) => {
          const preview = previews.rows?.get(marker.head);
          const thread = preview?.anchor === marker.anchor ? { ...marker, ...preview } : marker;
          const current = active === thread.anchor;
          const showReplies = expanded === thread.anchor;
          return <li key={thread.anchor} ref={current ? selected : null} data-active={current}>
            <button type="button" className="wb-comments-item" disabled={!selection || sending}
              aria-current={current} onClick={() => selection && onActivate(selection)}>
              <span className="wb-comments-quote">{selection?.highlightText ?? "找不到对应原文"}</span>
              {!showReplies && thread.author && <>
                <span className="wb-comments-meta"><span aria-hidden="true">{Array.from(thread.author)[0]}</span>
                  <strong>{thread.author}</strong>
                  {thread.createdAt && <time dateTime={thread.createdAt}>{new Date(thread.createdAt).toLocaleString("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</time>}
                </span>
                <span className="wb-comments-text">{thread.text}</span>
              </>}
            </button>
            {!showReplies && thread.id && <CommentReactions key={thread.id} id={thread.id}
              source={identity} anchor={thread.anchor} reactions={thread.reactions}
              unavailable={!selection} />}
            {current && unavailable && <p role="status">找不到对应原文</p>}
            {selection && <button type="button" className="wb-comments-hint" disabled={sending}
              aria-expanded={showReplies} onClick={() => setExpanded(showReplies ? undefined : thread.anchor)}>
              {showReplies ? "收起讨论" : drafts.get(thread.anchor)?.text ? "继续回复" :
                thread.count > 1 ? `${thread.count - 1} 条回复` : thread.text && Array.from(thread.text).length >= 160 ? "展开全文" : thread.author && canPost ? "回复" : "查看讨论"}
            </button>}
            {showReplies && selection &&
              <TopicCommentForm selection={selection} visible inPanel preview={thread} drafts={drafts} onSaving={onSaving} />}
          </li>;
        })}
        {(visible < rows.length || comments.more) && <li className="wb-comments-more">
          <button type="button" disabled={loading || previews.loading} onClick={() => {
            if (visible >= rows.length) comments.more?.();
            setVisible(n => n + previewSize);
          }}>加载更多讨论</button>
        </li>}
      </ol>
    </aside>}
  </>;
}
