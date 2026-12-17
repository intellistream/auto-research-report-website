import { useId, useLayoutEffect, useMemo, useRef } from "react";
import { ChevronDown, ChevronUp, Eye, EyeOff, MessageCircle, X } from "lucide-react";
import { resolvePublicSelection, sourceIdentity, type PublicProjection, type PublicSelection, type PublicSource } from "./public-content-source";
import { TopicCommentForm, type CommentDraft, type Thread, type useTopicThreads } from "./WorkbenchTopicCommentForm";
import { useWorkbenchSession } from "./WorkbenchSession";
import "./workbench-comment-panel.css";

type Props = {
  open: boolean;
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
  open, source, blocks, comments, discussion, drafts, hidden, unavailable, disabled,
  sending, onSaving, onOpen, onClose, onToggleMarks, onActivate,
}: Props) {
  const id = useId();
  const member = useWorkbenchSession()?.session?.member;
  const canPost = member && member.role !== "viewer" && !member.read_only;
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const selected = useRef<HTMLLIElement>(null);
  const active = discussion?.target.anchor;
  const identity = sourceIdentity(source);
  const { items, loading, error, retry } = comments;
  const total = items.reduce((sum, item) => sum + item.count, 0);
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
      rail.scrollTop += item.getBoundingClientRect().top - rail.getBoundingClientRect().top - 12;
    }
  }, [discussion, index, !!items[0]?.author]);
  function dismiss() {
    if (sending) return;
    onClose();
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  useLayoutEffect(() => {
    if (!open) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      dismiss();
    }
    function collapse() {
      if (!sending) onClose();
    }
    document.addEventListener("keydown", escape);
    document.addEventListener("workbench-close-comments", collapse);
    document.addEventListener("public-feedback-open", collapse);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("workbench-close-comments", collapse);
      document.removeEventListener("public-feedback-open", collapse);
    };
  }, [open, sending, onClose]);

  return <>
    <button type="button" ref={trigger} data-selection-ignore="true" className="public-notes-tab topic-comments-toggle"
      aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled || sending}
      onClick={open ? dismiss : onOpen}>评论{total > 0 && <span className="public-notes-count">{total > 99 ? "99+" : total}</span>}</button>
    {open && <aside className="wb-comments" id={id} aria-label="本页评论" data-selection-ignore="true" data-topic-comment="">
      <header>
        <h2>评论 <span>{total}</span></h2>
        <button type="button" disabled={!previous || sending} title="上一处评论" aria-label="上一处评论" onClick={() => onActivate(previous)}><ChevronUp /></button>
        <button type="button" disabled={!next || sending} title="下一处评论" aria-label="下一处评论" onClick={() => onActivate(next)}><ChevronDown /></button>
        <button type="button" disabled={sending} title={hidden ? "显示评论划线" : "隐藏评论划线"}
          aria-label={hidden ? "显示评论划线" : "隐藏评论划线"} onClick={onToggleMarks}>{hidden ? <EyeOff /> : <Eye />}</button>
        <button type="button" ref={close} disabled={sending} aria-label="关闭评论面板" onClick={dismiss}><X /></button>
      </header>
      {error && <p role="alert">评论列表加载失败 <button type="button" onClick={retry}>重试</button></p>}
      {!rows.length && !error && (loading ? <div className="wb-comments-loading" role="status" aria-label="读取评论" /> :
        <div className="wb-comments-empty"><MessageCircle aria-hidden /><strong>本页还没有评论</strong>
          {canPost && <p>选中一段原文，点击「添加评论」发起讨论。</p>}</div>)}
      <ol className="wb-comments-list" ref={list} aria-label="按原文顺序排列的讨论">
        {rows.map(({ thread, selection }) => {
          const current = active === thread.anchor;
          return <li key={thread.anchor} ref={current ? selected : null} data-active={current}>
            <button type="button" className="wb-comments-item" disabled={!selection || sending}
              aria-expanded={current} onClick={() => selection && onActivate(selection)}>
              <span className="wb-comments-quote">{selection?.highlightText ?? "此处原文暂不可定位"}</span>
              {!current && thread.author && <>
                <span className="wb-comments-meta"><span aria-hidden="true">{Array.from(thread.author)[0]}</span>
                  <strong>{thread.author}</strong>
                  {thread.createdAt && <time dateTime={thread.createdAt}>{new Date(thread.createdAt).toLocaleString("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</time>}
                </span>
                <span className="wb-comments-text">{thread.text}</span>
              </>}
              {!current && <span className="wb-comments-hint">{drafts.get(thread.anchor)?.text ? "有未发送的草稿" :
                thread.count > 1 ? `${thread.count - 1} 条回复` : thread.author && canPost ? "回复" : "查看讨论"}</span>}
            </button>
            {current && selection && <>
              {unavailable && <p role="status">原文暂不可定位，仍可查看讨论。</p>}
              <TopicCommentForm selection={selection} visible inPanel drafts={drafts} onSaving={onSaving} />
            </>}
          </li>;
        })}
      </ol>
    </aside>}
  </>;
}
