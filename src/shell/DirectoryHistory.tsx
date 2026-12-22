import { createContext, useContext, useLayoutEffect, useRef, type MouseEvent, type RefObject } from "react";
import { useLocation, useNavigationType, type LinkProps } from "react-router-dom";

type Origin = { key: string; path: string; search: string; item: string; top: number };
export const DirectoryOrigin = createContext<Origin | undefined>(undefined);

export function useDirectoryLink(path: "/reports" | "/topics"): LinkProps {
  const origin = useContext(DirectoryOrigin);
  return origin?.path === path
    ? { to: path + origin.search, state: { directoryKey: origin.key } }
    : { to: path };
}

// Keep positions in the shell, scoped to this tab and history entry. Only the
// opaque key travels with a return link. A fresh visit always starts at the top.
export function useDirectoryHistory(main: RefObject<HTMLElement | null>) {
  const location = useLocation();
  const navigation = useNavigationType();
  const positions = useRef(new Map<string, Origin>());
  const last = useRef<Origin | undefined>(undefined);
  const path = location.pathname.replace(/\/$/, "");
  const directory = path === "/reports" || path === "/topics" || /^\/workloads\/(instances|library|catalog|factors)$/.test(path);
  const origin = last.current && path.startsWith(last.current.path + "/") ? last.current : undefined;

  function capture(event: MouseEvent<HTMLElement>) {
    if (!directory || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[data-directory-item]");
    if (!link || !link.dataset.directoryItem) return;
    const item = link.closest("dialog")
      ? Array.from(main.current?.querySelectorAll<HTMLAnchorElement>("a[data-directory-item]") ?? [])
          .find(node => !node.closest("dialog") && node.dataset.directoryItem === link.dataset.directoryItem)
      : link;
    if (!item) return;
    const entry = {
      key: location.key, path, search: location.search, item: link.dataset.directoryItem,
      top: item.getBoundingClientRect().top,
    };
    last.current = entry;
    const map = positions.current;
    map.set(location.key, entry);
    if (map.size > 40) map.delete(map.keys().next().value!);
  }

  useLayoutEffect(() => {
    if (!origin) last.current = undefined;
    if (!directory || !main.current) return;
    const key = navigation === "POP" && positions.current.has(location.key)
      ? location.key
      : location.state?.directoryKey;
    const entry = positions.current.get(key);
    if (!entry || entry.path !== path || entry.search !== location.search) return;
    const root = main.current;
    const { item: itemKey, top: previousTop } = entry;
    function stop() {
      observer.disconnect();
      window.clearTimeout(timeout);
    }
    function restore() {
      if (root.querySelector("[data-directory-pending]")) return;
      const item = Array.from(root.querySelectorAll<HTMLAnchorElement>("a[data-directory-item]"))
        .find(link => link.dataset.directoryItem === itemKey && !link.closest("dialog"));
      if (!item) return;
      stop();
      const header = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
      const top = Math.max(header + 8, Math.min(previousTop, window.innerHeight - 80));
      window.scrollBy({ top: item.getBoundingClientRect().top - top, behavior: "instant" });
      item.focus({ preventScroll: true });
    }
    const observer = new MutationObserver(restore);
    const timeout = window.setTimeout(stop, 15000);
    observer.observe(root, { subtree: true, childList: true, attributeFilter: ["data-directory-pending"] });
    restore();
    return stop;
  }, [location, navigation, path, directory, origin, main]);
  return { origin, capture };
}
