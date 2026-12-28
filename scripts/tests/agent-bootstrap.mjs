import assert from "node:assert/strict";
import { createHash } from "node:crypto";

/** Exercise the sealed document's preloads and the private SDK together.
 * The real server, source checks and login cookie are covered by the ASGI suites. */
export async function checkAgentStartup(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(10_000);
  const csrf = "isolated-browser-fixture";
  const binding = createHash("sha256").update("workspace-v1:" + csrf).digest("hex");
  const session = {
    authenticated: true, csrf_token: csrf, read_binding: binding, expires_at: "2099-01-01T00:00:00Z",
    member: { user_id: "fixture", auth_provider: "local", username: "fixture", display_name: "fixture",
      github_id: null, github_login: null, status: "active", is_admin: false, role: "researcher",
      authz_version: 2, daily_generation_limit: 10, active_job_limit: 2 },
  };
  let reads = 0;
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let release;
  let gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/session", async route => {
    await gate;
    await route.fulfill({ json: session });
  });
  const history = { sessionId: "fixture-session", studyId: null, title: "PRIVATE_HISTORY", memoryMode: "confirm_first" };
  await page.route("**/api/agent/workspace", async route => {
    reads++;
    await route.fulfill({ headers: { "X-Workspace-Binding": binding, "Cache-Control": "no-store" },
      json: { projects: [], nextCursor: null, sessions: [history] } });
  });
  const messages = url => url.pathname === "/api/agent/sessions/" + history.sessionId;
  await page.route(messages, route => {
    const cursor = new URL(route.request().url()).searchParams.get("turns_cursor");
    const turns = Array.from({ length: 12 }, (_, i) => ({
      sessionId: history.sessionId, turnId: "turn-" + (i + (cursor ? 0 : 12)), state: "completed", settlementState: "settled",
    }));
    return route.fulfill({ headers: { "X-Workspace-Binding": binding, "Cache-Control": "no-store" }, json: {
      ...history, turns, turnsNextCursor: cursor ? null : "earlier",
      messages: turns.map(({ turnId, sessionId }, index) => ({
        messageId: turnId === "turn-23" ? "answer" : turnId, sessionId, role: "assistant",
        turnId, createdAt: new Date(1_700_000_000_000 + 1000 * (index + (cursor ? 0 : 12))).toISOString(),
        body: "**restored** " + "a full paragraph. ".repeat(12), sourceRefs: [],
      })),
    } });
  });
  await page.route("**/api/agent/sessions/*/research-cards*", route =>
    route.fulfill({ json: { sessionId: history.sessionId, cards: [] } }));
  await page.route("**/api/agent/usage", route => route.fulfill({ json: { track1: {}, track2: {} } }));
  const requests = [];
  page.on("request", request => requests.push(new URL(request.url())));
  await page.route("**/api/agent/local-files?*", route => route.fulfill({ json: { files: [], total: 0, offset: 0, limit: 100 } }));
  const index = page.waitForResponse(base + "/api/agent/workspace");
  await page.goto(base + "/#/research", { waitUntil: "domcontentloaded" });
  await index;
  assert.equal(await page.locator('[title="PRIVATE_HISTORY"]').count(), 0);
  release();
  const item = page.locator('.wb-agent-sidebar-scroll [title="PRIVATE_HISTORY"]');
  await item.waitFor();
  const draft = page.locator(".wb-agent-composer-scroll textarea:enabled").first();
  await draft.waitFor();
  assert.equal(reads, 1);
  assert(!requests.some(messages));
  // Count wire bytes across all modules, independent of the chunk names.
  // The open workspace should fit without transferring an answer parser.
  const bytes = await page.evaluate(() => performance.getEntriesByType("resource")
    .filter(entry => new URL(entry.name).pathname.endsWith(".js"))
    .reduce((size, entry) => size + entry.encodedBodySize, 0));
  assert(bytes > 0 && bytes < 300 * 1024, `initial workspace scripts: ${bytes}`);
  await item.click();
  await page.locator('[data-message-id="answer"] strong').waitFor();
  assert.equal(requests.filter(messages).length, 1);
  await draft.fill("留在输入框的草稿");
  // Drop the search chunk while the dialog already owns keyboard focus.
  // The retry must not discard either the dialog text or the surrounding draft.
  const typing = Promise.withResolvers();
  let interrupted = false;
  await page.route("**/assets/CommandSearchModal-*.js", async route => {
    interrupted = true;
    await typing.promise;
    await route.abort("internetdisconnected");
  }, { times: 1 });
  await page.keyboard.press("Control+k");
  const input = page.locator(".cmd-dialog input[type=search]");
  try { await input.fill("KV cache"); }
  finally { typing.resolve(); }
  await page.locator(".cmd-dialog").getByRole("tab").first().waitFor();
  assert(interrupted);
  assert.equal(await input.inputValue(), "KV cache");
  await input.press("Escape");
  await input.waitFor({ state: "hidden" });
  assert(await draft.evaluate(node => document.activeElement === node));
  assert.equal(await draft.inputValue(), "留在输入框的草稿");
  // A missing optional asset must not unmount the workspace or erase input.
  await page.route("**/assets/WorkbenchMemoryPanel-*.js", route => route.abort());
  await page.locator(".wb-agent-sidebar-footer button").click();
  await page.locator(".wb-agent-memory-drawer .page-recovery").waitFor();
  assert.equal(await draft.inputValue(), "留在输入框的草稿");
  const beforeSelection = reads;
  await checkReaderNotes(page, base);
  await checkSelectionPanel(page, base);
  assert.equal(reads, beforeSelection, "a floating question must not fetch unrelated conversations");
  gate = new Promise(resolve => { release = resolve; });
  requests.length = 0;
  const preview = page.waitForResponse(response => messages(new URL(response.url())));
  await page.goto(base + "/research?session=" + history.sessionId, { waitUntil: "domcontentloaded" });
  const fetched = await preview;
  assert.equal(fetched.request().method(), "GET");
  assert.equal(fetched.request().headers()["x-csrf-token"], undefined);
  assert.equal(await page.locator('[data-message-id="answer"]').count(), 0);
  const selected = page.waitForRequest(base + "/api/agent/workspace");
  release();
  const request = await selected;
  assert.equal(request.method(), "POST");
  assert.deepEqual(request.postDataJSON(), { sessionId: history.sessionId });
  assert.equal(request.headers()["x-csrf-token"], csrf);
  await page.locator('[data-message-id="answer"] strong').waitFor();
  await draft.waitFor();
  await item.waitFor();
  assert.equal(requests.filter(messages).length, 1);
  assert.equal(requests.filter(url => url.pathname === "/api/agent/workspace").length, 1);
  const pane = page.locator(".wb-message-history");
  const answer = page.locator('[data-message-id="answer"] strong');
  const bounds = await pane.boundingBox(), recent = await answer.boundingBox();
  assert(recent.y >= bounds.y && recent.y < bounds.y + bounds.height);
  await pane.evaluate(element => { element.scrollTop = 0; });
  const first = page.locator('[data-history-message="turn-12"]');
  const top = (await first.boundingBox()).y;
  await draft.fill("keep my place");
  assert.equal((await first.boundingBox()).y, top);
  await pane.locator(":scope > button").click();
  await page.locator('[data-history-message="turn-0"]').waitFor({ state: "attached" });
  assert(Math.abs((await first.boundingBox()).y - top) < 2);
  assert.equal(await draft.inputValue(), "keep my place");
  assert.equal(requests.filter(messages).length, 2);

  // A real in-app visit starts the index while lazy UI is still in flight.
  // Focus warms only code. Leaving before mount must discard that visit's data.
  await page.goto(base + "/", { waitUntil: "networkidle" });
  const before = reads;
  const proceed = Promise.withResolvers();
  await page.route("**/assets/*.js", async route => {
    await proceed.promise;
    await route.continue();
  });
  const enter = page.locator('.site-nav-desktop a[href="/research"]');
  try {
    const started = page.waitForRequest("**/assets/*.js");
    await enter.focus();
    await started;
    assert.equal(reads, before);
    const early = page.waitForResponse(base + "/api/agent/workspace");
    await enter.click();
    assert.equal((await early).request().method(), "GET");
    await page.locator('.site-nav-desktop a[href="/"]').click();
    await page.locator(".mx-stat").first().waitFor();
  } finally {
    proceed.resolve();
  }
  await enter.click();
  await item.waitFor();
  assert.equal(reads, before + 2);
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkReaderNotes(page, base) {
  const pages = [];
  await page.route("**/api/feedback/v1/topic-comments?*", route =>
    route.fulfill({ json: { items: [], total: 0, next: null } }));
  await page.route(url => url.pathname === "/api/notes/v1/items", route => {
    pages.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { items: [], hasMore: false, nextCursor: null } });
  });
  for (const path of ["/reports/latest", "/topics/aclgraph"]) {
    pages.length = 0;
    await page.goto(base + path, {waitUntil: "networkidle"});
    assert.equal(pages.length, 1, path);
    const identity = pages[0].get("dailyReportId");
    assert.match(identity, /^(?:daily|page):[a-z0-9-]+@[0-9a-f]{64}$/);
    assert(!pages[0].has("includeOtherVersions"));
    const tab = page.locator('[aria-controls="public-notes-drawer"]');
    const drawer = page.locator("#public-notes-drawer");
    const listing = page.waitForResponse(response => new URL(response.url()).pathname === "/api/notes/v1/items");
    await tab.click();
    assert((await listing).ok());
    await drawer.locator(".public-notes-list").waitFor({ state: "attached" });
    assert.equal(pages.length, 2);
    assert.equal(pages[1].get("dailyReportId"), identity);
    assert.equal(pages[1].get("includeOtherVersions"), "true");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    assert(await tab.evaluate(element => document.activeElement === element));
  }
}


// Open the lazy workspace from a cold report, where its styles load after the
// floating host. jsdom cannot detect a sidebar taking a second row in the grid.
async function checkSelectionPanel(page, base) {
  const viewport = page.viewportSize();
  await page.goto(base + "/reports/latest", { waitUntil: "networkidle" });
  const paragraph = page.locator(".reader-article [data-report-pointer]:visible").filter({ hasText: /\S/ }).first();
  await paragraph.scrollIntoViewIfNeeded();
  await paragraph.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
  });
  await page.getByRole("button", { name: "问 AI", exact: true }).click();
  await page.getByRole("button", { name: "放入AI助手" }).click();
  const panel = page.getByRole("dialog", { name: "小马 AI 检索" });
  const editor = panel.getByRole("textbox", { name: "消息" });
  await panel.locator('[data-kind="public_selection"]').waitFor();
  await editor.fill("解释选文");
  assert.equal(await panel.locator(".wb-agent-sidebar, .wb-agent-drawer-toggle, .wb-agent-reader").count(), 0);
  for (const size of [viewport, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    const bounds = await panel.boundingBox();
    const history = await panel.locator(".wb-message-history").boundingBox();
    const input = await editor.boundingBox();
    assert(history.height >= bounds.height / 2, "at least half the panel should be available for messages");
    assert(history.y + history.height <= input.y && input.y + input.height <= bounds.y + bounds.height);
    assert.equal(await editor.inputValue(), "解释选文");
    assert(await panel.getByRole("link", { name: "打开研究助手" }).isVisible());
  }
  await editor.press("Escape");
  await panel.waitFor({ state: "detached" });
  await page.setViewportSize(viewport);
}
