import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, it } from "vitest";

let win, studio;
beforeAll(async () => {
  const page = new JSDOM(readFileSync("workloads/index.html", "utf8"), {
    url: "https://example.org/workloads/index.html#instances",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  win = page.window;
  win.scrollTo = win.HTMLElement.prototype.scrollIntoView = () => {};
  win.TextEncoder = TextEncoder;
  Object.defineProperty(win, "crypto", { value: webcrypto });
  win.studioSite = { show: () => false };
  win.studioSnapshot = JSON.parse(gunzipSync(readFileSync("workloads/assets/catalog.json.gz")));
  win.eval(readFileSync("workloads/assets/app.js", "utf8"));
  await new Promise(resolve => win.addEventListener("load", resolve, { once: true }));
  studio = win.Studio;
}, 30000);
afterAll(() => win?.close());

function open(record) {
  studio.router.go(studio.workloads.anchor(record).slice(1));
  return win.document.querySelector("#wl-panel");
}

function select(field, value) {
  field.value = value;
  assert.equal(field.value, value);
  field.dispatchEvent(new win.Event("change", { bubbles: true }));
}

it("uses the benchmark file index for both the catalog and the command panel", () => {
  const entries = studio.instanceFinder.entries;
  const available = new Set(Object.keys(studio.experimentIndex));
  for (const row of entries) {
    const id = studio.workloads.configId(row);
    assert.equal(row.transfer === "request", available.has(id), row.key);
    available.delete(id);
  }
  assert.equal(available.size, 0);
  const beir = entries.filter(r => r.sources.includes("BEIR_NFCORPUS"));
  assert.equal(beir.length, 3);
  assert.equal(studio.topics.coverage("BEIR_NFCORPUS").formats.request, 0);
  for (const row of beir) assert.equal(open(row).querySelector(".ex-file"), null);
});

it("synchronizes evidence, input file, plot and MOD commands on DuReader", () => {
  const depth = n => studio.instanceFinder.entries.find(r => r.key === "query_pair/depth/" + n);
  const root = open(depth(1));
  const get = selector => root.querySelector(selector);
  const id = "pyramidkv-ascend-migration";
  const reason = () => get('[data-mod="' + id + '"] strong')?.textContent;
  const commands = () => get(".ex-commands").textContent;
  assert.match(reason(), /6,870/);
  select(get(".ex-mod"), id);
  assert.match(commands(), /--arm on/);
  select(get(".ex-file"), "1");
  assert.equal(get(".wp-arm").value, "1");
  assert.equal(reason(), undefined);
  assert.equal(get(".ex-mod").value, "baseline");
  assert.equal(get('.ex-mod option[value="' + id + '"]'), null);
  assert.match(commands(), /--file contrast\.requests\.jsonl/);
  assert.doesNotMatch(commands(), /--arm on|pyramidkv|baseline\.requests/);
  select(get(".wp-arm"), "0");
  assert.equal(get(".ex-file").value, "0");
  assert.match(reason(), /6,870/);
  // Both files in this other configuration exceed the cutoff, with different maxima.
  open(depth(3));
  select(get(".ex-file"), "1");
  assert.match(reason(), /5,813/);
});

function report(changes) {
  const digest = "d".repeat(64);
  const score = {
    schema: "studio-mmlu-projected-quality/v1", extractor: "a".repeat(40),
    official: false, ranking_eligible: false, planned: 4,
    states: { ok: 2, error: 1, not_sent: 1 }, outcomes: { correct: 2, error: 1, not_sent: 1 },
    distinct_prompts: 4, always_correct: 2, sometimes_correct: 0, correct_fraction: 0.5,
    ...changes,
  };
  const payload = JSON.stringify({
    schema: "studio-experiment/1", run: "b".repeat(32), arm: "off", mod: "baseline",
    config: digest, plan: digest, conditions: digest, result_sha256: digest,
    journal_sha256: digest, responses: digest, activation_verified: false, ranking_eligible: false,
    rows: [
      [42, 0, 1, 2, 3, 4, 2, 0, "ok"], [64, 0, 2, 3, 4, 5, 2, 0, "ok"],
      [42, 0, 3, null, null, 5, 0, null, "error"], [64, 0, null, null, null, null, 0, null, "not_sent"],
    ], score,
  });
  // Recompute the envelope so a rejection must come from content validation.
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const text = JSON.stringify({ payload, sha256 });
  return { size: Buffer.byteLength(text), text: async () => text };
}

it("rejects impossible grades even with a valid digest and clears prior comparisons", async () => {
  const root = win.document.createElement("div");
  root.append(win.document.createElement("div"));
  studio.experiment.intake(root.firstChild);
  const input = root.querySelector("input[multiple]");
  async function read(changes) {
    Object.defineProperty(input, "files", { configurable: true, value: [report(changes)] });
    await input.onchange({ target: input });
  }
  await read({});
  assert.match(root.querySelector("table").textContent, /50%/);
  for (const changes of [
    { outcomes: { correct: 4 }, correct_fraction: 1, always_correct: 4 },
    { states: { ok: 2, timeout: 1, not_sent: 1 } },
    { outcomes: { correct: 2, error: 2 } },
    { outcomes: { correct: 2, invalid: -1, incorrect: 1, error: 1, not_sent: 1 } },
    { correct_fraction: 1 },
  ]) {
    await read(changes);
    assert.equal(root.querySelector("table"), null);
    assert.match(root.querySelector("[aria-live]").textContent, /评分/);
  }
});
