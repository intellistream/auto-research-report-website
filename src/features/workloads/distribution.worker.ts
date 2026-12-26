import type { WorkloadFile } from "./distribution";
import { materialize, type Shard } from "./tables";

let nextProgress = performance.now() + 5_000;

// Only the fixed, public release URLs from the build manifest enter here.
// Browser uploads and traces never cross this boundary.
async function fetchShard({ url, bytes }: WorkloadFile) {
  const response = await fetch(url, { credentials: "omit", redirect: "error" });
  if (!response.ok || !response.body) throw Error("Workload data unavailable");
  // Size is the authenticated build's decoded length. Content-Length may
  // refer to a compressed representation, or be absent at the edge.
  const data = new Uint8Array(bytes);
  const reader = response.body.getReader();
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.length > bytes) throw Error("Oversize workload data");
    data.set(value, offset);
    offset += value.length;
    if (value.length && performance.now() >= nextProgress) {
      self.postMessage("progress");
      nextProgress = performance.now() + 5_000;
    }
  }
  if (offset !== bytes) throw Error("Incomplete workload data");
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
