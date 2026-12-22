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
      new MutationObserver((_, observer) => {
        const main = document.querySelector("#root main");
        if (main) { window.initialMain = main; observer.disconnect(); }
      }).observe(document, { childList: true, subtree: true });
    });
    for (const path of ["/", "/reports", "/reports/latest", "/topics"]) {
      requests.length = 0;
      await page.goto(base + path, { waitUntil: "networkidle" });
      assert(await page.evaluate(() => document.querySelector("main") === window.initialMain), path);
      assert.equal(requests.filter(path => path === "/api/session").length, 1);
      assert(!requests.some(path => /\/(flow-index|catalog)\.json$/.test(path) && path.startsWith("/word-reports/")));
      if (path === "/reports/latest") assert(!requests.some(url => url.endsWith("/report.json")));
    }
    await page.goto(base + "/#/reports", { waitUntil: "networkidle" });
    await page.locator('main a[href="/reports/latest"]').click();
    await page.locator("[data-report-pointer]:visible").first().waitFor({ state: "visible" });
    await page.goBack();
    await page.locator('main a[href="/reports/latest"]').waitFor();
    await page.goto(base + "/#/research");
    await page.waitForURL(base + "/research");
    assert.match((await page.reload()).headers()["cache-control"], /no-store/);
    assert.deepEqual(errors, []);
  });
