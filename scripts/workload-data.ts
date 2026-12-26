import { createHash } from "node:crypto";
import type { Snapshot, Recipe } from "./workload-modules";
import type { parseProgram } from "./workload-compiler";

type Sample = {
  source: string; supply_route?: string; n: number;
  counts: [number, number][]; continuation?: { kind: string };
};
type Factor = Snapshot["factor_index"]["factors"][number] & { legacy: { profiles: object[] }[] };
type Catalog = Omit<Snapshot, "factor_index"> & {
  [field: string]: unknown;
  use_coverage: { version: string; records: (Recipe & { key: string })[] };
  factor_guide: { samples: Record<string, Sample[]> };
  default_packages: { version: string; lookup: Record<string, Record<string, string[]>> };
  source_screen: Record<string, unknown> & {
    growth: { sources: { AZURE_LLM: { series: string; file: string }[] } };
  };
  mod_routes: Record<string, unknown>;
  relation_evidence: Record<string, unknown> & {
    records: Record<string, Record<string, { facts: object }>>;
  };
  factor_index: { factors: Factor[] };
  length_pair: Record<string, unknown>;
  deep_profiles: Record<string, unknown> & {
    sources: Record<string, { revision: string; views: Record<string, unknown>[] }>;
  };
  source_scope: Record<string, unknown> & { rows: Record<string, unknown> };
  source_uses: Record<string, unknown>;
};
type Plots = {
  schema: string;
  groups: { file: string; n: number; label: string; sha: string; metrics: Record<string, number | Percentiles> }[];
  lookup: Record<string, number[]>;
  samples: Percentiles[];
};
type Percentiles = { p50: number; p95: number };
export type Histogram = [ref: string, row: number, counts: PackedCounts, continuation?: Sample["continuation"]];
type Chunk = { catalog?: object; assets?: object; histograms?: Histogram[] };
export type PackedCounts = [scale: number, values: number[], frequencies: number[]];

// Consecutive values in a frequency table often differ by one. Store the
// deltas only if scaling is exact for *every* original value, including
// fractional audio and trace times. Zero is the literal representation.
export function packCounts(rows: Sample["counts"]): PackedCounts {
  const scale = [1, 1e3, 1e6, 1e9].find(k => rows.every(([x]) => {
    const n = Math.round(x * k);
    return n >= 0 && Number.isSafeInteger(n) && n / k === x;
  })) ?? 0;
  let previous = 0;
  const values = rows.map(([value]) => {
    if (!scale) return value;
    const next = Math.round(value * scale);
    const delta = next - previous;
    previous = next;
    return delta;
  });
  return [scale, values, rows.map(([, n]) => n)];
}
type Shard = { file: string; bytes: number };
type Tables = ReturnType<typeof parseProgram>["assets"];
const pick = (data: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(keys.map(key => [key, data[key]]));
const except = (data: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(data).filter(([key]) => !keys.includes(key)));

export function destination({ local, route }: Recipe) {
  return local.mode === "pool_recipe" && local.pool === "LONGALPACA"
    ? "profiles/LONGALPACA/band/" + [local.filters!.min_input_tokens, local.filters!.max_input_tokens, local.max_new_tokens].join("!")
    : route;
}

export function configurations<T extends Recipe>(records: T[]) {
  const result = new Map<string, { entry: T; uses: string[] }>();
  for (const row of records) {
    if (row.stage !== "verified_generation") continue;
    const identity = JSON.stringify(row.local, (_, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
    if (!result.has(identity)) result.set(identity, { entry: row, uses: [] });
    result.get(identity)!.uses.push(row.direction + "/" + row.use);
  }
  return Array.from(result.values());
}

// Preserve the scientific distribution's row numbers. Plan relations, plotted
// groups, sample references and share links all point into these arrays.
export function splitWorkloads(raw: Snapshot, tables: Tables) {
  const data = raw as Catalog;
  const files = new Map<string, Buffer>();
  const shards: Record<string, Shard> = Object.create(null);
  function emit(key: string, chunk: Chunk) {
    if (Object.hasOwn(shards, key)) throw Error("Duplicate workload shard: " + key);
    const bytes = Buffer.from(JSON.stringify(chunk));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const file = "assets/workload-" + digest + ".json";
    files.set(file, bytes);
    shards[key] = { file, bytes: bytes.byteLength };
  }

  const { samples, ...guide } = data.factor_guide;
  const rows = data.use_coverage.records;
  const directions = data.direction_index.directions;
  const factors = data.factor_index.factors;
  const compact = {
    direction_index: { directions: directions.map(({ id, title }) => ({ id, title })) },
    factor_index: { factors: factors.map(f => pick(f, ["id", "name", "ref", "unit", "denominator"])) },
    relation_evidence: { records: {} },
  };
  const configs = configurations(rows);
  const entries = configs.map(({ entry, uses }) => ({
    ...pick({ ...entry }, ["key", "route", "direction", "use", "local", "sources", "label"]), uses,
  }));
  emit("growth", { catalog: {
    ...compact, evolution: data.evolution, longbench_qasper: data.longbench_qasper,
    factor_guide: { cards: guide.cards, samples: Object.fromEntries(Object.entries(samples)
      .map(([key, values]) => [key, values.map(({ source }) => ({ source }))])) },
    configurations: entries,
  } });
  emit("tools", { catalog: {
    ...compact, factor_guide: { cards: guide.cards, samples: {} }, mod_routes: { rows: data.mod_routes.rows, config_ids: data.mod_routes.config_ids },
    configurations: entries, length_pair: data.length_pair, project_five: data.project_five,
  }, assets: { experimentIndex: tables.experimentIndex } });

  const related: Record<string, string[]> = Object.create(null);
  const { growth, ...screen } = data.source_screen;
  const commonScreen = ["assessments", "rows", "boundaries", "asset_review", "digest"];
  const { datasetData, workloadData, planRelations, ...shared } = tables;
  const core = ["sources", "direction_index", "use_coverage", "recipe_reuse",
    "casebook", "longbench_qasper", "public_trace_sources", "prefix_pair",
    "expert_pair", "hybrid_pair"];
  const relations = ["rules", "unpaired"];
  // A transition to the report importer may reuse the current renderer.
  const modIndex = ["config_ids", "rows"];
  const config = ["default_packages", "project_five"];
  const history = ["evolution"];
  const research = ["service_studies", "historical_mod_effects"];
  const compare = ["directions", "factors", "offer_pair", "pulse_pair"];
  const evidence = ["native_receipts", "visual_profiles", "split_command", "split_sampling", "split_tokens",
    "public_limits", "alpaca_capacity", "pro_pair", "xsum_splits", "retrieval_pair", "reuse_pair",
    "visual_control_pair", "constructible_views", "document_pools"];
  const atlas = [...core, ...config, ...history, ...research, ...compare, ...evidence, "deep_profiles",
    "source_scope", "source_uses", "factor_guide", "mod_routes", "relation_evidence", "source_screen",
    "length_pair"];
  // The atlas displays the historical citations and the observed facts.
  // Detailed proof manifests and derivations remain in the offline archive.
  const records = Object.fromEntries(Object.entries(data.relation_evidence.records).map(([key, entries]) =>
    [key, Object.fromEntries(Object.entries(entries).map(([id, { facts }]) => [id, { facts }]))]));
  const references = data.factor_index.factors.map(({ legacy, ...fields }) => ({
    ...fields, legacy: legacy.map(({ profiles }) => ({ profiles })),
  }));
  emit("core", { catalog: { ...pick(data, core), factor_guide: { ...guide, samples: {} },
    source_screen: pick(screen, commonScreen), mod_routes: pick(data.mod_routes, modIndex),
    factor_index: { ...data.factor_index, factors: references },
    length_pair: except(data.length_pair, ["views"]),
    relation_evidence: { ...pick(data.relation_evidence, relations), records } }, assets: shared });
  emit("config", { catalog: pick(data, config) });
  emit("mods", { catalog: { mod_routes: except(data.mod_routes, modIndex) } });
  emit("compare", { catalog: pick(data, compare) });
  emit("research", { catalog: pick(data, research) });
  const azure = growth.sources.AZURE_LLM.map(({ series, file }) => ({ series, file }));
  emit("history", { catalog: { ...pick(data, history),
    source_screen: { growth: { sources: { AZURE_LLM: azure } } } } });
  emit("profiles", { catalog: { ...pick(data, evidence), source_uses: pick(data.source_uses, ["links"]),
    deep_profiles: except(data.deep_profiles, ["sources"]), source_scope: except(data.source_scope, ["rows"]),
  }, assets: { datasetData: except(datasetData, ["items"]) } });
  emit("pools", { catalog: { length_pair: pick(data.length_pair, ["views"]) } });
  emit("other", { catalog: {
    ...except(data, atlas), source_uses: except(data.source_uses, ["links"]),
    relation_evidence: except(data.relation_evidence, relations),
    source_screen: { ...except(screen, commonScreen), growth },
  } });

  // Join each dataset's receipt, chart and scope by its existing source ID.
  // The comparison and archive views can reconstruct all of them without a
  // duplicate monolithic download. Keep a bounded number of HTTP requests.
  const items = datasetData.items as Record<string, Record<string, unknown>>;
  // Comparing one factor requires coverage across every source, never the
  // detailed per-source charts. Retain the original view and receipt IDs.
  emit("coverage", { catalog: {
    source_scope: { rows: data.source_scope.rows },
    deep_profiles: { sources: Object.fromEntries(Object.entries(data.deep_profiles.sources)
      .map(([id, { revision, views }]) => [id, { revision,
        views: views.map(view => pick(view, ["id", "label", "receipt_sha256"])),
      }])) },
  }, assets: { datasetData: { items: Object.fromEntries(Object.entries(items)
    .map(([id, { kind }]) => [id, { kind, items: [] }])) } } });
  const ids = new Set([ ...data.sources.map(s => s.id), ...Object.keys(items),
    ...Object.keys(data.deep_profiles.sources), ...Object.keys(data.source_scope.rows) ]);
  const bySource = new Map<string, string[]>();
  for (const id of ids) {
    const bucket = "source/" + (createHash("sha256").update(id).digest()[0] % 12);
    if (!bySource.has(bucket)) bySource.set(bucket, []);
    bySource.get(bucket)!.push(id);
    related["profiles/" + id] = [bucket];
  }
  for (const [bucket, sources] of bySource) {
    emit(bucket, { catalog: {
      deep_profiles: { sources: pick(data.deep_profiles.sources, sources) },
      source_scope: { rows: pick(data.source_scope.rows, sources) },
    }, assets: { datasetData: { items: pick(items, sources) } } });
  }

  // A sample's full histogram is only needed for the matching dataset or
  // factor. The registry's original order is also its public link identity.
  const byReference = new Map<string, Set<string>>();
  const registry = Object.fromEntries(Object.entries(samples).map(([ref, entries]) => {
    const heavy: NonNullable<Chunk["histograms"]> = [];
    const key = "series/" + ref;
    const index = entries.map((row, i) => {
      // Small tables are cheaper inline. Preserve input-pool histograms for
      // the renderer's cross-source duplicate check, even on another page.
      if (!row.continuation && (row.counts.length < 96 || row.supply_route?.startsWith("catalog/D03/main/length-"))) return row;
      const { counts, continuation, ...fields } = row;
      const series: Histogram = [ref, i, packCounts(counts)];
      if (continuation) series.push(continuation);
      heavy.push(series);
      if (!byReference.has(ref)) byReference.set(ref, new Set());
      const sources = byReference.get(ref)!;
      sources.add(row.source);
      for (const id of row.source.split(" × ")) sources.add(id);
      const n = counts.reduce((sum, [, frequency]) => sum + Math.max(0, frequency), 0);
      return { ...fields, continuation: continuation && { kind: continuation.kind }, measured: n > 0 && n === row.n };
    });
    if (heavy.length) {
      emit(key, { histograms: heavy });
      for (const source of byReference.get(ref)!) (related["profiles/" + source] ??= []).push(key);
    }
    return [ref, index];
  }));
  emit("registry", { catalog: { factor_guide: { samples: registry } } });
  for (const factor of factors) {
    const group = byReference.has(factor.ref) ? ["series/" + factor.ref] : [];
    related["factors/" + factor.id] = related["factors/" + factor.ref] = group;
  }
  for (const direction of directions) for (const use of direction.uses) {
    const sources = new Set(rows.filter(row => row.stage === "verified_generation" &&
      row.direction === direction.id && row.use === use.id).flatMap(r => r.sources));
    const refs = [use.required, use.injectable, use.auxiliary, use.must_measure].flat();
    related["catalog/" + direction.id + "/" + use.id] = [...byReference]
      .filter(([ref, ids]) => refs.includes(ref) && [...ids].some(id => sources.has(id)))
      .map(([ref]) => "series/" + ref);
  }

  // Bucket by package digest to amortize tiny files while retaining direct
  // access for an individual configuration. No coordinates are renumbered.
  const plots = workloadData as Plots;
  // Custom profiles match single-source files using the original plot indices.
  // Keep only the matching inputs, without sending histograms or report data.
  const length = "输入长度|token";
  const groups: Record<number, object> = {};
  const matches: Record<string, object[]> = {};
  const lookup: Record<string, number[]> = {};
  if (data.default_packages.version !== data.use_coverage.version)
    throw Error("构造参考负载与配置版本不一致");
  for (const { entry } of configs) {
    if (entry.sources.length !== 1) continue;
    const use = entry.direction + "/" + entry.use;
    const id = data.mod_routes.config_ids[use]?.[entry.key];
    const digest = data.default_packages.lookup[use]?.[entry.key]?.[0];
    if (!id || !digest || !plots.lookup[digest]) continue;
    matches[id] = data.mod_routes.mechanisms.matches[id].map(({ id, files }) => ({ id, files }));
    lookup[digest] = plots.lookup[digest];
    for (const i of lookup[digest]) {
      const { file, n, sha, metrics } = plots.groups[i];
      const ref = metrics[length];
      const stat = typeof ref === "number" ? plots.samples[ref] : ref;
      groups[i] = { file, n, sha, metrics: stat ? { [length]: pick(stat as Record<string, unknown>, ["n", "p50", "p95"]) } : {} };
    }
  }
  emit("profile", {
    catalog: {
      default_packages: data.default_packages, use_coverage: { version: data.use_coverage.version },
      mod_routes: { mechanisms: { matches } },
    },
    assets: { workloadData: { lookup, groups } },
  });

  // The instance directory allows changing the group on any visible card.
  // Retain order and metric identities so the renderer itself picks the
  // representative measurement. Only a detail view needs its full series.
  const percentiles = ({ p50, p95 }: Percentiles) => ({ p50, p95 });
  emit("summaries", { assets: { workloadData: {
    lookup: plots.lookup,
    groups: plots.groups.map(({ file, label, sha, metrics }) => ({
      file, label, sha, metrics: Object.fromEntries(Object.entries(metrics)
        .map(([key, value]) => [key, typeof value === "number" ? value : percentiles(value)])),
    })),
    samples: plots.samples.map(percentiles),
  } } });
  const buckets = new Map<string, string[]>();
  const bucketFor = (digest: string) => "plots/" + (parseInt(digest.slice(0, 2), 16) % 24);
  for (const digest of Object.keys(plots.lookup)) {
    const bucket = bucketFor(digest);
    buckets.set(bucket, [...(buckets.get(bucket) ?? []), digest]);
  }
  for (const [bucket, digests] of buckets) {
    const lookup = pick(plots.lookup, digests);
    const indices = digests.flatMap(id => plots.lookup[id]);
    const groups = Object.fromEntries(indices.map(i => [i, plots.groups[i]]));
    const metrics = new Set(indices.flatMap(i => Object.values(plots.groups[i].metrics))
      .filter((value): value is number => typeof value === "number"));
    emit(bucket, { assets: {
      workloadData: { lookup, groups, schema: plots.schema,
        samples: Object.fromEntries([...metrics].map(i => [i, plots.samples[i]])) },
      planRelations: pick(planRelations, indices.map(String)),
    } });
  }
  const packages: Record<string, string> = Object.create(null);
  for (const row of rows) {
    if (row.stage !== "verified_generation") continue;
    const use = row.direction + "/" + row.use;
    const digest = data.default_packages.lookup[use]?.[row.key]?.[0];
    if (!digest || !plots.lookup[digest]) continue;
    const route = encodeURIComponent(destination(row));
    const bucket = bucketFor(digest);
    packages[route] ??= bucket;
    packages[route + "/" + use] = bucket;
  }
  const rotation = rows.find(row => row.stage === "verified_generation" && row.local.mode === "prefix_pair");
  if (rotation) related["instances/rotation"] = [packages[encodeURIComponent(destination(rotation))]].filter(Boolean);
  return { files, manifest: { shards, related, packages } };
}
export type WorkloadManifest = ReturnType<typeof splitWorkloads>["manifest"];
