// Test an existing root build via TOPIC_DIST, or build once for the publication CI.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import test, { after, before } from "node:test";
import { build } from "vite";
import { chromium } from "playwright-core";

const origin = "https://topics.test";
const dist = process.env.TOPIC_DIST
  ? resolve(process.env.TOPIC_DIST)
  : await mkdtemp(resolve(tmpdir(), "topic-recovery-"));
if (!process.env.TOPIC_DIST) {
  before(async () => { await build({ base: "/", logLevel: "error", build: { outDir: dist, emptyOutDir: true } }); });
  after(() => rm(dist, { recursive: true, force: true }));
}

const pinned = "/topics/aclgraph?view=analysis-source&version=698b8cfa862a627cdd3795746e94972cf5b1f6f5b26904656920186f4ec8e03b";
const shard = id => "**/word-reports/topic-index/*/" + id + ".json";

test("every built topic is a lossless single-record slice of the directory batch", async () => {
  const raw = await readFile(resolve(dist, "word-reports/topics.json"));
  const batch = createHash("sha256").update(raw).digest("hex");
  const { schemaVersion, topics } = JSON.parse(raw);
  for (const topic of topics) {
    const file = resolve(dist, "word-reports/topic-index", batch, topic.id + ".json");
    assert.deepEqual(JSON.parse(await readFile(file)), { schemaVersion, topics: [topic] });
  }
});

async function reader(t) {
  const browser = await chromium.launch({ executablePath: process.env.FEEDBACK_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 960 } });
  page.setDefaultTimeout(10000);
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1)));
    if (url.origin !== origin || !file.startsWith(dist + sep) || !existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({ path: file });
  });
  return page;
}

test("topic panels and their diagrams follow the reader's theme switch", async t => {
  const page = await reader(t);
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const [topic, panel, accent, property] of [
    ["speculative-decoding", ".specdec-mech-round", ".specdec-mech-control [aria-pressed=true]", "backgroundColor"],
    ["distributed-inference-control-plane", ".cp-map-scroll", ".cp-arch-line", "stroke"],
    ["slo-inference-execution", ".slo-replay-stage", ".slo-replay-play", "backgroundColor"],
    ["kv-eviction", ".kv-stage", ".kv-play", "backgroundColor"],
    ["kv-reuse", ".kv-manual", ".kv-route-options [aria-pressed=true]", "color"],
    ["pipeline-reordering", ".pipeline-forward-overview", ".pipeline-forward-nav a", "color"],
  ]) {
    await page.goto(origin + "/#/topics/" + topic);
    const section = page.locator(panel).first();
    const color = (locator, key) => locator.evaluate((el, key) => getComputedStyle(el)[key], key);
    const control = section.locator(accent).first();
    const background = await color(section, "backgroundColor");
    const highlight = await color(control, property);
    await page.getByRole("button", { name: /切换至[深浅]色模式/ }).click();
    assert.notEqual(await color(section, "backgroundColor"), background, topic + " panel");
    assert.notEqual(await color(control, property), highlight, topic + " accent");
  }
});

async function verifyPinnedReader(page) {
  const title = JSON.parse(await readFile(resolve(dist, "word-reports/topics.json"), "utf8"))
    .topics.find(topic => topic.id === "aclgraph").title;
  await page.getByRole("heading", { level: 1, name: title, exact: true }).waitFor();
  const source = page.locator(".pinned-source");
  assert.equal(await source.locator("code").getAttribute("title"), new URL(pinned, origin).searchParams.get("version"));
  assert.equal(await source.getByRole("link").getAttribute("href"), "#/topics/aclgraph?view=analysis");
}

test("a failed evidence read leaves the chart, report links, filters and a draft usable", async t => {
  const page = await reader(t);
  const requests = [];
  page.on("request", request => requests.push(request.url()));
  const index = "**/reader/*/observations.json";
  await page.route(index, route => route.fulfill({ status: 503 }));
  await page.goto(origin + "/#/?from=2026-11-01", { waitUntil: "domcontentloaded" });
  const source = page.getByRole("group", { name: "社区来源" }).getByRole("button", { name: "vLLM", exact: true });
  await source.click();
  await page.locator(".mx-row").first().waitFor();
  const issue = page.locator(".research-day").first();
  const href = await issue.getAttribute("href");
  const question = page.locator(".research-index input, .research-index textarea").first();
  await question.fill("KV Cache");
  assert(!requests.some(url => /\/(catalog|flow-index|observations|chapters)\.json$/.test(url)));
  await page.locator("button.mx-all").click();
  const url = page.url();
  await page.locator(".map-v2-pr-list button").waitFor();
  await page.unroute(index);
  await page.locator(".map-v2-pr-list button").press("Enter");
  await page.locator(".map-v2-pr-row").first().waitFor();
  assert.equal(await source.getAttribute("aria-pressed"), "true");
  assert.equal(await question.inputValue(), "KV Cache");
  assert.equal(await issue.getAttribute("href"), href);
  assert.equal(page.url(), url);
  assert.equal(requests.filter(url => /\/(catalog|flow-index)\.json$/.test(url)).length, 0);
});

test("a failed lazy reader does not trap history, sibling routes or pinned versions", async t => {
  const page = await reader(t);
  const retry = retryButton(page);
  await page.route("**/assets/AclGraphGuide-*.js", route => route.fulfill({ status: 404 }));
  await page.goto(origin + "/#/topics/kv-reuse");
  const title = page.locator(".topic-page h1").first();
  await title.waitFor();
  const original = await title.innerText();
  await navigate(page, "/topics/aclgraph");
  await retry.waitFor();
  await page.goBack();
  await title.waitFor();
  assert.equal(await title.innerText(), original);
  await navigate(page, "/topics/kv-quantization");
  await page.waitForFunction(old => {
    const h = document.querySelector(".topic-page h1");
    return h && h.innerText !== old;
  }, original);
  await navigate(page, "/topics/aclgraph");
  await retry.waitFor();
  await navigate(page, pinned);
  await verifyPinnedReader(page);
  await page.locator(".acl-problem-section").first().waitFor();
  assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation").length), 1);
});

async function appliedSheet(page, sheet) {
  await page.waitForFunction(name => [...document.styleSheets].some(style =>
    !style.disabled && style.href?.includes("/assets/" + name + "-") && style.cssRules.length), sheet);
}

for (const sheet of ["KvReuseTopic", "topics"]) {
  test("a failed " + sheet + " stylesheet cannot silently render an unstyled reader", async t => {
    const page = await reader(t);
    const css = "**/assets/" + sheet + "-*.css";
    await page.route(css, route => route.fulfill({ status: 404 }));
    // Let the speculative import fail before the catalog allows React.lazy to mount.
    const failed = page.waitForResponse(r => r.status() === 404 && r.url().endsWith(".css"));
    await page.route(shard("kv-reuse"), async route => {
      await failed;
      await route.fallback();
    }, { times: 1 });
    await page.goto(origin + "/#/topics/kv-reuse");
    await retryButton(page).waitFor();
    assert.equal(await page.locator(".kv-layer-map").count(), 0);
    await page.unroute(css);
    await retryButton(page).click();
    await page.locator(".kv-trace-cells").first().waitFor({ state: "attached" });
    await appliedSheet(page, sheet);
    await page.locator(".kv-layer-map").first().waitFor();
  });
}

const directoryLink = (page, id) => page.locator('a[href="#/topics/' + id + '"]').first();
async function navigate(page, path) {
  // A previous route's recovery card must not satisfy the next assertion.
  const old = await retryButton(page).elementHandles();
  await page.evaluate(path => { location.hash = path; }, path);
  if (old.length) await old[0].waitForElementState("hidden");
}
const retryButton = page => page.getByRole("button", { name: "重新加载网页" });

function indexRequests(page) {
  const requests = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (/^\/word-reports\/(?:topics\.json$|topic-index\/)/.test(path)) requests.push(path.split("/").at(-1));
  });
  return requests;
}

test("idle directory loads no details and focus warms just the selected topic once", async t => {
  const page = await reader(t);
  const requests = indexRequests(page);
  await page.goto(origin + "/#/topics");
  const link = directoryLink(page, "operator-optimization");
  await link.waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual(requests, []);
  const response = page.waitForResponse(shard("operator-optimization"));
  await link.focus();
  await response;
  await link.press("Enter");
  await page.locator(".op-experiment").first().waitFor({ state: "attached" });
  assert.deepEqual(requests, ["operator-optimization.json"]);
  await navigate(page, "/topics/pipeline-reordering");
  await page.locator(".pipeline-topic").first().waitFor({ state: "attached" });
  assert.deepEqual(requests, ["operator-optimization.json"]);
});

test("operator problem and card links open analysis without loading the guide", async t => {
  const page = await reader(t);
  const guides = [];
  page.on("request", request => {
    if (/\/assets\/OperatorGuide-/.test(request.url())) guides.push(request.url());
  });
  await page.goto(origin + "/#/topics/operator-optimization?problem=shape-dispatch");
  await page.locator("#problem-shape-dispatch").waitFor();
  await navigate(page, "/topics/operator-optimization?card=hydragen");
  await page.getByRole("dialog", { name: /Hydragen/ }).waitFor();
  assert.deepEqual(guides, []);
});

function aclReaderRequests(page) {
  const loaded = new Set();
  page.on("request", request => {
    const asset = new URL(request.url()).pathname.match(/\/assets\/(AclGraphGuide|AclGraphAnalysisPage|aclgraph-problems)-[^/]+\.js$/);
    if (asset) loaded.add(asset[1]);
  });
  return loaded;
}

test("the ACL Graph guide defers analysis and problem data until the section is opened", async t => {
  const page = await reader(t);
  const loaded = aclReaderRequests(page);
  await page.goto(origin + "/#/topics/aclgraph");
  await page.getByTestId("aclgraph-guide").waitFor();
  assert.deepEqual([...loaded], ["AclGraphGuide"]);
  await page.locator('.topic-detail-nav a[href="#/topics/aclgraph?view=analysis"]').press("Enter");
  await page.getByTestId("aclgraph-analysis").waitFor();
  assert.ok(loaded.has("AclGraphAnalysisPage"));
  // Rollup may co-locate the problems with their only consumer. Verify
  // that a selected problem actually opens with its attached evidence.
  await page.getByTestId("aclgraph-analysis").locator('a[href*="problem="]').first().click();
  await page.locator("[data-card-id]").first().waitFor({ state: "attached" });
  await page.goBack();
  await page.getByTestId("aclgraph-analysis").waitFor();
  await page.goBack();
  await page.getByTestId("aclgraph-guide").waitFor();
});

test("a legacy ACL Graph evidence link opens its problem without fetching the guide", async t => {
  const page = await reader(t);
  const loaded = aclReaderRequests(page);
  await page.goto(origin + "/#/topics/aclgraph?view=evidence&problem=p4");
  await page.waitForURL(url => url.hash === "#/topics/aclgraph?view=analysis&problem=p4");
  await page.locator('[data-card-id="paper-aimuyo2025flashmoe"]').first().waitFor();
  assert.equal(loaded.has("AclGraphGuide"), false);
});

test("focusing the ACL Graph analysis link warms only the requested section", async t => {
  const page = await reader(t);
  const loaded = aclReaderRequests(page);
  await page.goto(origin + "/#/topics");
  const link = page.locator('.topic-section-links a[href="#/topics/aclgraph?view=analysis"]');
  const warm = page.waitForRequest("**/assets/AclGraphAnalysisPage-*.js");
  await link.focus();
  await warm;
  await link.press("Enter");
  await page.getByTestId("aclgraph-analysis").waitFor();
  assert.equal(loaded.has("AclGraphGuide"), false);
});

test("the topic reader links to MODs without fetching the research atlas until navigation", async t => {
  const page = await reader(t);
  const atlas = [];
  page.on("request", request => {
    if (/\/assets\/(?:research-atlas|research-topics|GroupMods)-[^/]+\.js$/.test(request.url())) {
      atlas.push(request.url());
    }
  });
  await page.goto(origin + "/#/topics/operator-optimization");
  const jump = page.locator(".topic-related-mods-jump");
  await jump.press("Enter");
  const section = page.locator("#topic-related-mods");
  assert.ok(await section.evaluate(el => el === document.activeElement));
  const detail = section.locator('a[href="#/group-mods?researchMod=vllm-hust-opset"]');
  const modName = await detail.innerText();
  assert.deepEqual(atlas, []);
  await detail.click();
  const problem = "#/topics/operator-optimization?view=analysis&problem=fusion-intermediate-traffic";
  // The outgoing topic also links to this problem while the MOD route is loading.
  const profile = page.getByRole("article", { name: modName, exact: true });
  const back = profile.locator('a[href="' + problem + '"]');
  await back.waitFor();
  assert.ok(atlas.length > 0);
  await back.click();
  await detail.waitFor();
  assert.equal(new URL(page.url()).hash, problem);
});

test("hovering a card never downloads the fallback and a failed prefetch can be retried", async t => {
  const page = await reader(t);
  const requests = indexRequests(page);
  await page.route(shard("kv-reuse"), route => route.fulfill({ status: 404 }), { times: 1 });
  await page.goto(origin + "/#/topics");
  const response = page.waitForResponse(shard("kv-reuse"));
  const link = directoryLink(page, "kv-reuse");
  await link.hover();
  assert.equal((await response).status(), 404);
  await page.waitForLoadState("networkidle");
  assert.deepEqual(requests, ["kv-reuse.json"]);
  await link.click();
  await page.locator(".kv-trace-cells").first().waitFor({ state: "attached" });
  assert.deepEqual(requests, ["kv-reuse.json", "kv-reuse.json"]);
});

test("cold pinned links request only their own shard and missing topics keep the directory link", async t => {
  const page = await reader(t);
  const requests = indexRequests(page);
  await page.goto(origin + "/#" + pinned);
  await verifyPinnedReader(page);
  assert.deepEqual(requests, ["aclgraph.json"]);
  await navigate(page, "/topics/no-such-topic");
  await page.getByText("没有找到该专题。", { exact: false }).first().waitFor();
  const link = page.getByRole("alert").getByRole("link");
  assert.equal(await link.getAttribute("href"), "#/topics");
});

test("legacy snapshots and mismatched shards fall back only when opening a detail", async t => {
  const page = await reader(t);
  const requests = indexRequests(page);
  await page.route(shard("kv-reuse"), route => route.fulfill({ status: 404 }));
  await page.route(shard("aclgraph"), route => route.fulfill({ json: { schemaVersion: 2, topics: [{ id: "other" }] } }));
  await page.goto(origin + "/#/topics/kv-reuse");
  await page.locator(".kv-trace-cells").first().waitFor({ state: "attached" });
  await navigate(page, pinned);
  await verifyPinnedReader(page);
  assert.deepEqual(requests, ["kv-reuse.json", "topics.json", "aclgraph.json", "topics.json"]);
});

test("leaving an in-flight detail cannot trigger the full fallback or replace its sibling", async t => {
  const page = await reader(t);
  const requests = indexRequests(page);
  const paused = Promise.withResolvers();
  await page.route(shard("aclgraph"), async route => {
    await paused.promise;
    await route.fulfill({ status: 404 });
  });
  const started = page.waitForRequest(shard("aclgraph"));
  try {
    await page.goto(origin + "/#/topics/aclgraph");
    await started;
    await navigate(page, "/topics/kv-reuse");
    await page.locator(".kv-trace-cells").first().waitFor({ state: "attached" });
  } finally { paused.resolve(); }
  await page.waitForLoadState("networkidle");
  assert.deepEqual(requests, ["aclgraph.json", "kv-reuse.json"]);
  assert.ok(await page.locator(".kv-trace-cells").count());
});

async function failOnFocus(page, sheet) {
  await page.goto(origin + "/#/topics");
  const css = "**/assets/" + sheet + "-*.css";
  await page.route(css, route => route.fulfill({ status: 404 }));
  // Wait for the speculative import to actually reject before the second reader starts.
  await page.evaluate(() => {
    window.addEventListener("vite:preloadError", () => { window.preloadFailed = true; }, { once: true });
  });
  await directoryLink(page, "kv-reuse").focus();
  await page.waitForFunction(() => window.preloadFailed);
  return () => page.unroute(css);
}

test("failed analysis CSS spares the guide but blocks live and pinned analysis until reload", async t => {
  const page = await reader(t);
  const restore = await failOnFocus(page, "AnalysisSelection");
  await directoryLink(page, "aclgraph").click();
  await page.getByTestId("aclgraph-guide").waitFor();
  await page.locator('.topic-detail-nav a[href="#/topics/aclgraph?view=analysis"]').click();
  await retryButton(page).waitFor();
  await page.goBack();
  await page.getByTestId("aclgraph-guide").waitFor();
  assert.notEqual(await page.evaluate(() => document.body.style.overflow), "hidden");
  await navigate(page, pinned);
  await retryButton(page).waitFor();
  await navigate(page, "/topics/aclgraph?view=analysis&problem=p4");
  await restore();
  await retryButton(page).click();
  await page.locator('[data-card-id="paper-aimuyo2025flashmoe"]').first().click();
  await page.locator(".acl-card-modal").waitFor();
  await appliedSheet(page, "AnalysisSelection");
  assert.ok(await page.locator(".acl-card-modal").evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight && rect.height > 0;
  }));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.body.style.overflow !== "hidden");
});

test("a second reader awaits in-flight layout CSS and recovers on reload", async t => {
  const page = await reader(t);
  await page.goto(origin + "/#/topics");
  const css = "**/assets/TopicDetailLayout-*.css";
  const paused = Promise.withResolvers();
  await page.route(css, async route => {
    await paused.promise;
    await route.fulfill({ status: 404 });
  });
  const started = page.waitForRequest(css);
  await directoryLink(page, "kv-reuse").focus();
  await started;
  try {
    const bundle = page.waitForResponse("**/assets/KvQuantizationTopic-*.js");
    await directoryLink(page, "kv-quantization").click();
    await bundle;
    assert.equal(await page.locator(".topic-detail-header").count(), 0);
  } finally { paused.resolve(); }
  await retryButton(page).waitFor();
  await navigate(page, "/topics/aclgraph?view=report&version=6dd5554a521e6faeb3477353dd6258a54089733402109dec9c3555eb67ba1d66");
  await retryButton(page).waitFor();
  await navigate(page, "/topics/kv-quantization");
  await page.unroute(css);
  await retryButton(page).click();
  await appliedSheet(page, "TopicDetailLayout");
  await page.locator(".topic-detail-nav").first().waitFor();
});

test("a brief outage during a detail preload recovers the shared sheet without replacing the document", async t => {
  const page = await reader(t);
  let interrupted = false;
  await page.route("**/assets/topics-*.css", route => {
    interrupted = true;
    return route.abort("internetdisconnected");
  }, { times: 1 });
  await page.goto(origin + "/#/topics/kv-reuse");
  await page.locator(".topic-detail-nav").first().waitFor();
  assert(interrupted);
  await appliedSheet(page, "topics");
  await navigate(page, "/topics");
  await appliedSheet(page, "topics");
  await directoryLink(page, "kv-reuse").waitFor();
  assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation").length), 1);
});

test("a cold shell CSS failure leaves a working reload action instead of a blank app", async t => {
  const page = await reader(t);
  const html = await readFile(resolve(dist, "index.html"), "utf8");
  const style = html.match(/<link rel="stylesheet"[^>]+href="([^"]+)"/)?.[1];
  assert.ok(style);
  await page.route(new URL(style, origin).href, route => route.fulfill({ status: 404 }), { times: 1 });
  await page.goto(origin + "/#/topics");
  await retryButton(page).click();
  await directoryLink(page, "kv-reuse").waitFor();
});

test("turning off draft tokens keeps the fixed round overhead and responds to keyboard input", async t => {
  const page = await reader(t);
  await page.goto(origin + "/#/topics/speculative-decoding");
  const k = page.locator("#specdec-k");
  const speedup = page.locator(".specdec-mech-cost-result strong");
  await k.press("Home");
  assert.equal(await k.inputValue(), "0");
  const fixedOnly = parseFloat(await speedup.innerText());
  assert.ok(Math.abs(fixedOnly - 1 / 1.08) < 0.005);
  await k.press("ArrowRight");
  assert.equal(await k.inputValue(), "1");
  assert.ok(parseFloat(await speedup.innerText()) > fixedOnly);
});

test("deep evidence dialogs stay on screen and restore the trigger after changing cards", async t => {
  const page = await reader(t);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(origin + "/#/topics/speculative-decoding?view=analysis");
  const trigger = page.locator(".sd-evidence-card button").first();
  const dialog = page.locator("dialog.sd-evidence-dialog");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await trigger.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await trigger.evaluate(el => el.scrollIntoView({ block: "center" }));
    await trigger.press("Enter");
    await dialog.waitFor();
    const close = await dialog.getByRole("button", { name: "关闭证据详情" }).boundingBox();
    assert.ok(close && close.y >= 0 && close.y + close.height <= 844);
    const heading = dialog.getByRole("heading", { level: 2 }).first();
    const title = await heading.textContent();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(old => document.querySelector("#sd-evidence-title")?.textContent !== old, title);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.matches(".sd-evidence-card button"));
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
  }
});

test("mobile MOD filters remain clickable beside the assistant", async t => {
  const page = await reader(t);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(origin + "/#/group-mods");
  await page.locator(".mod-filter-bar > label select").selectOption({ index: 2 });
  await page.locator(".mod-filter-bar > button").click();
  const control = page.locator(".gm-extra select").last();
  await control.waitFor();
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await control.evaluate(el => el.scrollIntoView({ block: "end" }));
    assert.ok(await control.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.height >= 44 && [box.left + 6, box.left + box.width / 2, box.right - 6]
        .every(x => document.elementFromPoint(x, box.top + box.height / 2) === el);
    }));
  }
});
