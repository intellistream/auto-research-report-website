// With a local production preview, set RESEARCH_UI_BASE_URL to its root (including any base path).
// RESEARCH_UI_BROWSER=chrome node src/pages/kv-quantization.capture.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const base = (process.env.RESEARCH_UI_BASE_URL || "http://127.0.0.1:4173").replace(/\/$/, "");
const origin = new URL(base).origin;
// A signed-in reader also has a comment tab, which can hide the final digit
// independently of the AI launcher. Public builds never request this fixture.
const login = {
  authenticated: true, csrf_token: "local-fixture", expires_at: "2099-01-01T00:00:00Z",
  member: {
    user_id: "demo", username: "demo", display_name: "Demo", role: "researcher",
    auth_provider: "local", github_id: null, github_login: null, is_admin: false,
    status: "active", daily_generation_limit: 5, active_job_limit: 1, authz_version: 2,
  },
};
const browser = await chromium.launch({ channel: process.env.RESEARCH_UI_BROWSER });
const target = base + "/#/topics/kv-quantization?view=analysis&problem=serving-benefit#kv-ascend-results";
// A normal Playwright click retries until the five-second mirror notice
// disappears. Check the first hit instead, including an actual text selection.
async function checkGuide(page, width) {
  await page.goto("about:blank");
  await page.goto(base + "/#/topics/kv-quantization#kv-methods");
  const heading = page.locator("#kv-methods:focus");
  await heading.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const controls = page.locator(".kv-guide-nav :is(a, select):visible");
  const assertReachable = async locator => {
    const hits = await locator.evaluateAll(items => items.map(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
    assert.ok(hits.length && hits.every(Boolean), width + "px, " + locator);
  };
  await assertReachable(controls);
  const notice = page.locator(".site-shell-root > .site-toast");
  if (await notice.isVisible()) {
    await heading.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
    });
    const trigger = page.locator(".public-selection-trigger");
    await trigger.waitFor();
    await assertReachable(trigger);
    await assertReachable(controls);
    await notice.locator("button").click();
    await assertReachable(trigger);
    await assertReachable(controls);
    await page.evaluate(() => window.scrollBy({ top: 5, behavior: "instant" }));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.match(await page.locator(".kv-step-links [aria-current]").getAttribute("href"), /#kv-methods$/);
  }
}
try {
  for (const [width, height] of [[320, 680], [360, 800], [375, 812], [390, 844], [393, 852],
    [412, 915], [414, 896], [430, 932], [768, 1024], [1440, 900]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    let signedIn = false;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/session") {
        signedIn = true;
        return route.fulfill({ json: login });
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({ json: { items: [], next_cursor: null } });
      return route.continue();
    });
    await page.goto(target);
    await page.locator("#kv-ascend-results:focus").waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (signedIn) await page.locator(".topic-comments-toggle:visible").waitFor();
    const cells = page.locator(".kv-service-pair tbody td:last-child");
    assert.equal(await cells.count(), 8);
    for (const stop of ["direct", "scroll", "output rate"]) {
      if (stop === "scroll") await page.evaluate(() => window.scrollBy(0, 92));
      if (stop === "output rate") {
        await cells.nth(3).evaluate(cell => {
          const box = cell.getBoundingClientRect();
          window.scrollBy({ top: box.y + box.height / 2 - (innerHeight * 0.42 - 48), behavior: "instant" });
        });
      }
      const covered = await cells.evaluateAll(nodes => nodes.flatMap(cell => {
        // A button can hide one digit without covering the centre of the cell.
        const range = document.createRange();
        const hits = [];
        for (let i = 0; i < cell.textContent.length; ++i) {
          range.setStart(cell.firstChild, i);
          range.setEnd(cell.firstChild, i + 1);
          const { x, y, width, height } = range.getBoundingClientRect();
          if (y < 120 || y + height > innerHeight) continue;
          const hit = document.elementFromPoint(x + width / 2, y + height / 2);
          if (!cell.contains(hit)) hits.push([cell.innerText, i, hit?.className]);
        }
        return hits;
      }));
      assert.deepEqual(covered, [], width + "px, " + stop);
    }
    const launchers = await page.locator(".research-assistant-trigger:visible").all();
    assert.equal(launchers.length, 1, "Keep one assistant entry");
    for (const launcher of launchers) {
      const reachable = await launcher.evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
      assert.ok(reachable, width + "px, assistant launcher");
    }
    if (signedIn && [320, 390, 1440].includes(width)) {
      // Card details use an ARIA dialog. A tab left in the page toolbar is
      // present in the DOM but unreachable below the backdrop.
      const card = page.locator('[data-card-id="pr-hust-693"]');
      await card.press("Enter");
      const dialog = page.locator('.acl-card-modal[aria-modal="true"]');
      await dialog.waitFor();
      for (const [name, panel] of [["评论", ".wb-comments"], ["笔记", ".public-notes-drawer[data-open=true]"]]) {
        const tab = dialog.getByRole("button", { name, exact: true });
        await tab.waitFor();
        await tab.click();
        await dialog.locator(panel).waitFor();
        await page.keyboard.press("Escape");
        await dialog.locator(panel).waitFor({ state: "hidden" });
        await dialog.locator("[data-reader-tools] button:focus").waitFor();
        assert.ok(await tab.evaluate(el => el === document.activeElement), width + "px, " + name);
      }
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await page.locator('[data-card-id="pr-hust-693"]:focus').waitFor();
    }
    if (!signedIn && [320, 390, 768].includes(width)) await checkGuide(page, width);
    await page.close();
  }
} finally {
  await browser.close();
}
