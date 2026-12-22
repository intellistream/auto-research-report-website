// WORKBENCH_OUT is a sealed private build. Its sibling renderer/node must be
// the same supported runtime installed by the production release procedure.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { sealBuild } from "../build-workbench.mjs";
import { checkAgentStartup } from "./agent-bootstrap.mjs";

async function fixture(t) {
  if (process.env.WORKBENCH_OUT) return process.env.WORKBENCH_OUT;
  const root = await mkdtemp(join(tmpdir(), "sealed-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const web = join(root, "web");
  await mkdir(join(root, "renderer"));
  await symlink(process.execPath, join(root, "renderer/node"));
  Object.assign(process.env, {
    VITE_BASE_PATH: "/", VITE_RESEARCH_MODE: "private",
    VITE_WORKBENCH_MODE: "enabled", VITE_WORKBENCH_ORIGIN: "",
    VITE_RESEARCH_API_BASE: "", VITE_RESEARCH_API_CONFIG_URL: "", RESEARCH_API_PROXY: "",
  });
  const { build } = await import("vite");
  await build({ mode: "workbench", logLevel: "error", build: { outDir: web } });
  await sealBuild(web, "a".repeat(40));
  return web;
}

test("a sealed publication is readable before scripts, hydrates in place and preserves old deep links",
  { timeout: 180000 }, async t => {
    const web = await fixture(t);
    const child = spawn(process.env.RESEARCH_WORKBENCH_PYTHON || "python3", ["scripts/serve_reader_fixture.py"],
      { env: { ...process.env, WORKBENCH_OUT: web }, stdio: ["ignore", "pipe", "inherit"] });
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        await closed;
      }
    });
    const lines = createInterface({ input: child.stdout });
    const { value: base } = await lines[Symbol.asyncIterator]().next();
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    const executablePath = process.env.FEEDBACK_CHROMIUM ||
      ["/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(path => existsSync(path));
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());

    await checkAgentStartup(browser, base);
    const scriptsOff = await browser.newContext({ javaScriptEnabled: false });
    const preview = await scriptsOff.newPage();
    for (const [path, content] of [
      ["/", ".mx-stat"], ["/reports", "a[href='/reports/latest']"],
      ["/reports/latest", "[data-report-pointer]:visible"], ["/topics", "a[href^='/topics/']"],
    ]) {
      const response = await preview.goto(base + path);
      assert.equal(response.status(), 200);
      assert.match(response.headers()["cache-control"], /s-maxage=/);
      assert(!response.headers()["set-cookie"]);
      assert(await preview.locator("main " + content).first().isVisible(), path);
    }
    await scriptsOff.close();
    await checkHomeIntent(browser, base);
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
    await page.addInitScript(() => {
      localStorage.setItem("sage-research-theme", "dark");
      const initial = location.pathname.startsWith("/reports/") ? "main [data-report-pointer]"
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
    });
    for (const path of ["/", "/reports", "/reports/latest", "/topics"]) {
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
      if (path === "/reports") await checkArchiveIntent(page, requests);
      if (path === "/reports/latest") assert(!requests.some(url => url.endsWith("/report.json")));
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
  });

async function checkHomeIntent(browser, base) {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const reports = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/report.json")) reports.push(path);
    });
    await page.addInitScript(() => {
      new MutationObserver((_, observer) => {
        const link = document.querySelector("a.engine-explore");
        if (link) {
          window.initialLink = link;
          observer.disconnect();
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(base + "/", { waitUntil: "networkidle" });
    assert.deepEqual(errors, []);
    assert(await page.evaluate(() => window.initialLink === document.querySelector("a.engine-explore")));
    assert(await page.getByRole("button", { name: "播放推理引擎动画" }).isVisible());
    assert.deepEqual(reports, []);
    const latest = page.locator("main .engine-explore");
    const day = await page.locator("a.research-day").first().evaluate(link => link.pathname.split("/").pop());
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/report.json"), { timeout: 5000 }),
      latest.focus(),
    ]);
    assert.equal(response.status(), 200);
    const path = new URL(response.url()).pathname;
    assert(path.startsWith("/word-reports/" + day + "/"));
    assert.equal(page.url(), base + "/");
    await latest.press("Enter");
    await page.locator("[data-report-pointer]:visible").first().waitFor();
    assert.equal(new URL(page.url()).pathname, "/reports/latest");
    assert.deepEqual(reports, [path]);
  } finally {
    await page.close();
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

async function checkWorkloadNavigation(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(8_000);
  const errors = [], transfers = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && response.status() !== 401) errors.push(response.url());
    transfers.push(response.request().sizes());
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

  // Legacy links can contain encoded path separators. A shared detail
  // must also survive a direct HTTP refresh under the canonical path.
  await page.goto(base + "/#/workloads/instances/detail/catalog%2FA03%2Fmain%2Fquery-depth-1");
  await page.locator("#wl-panel .ex-file").waitFor({ state: "attached" });
  const canonical = page.url();
  assert.ok(canonical.startsWith(base + "/workloads/instances/detail/"));
  assert.equal((await page.reload()).status(), 200);
  const panel = page.locator("#wl-panel");
  const file = panel.locator(".ex-file");
  await file.waitFor({ state: "attached" });
  await panel.locator("details.experiment-steps").evaluate(node => { node.open = true; });
  await panel.locator(".ex-mod").selectOption("pyramidkv-ascend-migration");
  assert.match(await panel.locator(".ex-commands").textContent(), /--arm on/);
  await file.selectOption("1");
  assert.equal(await panel.locator(".wp-arm").inputValue(), "1");
  assert.doesNotMatch(await panel.locator(".ex-commands").textContent(), /--arm on|pyramidkv/);
  await panel.locator('a[href="/workloads/runs"]').last().click();
  await page.locator(".experiment-review .ex-plan li").first().waitFor();
  await page.goBack();
  await file.waitFor({ state: "attached" });
  assert.equal(page.url(), canonical);
  assert.deepEqual(errors, []);
  await page.close();
}
