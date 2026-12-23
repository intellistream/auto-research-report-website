import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, it } from "vitest";
import directory from "virtual:workload-directory";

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

it("the lightweight site directory targets exactly the canonical offline configurations", () => {
  const links = directory.configurations.map(r => "#instances/detail/" + encodeURIComponent(r.key));
  assert.equal(new Set(links).size, links.length);
  assert.deepEqual(links, Array.from(studio.instanceFinder.entries, r => studio.workloads.anchor(r)));
  assert.equal(directory.sources.length, win.studioSnapshot.sources.length);
  assert.equal(directory.directions.length, win.studioSnapshot.direction_index.directions.length);
});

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
    assert.equal(["request","adapters","common"].includes(row.transfer), available.has(id), row.key);
    available.delete(id);
  }
  assert.equal(available.size, 0);
  const beir = entries.filter(r => r.sources.includes("BEIR_NFCORPUS"));
  assert.equal(beir.length, 3);
  assert.equal(studio.topics.coverage("BEIR_NFCORPUS").formats.request, 3);
  for (const row of beir) assert.ok(open(row).querySelector(".ex-commands pre"));
  const blocked = entries.find(r => r.local.mode === "placement_pair");
  assert.equal(open(blocked).querySelector(".ex-file"), null);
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

function report(changes, run = {}) {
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
    columns: "input planned_ns submitted_ns first_ns last_ns finished_ns output cached status",
    config: digest, plan: digest, conditions: digest, result_sha256: digest,
    journal_sha256: digest, responses: digest, activation_verified: false, ranking_eligible: false,
    rows: [
      [42, 0, 1, 2, 3, 4, 2, 0, "ok"], [64, 0, 2, 3, 4, 5, 2, 0, "ok"],
      [42, 0, 3, null, null, 5, 0, null, "error"], [64, 0, null, null, null, null, 0, null, "not_sent"],
    ], score, ...run,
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
  root.querySelector("button").click();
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
    assert.ok(root.querySelector("[aria-live]").textContent.trim());
    assert.equal(root.querySelector("input:not([multiple])").parentElement.hidden, true);
  }
});

it("allows baseline without an implementation and never registers an unexecuted plan", () => {
  const root = open(studio.instanceFinder.entries.find(r => r.key === "query_pair/depth/1"));
  const hit = () => { throw new Error("Unexpected automatic registration"); };
  const before = win.localStorage.length;
  win.studioSite.remember = hit;
  try {
    for (const kind of ["optimization", "load"]) {
      select(root.querySelector(".ex-type"), kind);
      assert.equal(root.querySelector(".ex-mod").value, "baseline");
      const sections = root.querySelectorAll(".ex-commands section");
      assert.equal(sections.length, kind === "load" ? 2 : 1);
      for (const section of sections) {
        const command = section.querySelector("pre").textContent;
        assert.match(command, /--arm off --mod baseline /);
        assert.doesNotMatch(command, /--send/);
        section.querySelector("summary").click();
      }
    }
    root.querySelector('.experiment-steps a[href="#runs"]').onclick();
    assert.equal(win.localStorage.length, before);
  } finally {
    delete win.studioSite.remember;
  }
});

it("generates distinct commands, lets the user override and carries the plan into comparison", () => {
  const root = open(studio.instanceFinder.entries.find(r => r.key === "query_pair/depth/1"));
  const get = q => root.querySelector(q);
  const mod = "pyramidkv-ascend-migration";
  select(get(".ex-type"), "interaction");
  get('[data-mod="' + mod + '"] button').click();
  assert.equal(get(".ex-mod").value, mod);
  const pre = [...root.querySelectorAll(".ex-commands section")].map(s => s.querySelector("pre").textContent);
  assert.equal(new Set(pre.map(s => s.match(/--output (\S+)/)[1])).size, 4);
  const tags = pre.map(s => s.match(/--record-id ([a-f0-9]{32}) --offer-return/)[1]);
  assert.equal(new Set(tags).size, 1);
  const plans = new Set();
  win.studioSite.remember = intent => plans.add(intent.study);
  assert.equal(plans.size, 0);
  get(".ex-commands summary").click();
  assert.equal(plans.size, 0);
  delete win.studioSite.remember;
  assert.equal(pre.filter(s => s.includes("--arm on")).length, 2);
  assert.equal(pre.filter(s => s.includes("contrast.requests")).length, 2);
  select(get(".ex-type"), "implementation");
  get(".ex-manual input").click();
  select(get(".ex-second"), "prefix-router-migration");
  assert.equal(root.querySelectorAll(".ex-commands section").length, 2);
  get('.experiment-steps a[href="#runs"]').onclick();
  const holder = win.document.createElement("div");
  holder.append(win.document.createElement("div"));
  studio.experiment.intake(holder.firstChild);
  assert.equal(holder.querySelectorAll(".ex-plan li").length, 2);
});

it("compares only compatible groups, including an unordered complete 2x2 design", async () => {
  const root = win.document.createElement("div");
  root.append(win.document.createElement("div"));
  studio.experiment.intake(root.firstChild);
  const input = root.querySelector("input[multiple]");
  root.querySelector("button").click();
  const run = (id, group, arm, extra={}) => report({}, {
    run: id.repeat(32), group, arm, mod: "pyramidkv-ascend-migration",
    inputs: group.repeat(64), plan: group.repeat(64), environment: "e".repeat(64),
    conditions: group.repeat(64), ...extra,
  });
  const a=run("1","a","off"), b=run("2","a","on"), c=run("3","b","off"), d=run("4","b","on");
  async function read(files) {
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await input.onchange({ target: input });
    return root.querySelector("table");
  }
  assert.ok(await read([a,c]));
  assert.ok(await read([a,b]));
  assert.ok(await read([b,run("5","a","on",{mod:"other"})]));
  assert.equal((await read([d,b,c,a])).querySelectorAll("th").length, 8);
  for(const invalid of [[a,d],[a,a],[a,b,a,d],[a,b,c,run("5","b","on",{environment:"f".repeat(64)})]]) {
    assert.equal(await read(invalid), null);
  }
});

function importer() {
  const holder = win.document.createElement("div");
  holder.append(win.document.createElement("div"));
  studio.experiment.intake(holder.firstChild);
  holder.querySelector("button").click();
  const fields = holder.querySelectorAll("input");
  const output = holder.querySelector("[aria-live]");
  async function add(file, first = false) {
    const input = fields[first ? 0 : 1];
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await input.onchange({ target: input });
    return output;
  }
  return { add, holder };
}

function permutations(list) {
  return list.length ? list.flatMap((item,i) =>
    permutations(list.filter((_,j) => i !== j)).map(rest => [item,...rest])) : [[]];
}

it("accepts all 24 incremental import orders in auto mode", async () => {
  const { add } = importer();
  const groups = ["a","b"].flatMap((group,i) => ["off","on"].map((arm,j) => report({},{
    run: String(i*2+j+1).repeat(32), group, arm, mod: "pyramidkv-ascend-migration",
    inputs: group.repeat(64), plan: group.repeat(64), environment: "e".repeat(64),
    conditions: group.repeat(64),
  })));
  let complete = 0;
  const summaries = new Set();
  for (const order of permutations(groups)) {
    let out;
    for (const [i,file] of order.entries()) out = await add(file, i === 0);
    if (out.querySelectorAll("th").length === 8) {
      complete++;
      summaries.add(out.textContent);
    }
  }
  assert.equal(complete, 24);
  assert.equal(summaries.size, 1);
});

it("keeps compatible partial designs and rejects unrelated runs without losing progress", async () => {
  const { add, holder } = importer();
  const cell = (id,group,arm,extra={}) => report({}, {
    run:id.repeat(32),group,arm,mod:"pyramidkv-ascend-migration",inputs:group.repeat(64),
    plan:group.repeat(64),environment:"e".repeat(64),conditions:group.repeat(64),...extra,
  });
  await add(cell("1","a","off"), true);
  const pending = await add(cell("2","b","on"));
  assert.match(pending.textContent,/2\s*\/\s*4/);
  assert.equal(pending.querySelector("table"),null);
  for (const bad of [cell("3","a","off"),cell("4","c","on"),
    cell("5","a","on",{conditions:"f".repeat(64)}), cell("6","a","on",{mod:"other"}),
    cell("7","b","off",{environment:"f".repeat(64)})]) {
    const rejected = await add(bad);
    assert.equal(rejected.querySelector("table"), null);
    assert.ok(rejected.textContent.trim());
    assert.equal(holder.querySelector("input:not([multiple])").parentElement.hidden, false);
  }
  assert.match((await add(cell("8","a","on"))).textContent,/3\s*\/\s*4/);
  assert.equal((await add(cell("9","b","off"))).querySelectorAll("th").length,8);
  select(holder.querySelector("select"),"load");
  await add(cell("1","a","off"),true);
  assert.equal((await add(cell("2","b","on"))).querySelector("table"), null);
  assert.ok((await add(cell("3","b","off"))).querySelector("table"));
});

it("rejects a rehashed column swap, missing definitions and extra columns", async () => {
  const { add, holder } = importer();
  const columns = "input planned_ns submitted_ns first_ns last_ns finished_ns output cached status";
  const rows = [[42,0,1,2,3,4,2,1,"ok"]];
  const valid = {rows,score:null,columns};
  assert.ok((await add(report({},valid),true)).querySelector("table"));
  for (const changed of [
    {columns:columns.replace("output cached","cached output"),rows:[[42,0,1,2,3,4,1,2,"ok"]]},
    {columns:undefined}, {columns:columns+" other"}, {columns:columns.split(" ")},
  ]) {
    const out = await add(report({}, {...valid,...changed}),true);
    assert.equal(out.querySelector("table"), null);
    assert.ok(out.textContent.trim());
    assert.equal(holder.querySelector("input:not([multiple])").parentElement.hidden, true);
  }
});

for(const [key,max] of [["visual_control_pair/DOCVQA/A05","5,214"],["visual_control_pair/frames","10,396"]]) {
  it("refreshes MOD evidence without a generic runner for "+key, () => {
    const root = open(studio.instanceFinder.entries.find(r => r.key === key));
    const plot = root.querySelector(".wp-arm");
    const recommendation = () => root.querySelector('.mm-grid [data-mod="pyramidkv-ascend-migration"]');
    assert.ok(recommendation().textContent.includes(max));
    select(plot,"1");
    assert.equal(!!recommendation(),false);
    assert.equal(root.querySelector(".ex-commands"),null);
    select(plot,"0");
    assert.ok(recommendation().textContent.includes(max));
  });
}

it("shows how many rendered inputs can cross the PyramidKV gate for each file", () => {
  const panel = open(studio.instanceFinder.entries.find(r=>r.key==="query_pair/depth/1"));
  const group = panel.querySelector(".wp-arm");
  const eligible = () => panel.querySelector(".mm-grid [data-mod='pyramidkv-ascend-migration'] progress");
  assert.equal(eligible().value, 11);
  assert.equal(eligible().max, 99);
  select(group, "1");
  assert.equal(eligible(), null);
  assert.match(panel.querySelector(".mm-choices").textContent,/0 \/ 99/);
  select(group, "0");
  assert.equal(eligible().value, 11);
});

it("uses a strict threshold and retains unknowns without estimating a hit rate", () => {
  const box = win.document.createElement("div");
  studio.pyramidScreen.calculator(box);
  const input = box.querySelector("input");
  const out = box.querySelector("[aria-live]");
  function enter(value) {
    input.value = value;
    input.dispatchEvent(new win.Event("input"));
    return out.textContent;
  }
  assert.match(enter("4096"),/可跳过/);
  assert.match(enter("4097"),/建议保留/);
  assert.match(enter("900, ?"),/待补充/);
  assert.match(enter("4097, 30, ?"),/1 \/ 3/);
  assert.match(enter("1,,4096"),/正整数/);
  enter("2048");
  select(box.querySelector("select"),"unknown");
  assert.match(out.textContent,/先保留/);
  assert.equal(out.querySelector("progress"),null);
});

it("keeps direction ownership, shared use paths and routes in sync", () => {
  const nav = studio.navAtlas;
  const all = nav.domains.flatMap(group => group.questions);
  assert.equal(nav.domains.length, 15);
  assert.equal(nav.topics.length, 17);
  assert.equal(all.length, 89);
  assert.equal(new Set(all.map(item => item.id)).size, 89);
  const paths = win.studioSnapshot.use_coverage.scope.map(x => x.direction + "/" + x.use);
  assert.deepEqual(new Set(all.flatMap(item => item.uses)), new Set(paths));
  assert.equal(paths.length, 59);
  assert.equal(nav.contains("separation", "I01", "main"), true);
  assert.equal(nav.contains("service", "I01", "main"), true);
  assert.equal(nav.contains("kv", "F03", "main"), false);
  assert.equal(nav.contains("storage", "F03", "main"), true);
  studio.router.go("catalog/domain/separation/R61");
  assert.ok(win.document.querySelector("#dg-R61[open]"));
  studio.router.go("catalog/domain/reliability/R88");
  assert.equal(win.document.querySelectorAll("#dg-R88 .at-line").length, 0);
  studio.router.go("instances/domain/routing");
  assert.equal(win.document.querySelector("#at-domain").value, "routing");
  assert.equal(win.document.querySelector("#at-purpose").options.length, 4);
});

it("keeps capped first-token observations identical in history, comparison and bands", async () => {
  const {activate} = await import("./workspace-context.js");
  const {readReceived} = await import("./history.js");
  const release = activate({Studio: studio});
  try {
    const rows = [8, 10, 12].map(ms => [42, 0, 0, ms*1e6, ms*1e6, 13e6, 1, 0, "truncated"]);
    const base = {rows, environment:"a".repeat(64), inputs:"b".repeat(64), group:null, score:null};
    const diagnostic = {...base, diagnostic:"prefill-1"};
    const file = report({}, diagnostic);
    const record = await readReceived(file);
    assert.deepEqual([record.success,record.at_limit,record.ttft_ms], [3,3,10]);
    const {add} = importer();
    const output = await add(file, true);
    assert.match(output.textContent, /有效观测3 \/ 3/);
    assert.match(output.textContent, /首字 P50 · ms10/);
    assert.match(output.querySelector(".ex-bands").textContent, /3 \/ 3/);
    const normal = await readReceived(report({},base));
    assert.deepEqual([normal.success, normal.ttft_ms], [0,null]);
    await assert.rejects(readReceived(report({}, {...diagnostic,rows:[[42,0,0,1,2,3,2,0,"truncated"]]})));
    const mixed = await add(report({}, {...base,run:"c".repeat(32)}));
    assert.match(mixed.textContent, /统计口径不同/);
  } finally { release(); }
});
