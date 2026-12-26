import manifest from "virtual:workload-manifest";

export type Distribution = "growth" | "tools" | "atlas" | "legacy";
export type WorkloadFile = { url: string; bytes: number };
export type WorkloadData = { catalog: object; assets: object };

const engines = {
  growth: () => import("virtual:workload-engine/growth"),
  tools: () => import("virtual:workload-engine/tools"),
  atlas: () => import("virtual:workload-engine/atlas"),
  legacy: () => import("virtual:workload-engine/legacy"),
};

export function viewOf(route: string): Distribution {
  const [page, id, detail, sub] = route.split("/");
  if (page === "growth") return "growth";
  if (["runs", "recipe", "report", "guide", "analysis", "preview", "local"].includes(page)) return "tools";
  if (page === "instances" || page === "library" || (page === "catalog" && !sub && id !== "legacy" && id !== "section" && id !== "factor")
      || (page === "profiles" && id && !detail) || (page === "factors" && !detail)) return "atlas";
  return "legacy";
}

export function selectShards(route: string) {
  const view = viewOf(route);
  const [page, id, arg] = route.split("/");
  if (view === "tools" && ["recipe", "preview", "local"].includes(page)) return [view, "profile"];
  if (view === "growth" || view === "tools") return [view];
  const all = Object.keys(manifest.shards);
  if (view === "legacy" || (page === "library" && id === "project")) {
    const full = ["core", "pools", "compare", "config", "mods", "history", "research", "profiles",
      ...all.filter(key => key.startsWith("source/")), "registry",
      ...all.filter(key => key.startsWith("series/"))];
    return view === "legacy" ? [...full, "other", ...all.filter(key => key.startsWith("plots/"))] : full;
  }
  if (page === "library") {
    const series = manifest.related["factors/" + id] ?? manifest.related["factors/F-LEN-01@2"];
    return ["core", "config", "profiles", "coverage", "pools", "registry", ...series];
  }
  const keys = new Set(["core"]);
  if (page === "instances") {
    for (const key of ["compare", "config", "mods", "history"]) keys.add(key);
    if (!id || id === "source" || id === "use") {
      keys.add("summaries");
    } else if (id === "detail") {
      const key = manifest.packages[route.slice("instances/detail/".length)];
      if (key) keys.add(key);
    } else if (id === "rotation") {
      for (const key of manifest.related["instances/rotation"] ?? []) keys.add(key);
    }
  } else {
    keys.add("registry");
    if (page === "profiles") {
      keys.add("config");
      keys.add("profiles");
      keys.add("pools");
    } else {
      keys.add("history");
      if (page === "catalog") keys.add("research");
      if (id === "mods") keys.add("mods");
    }
    const lookup = page === "catalog" ? "catalog/" + id + "/" + (arg || "main") : route;
    for (const shard of manifest.related[lookup] ?? []) keys.add(shard);
  }
  return [...keys];
}

function read(route: string, signal: AbortSignal) {
  const files = selectShards(route).map(key => {
    const { file, bytes } = manifest.shards[key];
    const url = new URL(import.meta.env.BASE_URL + file, document.baseURI);
    return { url: url.href, bytes };
  });
  return new Promise<WorkloadData>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./distribution.worker.ts", import.meta.url), { type: "module" });
    const abort = () => fail(signal.reason);
    // A slow but active transfer is different from a stalled worker.
    const timeout = () => fail(new Error("读取研究数据超时"));
    const deadline = setTimeout(timeout, 180_000);
    let idle = setTimeout(timeout, 30_000);
    function close() {
      clearTimeout(idle);
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
      worker.terminate();
    }
    function fail(reason: unknown) { close(); reject(reason); }
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data === "progress") {
        clearTimeout(idle);
        idle = setTimeout(timeout, 30_000);
        return;
      }
      if (!data?.catalog || !data?.assets) return fail(new Error("研究数据不完整"));
      close();
      resolve(data);
    };
    worker.onerror = worker.onmessageerror = () => fail(new Error("无法读取研究数据"));
    worker.postMessage(files);
  });
}

function load(route: string, signal: AbortSignal) {
  return Promise.all([engines[viewOf(route)](), read(route, signal)]);
}

// Only a direct visit can start before React. Share its exact promise with
// the first consumer and never retain imported reports or a parsed catalog.
let requested = false;
let initial: {
  route: string; pending: ReturnType<typeof load>;
  take(signal: AbortSignal): void; discard(): void;
} | undefined;

export function startDistribution(route: string) {
  if (requested || initial) return;
  const controller = new AbortController();
  const pending = load(route, controller.signal);
  pending.catch(() => {});
  function detach() {
    initial = undefined;
    clearTimeout(timeout);
    removeEventListener("pagehide", discard);
    removeEventListener("popstate", discard);
  }
  function discard() { detach(); controller.abort(); }
  function take(signal: AbortSignal) {
    detach();
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const timeout = setTimeout(discard, 30_000);
  addEventListener("pagehide", discard, { once: true });
  addEventListener("popstate", discard, { once: true });
  initial = { route, pending, take, discard };
}

export function loadDistribution(route: string, signal: AbortSignal) {
  requested = true;
  const ready = initial;
  if (!ready || ready.route !== route || signal.aborted) {
    ready?.discard();
    return load(route, signal);
  }
  ready.take(signal);
  return ready.pending;
}
