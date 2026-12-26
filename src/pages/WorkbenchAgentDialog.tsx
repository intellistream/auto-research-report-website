import { useLayoutEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { createPortal } from "react-dom";

export default function WorkbenchAgentDialog({ title, onClose, children, returnTo, alert = false, compactHeader = false }: {
  title: string; returnTo?: HTMLElement | null; onClose: () => void; children: ReactNode; alert?: boolean; compactHeader?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null), heading = useId(), close = useRef(onClose); close.current = onClose;
  const targets = () => [...ref.current!.querySelectorAll<HTMLElement>('button, input:not([type="hidden"]), textarea, select, a[href], summary, [tabindex]')].filter(item => {
    if (item.tabIndex < 0 || item.matches(":disabled") || item.closest("[hidden], [inert], [aria-hidden='true']")) return false;
    const style = getComputedStyle(item);
    return style.display !== "none" && style.visibility !== "hidden";
  });
  useLayoutEffect(() => {
    const previous = returnTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const element = ref.current!;
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); close.current(); }
      if (event.key !== "Tab") return;
      const items = targets(), first = items[0], last = items[items.length - 1];
      if (!first) { event.preventDefault(); element.focus(); }
      else if (event.shiftKey && (document.activeElement === first || !element.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !element.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    element.addEventListener("keydown", keydown);
    return () => {
      element.removeEventListener("keydown", keydown);
      if (!returnTo && previous?.isConnected && !element.contains(previous) && !previous.closest("[hidden],[inert]")) {
        previous.focus({ preventScroll: true });
        return;
      }
      requestAnimationFrame(() => {
        if (element.isConnected || (document.activeElement !== document.body && document.activeElement !== previous)) return;
        const fallback = previous?.closest(".wb-agent-workspace")?.querySelector<HTMLElement>('[aria-label="展开侧栏"]');
        const target = previous?.isConnected && !previous.closest("[hidden],[inert]") ? previous : fallback;
        target?.focus({ preventScroll: true });
      });
    };
  }, []);
  useLayoutEffect(() => {
    const element = ref.current!;
    const items = targets();
    const first = alert ? items.find(item => item.closest(".wb-agent-dialog-actions"))
      : items.find(item => item.matches("input, textarea, select"));
    (first || items[0] || element).focus();
  }, [title]);
  return createPortal(<div className="wb-agent-dialog-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={ref} className={`wb-agent-dialog${compactHeader ? " wb-agent-dialog--reader" : ""}`} role={alert ? "alertdialog" : "dialog"} aria-modal="true" aria-labelledby={heading} tabIndex={-1}>
      <header><h2 id={heading}>{title}</h2><button type="button" className="wb-agent-icon-button" aria-label={`关闭${title}`} title={`关闭${title}`} onClick={onClose}><X size={17} aria-hidden="true" /></button></header>
      {children}
    </div>
  </div>, document.body);
}
