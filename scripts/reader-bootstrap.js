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
  const upgraded = upgradeLink();
  if (location.pathname === "/index.html" || /^\/(?:reports(?:\/(?:latest|\d{4}-\d{2}-\d{2}))?|topics(?:\/[a-z0-9-]+)?|research|group-mods|workloads)\/$/.test(location.pathname)) {
    const page = location.pathname === "/index.html" ? "/" : location.pathname.slice(0, -1);
    history.replaceState(history.state, "", page + location.search + location.hash);
  }
  if (upgraded && (location.pathname !== "/" || location.search)) {
    root.setAttribute("data-route-changed", "");
  }
  addEventListener("hashchange", () => {
    if (upgradeLink()) dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  });
  const path = location.pathname.replace(/\/$/, "") || "/";
  // Don't let non-critical module imports sit ahead of the two private
  // reads on connections with only a few available requests.
  readOnce("readerSession", "/api/session");
  if (path === "/research" && !location.search) readOnce("readerWorkspace", "/api/agent/workspace");
  const route = path.startsWith("/reports/") ? "daily"
    : path.startsWith("/topics/") && location.search ? ""
    : path.startsWith("/workloads/growth/") ? "/workloads/growth"
    : path.startsWith("/workloads/instances/detail/") ? "/workloads/instances/detail"
    : path.startsWith("/workloads/") && !routes[path] ? "/workloads"
    : path.startsWith("/group-mods/") ? "/group-mods"
    : path;
  // HTTP delivery, stylesheet parsing and module fetches start before React.
  for (const asset of routes[route] || []) {
    const link = document.createElement("link");
    // A rendered page carries its exact styles. A shell or a hash upgrade
    // needs the new route's styles alongside its code.
    const style = asset.endsWith(".css"), image = asset.endsWith(".svg");
    if (style && root.dataset.renderedPath === path) continue;
    link.rel = style || image ? "preload" : "modulepreload";
    if (style) link.as = "style";
    if (image) {
      link.as = "image";
      link.fetchPriority = "high";
    } else link.crossOrigin = "anonymous";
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
}
