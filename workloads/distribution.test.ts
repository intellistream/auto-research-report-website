import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { beforeAll, it } from "vitest";

import { parseProgram } from "../scripts/workload-compiler";
import { destination, packCounts, splitWorkloads } from "../scripts/workload-data";
import { projectDirectory } from "../scripts/workload-modules";
import { selectShards } from "../src/features/workloads/distribution";
import { materialize, unpackCounts } from "../src/features/workloads/tables";

const read = (name: string) => readFileSync("workloads/assets/" + name);
const snapshot = JSON.parse(gunzipSync(read("catalog.json.gz")).toString("utf8"));
let split: ReturnType<typeof splitWorkloads>;
let assets: ReturnType<typeof parseProgram>["assets"];

beforeAll(() => {
  assets = parseProgram(read("app.js").toString("utf8")).assets;
  split = splitWorkloads(snapshot, assets);
}, 25_000);

function shard(key: string) {
  const record = split.manifest.shards[key];
  const body = split.files.get(record.file)!;
  assert.equal(record.bytes, body.length);
  assert.ok(record.file.endsWith(createHash("sha256").update(body).digest("hex") + ".json"));
  return JSON.parse(body.toString("utf8"));
}

it("round trips every measurement, including sub-second times and irregular weights", () => {
  const full = materialize(selectShards("catalog/legacy").map(shard));
  // Check the entire reassembled archive. Report the table name rather
  // than constructing an unbounded diff of millions of observations.
  for (const [key, value] of Object.entries(snapshot))
    assert.ok(isDeepStrictEqual(full.catalog[key], value), key);
  for (const [key, value] of Object.entries(assets))
    assert.ok(isDeepStrictEqual(full.assets[key], value), key);
  for (const rows of [
    [[1.2, 4], [0.001, 5], [0.001, 11]],
    [[-1, 2], [Number.MAX_VALUE, 1], [1 / 3, 2]], [],
  ] as [number, number][][]) assert.deepEqual(unpackCounts(packCounts(rows)), rows);
}, 15_000);

it("returns the selected evidence and preserves public sample positions on partial reads", () => {
  const id = "AGENTBENCH";
  const profile = materialize(selectShards("profiles/" + id).map(shard));
  const selected = (profile.assets.datasetData as typeof snapshot).items;
  const original = (assets.datasetData as typeof snapshot).items;
  assert.deepEqual(selected[id], original[id]);
  assert.ok(Object.keys(selected).length < Object.keys(original).length);
  assert.deepEqual((profile.catalog.source_scope as typeof snapshot).rows[id], snapshot.source_scope.rows[id]);
  assert.equal((profile.catalog.source_screen as typeof snapshot).digest, snapshot.source_screen.digest);
  const { views } = profile.catalog.length_pair as typeof snapshot.length_pair;
  assert.ok(isDeepStrictEqual(views, snapshot.length_pair.views), "profile construction ranges");
  const ref = "F-LEN-01@2";
  const { catalog } = materialize(selectShards("library/" + ref).map(shard));
  const samples = (catalog.factor_guide as typeof snapshot).samples;
  assert.deepEqual(samples[ref], snapshot.factor_guide.samples[ref]);
  for (const key of Object.keys(snapshot.factor_guide.samples)) {
    assert.deepEqual(samples[key].map((s: { source: string }) => s.source),
      snapshot.factor_guide.samples[key].map((s: { source: string }) => s.source));
  }
  assert.ok(Object.values(samples).some(series => (series as object[]).some(s => !("counts" in s))));
});

it("retains package, group, metric and plan IDs for every published experiment", () => {
  const plots = assets.workloadData as { lookup: Record<string, number[]>; groups: {metrics: object}[]; samples: object[] };
  const available = new Map<string, string>();
  for (const key of Object.keys(split.manifest.shards).filter(key => key.startsWith("plots/"))) {
    const part = shard(key).assets;
    for (const [digest, indices] of Object.entries(part.workloadData.lookup)) {
      assert.deepEqual(indices, plots.lookup[digest]);
      for (const i of plots.lookup[digest]) {
        assert.deepEqual(part.workloadData.groups[i], plots.groups[i]);
        assert.deepEqual(part.planRelations[i], assets.planRelations[i]);
        for (const metric of Object.values(plots.groups[i].metrics))
          if (typeof metric === "number") assert.deepEqual(part.workloadData.samples[metric], plots.samples[metric]);
      }
      available.set(digest, key);
    }
  }
  assert.equal(available.size, Object.keys(plots.lookup).length);
  for (const row of snapshot.use_coverage.records) {
    if (row.stage !== "verified_generation") continue;
    const usage = row.direction + "/" + row.use;
    const digest = snapshot.default_packages.lookup[usage]?.[row.key]?.[0];
    if (!available.has(digest)) continue;
    const route = "instances/detail/" + encodeURIComponent(destination(row)) + "/" + usage;
    assert.ok(selectShards(route).includes(available.get(digest)!), route);
  }
}, 15_000);

it("retains the median and tail for every selectable instance without loading its distributions", () => {
  type Metric = { p50: number; p95: number; bins?: unknown };
  type Plots = { lookup: object; groups: { metrics: Record<string, number | Metric> }[]; samples: Metric[] };
  const plots = assets.workloadData as Plots;
  const menu = materialize(selectShards("instances").map(shard)).assets.workloadData as Plots;
  for (const route of ["instances/source/AGENTBENCH", "instances/use/A03/main"]) {
    const selection = materialize(selectShards(route).map(shard)).assets.workloadData as Plots;
    assert.deepEqual(selection.lookup, plots.lookup);
  }
  const measurement = (p: Plots, id: number | Metric) => typeof id === "number" ? p.samples[id] : id;
  assert.deepEqual(menu.lookup, plots.lookup);
  assert.equal(menu.groups.length, plots.groups.length);
  plots.groups.forEach((group, i) => {
    const display = menu.groups[i];
    assert.deepEqual(Object.keys(display.metrics), Object.keys(group.metrics));
    for (const [key, value] of Object.entries(group.metrics)) {
      const { p50, p95 } = measurement(plots, value);
      assert.deepEqual(measurement(menu, display.metrics[key]), { p50, p95 });
    }
  });
});

it("keeps the growth view independent of the experiment corpus", () => {
  const keys = selectShards("growth/topic/context");
  const { catalog } = materialize(keys.map(shard));
  assert.deepEqual(catalog.evolution, snapshot.evolution);
  assert.equal((catalog.configurations as object[]).length, projectDirectory(snapshot).configurations.length);
  assert.ok(!catalog.use_coverage && !catalog.default_packages);
});

it("the offline archive retains all referenced evidence and its common measurement definitions", () => {
  const archive = (file: string) => readFileSync("workloads/history/" + file);
  const catalog = JSON.parse(archive("catalog.json").toString("utf8"));
  const shared = JSON.parse(gunzipSync(archive("baseline.json.gz")).toString("utf8"));
  assert.ok(catalog.captures.length > 0);
  const seen = new Set();
  for (const { id, raw_files_local } of catalog.captures) {
    assert.match(id, /^[a-f0-9]{20}$/);
    assert.equal(raw_files_local, false);
    assert.ok(!seen.has(id));
    seen.add(id);
    const graph = { ...shared, ...JSON.parse(gunzipSync(archive(id + ".json.gz")).toString("utf8")) };
    assert.ok(graph.nodes.length && graph.relations.length);
  }
});

it("ships construction, traffic and record dependencies without loading all study pages", () => {
  for (const route of ["report", "runs", "runs/compare"]) {
    assert.deepEqual(selectShards(route), ["tools"]);
  }
  const { catalog } = materialize([shard("tools")]);
  assert.deepEqual(catalog.length_pair, snapshot.length_pair);
  assert.deepEqual((catalog.mod_routes as typeof snapshot.mod_routes).config_ids, snapshot.mod_routes.config_ids);
  assert.equal((catalog.configurations as object[]).length, projectDirectory(snapshot).configurations.length);
  assert.ok(!catalog.use_coverage && !catalog.default_packages);
  assert.deepEqual(materialize([shard("core")]).assets.pyramidCounts, assets.pyramidCounts);
});

it("preserves the exact file evidence and input quantiles for every single-source reference", () => {
  for (const route of ["recipe", "recipe/GSM8K", "local", "preview"]) {
    assert.deepEqual(selectShards(route), ["tools", "profile"]);
  }
  const loaded = materialize(selectShards("recipe").map(shard));
  const db = loaded.catalog as typeof snapshot;
  const full = assets.workloadData as typeof snapshot;
  const compact = loaded.assets.workloadData as typeof snapshot;
  assert.equal(db.default_packages.version, db.use_coverage.version);
  let checked = 0;
  for (const entry of db.configurations) {
    if (entry.sources.length !== 1) continue;
    const use = entry.direction + "/" + entry.use;
    const id = snapshot.mod_routes.config_ids[use][entry.key];
    const digest = snapshot.default_packages.lookup[use]?.[entry.key]?.[0];
    if (!id || !full.lookup[digest]) continue;
    assert.equal(db.default_packages.lookup[use][entry.key][0], digest);
    assert.deepEqual(compact.lookup[digest], full.lookup[digest]);
    assert.deepEqual(db.mod_routes.mechanisms.matches[id],
      snapshot.mod_routes.mechanisms.matches[id].map(({ id, files }: { id: string; files: object[] }) => ({ id, files })));
    for (const index of full.lookup[digest]) {
      const group = full.groups[index], loadedGroup = compact.groups[index];
      const ref = group.metrics["输入长度|token"];
      const stat = typeof ref === "number" ? full.samples[ref] : ref;
      assert.equal(loadedGroup.file, group.file);
      assert.equal(loadedGroup.n, group.n);
      assert.equal(loadedGroup.sha, group.sha);
      if (stat) {
        const sample = loadedGroup.metrics["输入长度|token"];
        for (const key of ["n", "p50", "p95"]) assert.equal(sample[key], stat[key]);
        checked++;
      }
    }
  }
  assert.ok(checked > 0);
});
