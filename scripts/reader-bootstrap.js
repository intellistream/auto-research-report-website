// Inserted in the sealed document head. No report data or user input is code.
function startReader(routes) {
  const root = document.documentElement;
  if (!root.hasAttribute("data-reader")) return;
  function upgradeLink() {
    const route = location.hash.slice(1);
    if (!/^\/(?!\/)/.test(route) || /[\\\u0000-\u001f]/.test(route)) return;
    const next = new URL(route, location.origin);
    if (next.origin !== location.origin || !/^\/(?:$|reports|topics|research|workloads|group-mods|rsi-support|contributors|feedback(?:-source)?|login|register)(?:\/|$)/.test(next.pathname)) return;
    if (next.pathname.startsWith("/workloads/")) {
      next.pathname = next.pathname.replaceAll("~", "~~").replaceAll("%", "~");
    }
    history.replaceState(history.state, "", next);
    return true;
  }
  const upgraded = upgradeLink();
  if (location.pathname === "/index.html" || /^\/(?:reports(?:\/(?:latest|\d{4}-\d{2}-\d{2}))?|topics(?:\/[a-z0-9-]+)?|research|group-mods|workloads|rsi-support)\/$/.test(location.pathname)) {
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
  const login = readOnce("readerSession", "/api/session");
  // Reuse the one-shot transport for an actual in-app visit. No private
  // reads on pointer hover or keyboard focus.
  window.readerEnterWorkspace = () => {
    if (!window.readerWorkspace) readOnce("readerWorkspace", "/api/agent/workspace");
  };
  let conversation = false;
  if (path === "/research") {
    const search = new URLSearchParams(location.search);
    const session = search.get("session");
    const coordinate = key => search.getAll(key).length === 1 && /^[A-Za-z0-9_-]{1,80}$/.test(search.get(key));
    // Take the fast path only for plain session links. Never infer a session
    // from a legacy link, an arbitrary search parameter or a pagination token.
    if (!search.size || location.search === "?draft=new") window.readerEnterWorkspace();
    else if (coordinate("session") && (search.size === 1 || (search.size === 2 && coordinate("project")))) {
      conversation = true;
      readOnce("readerConversation", "/api/agent/sessions/" + session);
      const projectId = search.get("project");
      readOnce("readerWorkspace", "/api/agent/workspace", JSON.stringify({
        ...(projectId && { projectId }), sessionId: session,
      }), login);
    }
  }
  const route = path.startsWith("/reports/") ? "daily"
    : path.startsWith("/topics/") && location.search ? ""
    : /^\/workloads\/(?:(?:growth|runs)(?:\/|$)|(?:instances|library|profiles|catalog|factors)\/)/.test(path)
      ? "workloadStudy"
    : path.startsWith("/workloads/") && !routes[path] ? "/workloads"
    : path.startsWith("/group-mods/") ? "/group-mods"
    : path;
  // HTTP delivery, stylesheet parsing and module fetches start before React.
  const files = routes[route] || [];
  // The first file of this route is the sealed, public data entry. Never
  // import a path derived from the URL or from a live publication.
  if (route === "workloadStudy" && files[0]) {
    window.readerWorkload = location.pathname;
    void import("/" + files[0]).catch(() => {}).finally(() => { delete window.readerWorkload; });
  }
  for (const asset of conversation ? new Set([...files, ...(routes.conversation || [])]) : files) {
    const link = document.createElement("link");
    // A rendered page carries its exact styles. A shell or a hash upgrade
    // needs the new route's styles alongside its code.
    const style = asset.endsWith(".css"), image = asset.endsWith(".svg");
    if (style && !upgraded && root.hasAttribute("data-rendered")) continue;
    link.rel = style || image ? "preload" : "modulepreload";
    if (conversation && !files.includes(asset)) link.fetchPriority = "high";
    if (style) link.as = "style";
    if (image) {
      link.as = "image";
      link.fetchPriority = "high";
    } else link.crossOrigin = "anonymous";
    link.href = "/" + asset;
    document.head.appendChild(link);
  }
  // In-memory only. Unclaimed reads are aborted on exit and expire quickly.
  function readOnce(key, url, body, grant) {
    const controller = new AbortController();
    const send = init => fetch(url, {
      cache: "no-store", credentials: "same-origin", redirect: "error", signal: controller.signal,
      ...init,
    });
    // The selected row may be outside the first page. Run this read-only
    // query with the same CSRF check as the SDK and no IDs in the query string.
    const pending = !body ? send() : grant.then(async response => {
      if (!response.ok) throw new Error();
      const auth = await response.clone().json();
      if (auth.authenticated !== true || !auth.read_binding || !auth.csrf_token) throw new Error();
      return send({ method: "POST", body,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": auth.csrf_token } });
    });
    pending.catch(() => {});
    function detach() {
      if (window[key] === take) delete window[key];
      clearTimeout(timeout);
      removeEventListener("pagehide", discard);
      removeEventListener("popstate", discard);
    }
    function discard() {
      detach();
      controller.abort();
    }
    const timeout = setTimeout(discard, 15000);
    function take(signal) {
      detach();
      if (signal.aborted) discard();
      else signal.addEventListener("abort", discard, { once: true });
      return pending;
    }
    take.path = url;
    take.body = body;
    take.discard = discard;
    window[key] = take;
    if (key !== "readerSession") addEventListener("popstate", discard, { once: true });
    addEventListener("pagehide", discard, { once: true });
    return pending;
  }
}
