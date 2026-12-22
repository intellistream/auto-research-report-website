// Login callbacks and links from older tabs retain the hash protocol.
// New links on the main site can address their page in the initial request.
export function usesPaths() {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-reader");
}

export function readerLink(path: string) {
  return usesPaths() ? path : "#" + path;
}

export function readerUrl(path: string, base = window.location.href) {
  const url = new URL(base);
  url.username = "";
  url.password = "";
  url.search = "";
  if (usesPaths() && /^\/(?!\/)/.test(path)) {
    const next = new URL(path, url);
    if (next.origin !== url.origin) throw new Error("站内链接无效");
    return next;
  }
  url.hash = path;
  return url;
}

export function currentReaderPath() {
  if (typeof window === "undefined") return "/";
  return usesPaths() ? location.pathname + location.search : location.hash.slice(1) || "/";
}
