import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { CircleCheck, Flag, Link2, MessageSquareText, NotebookPen, Quote, Sparkles, X } from "lucide-react";
import { sessionActionsBlocked } from "./workbench-session-access";
import { useWorkbenchSession } from "./WorkbenchSession";
import { loginRouteFor } from "./workbench-navigation";
import { readerKind, publicSelectionPath, type PublicSelection } from "./public-content-source";
import { FeedbackSubmission } from "./SelectionFeedback";
import { useAgentSelection } from "./AgentSelectionContext";
import type { WorkbenchApi } from "./workbench-api";
import { WorkbenchNotesApi } from "./workbench-notes-api";
import { buildPublicNoteUpsert, checkPublicNoteSize, explainNotesError, newPublicNoteId, receiptProblem, type PublicNoteView } from "./public-notes-model";
import { TopicCommentForm, type CommentDraft } from "./WorkbenchTopicCommentForm";
import WorkbenchNoteEditor, { type NoteEditFields, type NoteEditorDraft } from "./WorkbenchNoteEditor";
import { NoteBody } from "./WorkbenchNoteField";
import { selectionPrompts as prompts } from "./workbench-selection-prompts";
import "./workbench-topic-selection.css";

const pendingQuestionSelector = ".wb-selection-assistant-panel .wb-selection-pending";

interface Props {
  range: Range;
  selection: PublicSelection | null;
  message: string;
  onDismiss: () => void;
  onCopy: () => void;
  canNote?: boolean;
  threadOnly?: boolean;
  commentDrafts?: Map<string, CommentDraft>;
  onSending?: (sending: boolean) => void;
  notes?: PublicNoteView[];
  noteDrafts?: NoteDrafts;
  savingNote?: boolean;
  onSavingNote?: (busy: boolean) => void;
  onPageFeedback?: () => void;
  feedbackOnly?: boolean;
  context?: string;
  media?: string;
  imageUrl?: string;
}

type Mode = "ask" | "comment" | "feedback" | "note";

export type NoteDrafts = Map<string, NoteEditFields & { version: number }>;

function QuoteNote({ selection, api, visible, existing, noteDrafts, onSavingNote }: Pick<Props, "noteDrafts" | "onSavingNote"> & {
  selection: PublicSelection; api: WorkbenchApi; visible: boolean; existing?: PublicNoteView;
}) {
  // Use the original base version, even if a background refresh returned a newer note.
  const [restored] = useState(() => existing && noteDrafts?.get(existing.externalNoteId));
  const [draft, setDraft] = useState<NoteEditorDraft>(() => ({
    highlightText: selection.highlightText, noteMarkdown: restored?.noteMarkdown ?? existing?.noteMarkdown ?? "",
    color: restored?.color ?? existing?.color ?? "yellow", tags: existing?.tags ?? [],
  }));
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note] = useState(() => ({
    externalNoteId: existing?.externalNoteId ?? newPublicNoteId(),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  }));
  const version = useRef(restored?.version ?? (existing?.version ?? 0) + 1);
  const attempt = useRef<{ key: string; updatedAt: string; body: string } | undefined>(undefined);
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => {
    request.current?.abort();
    onSavingNote?.(false);
  }, [onSavingNote]);

  async function save(next: NoteEditorDraft) {
    if (busy || request.current) return;
    const body = JSON.stringify([next.noteMarkdown, next.color, next.tags]);
    if (attempt.current?.body !== body) {
      attempt.current = { body, key: crypto.randomUUID(), updatedAt: new Date().toISOString() };
    }
    const event = buildPublicNoteUpsert({
      ...note, version: version.current, updatedAt: attempt.current.updatedAt,
      target: { ...selection.target, title: existing?.title ?? selection.target.title },
      highlightText: selection.highlightText, draft: next,
    });
    const issue = checkPublicNoteSize(event);
    if (issue) { setError(issue); return; }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); onSavingNote?.(true); setError("");
    try {
      const receipt = await new WorkbenchNotesApi(api).upsertItem(event, {
        idempotencyKey: attempt.current.key, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const problem = receiptProblem(receipt);
      if (problem) { setError(problem); return; }
      if (!["applied", "duplicate"].includes(receipt.status) || receipt.externalNoteId !== event.externalNoteId ||
          receipt.version !== event.version || receipt.sourceApp !== event.sourceApp) {
        setError("未能核对笔记回执，请稍后重试。"); return;
      }
      noteDrafts?.delete(note.externalNoteId);
      version.current++;
      attempt.current = undefined;
      setDraft(next);
      setSaved(true);
      window.dispatchEvent(new Event("public-notes-changed"));
    } catch (e) {
      if (!controller.signal.aborted) setError(explainNotesError(e));
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) { setBusy(false); onSavingNote?.(false); }
    }
  }

  if (saved) return <><NoteBody text={draft.noteMarkdown} className="wb-note-saved" /><div className="topic-quote-result"><CircleCheck size={17} aria-hidden />
    <span role="status">笔记已保存，仅自己可见</span>
    <button type="button" onClick={() => setSaved(false)}>继续编辑</button>
  </div></>;
  return <WorkbenchNoteEditor compact richText focus={visible && !existing}
    mode={existing ? "edit" : "create"} initialHighlightText={draft.highlightText}
    initialTagsText={version.current === restored?.version ? restored.tagsText : undefined}
    onEdit={fields => noteDrafts?.set(note.externalNoteId, { ...fields, version: version.current })}
    initialNoteMarkdown={draft.noteMarkdown} initialColor={draft.color} initialTags={draft.tags}
    archived={false} canWrite busy={busy} error={error} targetLabel="" onSubmit={save} onCancel={() => {}} />;
}

// Render outside the article so buttons never change the projection used by
// feedback, notes or copied links. Stay inside the top layer for modal readers.
export default function WorkbenchTopicSelection({ range, selection, message, onDismiss, onCopy, canNote, threadOnly, commentDrafts, onSending, notes, noteDrafts, savingNote, onSavingNote, onPageFeedback, feedbackOnly, context, media, imageUrl }: Props) {
  const panel = useRef<HTMLElement>(null);
  const revealed = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [editor, setEditor] = useState<Mode | undefined>(threadOnly ? "comment" : undefined);
  const [noteOpened, setNoteOpened] = useState(false);
  const [feedbackOpened, setFeedbackOpened] = useState(false);
  const [question, setQuestion] = useState("");
  const [questionBlocked, setQuestionBlocked] = useState(false);
  const questionField = useRef<HTMLTextAreaElement>(null);
  const bridge = useAgentSelection();
  const kind = selection && readerKind(selection.source);
  const label = kind === "daily" ? "日报选文" : kind === "topic" ? "专题选文" : "原文选文";
  const assistant = feedbackOnly || kind === "page" ? null : bridge;
  const [noteId, setNoteId] = useState(notes?.[0]?.externalNoteId);
  const existing = notes?.find(note => note.externalNoteId === noteId) ?? notes?.[0];
  const open = !!editor || !!existing;
  const resolvingQuestion = editor === "ask" && questionBlocked;
  function collapse() {
    setEditor(undefined);
    trigger.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (editor === "ask") questionField.current?.focus({ preventScroll: true });
  }, [editor]);
  const state = useWorkbenchSession();
  const member = state?.session?.member;
  const aiDisabled = sessionActionsBlocked(state);
  function prepareSelection(prompt?: string) {
    if (!assistant || !selection || aiDisabled) return;
    const accepted = assistant.openSelection({
      id: `public:${crypto.randomUUID()}`, kind: "public_selection", label,
      dailyReportId: selection.target.dailyReportId, anchor: selection.target.anchor,
    }, selection.highlightText, prompt);
    if (accepted) onDismiss();
    else setQuestionBlocked(true);
  }

  const dismiss = useRef(onDismiss);
  dismiss.current = () => {
    const native = window.getSelection();
    const current = native?.rangeCount ? native.getRangeAt(0) : null;
    if (current && current.startContainer === range.startContainer && current.startOffset === range.startOffset &&
        current.endContainer === range.endContainer && current.endOffset === range.endOffset) {
      native?.removeAllRanges();
    }
    onDismiss();
  };
  const parent = range.startContainer.nodeType === Node.ELEMENT_NODE
    ? range.startContainer as Element : range.startContainer.parentElement;
  const host = parent?.closest("dialog[open]") ?? document.body;

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const viewport = window.visualViewport;
    const pending = resolvingQuestion ? document.querySelector(pendingQuestionSelector) : null;
    function place() {
      if (!node || !range.startContainer.isConnected) return;
      const width = viewport?.width ?? window.innerWidth;
      const height = viewport?.height ?? window.innerHeight;
      const top = viewport?.offsetTop ?? 0, left = viewport?.offsetLeft ?? 0;
      const mobile = width <= 600 || window.matchMedia?.("(pointer: coarse)").matches;
      const box = range.getBoundingClientRect?.();
      node.style.maxHeight = Math.max(0, height - 24) + "px";
      node.style.maxWidth = Math.max(0, width - 16) + "px";
      const size = node.getBoundingClientRect();
      let x = left + (width - size.width) / 2;
      let y = top + height - size.height - 12;
      if (!mobile && box?.height) {
        x = Math.max(left + 8, Math.min(box.left + (box.width - size.width) / 2, left + width - size.width - 8));
        const above = box.top - size.height - 10;
        if (box.bottom + 10 <= y) y = box.bottom + 10;
        else if (above >= top + 8) y = above;
      }
      const maxY = Math.max(top + 8, top + height - size.height - 12);
      y = Math.min(maxY, Math.max(top + 8, y));
      // Keep the previous question's actions reachable while this quote waits for a retry.
      if (pending?.isConnected) {
        const area = pending.getBoundingClientRect();
        if (area.left - left >= size.width + 20) {
          x = Math.min(x, area.left - size.width - 12);
        } else {
          const above = area.top - top, below = top + height - area.bottom;
          node.style.maxHeight = Math.max(0, Math.max(above, below) - 24) + "px";
          y = above >= below ? top + 12 : area.bottom + 12;
        }
      }
      node.style.left = x + "px";
      node.style.top = y + "px";
    }
    place();
    const onResize = () => {
      if (pending && !pending.isConnected) setQuestionBlocked(false);
      place();
      // Keep the last line of the saved selection above the mobile editor as it loads.
      if (!existing || revealed.current || !node.querySelector(".tiptap") || host !== document.body ||
          !((viewport?.width ?? window.innerWidth) <= 600 || window.matchMedia?.("(pointer: coarse)").matches)) return;
      revealed.current = true;
      const overlap = range.getBoundingClientRect().bottom + 12 - node.getBoundingClientRect().top;
      if (overlap > 0) window.scrollBy({ top: overlap, behavior: "instant" });
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(onResize);
    observer?.observe(node);
    if (pending) observer?.observe(pending);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [range, host, open, existing, resolvingQuestion]);

  useLayoutEffect(() => {
    if (typeof Highlight === "undefined" || !CSS.highlights) return;
    const highlight = new Highlight(range);
    CSS.highlights.set("topic-quote", highlight);
    return () => {
      if (CSS.highlights.get("topic-quote") === highlight) CSS.highlights.delete("topic-quote");
    };
  }, [range]);

  useLayoutEffect(() => {
    function close(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (open && !existing && !threadOnly) collapse(); else dismiss.current();
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      if (resolvingQuestion && event.target instanceof Element && event.target.closest(pendingQuestionSelector)) return;
      if (open && !existing && !threadOnly && !(event.target instanceof Element && event.target.closest("[data-topic-comment]"))) setEditor(undefined);
      else dismiss.current();
    }
    document.addEventListener("keydown", close, true);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("keydown", close, true);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [open, threadOnly, existing, resolvingQuestion]);

  const switchTo = (mode: Mode, button: HTMLButtonElement) => {
    document.dispatchEvent(new Event("workbench-close-comments"));
    trigger.current = button;
    if (mode === "note") setNoteOpened(true);
    if (mode === "feedback") setFeedbackOpened(true);
    setEditor(mode);
  };
  if (existing && notes && selection && state && member) {
    return createPortal(<aside ref={panel} className="topic-quote topic-note-card" data-expanded="true"
      data-selection-ignore="true" aria-label="我的笔记" onKeyUp={e => e.stopPropagation()}>
      <header className="topic-quote-bar topic-thread-heading">
        <NotebookPen size={16} aria-hidden />我的笔记
        {notes.length > 1 && <select disabled={savingNote} aria-label="切换笔记" value={existing.externalNoteId}
          onChange={event => setNoteId(event.target.value)}>
          {notes.map((item, i) => <option value={item.externalNoteId} key={item.externalNoteId}>
            {i + 1} / {notes.length} · {item.updatedAt.slice(0, 10)}
          </option>)}
        </select>}
        <button type="button" aria-label="关闭笔记" disabled={savingNote} onClick={onDismiss}><X size={16} aria-hidden /></button>
      </header>
      <div className="topic-quote-editor">
        {member.role === "viewer" || member.read_only
          ? <NoteBody text={existing.noteMarkdown || "仅高亮"} />
          : <QuoteNote key={existing.externalNoteId} existing={existing} noteDrafts={noteDrafts} onSavingNote={onSavingNote} selection={selection} api={state.api} visible />}
      </div>
    </aside>, host);
  }
  return createPortal(<aside ref={panel} className="topic-quote" data-selection-ignore="true"
    data-expanded={open} aria-label={label} onKeyUp={e => e.stopPropagation()}
    onKeyDown={event => {
      if (event.target instanceof HTMLTextAreaElement && !event.nativeEvent.isComposing &&
          event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        event.target.form?.requestSubmit();
      }
    }}>
    {threadOnly ? <div className="topic-quote-bar topic-thread-heading">
      <MessageSquareText size={16} aria-hidden /> 选文讨论
      <button type="button" aria-label="关闭讨论" onClick={onDismiss}><X size={16} aria-hidden /></button>
    </div> : <div className="topic-quote-bar" role="group" aria-label="选文操作">
      {selection ? <>
        {assistant && <button type="button" aria-pressed={editor === "ask"} onClick={e => switchTo("ask", e.currentTarget)}>
          <Sparkles size={16} aria-hidden />问 AI</button>}
        {!feedbackOnly && kind !== "page" && <button type="button" aria-pressed={editor === "comment"} onClick={e => switchTo("comment", e.currentTarget)}>
          <MessageSquareText size={16} aria-hidden />添加评论</button>}
        <button type="button" aria-pressed={editor === "feedback"} onClick={e => switchTo("feedback", e.currentTarget)}>
          <Flag size={16} aria-hidden />反馈问题</button>
        {canNote && <button type="button" aria-pressed={editor === "note"} onClick={e => switchTo("note", e.currentTarget)}>
          <NotebookPen size={16} aria-hidden />记笔记</button>}
        <button type="button" className="quote-copy" aria-label="复制选文链接" title="复制选文链接" onClick={onCopy}>
          <Link2 size={16} aria-hidden /></button>
      </> : <>
        <span role="status">{message || "正在核对选文…"}</span>
        {message && onPageFeedback && <button type="button" onClick={onPageFeedback}>反馈整页</button>}
      </>}
      {open ? <button type="button" onClick={collapse}>收起</button>
        : <button type="button" aria-label="清除选文" onClick={() => dismiss.current()}><X size={16} aria-hidden /></button>}
    </div>}
    {selection && message && <p role="status">{message}</p>}
    {feedbackOnly && context && <p>{context}</p>}
    {media && /^[a-f0-9]{64}$/.test(media) && <img className="public-selection-image" alt="选取的图片" src={import.meta.env.BASE_URL + "feedback-pages/media/" + media + ".png"} />}
    {imageUrl && /^https?:\/\//.test(imageUrl) && <a href={imageUrl} target="_blank" rel="noreferrer">查看原图</a>}
    {selection && <div className="topic-quote-editor" hidden={!open}>
      <div hidden={editor !== "comment"}>
        <TopicCommentForm selection={selection} visible={editor === "comment"} drafts={commentDrafts} onSaving={onSending} />
      </div>
      {threadOnly ? null : !state?.session || !member ? <Link to={loginRouteFor(publicSelectionPath(selection.target))}>登录后使用</Link>
        : member.role === "viewer" || member.read_only ? <p>当前账号仅可查看。</p>
        : <>
          {assistant && <form hidden={editor !== "ask"} onSubmit={event => {
            event.preventDefault();
            const prompt = question.trim();
            if (prompt) prepareSelection(prompt);
          }}>
            <blockquote><Quote size={14} aria-hidden /><span>{selection.highlightText}</span></blockquote>
            {(!question.trim() || prompts.some(([, text]) => text === question)) && <div role="group" aria-label="选文快捷提问">
              {prompts.map(([label, text]) => <button key={label} type="button" onClick={() => {
                setQuestion(text); questionField.current?.focus({ preventScroll: true });
              }}>{label}</button>)}
            </div>}
            <textarea ref={questionField} rows={2} maxLength={4000} aria-label="向小马 AI 提问"
              placeholder="关于这段话，问小马 AI…" value={question} onChange={e => setQuestion(e.target.value)} />
            {questionBlocked && <p role="status">请先在小马里处理上一条选文问题，再重试。</p>}
            <footer>
              {question.trim() ? <span>将附上选文</span> :
                <button type="button" disabled={aiDisabled} onClick={() => prepareSelection()}>放入AI助手</button>}
              <button type="submit" disabled={!question.trim() || aiDisabled}>发送给小马</button>
            </footer>
          </form>}
          {canNote && noteOpened && <div hidden={editor !== "note"}>
            <QuoteNote api={state.api} selection={selection} visible={editor === "note"} />
          </div>}
          {feedbackOpened && <div hidden={editor !== "feedback"}>
            <blockquote aria-label="反馈对应的原文"><Quote size={14} aria-hidden /><span>{selection.highlightText}</span></blockquote>
            <FeedbackSubmission compact api={state.api} owner={member.user_id} selection={selection} />
          </div>}
        </>}
    </div>}
  </aside>, host);
}
