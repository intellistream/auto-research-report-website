import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";

export default function WorkbenchAgentMenu({ label, children, icon, disabled }: { label: string; children: ReactNode; icon?: ReactNode; disabled?: boolean }) {
  const [open, setOpen] = useState(false), ref = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), id = useId();
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const trigger = button.current, popup = menu.current;
    if (!open || !trigger || !popup) return;
    const sidebar = trigger.closest(".wb-agent-sidebar");
    const scroller = trigger.closest(".wb-agent-sidebar-scroll");
    const group = trigger.closest(".wb-agent-new-actions");
    // The top layer escapes the sidebar's scroll clip while keeping DOM focus
    // inside the conversation row and, on mobile, the modal drawer.
    popup.showPopover?.();
    const place = () => {
      const anchor = (group ?? trigger).getBoundingClientRect();
      const clip = scroller?.getBoundingClientRect();
      if (clip?.height && (anchor.bottom <= clip.top || anchor.top >= clip.bottom)) {
        setOpen(false);
        return;
      }
      const view = window.visualViewport;
      const gap = 8, left = (view?.offsetLeft ?? 0) + gap, top = (view?.offsetTop ?? 0) + gap;
      const right = left + (view?.width ?? window.innerWidth) - 2 * gap;
      const bottom = top + (view?.height ?? window.innerHeight) - 2 * gap;
      const bounds = sidebar?.getBoundingClientRect();
      popup.style.maxWidth = Math.max(0, right - left) + "px";
      if (group) popup.style.width = anchor.width + "px";
      const width = popup.getBoundingClientRect().width;
      const side = bounds && anchor.right - width < bounds.left + gap && bounds.right + gap + width <= right;
      const offset = group ? 5 : 0;
      const above = anchor.top - top - offset, below = bottom - anchor.bottom - offset;
      popup.style.maxHeight = Math.max(0, side ? bottom - top : Math.max(above, below)) + "px";
      const height = popup.getBoundingClientRect().height;
      const x = side ? bounds.right + gap : anchor.right - width;
      const y = side ? anchor.top : below >= height ? anchor.bottom + offset : anchor.top - height - offset;
      popup.style.left = Math.max(left, Math.min(x, right - width)) + "px";
      popup.style.top = Math.max(top, Math.min(y, bottom - height)) + "px";
    };
    place();
    popup.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (sidebar) observer?.observe(sidebar);
    observer?.observe(popup);
    const outside = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    scroller?.addEventListener("scroll", place);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    return () => {
      observer?.disconnect();
      document.removeEventListener("pointerdown", outside);
      scroller?.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      if (popup.hidePopover && popup.matches(":popover-open")) popup.hidePopover();
    };
  }, [open]);
  function close() { setOpen(false); button.current?.focus(); }
  return <div className="wb-agent-menu-anchor" ref={ref} onKeyDownCapture={event => {
    // The drawer also handles Escape in a native keydown listener.
    if (open && event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); }
  }} onKeyDown={event => {
    if (open && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const items = [...ref.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
      const index = items.indexOf(document.activeElement as HTMLElement);
      items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }
  }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button ref={button} className="wb-agent-icon-button wb-agent-more" type="button" disabled={disabled} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(value => !value)} onKeyDown={event => { if (["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); setOpen(true); } }}>{icon || <MoreHorizontal size={17} aria-hidden="true" />}</button>
    {open && <div ref={menu} popover="manual" id={id} role="menu" aria-label={label} className="wb-agent-menu" onMouseDown={event => {
      // Keep the focused item inside the menu until click on browsers that blur buttons on mouse down.
      if ((event.target as HTMLElement).closest('[role="menuitem"]')) event.preventDefault();
    }} onClick={event => {
      if ((event.target as HTMLElement).closest('[role="menuitem"]:not(:disabled)')) close();
    }}>{children}</div>}
  </div>;
}
