import audit from "../../../data/group-research/research-audit.v3.json";

// Both search surfaces index the reviewed community terms at publication.
const comparisonTerms = new Map(audit.items.map(record => [record.modId, [
  record.axis,
  record.reason,
  ...record.sources.flatMap(({ label, url }) => {
    const pr = url.match(/\/pull\/(\d+)/)?.[1];
    return [label, url, pr ? "#" + pr : ""];
  }),
].join(" ")]));

export function comparisonSearchText(id: string): string {
  return comparisonTerms.get(id) ?? "";
}
