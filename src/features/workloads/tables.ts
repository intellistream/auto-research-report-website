import type { Histogram, PackedCounts } from "../../../scripts/workload-data";

type Dict = Record<string, unknown>;
export type Shard = {
  catalog?: Dict;
  assets?: Dict;
  histograms?: Histogram[];
};

// Reassemble keyed tables without flattening provenance or changing sample IDs.
function combine(into: Dict, from: Dict = {}) {
  for (const [key, value] of Object.entries(from)) {
    if (key === "workloadData") {
      const plots = (into[key] ??= { groups: [], samples: [], lookup: {} }) as Dict;
      for (const [table, rows] of Object.entries(value as Dict)) {
        if (table === "schema") plots.schema = rows;
        else Object.assign(plots[table] as object, rows);
      }
    } else if (key === "deep_profiles" || key === "datasetData" || key === "source_scope") {
      combine((into[key] ??= {}) as Dict, value as Dict);
    } else if (Object.hasOwn(into, key)) Object.assign(into[key] as object, value);
    else into[key] = value;
  }
}

export function unpackCounts([scale, values, weights]: PackedCounts) {
  let previous = 0;
  return values.map((value, i) => [scale ? (previous += value) / scale : value, weights[i]]);
}

export function materialize(shards: Shard[]) {
  const catalog: Dict = {}, assets: Dict = {};
  for (const shard of shards) {
    combine(catalog, shard.catalog);
    combine(assets, shard.assets);
    if (shard.histograms) {
      const guide = catalog.factor_guide as { samples: Record<string, Dict[]> };
      for (const [ref, i, counts, continuation] of shard.histograms) {
        const sample = guide.samples[ref][i];
        sample.counts = unpackCounts(counts);
        if (continuation) sample.continuation = continuation;
        delete sample.measured;
      }
    }
  }
  return { catalog, assets };
}
