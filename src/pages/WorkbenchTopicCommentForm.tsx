import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Quote } from "lucide-react";
import { CommentReactions, reactionChanged, type Reaction, type ReactionUpdate } from "./WorkbenchCommentReactions";
import { sessionActionsBlocked } from "./workbench-session-access";
import { useWorkbenchSession } from "./WorkbenchSession";
import type { PublicSelection } from "./public-content-source";

const changed = "topic-comments-changed";
type Comment = { id: string; author: string; text: string; createdAt: string; reactions?: Reaction[] };
export type Thread = { anchor: string; count: number } & Partial<Comment>;
export type CommentDraft = { text: string; attempt?: { text: string; key: string } };
type Page<T> = { items: T[]; next: string | null };

// Only fetch counts while reading. Fetch bodies on demand for the exact selection.
function useComments<T extends Partial<Comment>>(source: string, active: boolean, anchor?: string, preview = false) {
  const api = useWorkbenchSession()?.api;
  const [items, setItems] = useState<T[]>([]);
  const [error, setError] = useState(false);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const retry = useRef<() => void>(() => {});
  const older = useRef<() => void>(() => {});
  useEffect(() => {
    if (!active || !api) return;
    let request: AbortController | undefined;
    let cursor: string | null = null;
    // Patch both the preview and the open thread without dropping older pages.
    // A GET already in flight may still contain the pre-write reactions.
    let updates = new Map<string, Reaction[]>();
    const onReaction = (event: Event) => {
      const { id, reactions } = (event as CustomEvent<ReactionUpdate>).detail;
      updates.set(id, reactions);
      setItems(old => old.map(item => item.id === id ? { ...item, reactions } : item));
    };
    const refresh = async (append = false) => {
      request?.abort();
      updates = new Map();
      const controller = new AbortController();
      request = controller;
      setLoading(true);
      try {
        const query = new URLSearchParams({ source });
        if (preview) query.set("preview", "true");
        if (anchor) query.set("anchor", anchor);
        if (append && cursor) query.set("before", cursor);
        const result = await api.feedback<Page<T>>("topic-comments", "GET", undefined, undefined, query, controller.signal);
        if (controller.signal.aborted) return;
        if (!Array.isArray(result.items)) throw Error();
        cursor = result.next;
        const page = result.items.map(item => item.id && updates.has(item.id)
          ? { ...item, reactions: updates.get(item.id) } : item);
        setItems(old => append ? [...page, ...old] : page);
        setError(false);
        setNext(cursor);
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    const reload = () => { void refresh(); };
    retry.current = reload;
    older.current = () => { void refresh(true); };
    reload();
    window.addEventListener(changed, reload);
    if (anchor || preview) window.addEventListener(reactionChanged, onReaction);
    window.addEventListener("focus", reload);
    return () => {
      request?.abort();
      window.removeEventListener(changed, reload);
      window.removeEventListener(reactionChanged, onReaction);
      window.removeEventListener("focus", reload);
    };
  }, [source, active, api, anchor, preview]);
  return { items, error, loading, retry: () => retry.current(), more: next ? older.current : null };
}

export function useTopicThreads(source: string, preview: boolean) {
  return useComments<Thread>(source, true, undefined, preview);
}

export function TopicCommentForm({ selection, visible, drafts, inPanel = false, preview, onSaving }: {
  selection: PublicSelection; visible: boolean; drafts?: Map<string, CommentDraft>;
  preview?: Thread; inPanel?: boolean; onSaving?: (saving: boolean) => void;
}) {
  const { dailyReportId, anchor } = selection.target;
  const state = useWorkbenchSession();
  const member = state?.session?.member;
  const { items, error, more, loading, retry } = useComments<Comment>(dailyReportId, visible && !!member, anchor);
  const first = preview?.id && preview.author && preview.createdAt && preview.text
    ? { id: preview.id, author: preview.author, createdAt: preview.createdAt, text: preview.text, reactions: preview.reactions } : undefined;
  // Use the first message while loading. Older pages and the complete body win by ID.
  const messages = first && !items.some(row => row.id === first.id) && (!items.length || more)
    ? [first, ...items] : items;
  const attempt = useRef(drafts?.get(anchor)?.attempt);
  const [text, setText] = useState(() => drafts?.get(anchor)?.text ?? "");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef(false);
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    if (visible && !saving && !inPanel) field.current?.focus({ preventScroll: true });
  }, [visible, saving, inPanel]);
  useLayoutEffect(() => {
    if (visible && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [visible, items.at(-1)?.id]);

  // Keep the same textarea (including its caret and IME composition) during background checks.
  const canCompose = member && member.role !== "viewer" && !member.read_only;
  const canSend = canCompose && !sessionActionsBlocked(state) && !saving && !!text.trim();
  async function submit() {
    if (!canSend || inFlight.current) return;
    inFlight.current = true;
    setSaving(true); onSaving?.(true); setFailed(false);
    try {
      const body = text.trim();
      if (attempt.current?.text !== body) attempt.current = { key: crypto.randomUUID(), text: body };
      drafts?.set(anchor, { text, attempt: attempt.current });
      const receipt = await state.api.feedback<{id: string}>("topic-comments", "POST", {
        source: dailyReportId, anchor, quote: selection.highlightText, text: body,
      }, attempt.current.key);
      if (!receipt.id) throw Error();
      attempt.current = undefined;
      drafts?.delete(anchor);
      setText("");
      window.dispatchEvent(new Event(changed));
    } catch { setFailed(true); }
    finally { inFlight.current = false; setSaving(false); onSaving?.(false); }
  }
  if (!member) return <p>登录后参与讨论</p>;
  return <form className="topic-discussion" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {!inPanel && <blockquote><Quote size={14} aria-hidden /><span>{selection.highlightText}</span></blockquote>}
    {loading && !messages.length && <div className="wb-comments-loading" role="status" aria-label="读取评论" />}
    {more && <button type="button" disabled={loading} onClick={more}>查看更早评论</button>}
    {messages.length ? <ol aria-label="选文评论" aria-live="polite" ref={list}>
      {messages.map(item => <li key={item.id}>
        <div className="topic-avatar" aria-hidden>{Array.from(item.author)[0]}</div>
        <div className="discussion-message"><strong>{item.author}</strong><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</time>
          <p>{item.text}</p>
          <CommentReactions id={item.id} source={dailyReportId} anchor={anchor} reactions={item.reactions} />
        </div>
      </li>)}
    </ol> : null}
    {error && <p role="alert">评论加载失败 <button type="button" onClick={retry}>重试</button></p>}
    {canCompose ? <>
      <textarea ref={field} rows={2} maxLength={2000} aria-label="评论内容" disabled={saving}
        placeholder={messages.length ? "回复这段讨论…" : "说说你对这段话的想法…"} value={text}
        onKeyDown={event => {
          if (inPanel && !event.nativeEvent.isComposing && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
        onChange={event => {
          const value = event.target.value;
          setText(value);
          if (value) drafts?.set(anchor, { text: value, attempt: attempt.current });
          else drafts?.delete(anchor);
        }} />
      <footer>
        <button type="submit" disabled={!canSend}>{saving ? "发送中…" : messages.length ? "回复" : "发表评论"}</button>
      </footer>
    </> : <p>当前仅可查看评论。</p>}
    {failed && <p role="alert">发送失败，内容已保留，请重试。</p>}
  </form>;
}
