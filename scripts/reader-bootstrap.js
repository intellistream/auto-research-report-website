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
  // In-memory only. Unclaimed reads are aborted on exit and expire quickly.
  function readOnce(key, url) {
    const controller = new AbortController();
    const pending = fetch(url, {
      cache: "no-store", credentials: "same-origin", redirect: "error", signal: controller.signal,
    });
    pending.catch(() => {});
    function discard() {
      if (window[key] === take) delete window[key];
      controller.abort();
    }
    const timeout = setTimeout(discard, 15000);
    function take(signal) {
      delete window[key];
      clearTimeout(timeout);
      removeEventListener("pagehide", discard);
      if (signal.aborted) discard();
      else signal.addEventListener("abort", discard, { once: true });
      return pending;
    }
    window[key] = take;
    addEventListener("pagehide", discard, { once: true });
  }
  readOnce("readerSession", "/api/session");
  if (path === "/research" && !location.search) readOnce("readerWorkspace", "/api/agent/workspace");
}
