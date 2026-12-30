import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { inspect, classify } from "./inspect.mjs";

const { values: { dark, strict, path, ready }, positionals } = parseArgs({
  allowPositionals: true, options: {
    dark: { type: "boolean" }, strict: { type: "boolean" }, path: { type: "string" }, ready: { type: "string" },
  },
});
const routes = {
  home: ["/", ".mx-compare"],
  archive: ["/reports", ".archive-story"],
  reader: ["/reports/2026-12-29", ".reader-article .docx-paragraph"],
  topics: ["/topics", ".topic-directory-card"],
  spec: ["/topics/speculative-decoding", ".specdec-guide-steps button"],
  workloads: ["/workloads", "a.wk-columns"],
  mods: ["/group-mods", ".gm-atlas .gm-nav"],
  assistant: ["/research", ".wb-login .wb-primary"],
};
if (path !== undefined || ready !== undefined) {
  if (!path?.startsWith("/") || !ready?.trim() || positionals.length) throw Error("Use --path /route --ready 'selector'");
  routes.custom = [path, ready];
  positionals.push("custom");
}
const names = positionals.length ? [...new Set(positionals)] : Object.keys(routes);
for (const name of names) if (!Object.hasOwn(routes, name)) throw Error("Unknown page: " + name);
const groups = [
  [[320, 720], [390, 844], [768, 1024]],
  [[1024, 768], [1280, 720], [1440, 900]],
];
const baseline = (await readFile(new URL("./known.txt", import.meta.url), "utf8")).trim().split(/\r?\n/);
const theme = dark ? "dark" : "light";
const suffix = path ? "-custom-" + encodeURIComponent(path) : positionals.length ? "-" + names.join("-") : "";
const dir = ".qa/design/" + theme + suffix;
await mkdir(dir, { recursive: true });
await rm(dir + "/report.json", { force: true });
Object.assign(process.env, { VITE_WORKBENCH_MODE: "enabled", VITE_BASE_PATH: "/", RESEARCH_API_PROXY: "" });
const server = await createServer({ logLevel: "error", server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
const results = [];
let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath: process.env.FEEDBACK_CHROMIUM });
  for (const name of names) {
    const [route, selector] = routes[name];
    for (const group of groups) {
      const mobile = group[0][0] < 1024;
      const page = await browser.newPage({ viewport: { width: group[0][0], height: group[0][1] },
        isMobile: mobile, hasTouch: mobile, colorScheme: theme });
      const runtime = [];
      page.on("pageerror", e => runtime.push({ rule: "runtime", message: e.message }));
      try {
        await page.route("**/api/session", r => r.fulfill({ status: 401,
          json: { detail: { code: "not_authenticated", message: "Guest" } } }));
        await page.addInitScript(t => localStorage.setItem("sage-research-theme", t), theme);
        await page.goto(base + "#" + route, { waitUntil: "domcontentloaded" });
        for (const [width, height] of group) {
          const id = name + "-" + width;
          const result = { id, route, width, height, errors: [], warnings: [] };
          results.push(result);
          try {
            await page.setViewportSize({ width, height });
            await page.locator(selector).first().waitFor({ timeout: 15000 });
            // Notes arrive asynchronously and move the first row down on narrow pages.
            if (name === "reader" || route === "/topics" || route.startsWith("/topics/")) {
              await page.locator(".public-notes-tab").first().waitFor({ timeout: 10000 });
            }
            await page.locator('html[data-edition="workbench"][data-theme="' + theme + '"]').waitFor();
            await page.evaluate(async () => {
              await document.fonts.ready;
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            });
          } catch (e) {
            result.errors.push({ rule: "render", message: e.message });
          }
          await page.screenshot({ path: dir + "/" + id + ".png", animations: "disabled" });
          // Measure after the screenshot has finished finite CSS transitions.
          if (!result.errors.length) Object.assign(result, await page.evaluate(inspect));
          result.errors.push(...runtime.splice(0));
          classify(id, result.errors, path ? [] : baseline);
          for (const e of result.errors) console.log(e.known ? "KNOWN" : "FAIL", id, JSON.stringify(e));
          if (result.errors.some(e => e.rule === "render")) break;
        }
      } finally {
        await page.close();
      }
    }
  }
  await writeFile(dir + "/report.json", JSON.stringify({ theme, browser: browser.version(), results }, null, 2));
  const errors = results.flatMap(r => r.errors);
  const known = errors.filter(e => e.known).length;
  const warnings = results.flatMap(r => r.warnings).length;
  console.log(dir, results.length, "views,", known, "known,", errors.length - known, "unlisted,", warnings, "warnings");
  if (errors.length > (strict ? 0 : known)) process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
