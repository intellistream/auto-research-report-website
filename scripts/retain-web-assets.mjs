/** Keep lazy imports of the last two clients working through a rolling release.
 * Only public application assets are eligible. The live report publisher owns
 * pinned reports, feedback documents and their retention policy.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const maxFile = 64 * 1024 * 1024;
const maxRetained = 256 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const asset = /^assets\/[A-Za-z0-9_][A-Za-z0-9._-]*-[A-Za-z0-9_-]{8,}\.(?:js|mjs|css|json|woff2?|svg|webp|png|jpe?g|avif|gif|wasm)$/;
// Before sharding, the workload viewer used this finite list of data files.
const legacy = /^workload-data\/(?:[0-9a-f]{20}\.json\.gz|baseline\.json\.gz|catalog\.json)$/;
// Project pins outlive a browser client. Carry their immutable metadata across
// generations; the fresh index still decides whether a source is withdrawn.
const cardEvidence = /^card-evidence\/[a-f0-9]{64}\.json$/;

async function verified(file, expected) {
  if (!/^[0-9a-f]{64}$/.test(expected) || !(await lstat(file)).isFile()) {
    throw new Error("Invalid retained file or digest: " + file);
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxFile) throw new Error("Invalid retained file: " + file);
    const bytes = await handle.readFile();
    if (stat.size !== bytes.length || digest(bytes) !== expected) {
      throw new Error("Retained file digest mismatch: " + file);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function retainAssets(staging, files, previous) {
  if (previous.length > 2) throw new Error("At most two previous release receipts are permitted.");
  const retained = {};
  let size = 0;
  for (const { directory, sha256 } of previous) {
    if (!path.isAbsolute(directory) || !(await lstat(directory)).isDirectory()) {
      throw new Error("Use a physical, absolute previous release directory.");
    }
    const root = await realpath(directory);
    const prior = JSON.parse(await verified(path.join(root, "workbench-release.json"), sha256));
    if (prior.format !== "research-workbench-web-v1" || prior.api !== "same-origin" ||
        prior.mode !== "workbench" || prior.base !== "/" || !/^[a-f0-9]{40}$/.test(prior.sourceCommit) ||
        !prior.files?.["index.html"]) throw new Error("Invalid previous release receipt.");
    for (const [relative, expected] of Object.entries(prior.files)) {
      // Do not copy the ancestors of an ancestor. The budget is generations,
      // not the accumulated history of every release that preceded them.
      if (Object.hasOwn(prior.retainedAssets ?? {}, relative) && !cardEvidence.test(relative)) continue;
      if (!asset.test(relative) && !legacy.test(relative) && !cardEvidence.test(relative)) continue;
      if (files.has(relative)) {
        if (files.get(relative) !== expected && !["workload-data/catalog.json", "workload-data/baseline.json.gz"].includes(relative)) {
          throw new Error("Immutable path collision: " + relative);
        }
        continue;
      }
      const source = path.join(root, relative);
      if (await realpath(source) !== source) throw new Error("Retained path is a symlink: " + relative);
      const bytes = await verified(source, expected);
      size += bytes.length;
      if (size > maxRetained) throw new Error("Retained application assets exceed the release budget.");
      const target = path.join(staging, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx" });
      files.set(relative, expected);
      retained[relative] = prior.sourceCommit;
    }
  }
  return retained;
}
