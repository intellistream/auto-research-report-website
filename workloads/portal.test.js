import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { JSDOM } from "jsdom";
import pins from "./assets.json";

it("ships a matched shell and aggregate catalog without local service dependencies", () => {
  const read = name => readFileSync("workloads/assets/" + name);
  const entry = readFileSync("workloads/index.html", "utf8");
  const page = JSDOM.fragment(entry);
  const scripts = [...page.querySelectorAll('script[type="module"]')];
  expect(scripts).toHaveLength(1);
  const source = scripts[0].getAttribute("src");
  expect(source).toMatch(/^\.\/[a-zA-Z0-9._-]+\.js$/);
  expect(readFileSync(new URL(source, import.meta.url)).length).toBeGreaterThan(0);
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
