import type { WorkloadFile } from "./distribution";
import { materialize, type Shard } from "./tables";

// Only the fixed, public release URLs from the build manifest enter here.
// Browser uploads and traces never cross this boundary.
async function fetchShard({ url, bytes }: WorkloadFile) {
  const response = await fetch(url, { credentials: "omit", redirect: "error" });
  if (!response.ok) throw Error("Workload data unavailable");
  const data = await response.arrayBuffer();
  if (data.byteLength !== bytes) throw Error("Incomplete workload data");
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  if (!url.endsWith("/workload-" + hash + ".json")) throw Error("Workload version changed");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)) as Shard;
}

async function assemble(files: WorkloadFile[]) {
  let next = 0;
  const shards = new Array<Shard>(files.length);
  async function consume() {
    while (next < files.length) {
      const index = next++;
      shards[index] = await fetchShard(files[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, consume));
  return materialize(shards);
}

self.onmessage = (event: MessageEvent<WorkloadFile[]>) => {
  assemble(event.data).then(result => self.postMessage(result)).catch(() => self.postMessage(null));
};
