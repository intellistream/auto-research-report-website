// WORKBENCH_OUT is a sealed private build. Its sibling renderer/node must be
// the same supported runtime installed by the production release procedure.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openReader } from "./reader-fixture.mjs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { before, after } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { sealBuild } from "../build-workbench.mjs";
import { checkAgentStartup } from "./agent-bootstrap.mjs";
import { checkSessionHandoff } from "./session-handoff.mjs";

let web = process.env.WORKBENCH_OUT;
let owned;
before(async () => {
  if (web) return;
  owned = await mkdtemp(join(tmpdir(), "sealed-reader-"));
  web = join(owned, "web");
  await mkdir(join(owned, "renderer"));
  await symlink(process.execPath, join(owned, "renderer/node"));
  Object.assign(process.env, {
    VITE_BASE_PATH: "/",
    VITE_WORKBENCH_MODE: "enabled", VITE_WORKBENCH_ORIGIN: "",
    RESEARCH_API_PROXY: "",
  });
  const { build } = await import("vite");
  await build({ mode: "workbench", logLevel: "error", build: { outDir: web } });
  await sealBuild(web, "a".repeat(40));
});
// Register alongside before(). An after() inside that hook runs when the
// hook itself finishes, before either browser test gets the sealed files.
after(async () => {
  if (owned) await rm(owned, { recursive: true, force: true });
});

test("a sealed publication is readable before scripts, hydrates in place and preserves old deep links",
  { timeout: 180000 }, async t => {
    const { browser, base, close } = await openReader(web);
    t.after(close);

    await checkAgentStartup(browser, base);
    if (process.platform === "linux") await checkSessionHandoff(browser, web);
    const scriptsOff = await browser.newContext({ javaScriptEnabled: false });
    const preview = await scriptsOff.newPage();
    const sections = {
      "/rsi-support": "a[href='/reports#lookup']",
      "/contributors": ".contributor-card a",
      "/group-mods": ".gm-directory summary",
      "/group-mods?researchMod=bidkv": ".gm-profile",
      "/group-mods?researchMod=bidkv&section=compare": ".gm-profile",
      "/topics/aclgraph?view=analysis": ".topic-page h1",
      "/topics/operator-optimization?view=analysis": "[data-testid='operator-analysis']",
      "/topics/speculative-decoding?view=analysis": ".topic-page h1",
      "/workloads": ".wk-numbers a",
      "/workloads/instances": "a[data-directory-item^='instances/detail/']",
      "/workloads/library": "a[data-directory-item^='profiles/']",
      "/topics/pipeline-reordering": ".topic-page h1",
    };
    const avatar = route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    await preview.route("https://avatars.githubusercontent.com/**", avatar);
    await preview.goto(base + "/topics");
    for (const href of await preview.locator("main a[href^='/topics/']").evaluateAll(links =>
      [...new Set(links.filter(a => !a.search).map(a => a.pathname))])) {
      sections[href] = ".topic-page h1";
    }
    for (const [path, content] of [
      ["/", ".mx-stat"], ["/reports", "a[href='/reports/latest']"],
      ["/reports/latest", "[data-report-pointer]:visible"], ["/topics", "a[href^='/topics/']"],
      ...Object.entries(sections),
    ]) {
      const response = await preview.goto(base + path);
      assert.equal(response.status(), 200);
      assert.match(response.headers()["cache-control"], /s-maxage=/);
      assert(!response.headers()["set-cookie"]);
      const initial = preview.locator("main " + content).first();
      assert(await initial.isVisible(), path);
      assert.equal(await preview.locator("#root").getAttribute("data-route"), path);
      if (path.startsWith("/group-mods?")) {
        const selected = new URL(await preview.locator(".gm-tabs a[aria-current='page']").getAttribute("href"), base);
        assert.equal(selected.pathname + selected.search, path);
      }
      if (path === "/workloads/instances") {
        // Even before hydration the link must survive the server's encoded
        // path separator policy and point at a usable experiment.
        const target = new URL(await initial.getAttribute("href"), base);
        const response = await preview.request.get(target.href);
        assert.equal(response.status(), 200);
        await response.dispose();
      }
    }
    await preview.goto(base + "/workloads/index.html");
    assert(await preview.locator("#studio-loader").isVisible());
    await scriptsOff.close();
    const page = await browser.newPage();
    const errors = [], requests = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => {
      if (message.type() === "error" && !message.text().includes("401")) errors.push(message.text());
    });
    page.on("response", response => {
      if (response.status() >= 400 && response.status() !== 401) errors.push(response.status() + " " + response.url());
      requests.push(new URL(response.url()).pathname);
    });
    await page.route("https://avatars.githubusercontent.com/**", avatar);
    await page.addInitScript(sections => {
      localStorage.setItem("sage-research-theme", "dark");
      if (location.pathname === "/workloads") sessionStorage.setItem("sage-workload-folded", "1");
      const section = sections[location.pathname + location.search];
      const initial = section ? "main " + section
        : location.pathname.startsWith("/reports/") ? "main [data-report-pointer]"
        : location.pathname === "/" ? "main .mx-stat" : location.pathname === "/reports"
          ? "main .archive-story" : "main a[href^='/topics/']";
      new MutationObserver((_, observer) => {
        const main = document.querySelector("#root main");
        const content = document.querySelector(initial);
        if (main && content) {
          window.initialMain = main;
          window.initialContent = content;
          observer.disconnect();
        }
      }).observe(document, { childList: true, subtree: true });
    }, sections);
    for (const path of ["/", "/reports", "/reports/latest", "/topics", ...Object.keys(sections)]) {
      requests.length = 0;
      await page.goto(base + path, { waitUntil: "networkidle" });
      assert(await page.evaluate(() => document.querySelector("main") === window.initialMain &&
        window.initialContent?.isConnected), path);
      // No separate request for a style already delivered in this document.
      const embedded = await page.locator("style[data-site-href]").evaluateAll(styles =>
        styles.map(style => style.dataset.siteHref));
      assert(!requests.some(name => embedded.includes(name)), path);
      assert.equal(requests.filter(path => path === "/api/session").length, 1);
      assert(!requests.some(path => /\/(flow-index|catalog)\.json$/.test(path) && path.startsWith("/word-reports/")));
      if (path === "/rsi-support") {
        const code = page.locator("main pre");
        const curl = await code.textContent();
        await page.getByRole("button", { name: "MCP", exact: true }).click();
        const call = JSON.parse(await code.textContent());
        assert.equal(call.name, "sage_lookup");
        assert(curl.includes(JSON.stringify(call.arguments)));
        assert(!requests.includes("/api/reader/lookup"), "reading examples must not start a query");
      }
      if (path === "/reports") await checkArchiveIntent(page, requests);
      if (path === "/topics") await checkTopicSelections(page);
      if (path === "/reports/latest") assert(!requests.some(url => url.endsWith("/report.json")));
      // A guest can open a sign-in link without a second copy of the
      // source text, a private list read, or an annotation lookup.
      if (path === "/topics/aclgraph" || path === "/reports/latest") {
        assert(!requests.some(url => url.startsWith("/feedback-pages/documents/") ||
          url.startsWith("/api/notes/") || url === "/api/reader/query"), path);
        await page.locator('[aria-controls="public-notes-drawer"]').click();
        const link = page.locator("#public-notes-drawer a[href]");
        await link.waitFor();
        assert.equal(new URL(await link.getAttribute("href"), base).searchParams.get("next"), path);
        await page.keyboard.press("Escape");
      }
      if (path.startsWith("/topics/")) {
        assert(!requests.some(url => /\/word-reports\/(topics\.json|topic-index\/)/.test(url)), path);
      }
      if (path === "/topics/operator-optimization?view=analysis") {
        assert(!requests.some(url => /\/assets\/OperatorGuide-/.test(url)));
      }
      if (path === "/topics/operator-optimization") {
        assert(!requests.some(url => /\/assets\/(OperatorAnalysis|AclGraphAnalysis|aclgraph-analysis)-/.test(url)));
        await page.locator(".op-attention a[href*='problem=shared-prefix-hbm-reads']").press("Enter");
        await page.locator("#problem-shared-prefix-hbm-reads").waitFor();
        assert.equal(requests.filter(url => /\/assets\/OperatorAnalysis-.*\.js$/.test(url)).length, 1);
        await page.goBack();
        await page.locator(".op-guide").waitFor();
      }
      if (path === "/topics/speculative-decoding") {
        await page.locator('main a[href$="?view=analysis"]').first().click();
        await page.locator("main [data-report-pointer]").first().waitFor({ state: "attached" });
        assert(!requests.some(url => url.endsWith("/speculative-decoding.json")));
        await page.locator('main a[href$="?view=evidence"]').first().click();
        await page.locator(".topic-evidence-row").first().waitFor();
        assert.equal(requests.filter(url => url.endsWith("/speculative-decoding.json")).length, 1);
        await page.goBack();
        await page.locator("main [data-report-pointer]").first().waitFor({ state: "attached" });
        await page.goBack();
        await page.locator("main .specdec-guide").waitFor();
      }
      if (path === "/workloads") {
        const toggle = page.locator(".wk-rail-title button");
        assert.equal(await toggle.getAttribute("aria-expanded"), "false");
        await toggle.click();
        await page.waitForFunction(() => sessionStorage.getItem("sage-workload-folded") === "0");
      }
      if (path === "/group-mods") {
        const entry = page.locator(".gm-directory details").first();
        await entry.locator("summary").click();
        assert(await entry.locator("a[href*='researchMod=']").first().isVisible());
      }
    }
    await page.goto(base + "/index.html", { waitUntil: "domcontentloaded" });
    await page.waitForURL(base + "/");
    await page.locator("main .mx-stat").first().waitFor();
    await page.goto(base + "/reports/", { waitUntil: "domcontentloaded" });
    await page.waitForURL(base + "/reports");
    await page.locator('main a[href="/reports/latest"]').waitFor();
    await page.goto(base + "/#/reports", { waitUntil: "networkidle" });
    await page.locator('main a[href="/reports/latest"]').click();
    await page.locator("[data-report-pointer]:visible").first().waitFor({ state: "visible" });
    await page.goBack();
    await page.locator('main a[href="/reports/latest"]').waitFor();
    await page.goto(base + "/#/research");
    await page.waitForURL(base + "/research");
    assert.match((await page.reload()).headers()["cache-control"], /no-store/);
    assert.deepEqual(errors, []);

    await checkWorkloadNavigation(browser, base);
    await checkReturnedRecords(browser, base);

    await checkCommandSearch(browser, base);
  });

async function checkTopicSelections(page) {
  const descriptions = page.locator(".topic-directory-description");
  assert.ok(await descriptions.count());
  for (const description of await descriptions.all()) {
    await description.scrollIntoViewIfNeeded();
    await description.evaluate(node => {
      getSelection().selectAllChildren(node);
      node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    await page.locator(".topic-quote-bar .quote-copy").waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "清除选文" }).click();
    await page.locator(".topic-quote-bar").waitFor({ state: "detached" });
  }
}

async function checkArchiveIntent(page, requests) {
  const reports = () => requests.filter(path => path.endsWith("/report.json"));
  const reader = path => /\/assets\/DailyReportReader-[^/]+\.js$/.test(path);
  // A hydrated archive at network idle should not have chosen an issue.
  assert.deepEqual(reports(), []);
  assert(!requests.some(reader));

  const story = page.locator(".archive-story").nth(1);
  const day = await story.getAttribute("data-directory-item");
  const [report] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/report.json")),
    page.waitForResponse(r => reader(new URL(r.url()).pathname)),
    story.focus(),
  ]);
  const path = new URL(report.url()).pathname;
  assert(path.startsWith("/word-reports/" + day + "/"));
  assert.equal(new URL(page.url()).pathname, "/reports");
  await story.press("Enter");
  await page.locator("[data-report-pointer]:visible").first().waitFor();
  assert.equal(new URL(page.url()).pathname, "/reports/" + day);
  assert.deepEqual(reports(), [path]);
}

async function checkCommandSearch(browser, base) {
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [], transfers = [];
  page.on("pageerror", error => errors.push(error.message));
  const delayed = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    await page.goto(base + "/", { waitUntil: "networkidle" });
    await page.route("**/api/reader/query", async route => {
      if (route.request().postDataJSON().query !== "#63483") return route.continue();
      const response = await route.fetch();
      delayed.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    page.on("response", response => transfers.push(new URL(response.url()).pathname));
    await page.keyboard.press("Control+k");
    const input = page.locator(".cmd-input-row input");
    const modal = page.locator(".cmd-dialog");
    await modal.getByRole("tab").last().click();
    const old = page.waitForRequest(request => request.url().endsWith("/api/reader/query")
      && request.postDataJSON().query === "#63483");
    await input.fill("#63483");
    await old;
    await delayed.promise;
    const replacement = page.waitForResponse(response => response.url().endsWith("/api/reader/query")
      && response.request().postDataJSON().query === "ＢｉｄＫＶ");
    await input.fill("ＢｉｄＫＶ");
    const reply = await replacement;
    assert.deepEqual((await reply.json()).matches, ["mod:bidkv"]);
    assert.equal(await reply.request().headerValue("cookie"), null);
    await modal.getByRole("option").first().waitFor();
    release.resolve();
    await page.waitForLoadState("networkidle");
    assert(!transfers.some(url => /\/(?:flow-index|topics)\.json$|\/(?:group-research|reader\/[0-9a-f]{64})\//.test(url)));
    await input.press("Enter");
    await page.waitForURL(url => url.pathname === "/group-mods" && url.searchParams.get("researchMod") === "bidkv");
    await page.locator(".gm-profile").waitFor();
    await page.locator(".gm-back").first().click();
    const directory = page.locator(".gm-directory");
    await directory.locator("summary").first().waitFor();
    let lookups = 0;
    await page.route("**/api/reader/query", route => {
      if (route.request().postDataJSON().category !== "directory") return route.fallback();
      if (++lookups === 1) return route.fulfill({ status: 503 });
      return route.continue();
    });
    const search = page.locator(".gm-filters input[type=search]");
    await search.fill("ＢｉｄＫＶ 抢占");
    await page.locator(".gm-page [role=alert] button").click();
    const entry = directory.locator("#entry-bidkv");
    await entry.waitFor();
    assert.equal(await directory.locator("summary").count(), 1);
    await entry.click();
    await directory.locator("details[open] .gm-card-bottom a").first().click();
    await page.locator(".gm-profile").waitFor();
    await page.goBack();
    await directory.locator("details[open] #entry-bidkv").waitFor();
    assert.equal(await search.inputValue(), "ＢｉｄＫＶ 抢占");
    assert.equal(lookups, 2);
    assert(!transfers.some(path => /\/(?:group-research|reader\/[0-9a-f]{64})\//.test(path)));
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await page.close();
  }
}

async function checkWorkloadNavigation(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(8_000);
  const errors = [], transfers = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && response.status() !== 401) errors.push(response.url());
    transfers.push(response.request().sizes());
  });
  const dataRequests = [];
  page.context().on("request", request => {
    if (/\/assets\/workload-[0-9a-f]+\.json$/.test(request.url())) dataRequests.push(request.url());
  });
  const start = base + "/workloads/growth";
  await page.goto(start, { waitUntil: "networkidle" });
  await page.locator("#fr-nav").waitFor();
  const bytes = (await Promise.all(transfers)).reduce((sum, transfer) => sum + transfer.responseBodySize, 0);
  assert.ok(bytes < 2 * 1024 * 1024, "cold growth transfer: " + bytes);
  const themes = await page.locator("#fr-nav a").evaluateAll(links => links.map(link => link.pathname));
  assert.ok(themes.length > 1);
  for (const path of themes) {
    assert.ok(path.startsWith("/workloads/growth/topic/"));
    await page.locator('#fr-nav a[href="' + path + '"]').click();
    await page.waitForURL(base + path);
    await page.locator('#fr-nav a[href="' + path + '"][aria-current="page"]').waitFor();
    await page.locator("details:has(#fr-factor)").evaluate(section => { section.open = true; });
    await page.locator("#fr-factor").waitFor();
    assert.ok(await page.locator("#fr-factor").inputValue());
  }

  assert.ok(dataRequests.length);
  assert.equal(dataRequests.length, new Set(dataRequests).size, "first load and topic changes share one distribution");

  // A mismatched response may have the expected byte length and still
  // contain valid JSON. It must not become visible or poison the next try.
  const url = dataRequests[0];
  const copy = await page.request.get(url);
  const corrupted = Buffer.from(await copy.body());
  await copy.dispose();
  const at = corrupted.toString("latin1").search(/:"[A-Za-z]/);
  assert.ok(at >= 0);
  corrupted[at + 2] ^= 32;
  JSON.parse(corrupted.toString());
  await page.context().route(url, route => route.fulfill({
    contentType: "application/json", body: corrupted,
  }), { times: 1 });
  await page.goto(start, { waitUntil: "commit" });
  const retry = page.getByRole("alert").getByRole("button");
  await retry.waitFor();
  assert.equal(await page.locator("#fr-nav").count(), 0);
  await retry.click();
  await page.locator("#fr-nav").waitFor();

  // Each comparison uses the URL as its identity. A selection must draw
  // with the new sample table, even after starting in the directory.
  await page.goto(base + "/workloads/library/explore");
  await page.locator("#fx-compare").click();
  const chart = page.locator("#fx-chart > *").first();
  const factor = page.locator("#fx-factor");
  await chart.waitFor({ state: "attached" });
  const original = await factor.inputValue();
  const next = await factor.locator("option").evaluateAll((opts, old) => opts.find(x => x.value !== old)?.value, original);
  assert.ok(next);
  for (const value of [next, original]) {
    const previous = await chart.elementHandle();
    await factor.selectOption(value);
    await page.waitForURL(base + "/workloads/library/" + value);
    await page.waitForFunction(node => !node.isConnected, previous);
    await previous.dispose();
    await chart.waitFor({ state: "attached" });
    assert.equal(await factor.inputValue(), value);
  }

  await page.goto(base + "/workloads/profiles/GSM8K");
  await page.locator(".site-build button").first().waitFor();
  const count = page.locator("#view-atlas .ds-summary strong").first();
  await count.waitFor();
  assert.match(await count.innerText(), /7,?473/);
  const split = page.locator("#view-atlas .ds-view");
  const testSplit = await split.locator("option").filter({ hasText: /test.*1,?319/ }).first().getAttribute("value");
  assert.ok(testSplit);
  await split.selectOption(testSplit);
  assert.match(await count.innerText(), /1,?319/);

  // A dataset without a construction pool still has a readable profile.
  await page.goto(base + "/workloads/profiles/AGENTBENCH");
  await page.locator("#view-atlas .at-head h1").filter({ hasText: "AGENTBENCH" }).waitFor();
  assert.equal(await page.locator(".site-build").count(), 0);
  assert.equal(await page.locator(".wk-research > .wk-box[role=alert]").count(), 0);

  for (const [fragment, path, content] of [
    ["", "/workloads", ".wk-numbers a"],
    ["#home", "/workloads", ".wk-numbers a"],
    ["#catalog", "/workloads/catalog", "a[data-directory-item^='catalog/']"],
  ]) {
    dataRequests.length = 0;
    await page.goto(base + "/workloads/index.html" + fragment, { waitUntil: "commit" });
    await page.waitForURL(base + path);
    await page.locator(content).first().waitFor();
    await page.reload();
    await page.locator(content).first().waitFor();
    assert.equal(page.url(), base + path);
    assert.equal(dataRequests.length, 0, fragment);
  }

  // Legacy links can contain encoded path separators. A shared detail
  // must also survive a direct HTTP refresh under the canonical path.
  const detail = "instances/detail/catalog%2FA03%2Fmain%2Fquery-depth-1";
  dataRequests.length = 0;
  await page.goto(base + "/#/workloads/" + detail);
  await page.locator("#wl-panel .ex-file").waitFor({ state: "attached" });
  const canonical = page.url();
  assert.ok(canonical.startsWith(base + "/workloads/instances/detail/"));
  const expectedShards = dataRequests.splice(0);
  assert.ok(expectedShards.length > 0, "the canonical detail must request workload shards");
  await page.goto(base + "/workloads/index.html#" + detail, { waitUntil: "commit" });
  await page.waitForURL(canonical);
  await page.locator("#wl-panel .ex-file").waitFor({ state: "attached" });
  assert.deepEqual(dataRequests.slice().sort(), expectedShards.sort());
  assert.equal((await page.reload()).status(), 200);
  const panel = page.locator("#wl-panel");
  const file = panel.locator(".ex-file");
  await file.waitFor({ state: "attached" });
  assert.equal(page.url(), canonical);
  await panel.locator("details.experiment-steps").evaluate(node => { node.open = true; });
  await panel.locator(".ex-mod").selectOption("pyramidkv-ascend-migration");
  const execution = panel.locator(".web-run");
  assert.equal(await execution.locator('[name=path]').count(), 1);
  assert.match(await execution.textContent(), /同机按顺序/);
  await execution.getByRole("button",{name:"使用已有服务"}).click();
  assert.match(await execution.textContent(), /pyramidkv-ascend-migration 关闭端口/);
  assert.match(await execution.textContent(), /pyramidkv-ascend-migration 开启端口/);
  assert.equal(await execution.locator('input[name^="port"]').count(), 2);
  await file.selectOption("1");
  assert.equal(await panel.locator(".wp-arm").inputValue(), "1");
  assert.doesNotMatch(await execution.textContent(), /pyramidkv/);
  assert.equal(await execution.locator('input[name^="port"]').count(), 1);
  assert.equal(await panel.locator(".ex-mod").inputValue(), "baseline");
  // The records list and the inherited report comparison have separate routes.
  await panel.locator('a[href="/workloads/runs/compare"]').last().click();
  await page.locator(".experiment-review .ex-plan li").first().waitFor();
  await page.goBack();
  await file.waitFor({ state: "attached" });
  assert.equal(page.url(), canonical);
  assert.equal(await file.inputValue(), "1");
  assert.equal(await panel.locator(".wp-arm").inputValue(), "1");
  assert.equal(await panel.locator(".ex-mod").inputValue(), "baseline");
  const steps = panel.locator("details.experiment-steps");
  if (!await steps.evaluate(node => node.open)) await steps.locator(":scope > summary").click();
  await steps.locator('a[href="/workloads/runs"]').click();
  await page.locator(".notebook .record-host").waitFor({ state: "attached" });
  assert.equal(await page.locator(".experiment-review").count(), 0);

  await page.goto(base + "/workloads/recipe/LONGBENCH");
  await page.locator('input[name="count"]').fill("17");
  await page.getByRole("button", { name: "生成实验方案" }).click();
  await page.getByRole("button", { name: "在网站构造并查看实际分布" }).waitFor();
  assert.equal(await page.locator(".private-profile input[type=file]").count(), 0);
  await page.locator('a[href$="/recipe/LONGBENCH/mix"]').click();
  await page.locator("#natural").waitFor();
  assert.equal(await page.locator('.main-params [name=count]').inputValue(), "17");
  assert.equal(await page.locator('#parts [name=pool]').first().inputValue(), "LONGBENCH");

  // The command alone can succeed even when the profile has lost its references.
  await page.goto(base + "/workloads/report");
  await page.locator("#demo").click();
  await page.locator(".change-pools").click();
  await page.locator('.builder button[type="submit"]').click();
  const profile = page.locator(".portal-output .private-profile");
  await profile.locator("table").waitFor();
  assert.equal(await profile.locator("tbody tr").count(), 3);
  assert.match(await profile.innerText(), /MATH500（同来源）/);
  assert.match(await profile.innerText(), /MULTINEWS → LONGALPACA/);
  await profile.locator("p").filter({ hasText: "PyramidKV 缓存压缩" }).getByRole("button", { name: "选入实验" }).click();
  assert.equal(await page.locator(".ex-mod").inputValue(), "pyramidkv-ascend-migration");
  await checkPairEnvironment(page, base);
  await page.goto(base+"/workloads/guide");
  const clients=page.locator(".guide-page [data-client]");
  await clients.first().waitFor();
  assert.equal(await clients.count(),7);
  for (const client of await clients.all()){
    await client.click();
    assert.equal(await client.getAttribute("aria-pressed"),"true");
    assert.ok((await page.locator(".guide-page .mcp-action h3").first().textContent()).includes(await client.innerText()));
    assert.ok(await page.locator(".guide-page .mcp-action pre").count());
  }
  assert.equal(await page.locator(".guide-page .return-help").count(),0);
  await page.goto(base+"/workloads/runs");
  await page.locator(".return-help > summary").click();
  await page.locator(".return-help h2").waitFor();
  assert.deepEqual(errors, []);
  await page.close();
}

// Records require the workbench origin. Intercept every request before opening
// the page. Serve assets from the anonymous loopback fixture and mock both APIs.
async function checkReturnedRecords(browser, base) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const origin = "https://workbench.sage.org.ai";
  const sha = "a".repeat(64), id = "b".repeat(32);
  const receipt = {
    version: 2, study: id, run: id, config: sha, plan: sha, inputs: sha, environment: sha, conditions: sha, result: sha,
    arm: "off", mod: "baseline", group: null, planned: 3, submitted: 3, finished: 3, success: 2, correct: null,
    ttft_ms: 1, tpot_ms: null, tail_ms: 2, output_tokens: 3, elapsed_ns: 2000000, goal: "success:100",
  };
  const registered = {
    ...receipt, run: "f".repeat(32), success: 3, arm: "on", mod: "pyramidkv-ascend-migration",
    config: "077085830ecc897098508df3a999b6e870f4faa1cee5c295464e8d35916bec04", group: "baseline.requests.jsonl",
  };
  const items = [], accepted = [];
  let proposal, build;
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.method() === "POST" && url.pathname === "/api/workloads/v1/accept") {
      accepted.push(req.postDataJSON().challenge);
      return route.fulfill({ json: { state: "saved" } });
    }
    if (req.method() === "POST" && url.pathname === "/api/workloads/v1/suggest") {
      return route.fulfill({ json: { recipe: proposal, reason: "fixture" } });
    }
    if (req.method() === "POST" && url.pathname === "/api/workloads/v1/build") {
      build = req.postDataJSON();
      return route.fulfill({ status: 202, json: { id } });
    }
    if (req.method() === "GET" && url.pathname === "/api/workloads/v1/build/" + id) {
      const { config } = build;
      if (build.preview) return route.fulfill({ json: { state: "profile", config, profile: {
        schema: "studio-local-profile/1", runtime: "not_executed", config_id: config, manifest_sha256: sha,
        lengths: { GSM8K: [[50, 4]], LONGBENCH: [[4097, 4]] }, count: 8,
        peaks: [{ width_ms: 1000, requests: 4 }],
      } } });
      return route.fulfill({ json: {
        state: "ready", config, expires_in: 60, requests: 8, output: 512, tokenizer: sha,
        groups: [{ requests: 8, min: 50, max: 4097, last_ms: 1750 }], command: "python3 -I -S -c fixture",
      } });
    }
    if (req.method() !== "GET") return route.abort();
    if (url.pathname === "/api/session") return route.fulfill({ json: { member: { user_id: "test" }, csrf_token: "fixture" } });
    if (url.pathname === "/api/workloads/v1/records") return route.fulfill({ json: { items, before: null, reviewer: false } });
    const response = await context.request.get(base + url.pathname + url.search, { maxRedirects: 0 });
    return route.fulfill({ response });
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(origin + "/workloads/runs");
    await page.locator(".entries").getByText(/还没有实验记录/).waitFor();
    items.push(...[receipt, registered].map((receipt, i) => ({ receipt, sequence: i + 1, mine: true, saved_ms: 1 })));
    await page.locator(".records-list .refresh").click();
    const cards = page.locator(".run-card");
    await cards.nth(1).waitFor();
    const custom = cards.filter({ hasText: "自定义负载" });
    assert.equal(await custom.locator(".run-status").innerText(), "未达到预期");
    assert.match(await custom.innerText(), /66.67%/);
    const known = cards.filter({ hasText: "LOCOMO" });
    assert.equal(await known.locator(".run-status").innerText(), "达到预期");
    assert.match(await known.innerText(), /PyramidKV/);
    assert.match(await known.getByRole("link", { name: /查看对应负载/ }).getAttribute("href"), /instances\/detail/);
    await page.locator(".records-list .refresh").click();
    await page.locator(".records-list .refresh:enabled").waitFor();
    assert.equal(await cards.count(), 2);

    const runs = origin + "/workloads/runs";
    for (const decision of ["decline", "take"]) {
      const challenge = (decision === "take" ? "a" : "b").repeat(64);
      await page.goto(runs + "/receive/" + challenge);
      await page.locator(".transfer ." + decision).click();
      await page.waitForURL(runs);
      await page.locator(".record-message").filter({ hasText: decision === "take" ? /已确认回传/ : /未回传/ }).waitFor();
      await page.locator("#workload-navigation").getByRole("link", { name: "负载库", exact: true }).click();
      await page.locator("a[data-directory-item]").first().waitFor();
      await page.goBack();
      await cards.nth(1).waitFor();
      assert.equal(page.url(), runs);
      assert.equal(await page.locator(".transfer:visible").count(), 0);
      assert.deepEqual(accepted, decision === "take" ? [challenge] : []);
    }

    await page.goto(origin + "/workloads/recipe");
    await page.locator("#natural").click();
    const submit = page.locator('.builder button[type="submit"]');
    for (const unit of ["个请求", "次", "条"]) {
      const input = "GSM8K 和 LongBench 各 4" + unit + "，共8条，4 RPS，输出不超过64";
      await page.locator("#request").fill(input);
      await page.locator("#parse").click();
      const summary = page.locator(".builder .summary");
      assert.match(await summary.innerText(), /GSM8K · 4 条/);
      assert.match(await summary.innerText(), /LONGBENCH · 4 条/);
      await page.locator("#request").fill(input + "，模拟短问答");
      await page.locator("#parse").click();
      proposal = "GSM8K 25%，LongBench 75%，共8条，每秒4条，输出上限64";
      await page.locator("#ai-send").click();
      await page.locator("#intent").filter({ hasText: /建议与原要求不一致/ }).waitFor();
      assert.ok(await submit.isDisabled());
      assert.equal(await page.locator(".portal-output pre").count(), 0);
    }
    proposal = "GSM8K 50%，LongBench 50%，共8条，每秒4条，输出上限64";
    await page.locator("#parse").click();
    await page.locator("#ai-send").click();
    await page.locator("#intent").filter({ hasText: /AI 建议/ }).waitFor();
    await submit.click();
    await page.locator(".portal-output .private-profile table").waitFor();
    assert.equal(build.preview, true);
    const run = page.locator(".portal-output .web-run");
    await page.locator(".portal-output").getByText(/默认由脚本在同一台服务器上依次运行/).waitFor({state:"attached"});
    await run.locator('[name=path]').fill("/models/private-local");
    await run.locator('button[type=submit]').click();
    await run.locator(".run-copy").waitFor();
    assert.equal(build.managed, true);
    assert.ok(!JSON.stringify(build).includes("private-local"));
    assert.equal(build.model,"studio-local");
    await run.getByRole("button",{name:"使用已有服务"}).click();
    assert.equal(await run.locator(".run-copy").count(),0);
    await run.locator('[name=model]').fill("example");
    await run.locator('button[type=submit]').click();
    await run.locator(".run-copy").waitFor();
    assert.equal(build.manifest, sha);
    assert.equal(build.recipe.count, 8);
    assert.equal(build.model, "example");
    assert.equal(build.context, 32768);
    assert.deepEqual(build.steps, [{ group: null, mod: "baseline", arm: "off", port: 8000 }]);
    assert.equal(await run.locator("pre").textContent(), "python3 -I -S -c fixture");
    await run.locator('[name=model]').fill("different");
    assert.equal(await run.locator(".run-copy").count(), 0);
  } finally {
    await context.close();
  }
}

// Deliberately reuse the conditions digest to isolate the environment check.
async function checkPairEnvironment(page, base) {
  const digest = "d".repeat(64);
  const file = (arm, environment) => {
    const payload = JSON.stringify({
      schema: "studio-experiment/1", run: (arm === "on" ? "1" : "2").repeat(32),
      arm, environment, mod: "pyramidkv-ascend-migration", group: "a",
      config: digest, inputs: digest, plan: digest, conditions: digest, result_sha256: digest,
      journal_sha256: digest, responses: digest, activation_verified: false, ranking_eligible: false,
      columns: "input planned_ns submitted_ns first_ns last_ns finished_ns output cached status",
      rows: [[42, 0, 1, 2, 3, 4, 2, 0, "ok"]], score: null,
    });
    const sha256 = createHash("sha256").update(payload).digest("hex");
    return { name: arm + ".json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ payload, sha256 })) };
  };
  await page.goto(base + "/workloads/runs/compare");
  const review = page.locator(".experiment-review");
  for (const mode of ["auto", "optimization"]) {
    await review.locator("select").selectOption(mode);
    const input = review.locator("input[multiple]");
    await input.setInputFiles([file("off", digest), file("on", "f".repeat(64))]);
    await review.getByText(/无法比较.*环境/).first().waitFor();
    assert.equal(await review.locator("table").count(), 0);
    await review.getByRole("button", { name: "清空并重新选择" }).click();
    await input.setInputFiles([file("off", digest), file("on", digest)]);
    await review.locator("table").first().waitFor();
    await review.getByRole("button", { name: "清空并重新选择" }).click();
  }
}

// Reuse the same sealed publication in CI. Vitest owns its isolated API
// fixtures and CDP composition checks. Keep workers serial for small runners.
test("the published workspace supports composition, citations and research workflows", { timeout: 300_000 }, async t => {
  const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--maxWorkers", "1",
    "src/pages/workbench-csp-browser.test.ts", "src/pages/WorkbenchSkillRunPanel.browser.test.ts",
    "src/pages/workbench-ime-browser.test.ts"], {
    env: { ...process.env, WORKBENCH_OUT: web, WORKBENCH_IME_BROWSER: "1", WORKBENCH_CSP_BROWSER: "1" },
    stdio: "inherit", signal: t.signal,
  });
  const [code] = await once(child, "close");
  assert.equal(code, 0);
});
