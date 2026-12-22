// Inserted in the sealed document head. No report data or user input is code.
function startReader(routes) {
  const root = document.documentElement;
  if (!root.hasAttribute("data-reader")) return;
  function upgradeLink() {
    const route = location.hash.slice(1);
    if (!/^\/(?!\/)/.test(route) || /[\\\u0000-\u001f]/.test(route)) return;
    const next = new URL(route, location.origin);
    if (next.origin !== location.origin || !/^\/(?:$|reports|topics|research|workloads|group-mods|contributors|feedback(?:-source)?|login|register)(?:\/|$)/.test(next.pathname)) return;
    if (next.pathname.startsWith("/workloads/")) {
      next.pathname = next.pathname.replaceAll("~", "~~").replaceAll("%", "~");
    }
    history.replaceState(history.state, "", next);
    return true;
  }
  if (upgradeLink() && (location.pathname !== "/" || location.search)) {
    root.setAttribute("data-route-changed", "");
  }
  addEventListener("hashchange", () => {
    if (upgradeLink()) dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  });
  const path = location.pathname.replace(/\/$/, "") || "/";
  const route = path.startsWith("/reports/") ? "daily"
    : path.startsWith("/topics/") ? path
    : path.startsWith("/workloads/growth/") ? "/workloads/growth"
    : path.startsWith("/workloads/instances/detail/") ? "/workloads/instances/detail"
    : path.startsWith("/workloads/") && !routes[path] ? "/workloads"
    : path.startsWith("/group-mods/") ? "/group-mods"
    : path;
  // HTTP delivery, stylesheet parsing and module fetches start before React.
  for (const asset of routes[route] || []) {
    const link = document.createElement("link");
    // Fetch early, but apply route styles after the shared shell. The router
    // owns load/error handling when a path has no pre-rendered document.
    const style = asset.endsWith(".css");
    link.rel = style ? "preload" : "modulepreload";
    if (style) link.as = "style";
    link.crossOrigin = "anonymous";
    link.href = "/" + asset;
    document.head.appendChild(link);
  }
  // Transferred once to the session provider. No local storage or shared cache.
  const controller = new AbortController();
  const pending = fetch("/api/session", {
    cache: "no-store", credentials: "same-origin", redirect: "error", signal: controller.signal,
  });
  pending.catch(() => {});
  function discard() {
    if (window.readerSession === take) delete window.readerSession;
    controller.abort();
  }
  const timeout = setTimeout(discard, 15000);
  function take(signal) {
    delete window.readerSession;
    clearTimeout(timeout);
    removeEventListener("pagehide", discard);
    signal.addEventListener("abort", discard, { once: true });
    return pending;
  }
  window.readerSession = take;
  addEventListener("pagehide", discard, { once: true });
}
