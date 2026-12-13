// FEEDBACK_CHROMIUM=/path/to/chrome node --test scripts/tests/workbench-report-preview.node.mjs
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { build } from "vite";

// Mount the real preview on an isolated origin. jsdom cannot verify sandbox navigation.
test("original report TOC scrolls inside the same document for both report formats", { timeout: 20000 }, async t => {
  const entry = resolve("report-preview-fixture.jsx");
  const bundle = await build({
    configFile: false, logLevel: "error", publicDir: false,
    define: { "process.env.NODE_ENV": '"production"' },
    esbuild: { jsx: "automatic" },
    plugins: [{
      name: "report-preview-fixture",
      resolveId: id => id === entry ? entry : null,
      load: id => id !== entry ? null : `
        import { createRoot } from "react-dom/client";
        import Report from "./src/pages/WorkbenchReportFiles";
        const root = createRoot(document.getElementById("app"));
        window.preview = (id, html) => root.render(
          <Report id={id} formats={["html", "pdf"]} available enforceDeadline={false}
            readFile={async () => new Blob([html])} />
        );
      `,
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  const browser = await chromium.launch({ executablePath: process.env.FEEDBACK_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const origin = "https://report.test/";
  await page.route("**/*", route => {
    switch (route.request().url()) {
      case origin: return route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:; base-uri 'none'" },
        body: '<div id="app"></div><script type="module" src="/app.js"></script>',
      });
      case origin + "app.js": return route.fulfill({ contentType: "text/javascript", body: bundle.output[0].code });
      default: return route.abort();
    }
  });
  await page.goto(origin);
  const legacy = ["pull-requests", "papers", "gaps"];
  const current = ["abstract", "research-questions", "section-1", "section-2", "taxonomy", ...legacy];
  for (const [version, ids] of Object.entries({ legacy, current })) {
    const nav = ids.map(id => `<a href="#${id}">${id}</a>`).join(" ");
    const sections = ids.map(id => `<section id="${id}">${id}</section>`).join("");
    const html = `<style>nav, section { min-height: 500px }</style><nav>${nav}</nav>${sections}`;
    await page.evaluate(args => window.preview(...args), [version, html]);
    const frame = page.frameLocator("iframe");
    // Revisit the paper list by keyboard after another fragment has been selected.
    for (const [index, id] of [...ids, "papers"].entries()) {
      const link = frame.getByRole("link", { name: id, exact: true });
      if (index === ids.length) await link.press("Enter");
      else await link.click();
      const target = frame.locator("#" + id);
      await page.mainFrame().childFrames()[0].waitForURL("about:srcdoc#" + id);
      const top = await target.evaluate(el => el.getBoundingClientRect().top);
      assert.ok(Math.abs(top) < 1, version + " did not scroll to " + id);
      assert.equal(page.url(), origin);
    }
  }
});
