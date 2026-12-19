// Test an existing root build via TOPIC_DIST, or build once for the publication CI.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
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

test("a failed lazy reader does not trap history, sibling routes or pinned versions", async t => {
  const page = await reader(t);
  const retry = retryButton(page);
  await page.route("**/assets/AclGraphTopic-*.js", route => route.fulfill({ status: 404 }));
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
  await page.getByRole("heading", { name: "专题剖析 · 固定版本原文" }).waitFor();
  assert.ok(await page.locator(".acl-problem-section").first().evaluate(el => parseFloat(getComputedStyle(el).scrollMarginTop) > 0));
  assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation").length), 1);
});

for (const sheet of ["KvReuseTopic", "topics"]) {
  test("a failed " + sheet + " stylesheet cannot silently render an unstyled reader", async t => {
    const page = await reader(t);
    const css = "**/assets/" + sheet + "-*.css";
    await page.route(css, route => route.fulfill({ status: 404 }), { times: 1 });
    // Let the speculative import fail before the catalog allows React.lazy to mount.
    const failed = page.waitForResponse(r => r.status() === 404 && r.url().endsWith(".css"));
    await page.route("**/word-reports/topics.json", async route => {
      await failed;
      await route.fallback();
    }, { times: 1 });
    await page.goto(origin + "/#/topics/kv-reuse");
    await retryButton(page).click();
    await page.locator(".kv-trace-cells").first().waitFor({ state: "attached" });
    for (const selector of [".kv-trace-cells", ".kv-layer-map"]) {
      assert.equal(await page.locator(selector).first().evaluate(el => getComputedStyle(el).display), "grid");
    }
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

async function failOnFocus(page, sheet) {
  await page.goto(origin + "/#/topics");
  await page.route("**/assets/" + sheet + "-*.css", route => route.fulfill({ status: 404 }), { times: 1 });
  // Wait for the speculative import to actually reject before the second reader starts.
  await page.evaluate(() => {
    window.addEventListener("vite:preloadError", () => { window.preloadFailed = true; }, { once: true });
  });
  await directoryLink(page, "kv-reuse").focus();
  await page.waitForFunction(() => window.preloadFailed);
}

test("failed analysis CSS blocks another topic and pinned analysis until reload", async t => {
  const page = await reader(t);
  await failOnFocus(page, "AnalysisSelection");
  await directoryLink(page, "aclgraph").click();
  await retryButton(page).waitFor();
  assert.notEqual(await page.evaluate(() => document.body.style.overflow), "hidden");
  await navigate(page, pinned);
  await retryButton(page).waitFor();
  await navigate(page, "/topics/aclgraph?view=analysis&problem=p4");
  await retryButton(page).click();
  await page.locator('[data-card-id="paper-aimuyo2025flashmoe"]').first().click();
  await page.locator(".acl-card-modal").waitFor();
  assert.equal(await page.locator(".acl-modal-backdrop").evaluate(el => getComputedStyle(el).position), "fixed");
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
  }, { times: 1 });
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
  await retryButton(page).click();
  assert.equal(await page.locator(".topic-detail-nav").first().evaluate(el => getComputedStyle(el).display), "flex");
  assert.ok(await page.locator(".topic-detail-header").first().evaluate(el => parseFloat(getComputedStyle(el).paddingTop) > 0));
});

test("the directory cannot mount without the shared stylesheet after a failed detail load", async t => {
  const page = await reader(t);
  await page.route("**/assets/topics-*.css", route => route.fulfill({ status: 404 }), { times: 1 });
  await page.goto(origin + "/#/topics/kv-reuse");
  await retryButton(page).waitFor();
  await navigate(page, "/topics");
  await retryButton(page).click();
  assert.equal(await page.locator(".topic-directory").evaluate(el => getComputedStyle(el).display), "grid");
});

test("a cold shell CSS failure leaves a working reload action instead of a blank app", async t => {
  const page = await reader(t);
  await page.route("**/assets/DocxPreview-*.css", route => route.fulfill({ status: 404 }), { times: 1 });
  await page.goto(origin + "/#/topics");
  await retryButton(page).click();
  await directoryLink(page, "kv-reuse").waitFor();
});
