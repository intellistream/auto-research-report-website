import { useRef, type ReactNode } from "react";
import { Link, useLocation, useNavigate, type Location } from "react-router-dom";

// Keep the return position in this tab's history, never in a shared card URL.
// The originating chapter can unmount while a card from another question is open.
type Origin = {
  key: string;
  card?: string;
  href?: string;
  label?: string;
  top: number;
};

export function readingState(key: string, trigger: HTMLElement) {
  const origin: Origin = {
    key, card: trigger.dataset.cardId, href: trigger.getAttribute("href") ?? undefined,
    label: trigger.dataset.cardId ? undefined : trigger.textContent ?? undefined,
    top: trigger.getBoundingClientRect().top,
  };
  return { fromTopicReading: origin };
}

export function useReadingReturn() {
  const saved = useRef<Origin | undefined>(undefined);
  return (location: Location, cardId?: string) => {
    if (cardId) {
      saved.current = location.state?.fromTopicReading;
      return false;
    }
    const origin = saved.current;
    saved.current = undefined;
    if (!origin || origin.key !== location.key) return false;
    const opener = Array.from(document.querySelectorAll<HTMLElement>(".topic-detail [data-card-id], .topic-detail a[data-reading-link]"))
      .find(node => origin.card ? node.dataset.cardId === origin.card
        : node.getAttribute("href") === origin.href && node.textContent === origin.label);
    if (!opener) return false;
    for (let ancestor = opener.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
    }
    opener.focus({ preventScroll: true });
    const top = Math.max(0, Math.min(origin.top, window.innerHeight - opener.offsetHeight));
    window.scrollTo({ top: window.scrollY + opener.getBoundingClientRect().top - top, behavior: "instant" });
    return true;
  };
}

export default function TopicCardLink({ to, children }: { to: string; children: ReactNode }) {
  const { key } = useLocation();
  const navigate = useNavigate();
  return <Link to={to} data-reading-link="" aria-haspopup="dialog" onClick={event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to, { state: readingState(key, event.currentTarget) });
  }}>{children}</Link>;
}
