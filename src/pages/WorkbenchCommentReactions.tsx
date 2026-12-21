import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ThumbsUp } from "lucide-react";
import { useWorkbenchSession } from "./WorkbenchSession";
import "./workbench-comment-reactions.css";

export type Reaction = { emoji: string; mine: boolean; others: string[] };
export type ReactionUpdate = { id: string; reactions: Reaction[] };
export const reactionChanged = "topic-comment-reactions";
const opening = "topic-comment-picker-opening";
const columns = 6;
const batch = 120;

function EmojiGrid({ keyboard, choose }: { keyboard: boolean; choose: (emoji: string) => void }) {
  const [icons, setIcons] = useState<string[][]>();
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(batch);
  const grid = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState(keyboard ? 0 : -1);

  function load() {
    setFailed(false);
    void import("../../server/src/research_workbench/comment_emoji.json")
      .then(data => setIcons(data.default.emoji), () => setFailed(true));
  }
  useEffect(load, []);
  useLayoutEffect(() => {
    if (focus >= 0) grid.current?.querySelector<HTMLButtonElement>('[data-index="' + focus + '"]')?.focus();
  }, [focus, icons]);
  if (failed) return <button type="button" onClick={load}>表情加载失败，重试</button>;
  if (!icons) return <span role="status">正在加载表情…</span>;

  function option([emoji, name]: string[], index: number) {
    return <button key={emoji} type="button" aria-label={name} title={name} data-index={index}
      tabIndex={index === Math.max(focus, 0) ? 0 : -1} onClick={() => choose(emoji)}>{emoji}</button>;
  }
  return <div ref={grid} onKeyDown={event => {
    const index = Number((event.target as HTMLElement).dataset.index);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    if (!step || !Number.isInteger(index)) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(index + step, icons.length - 1));
    if (next >= limit) setLimit(limit + batch);
    setFocus(next);
  }}>
    <div className="reaction-label">常用表情</div>
    <div className="reaction-quick" role="group" aria-label="常用表情">{icons.slice(0, columns).map(option)}</div>
    <div className="reaction-grid" onScroll={event => {
      const el = event.currentTarget;
      if (limit < icons.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 200) setLimit(limit + batch);
    }}>{icons.slice(columns, limit).map((item, n) => option(item, n + columns))}</div>
  </div>;
}

function Picker({ choose, busy }: { choose: (emoji: string) => void; busy: boolean }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"hover" | "click" | "keyboard">();
  const timer = useRef<number>(undefined);
  function close(restoreFocus = false) {
    clearTimeout(timer.current);
    setMode(undefined);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }
  function open(next: typeof mode) {
    clearTimeout(timer.current);
    window.dispatchEvent(new CustomEvent(opening, { detail: id }));
    setMode(next);
  }
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    const button = trigger.current, popup = menu.current;
    if (!mode || !button || !popup) return;
    // Keep the picker inside the discussion for outside-click checks. The browser
    // top layer escapes both the scrollable comment list and the reader dialog.
    if (popup.showPopover && !popup.matches(":popover-open")) popup.showPopover();
    function place() {
      if (!button || !popup) return;
      const box = button.getBoundingClientRect();
      const view = window.visualViewport;
      const left = view?.offsetLeft ?? 0, top = view?.offsetTop ?? 0;
      const right = left + (view?.width ?? innerWidth), bottom = top + (view?.height ?? innerHeight);
      const above = box.top - top, below = bottom - box.bottom;
      popup.style.maxWidth = Math.max(0, right - left - 16) + "px";
      const available = Math.max(0, Math.max(above, below) - 8);
      popup.style.maxHeight = available + "px";
      // Leave the pinned row visible and fit whole rows below the divider.
      const grid = popup.querySelector<HTMLElement>(".reaction-grid");
      if (grid) {
        const cell = grid.firstElementChild?.getBoundingClientRect().height;
        const chrome = popup.scrollHeight - grid.offsetHeight + 2;
        if (cell) grid.style.height = Math.max(1, Math.min(5, Math.floor((available - chrome) / cell))) * cell + "px";
      }
      const rect = popup.getBoundingClientRect();
      popup.style.left = Math.max(left + 8, Math.min(box.right - rect.width, right - rect.width - 8)) + "px";
      popup.style.top = (below >= rect.height + 8 || below >= above ? box.bottom : box.top - rect.height) + "px";
    }
    function dismiss(event: Event) {
      if (event.target instanceof Node && !area.current?.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    }
    function scroll(event: Event) {
      if (event.target instanceof Node && popup?.contains(event.target)) return;
      // A focus change can scroll the list by a few pixels just after opening.
      const list = button?.closest("ol");
      if (button && list) {
        const bounds = list.getBoundingClientRect(), box = button.getBoundingClientRect();
        if (box.bottom <= bounds.top || box.top >= bounds.bottom) return close();
      }
      place();
    }
    function other(event: Event) {
      if ((event as CustomEvent).detail !== id) close();
    }
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(popup);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("focusin", dismiss, true);
    window.addEventListener(opening, other);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("focusin", dismiss, true);
      window.removeEventListener(opening, other);
    };
  }, [mode, id]);

  return <div ref={area} className="reaction-action" onPointerEnter={event => {
    clearTimeout(timer.current);
    if (!busy && event.pointerType === "mouse" && !mode) timer.current = window.setTimeout(() => open("hover"), 180);
  }} onPointerLeave={() => {
    clearTimeout(timer.current);
    if (mode === "hover") timer.current = window.setTimeout(() => close(), 160);
  }}>
    <button type="button" ref={trigger} className="reaction-trigger" aria-label="添加表情回复"
      aria-expanded={!!mode} aria-disabled={busy} aria-controls={mode ? id : undefined} onClick={event => {
        if (busy) return;
        if (mode && mode !== "hover") close();
        else open(event.detail ? "click" : "keyboard");
      }}><ThumbsUp size={16} aria-hidden /></button>
    {mode && <div ref={menu} id={id} popover="manual" className="reaction-picker" role="group"
      aria-live="off" aria-label="选择表情" aria-disabled={busy}>
      <EmojiGrid keyboard={mode === "keyboard"} choose={emoji => {
        if (!busy) { close(true); choose(emoji); }
      }} />
    </div>}
  </div>;
}

type Props = { id: string; source: string; anchor: string; reactions?: Reaction[]; unavailable?: boolean };

export function CommentReactions({ id, source, anchor, reactions = [], unavailable }: Props) {
  const state = useWorkbenchSession();
  const member = state?.session?.member;
  // Preserve the picker and its scroll position during routine session checks.
  // Pause writes until revalidation completes, just like text comments.
  const canReact = member && member.role !== "viewer" && !member.read_only && !unavailable &&
    !state.checking && !state.checkError && (!state.validating || state.routineRevalidating);
  const [pending, setPending] = useState<Reaction[]>();
  const [failed, setFailed] = useState(false);
  const busy = !!pending || !!state?.validating;
  async function choose(emoji: string) {
    if (!canReact || !state || busy) return;
    const current = reactions.find(r => r.emoji === emoji);
    const active = !current?.mine;
    const optimistic = current
      ? reactions.map(r => r === current ? { ...r, mine: active } : r).filter(r => r.mine || r.others.length)
      : [...reactions, { emoji, mine: true, others: [] }];
    setFailed(false);
    setPending(optimistic);
    try {
      const result = await state.api.feedback<ReactionUpdate>("topic-comments/" + id + "/reaction", "PUT",
        { source, anchor, emoji, active });
      if (result.id !== id || !Array.isArray(result.reactions)) throw Error();
      window.dispatchEvent(new CustomEvent(reactionChanged, { detail: result }));
    } catch { setFailed(true); }
    finally { setPending(undefined); }
  }
  const shown = pending ?? reactions;
  return <>
    {canReact && <Picker choose={choose} busy={busy} />}
    {!!shown.length && <div className="reaction-strip" aria-busy={!!pending}>
      {shown.map(({ emoji, others, mine }) => {
        const names = mine ? ["我", ...others] : others;
        return <button type="button" key={emoji} title={names.join("、")}
          aria-label={emoji + "，" + names.join("、")} aria-pressed={mine}
          aria-disabled={!canReact || busy} onClick={() => void choose(emoji)}>
          <span>{emoji}</span>{names.length}
        </button>;
      })}
    </div>}
    {failed && <span className="reaction-error" role="alert">表情回复失败，请重试。</span>}
  </>;
}
