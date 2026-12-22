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
  if (view === "legacy") return ["core", "evidence", "other", "registry",
    ...all.filter(key => key.startsWith("series/") || key.startsWith("plots/"))];
  const keys = new Set(["core"]);
  if (page === "instances") {
    if (id === "detail") {
      const key = manifest.packages[route.slice("instances/detail/".length)];
      if (key) keys.add(key);
    } else if (id === "rotation") {
      for (const key of manifest.related["instances/rotation"] ?? []) keys.add(key);
    }
  } else {
    keys.add("registry");
    keys.add("evidence");
    // The interactive comparison tool can switch factors in place.
    const lookup = page === "catalog" ? "catalog/" + id + "/" + (arg || "main") : route;
    const related = page === "library" ? all.filter(key => key.startsWith("series/")) : manifest.related[lookup] ?? [];
    for (const shard of related) keys.add(shard);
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
    const timer = setTimeout(() => fail(new Error("读取研究数据超时")), 30_000);
    function close() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker.terminate();
    }
    function fail(reason: unknown) { close(); reject(reason); }
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (!data?.catalog || !data?.assets) return fail(new Error("研究数据不完整"));
      close();
      resolve(data);
    };
    worker.onerror = worker.onmessageerror = () => fail(new Error("无法读取研究数据"));
    worker.postMessage(files);
  });
}

export function loadDistribution(route: string, signal: AbortSignal) {
  return Promise.all([engines[viewOf(route)](), read(route, signal)]);
}
