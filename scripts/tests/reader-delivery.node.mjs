// WORKBENCH_OUT is a sealed private build. Its sibling renderer/node must be
// the same supported runtime installed by the production release procedure.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    VITE_BASE_PATH: "/",
    VITE_WORKBENCH_MODE: "enabled", VITE_WORKBENCH_ORIGIN: "",
    RESEARCH_API_PROXY: "",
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
    await checkReturnedRecords(browser, base);
  });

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
  const execution = panel.locator(".web-run");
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
