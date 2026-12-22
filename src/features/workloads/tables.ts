import type { PackedCounts } from "../../../scripts/workload-data";

type Dict = Record<string, unknown>;
export type Shard = {
  catalog?: Dict;
  assets?: Dict;
  histograms?: [string, number, PackedCounts][];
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
      const guide = catalog.factor_guide as { samples: Record<string, { counts: number[][] }[]> };
      for (const [ref, i, counts] of shard.histograms) guide.samples[ref][i].counts = unpackCounts(counts);
    }
  }
  return { catalog, assets };
}
