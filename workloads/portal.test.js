import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import pins from "./assets.json";

it("ships a matched shell and aggregate catalog without local service dependencies", () => {
  const read = name => readFileSync("public/workload-studio/" + name);
  const entry = readFileSync("workloads/index.html", "utf8");
  expect(entry).toContain("./portal.js");
  expect(entry).not.toContain("/studio/");
  for (const [name, hash] of Object.entries(pins)) {
    expect(createHash("sha256").update(read(name)).digest("hex")).toBe(hash);
  }
  const data = JSON.parse(gunzipSync(read("catalog.json.gz")).toString("utf8"));
  for (const rows of [data.sources, data.mod_routes.rows, data.direction_index.directions, data.factor_index.factors]) {
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
  }
  expect(data.sources.some(row => row.id === "FRONTIERSCIENCE")).toBe(true);
  expect(data.mod_routes.mechanisms.command_templates.build_verify).toContain("{config_id}");
});
