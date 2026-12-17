// FEEDBACK_CHROMIUM=/path/to/chrome node --test scripts/tests/workbench-report-preview.node.mjs
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { build } from "vite";

// Mount the real preview on an isolated origin. jsdom cannot verify sandbox navigation.
test("original report TOC scrolls inside the same document for both report formats", { timeout: 20000 }, async t => {
  const start = performance.now()
  function mark(stage,data) { console.log(JSON.stringify({ms:Math.round(performance.now()-start),stage,data})) }
  const entry = resolve("report-preview-fixture.jsx");
  mark("build")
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
  mark("launch")
  const browser = await chromium.launch({ executablePath: process.env.FEEDBACK_CHROMIUM });
  mark("browser", browser.version())
  let save, timer, poll
  t.after(async () => { clearTimeout(timer); clearInterval(poll); await save?.() })
  t.after(() => browser.close());
  mark("newPage")
  const page = await browser.newPage();
  let wanted, busy = false
  const sample = async () => {
    const frame = page.mainFrame().childFrames()[0]
    if (busy || !frame) return
    busy = true
    try {
      mark("sample", await frame.evaluate(id => ({
        url: location.href, y: scrollY, id, top: document.getElementById(id)?.getBoundingClientRect().top
      }), wanted))
    } catch (e) { mark("sample-error", String(e)) } finally { busy = false }
  }
  page.on("console", m => mark("console", [m.type(),m.text()]))
  page.on("pageerror", e => mark("pageerror", String(e)))
  page.on("requestfailed", r => mark("requestfailed", [r.url(), r.failure()]))
  page.on("crash", () => mark("crash"))
  page.on("framenavigated", f => mark("navigation", f.url()))
  mark("trace-start")
  const trace = page.context().tracing
  await trace.start({ screenshots: true, snapshots: true })
  let pending
  save = () => pending ??= trace.stop({path:"evidence/trace.zip"}).then(() => mark("trace-saved")).catch(e => mark("trace-error", String(e)))
  timer = setTimeout(save, Math.max(0, 16500 - (performance.now()-start)))
  poll = setInterval(sample, 500)
  page.setDefaultTimeout(5000);
  const origin = "https://report.test/";
  mark("route")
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
  mark("goto")
  await page.goto(origin);
  mark("ready",page.url())
  const legacy = ["pull-requests", "papers", "gaps"];
  const current = ["abstract", "research-questions", "section-1", "section-2", "taxonomy", ...legacy];
  for (const [version, ids] of Object.entries({ legacy, current })) {
    const nav = ids.map(id => `<a href="#${id}">${id}</a>`).join(" ");
    const sections = ids.map(id => `<section id="${id}">${id}</section>`).join("");
    const html = `<style>nav, section { min-height: 500px }</style><nav>${nav}</nav>${sections}`;
    mark("render", version)
    await page.evaluate(args => window.preview(...args), [version, html]);
    const frame = page.frameLocator("iframe");
    // Revisit the paper list by keyboard after another fragment has been selected.
    for (const [index, id] of [...ids, "papers"].entries()) {
      wanted = id; mark("action", {version,index,id})
      const link = frame.getByRole("link", { name: id, exact: true });
      if (index === ids.length) await link.press("Enter");
      else await link.click();
      const target = frame.locator("#" + id);
      mark("wait-url",id)
      await page.mainFrame().childFrames()[0].waitForURL("about:srcdoc#" + id);
      mark("measure",id)
      const top = await target.evaluate(el => el.getBoundingClientRect().top);
      mark("position",{version,id,top,url:page.url()})
      assert.ok(Math.abs(top) < 1, version + " did not scroll to " + id);
      assert.equal(page.url(), origin);
    }
  }

  // A narrow reading pane with a sticky TOC and real history entries.
  mark("viewport")
  await page.setViewportSize({ width: 380, height: 640 });
  await page.addStyleTag({content: "#app{max-width:340px;overflow:auto} iframe{width:100%;height:400px}"});
  const targets = ["相关论文", "section:1", "part[1]", "papers"];
  const fragments = [...targets.slice(0, 3), "%70apers", encodeURIComponent(targets[0])];
  const html = `<style>nav{position:sticky;top:0;height:40px}section{height:600px;scroll-margin-top:40px}</style>
    <nav>${fragments.map((f, i) => `<a href="#${f}">go${i}</a>`).join(" ")}<a href="#%ZZ">bad</a></nav>
    <div style="height:500px"></div>${targets.map(id => `<section id="${id}">${id}</section>`).join("")}`;
  mark("render","narrow")
  await page.evaluate(report => window.preview("narrow", report), html);
  const pane = page.frameLocator("iframe");
  mark("bad-link")
  await pane.getByText("bad").waitFor();
  assert.equal(await pane.getByText("bad").getAttribute("href"), null);
  const child = page.mainFrame().childFrames()[0];
  async function check(index) {
    const id = targets[index % targets.length];
    wanted = id; mark("narrow-url",{index,id,actual:child.url()})
    await child.waitForURL(url => url.href === "about:srcdoc#" + encodeURIComponent(id));
    mark("wait-top",id); void sample()
    await child.waitForFunction(id => Math.abs(document.getElementById(id).getBoundingClientRect().top - 40) < 1, id);
    mark("narrow-ok",{id,url:child.url(),parent:page.url()})
    assert.equal(page.url(), origin);
  }
  for (const i of [0, 1, 2, 3, 4, 4]) {
    wanted = targets[i % targets.length]; mark("mobile-action", i)
    const link = pane.getByRole("link", { name: "go" + i });
    if (i === 3) await link.press("Enter");
    else await link.click();
    await check(i);
  }
  mark("back")
  await page.evaluate(() => history.back());
  await check(3);
  mark("forward")
  await page.evaluate(() => history.forward());
  await check(4);
  mark("complete")
});
