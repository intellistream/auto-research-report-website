import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ThumbsUp } from "lucide-react";
import { EmojiGrid } from "./WorkbenchEmojiGrid";
import { sessionActionsBlocked } from "./workbench-session-access";
import { useWorkbenchSession } from "./WorkbenchSession";
import { discussionScope, publishReaction, type Reaction, type ReactionUpdate } from "./workbench-topic-discussions";
import "./workbench-comment-reactions.css";

const opening = "topic-comment-picker-opening";

function Picker({ choose, busy }: { choose: (emoji: string) => void; busy: boolean }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"hover" | "click" | "keyboard">();
  const timer = useRef<number>(undefined);
  const [lastCategory, setLastCategory] = useState(0);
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
        const cell = popup.querySelector(".reaction-quick button")?.getBoundingClientRect().height;
        const heading = grid.querySelector(".reaction-heading")?.getBoundingClientRect().height ?? 0;
        const chrome = popup.scrollHeight - grid.offsetHeight + 2;
        if (cell) {
          const rows = Math.max(1, Math.min(5, Math.floor((available - chrome - heading) / cell)));
          grid.style.height = heading + rows * cell + "px";
        }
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
      <EmojiGrid keyboard={mode === "keyboard"} initialCategory={lastCategory} onJump={category => {
        setLastCategory(category);
        if (mode === "hover") setMode("click");
      }} choose={emoji => {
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
  const canReact = member && member.role !== "viewer" && !member.read_only && !unavailable &&
    !sessionActionsBlocked(state);
  const [expanded, setExpanded] = useState<string>();
  const [pending, setPending] = useState<Reaction[]>();
  const [failed, setFailed] = useState(false);
  const busy = !!pending;
  async function choose(emoji: string) {
    if (!canReact || !state || busy) return;
    const current = reactions.find(r => r.emoji === emoji);
    const active = !current?.mine;
    const optimistic = current
      ? reactions.map(r => r === current ? { ...r, mine: active, count: r.count + (active ? 1 : -1) } : r).filter(r => r.count > 0)
      : [...reactions, { emoji, mine: true, count: 1 }];
    setFailed(false);
    setPending(optimistic);
    try {
      const result = await state.api.feedback<ReactionUpdate>("topic-comments/" + id + "/reaction", "PUT",
        { source, anchor, emoji, active });
      if (result.id !== id || !Array.isArray(result.reactions)) throw Error();
      publishReaction(discussionScope(source, member), anchor, result);
    } catch { setFailed(true); }
    finally { setPending(undefined); }
  }
  const shown = pending ?? reactions;
  const selected = shown.find(r => r.emoji === expanded);
  return <>
    {canReact && <Picker choose={choose} busy={busy} />}
    {!!shown.length && <div className="reaction-strip" aria-busy={!!pending}>
      {shown.map(({ emoji, count, mine }) => (
        <span className="reaction-chip" key={emoji}>
          <button type="button" aria-label={emoji} aria-pressed={mine}
            aria-disabled={!canReact || busy} onClick={() => void choose(emoji)}>
            <span>{emoji}</span>
          </button>
          <button type="button" aria-label={`查看 ${emoji} 的 ${count} 位成员`} aria-expanded={emoji === expanded}
            onClick={() => setExpanded(old => old === emoji ? undefined : emoji)}>{count}</button>
        </span>
      ))}
      {selected && <ReactionAuthors key={JSON.stringify([id,selected.emoji,selected.mine,selected.count])}
        id={id} source={source} anchor={anchor} reaction={selected} />}
    </div>}
    {failed && <span className="reaction-error" role="alert">表情回复失败，请重试。</span>}
  </>;
}

function ReactionAuthors({ source, anchor, id, reaction }: Props & { reaction: Reaction }) {
  const state = useWorkbenchSession();
  const api = state?.api;
  const [names, setNames] = useState<string[]>([]);
  const [after, setAfter] = useState<string>();
  const [next, setNext] = useState<string | null>();
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const { mine, count, emoji } = reaction;
  const solo = mine && count === 1;
  useEffect(() => {
    if (!api || solo) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ source, anchor, emoji });
    if (after) query.set("after",after);
    setFailed(false); setNext(undefined);
    type Page = { id: string; emoji: string; items: string[]; next: string | null };
    void api.feedback<Page>("topic-comments/" + id + "/reaction", "GET", undefined, undefined, query, controller.signal)
      .then(page => {
        if (controller.signal.aborted) return;
        if (page.id !== id || page.emoji !== emoji || !Array.isArray(page.items) || !page.items.every(value => typeof value === "string")
          || page.next !== null && (!/^\d+$/.test(page.next) || page.next === after)) throw Error();
        setNames(old => after ? [...old, ...page.items] : page.items);
        setNext(page.next);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [api,source,anchor,id,emoji,after,attempt,solo]);
  return <span role="status" className="reaction-authors">
    {(mine ? ["我",...names] : names).join("、")}
    {failed ? <button type="button" onClick={() => setAttempt(n => n+1)}>重新读取成员</button>
      : next ? <button type="button" onClick={() => setAfter(next)}>更多成员</button>
      : !solo && next === undefined ? "…" : null}
  </span>;
}
