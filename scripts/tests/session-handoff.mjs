import assert from "node:assert/strict";
import { startPhase2cLiveServer } from "../../src/pages/phase2c-live-server.mjs";

const composer = page => page.locator(".wb-agent-composer-scroll textarea:enabled").first();
const account = (page, name) => page.locator(".wb-header-account summary").filter({ hasText: name });
const session = url => url.pathname === "/api/session";

async function login(page, name) {
  await page.goto("/login?next=%2Fresearch");
  await page.locator("[autocomplete=username]").fill(name);
  await page.locator("[autocomplete=current-password]").fill("phase2c-local-fixture-password");
  await page.locator("form.auth-form [type=submit]").click();
  await account(page, name).waitFor();
  await composer(page).waitFor();
}

async function checkReceipt(page, fixture, question, verify, original, creation, counts) {
  const { sessionId, turnId, key } = original;
  const receipt = fixture ? "/api/agent/sessions/" + sessionId + "/turn-receipt" : "/api/agent/turn-receipt";
  const turn = "/api/agent/turns/" + turnId;
  const draft = page.locator(".wb-agent-composer-scroll textarea").first();
  const auth = await page.request.get("/api/session");
  assert.equal(auth.status(), 200);
  const { csrf_token: csrf } = await auth.json();
  assert(csrf && csrf === creation.headers()["x-csrf-token"]);
  async function check(status) {
    assert(await draft.isDisabled());
    assert.equal(await draft.inputValue(), question);
    const pending = page.waitForResponse(response =>
      new URL(response.url()).pathname === receipt && response.request().method() === "POST");
    await verify.click();
    const response = await pending;
    const request = response.request();
    assert.equal(request.headers()["idempotency-key"], key);
    assert.equal(request.postData(), creation.postData());
    assert(request.headers()["x-csrf-token"] === csrf);
    assert.equal(response.status(), status);
    return response.json();
  }

  const conflict = await check(409);
  assert.equal(conflict.detail.code, "state_conflict");
  await page.getByRole("button", { name: "核实原请求", disabled: false }).waitFor();
  assert(await draft.isDisabled());
  assert.equal(await draft.inputValue(), question);
  assert.deepEqual(counts, { creates: 1, checks: 1, streams: 0 });

  const prepared = await page.request.get(turn);
  assert.equal(prepared.status(), 200);
  assert.equal((await prepared.json()).state, "prepared");

  // Cancel explicitly through the authenticated API client, independently of the page.
  const cancel = await page.request.post(turn + "/cancel", {
    headers: { Origin: fixture?.origin ?? new URL(page.url()).origin, "X-CSRF-Token": csrf },
  });
  assert.equal(cancel.status(), 202);
  const detail = await page.request.get(turn);
  assert.equal(detail.status(), 200);
  assert.equal((await detail.json()).state, "cancelled");
  const verified = await check(200);
  if (!fixture) {
    assert.equal(verified.session.sessionId, sessionId);
    assert.equal(verified.session.studyId, JSON.parse(creation.postData()).studyId);
  }
  const result = fixture ? verified : verified.turn;
  assert.equal(result.turnId, turnId);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.state, "cancelled");
}

async function recoverTurn(page, question, fixture) {
  const sessions = "/api/agent/sessions";
  const path = fixture ? sessions + "/" + fixture.sessionId + "/turns" : "/api/agent/turns";
  const receipts = [];
  const separate = [];
  const counts = { creates: 0, checks: 0, streams: 0 };
  let creation;
  const count = request => {
    if (request.method() !== "POST") return;
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith("/turns")) counts.creates++;
    if (pathname.endsWith("/turn-receipt")) counts.checks++;
    if (pathname.endsWith("/events")) counts.streams++;
  };
  page.on("request", count);
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === sessions) separate.push(request);
  });
  // Allow the real commit, then drop its first response before the UI sees it.
  await page.route(path, async route => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const response = await route.fetch();
    const result = await response.json();
    assert.equal(response.status(), 201);
    const { turnId, sessionId, state } = fixture ? result : result.turn;
    assert.equal(state, "prepared");
    if (!fixture) assert.equal(result.session.sessionId, sessionId);
    creation ??= request;
    receipts.push({ turnId, sessionId, key: request.headers()["idempotency-key"] });
    if (receipts.length === 1) await route.abort("connectionreset");
    else await route.fulfill({ response });
  });
  await page.goto(fixture ? "/research?project=" + fixture.studyId + "&session=" + fixture.sessionId : "/research?draft=new");
  const input = composer(page);
  // The Enter used to commit a Chinese candidate must not send a turn.
  await input.focus();
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.imeSetComposition", { text: "zhongwen", selectionStart: 8, selectionEnd: 8 });
    await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
    await cdp.send("Input.insertText", { text: question });
    assert.equal(await input.inputValue(), question);
  } finally { await cdp.detach(); }
  assert.equal(receipts.length, 0);
  await page.locator(".wb-agent-send[type=submit]").click();
  const verify = page.getByRole("button", { name: "核实原请求" });
  await verify.waitFor();
  assert.equal(receipts.length, 1);
  assert(receipts[0].key && receipts[0].turnId && receipts[0].sessionId);
  await checkReceipt(page, fixture, question, verify, receipts[0], creation, counts);
  await verify.waitFor({ state: "hidden" });
  await input.waitFor();
  assert.deepEqual(receipts, [receipts[0]]);
  assert.equal(separate.length, 0);
  const { sessionId } = receipts[0];
  if (fixture) assert.equal(sessionId, fixture.sessionId);
  await page.waitForURL(url => url.searchParams.get("session") === sessionId);
  const detail = await page.request.get(sessions + "/" + sessionId);
  assert.equal(detail.status(), 200);
  const { turns, messages } = await detail.json();
  assert.deepEqual(turns.map(turn => turn.turnId), [receipts[0].turnId]);
  assert.deepEqual(messages.filter(message => message.role === "user").map(message => message.body), [question]);
  assert.equal(messages.find(message => message.role === "user").turnId, receipts[0].turnId);
  if (fixture) {
    const usage = await page.request.get("/api/agent/usage");
    assert.equal(usage.status(), 200);
    const { turns, tokens, costNusd, activeExecutions, activeStreams } = (await usage.json()).track2.used;
    assert.deepEqual([turns, tokens, costNusd, activeExecutions, activeStreams], [0, 0, 0, 0, 0]);
  }
  page.off("request", count);
  assert.deepEqual(counts, { creates: 1, checks: 2, streams: 0 });
  return sessionId;
}

async function uploadToDraft(page, name) {
  await page.goto("/research?draft=new");
  await composer(page).waitFor();
  const receipts = [];
  const sessions = "/api/agent/sessions";
  // A dropped create acknowledgement must recover the same empty draft.
  await page.route(sessions, async route => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    const { sessionId } = await response.json();
    receipts.push({ sessionId, draftId: route.request().postDataJSON().draftId });
    if (receipts.length === 1) return route.abort("connectionreset");
    await route.fulfill({ response });
  });
  const button = page.locator(".wb-agent-attach:visible");
  const failed = page.waitForEvent("requestfailed", req =>
    new URL(req.url()).pathname === sessions && req.method() === "POST");
  await button.click();
  await failed;
  await button.click();
  const input = page.locator(".wb-file-upload input[type=file]:enabled");
  await input.waitFor({ state: "attached" });
  assert.deepEqual(receipts, [receipts[0], receipts[0]]);
  const { sessionId, draftId } = receipts[0];
  assert.ok(draftId && sessionId);
  await page.waitForURL(url => url.searchParams.get("session") === sessionId);
  const root = "/api/agent/local-files";
  const request = page.waitForResponse(res =>
    res.request().method() === "POST" && new URL(res.url()).pathname === root);
  await input.setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from("研究材料 " + name) });
  const response = await request;
  assert.ok(response.ok(), "Upload status " + response.status());
  assert.equal(new URL(response.url()).searchParams.get("sessionId"), sessionId);
  const { file } = await response.json();
  assert.equal(file.filename, name);
  assert.deepEqual(file.bindings.map(binding => binding.sessionId), [sessionId]);
  return { sessionId, fileId: file.fileId };
}

async function checkDraftUploads(context) {
  const tabs = await Promise.all([context.newPage(), context.newPage()]);
  try {
    const drafts = await Promise.all(tabs.map((page, i) => uploadToDraft(page, "draft-" + i + ".txt")));
    assert.equal(new Set(drafts.map(item => item.sessionId)).size, drafts.length);
    assert.equal(new Set(drafts.map(item => item.fileId)).size, drafts.length);
    for (const { sessionId, fileId } of drafts) {
      const response = await context.request.get("/api/agent/local-files?view=composer&sessionId=" + sessionId);
      assert.equal(response.status(), 200);
      const { files } = await response.json();
      const testFiles = files.filter(file => drafts.some(draft => draft.fileId === file.fileId));
      assert.deepEqual(testFiles.map(file => file.fileId), [fileId]);
    }
  } finally { await Promise.all(tabs.map(tab => tab.close())); }
}

/** Exercise the real session cookie and the production builds with synthetic users. */
export async function checkSessionHandoff(browser, webDir) {
  const server = await startPhase2cLiveServer(fetch, { webDir, startupTimeoutMs: 60_000 });
  const context = await browser.newContext({ baseURL: server.fixture.origin });
  context.setDefaultTimeout(15_000);
  const errors = [];
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  try {
    const primary = await context.newPage();
    await login(primary, "owner-a");
    await recoverTurn(primary, "中文研究 嵌套证据", server.fixture);
    await checkDraftUploads(context);
    const peer = await context.newPage();
    const identities = await Promise.all([
      recoverTurn(primary, "第一个标签页 研究问题"),
      recoverTurn(peer, "第二个标签页 独立提问"),
    ]);
    assert.equal(new Set(identities).size, 2);
    await peer.goto("/research");
    const draft = "只留在这个标签页的草稿";
    await composer(peer).fill(draft);
    assert.notEqual(await composer(primary).inputValue(), draft);
    await peer.bringToFront();
    await context.setOffline(true);
    const failed = peer.waitForEvent("requestfailed", req => session(new URL(req.url())));
    await peer.evaluate(() => window.dispatchEvent(new Event("focus")));
    await failed;
    const restored = peer.waitForResponse(response => session(new URL(response.url())) && response.ok());
    await context.setOffline(false);
    await (await restored).finished();
    assert.equal(await composer(peer).inputValue(), draft);

    // Hold a real response from A while the other tab signs out and logs in
    // as B. Neither an old check nor a history traversal may restore A.
    const old = Promise.withResolvers(), gate = Promise.withResolvers();
    await peer.route(session, async route => {
      try {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        old.resolve();
        await gate.promise;
        await route.fulfill({ response }).catch(() => {}); // invalidated requests can already be closed
      } catch (error) { old.reject(error); }
    }, { times: 1 });
    const timer = setTimeout(() => old.reject(new Error("No buffered session check")), 20_000);
    try {
      await peer.evaluate(() => window.dispatchEvent(new Event("focus")));
      await old.promise;
      await primary.locator(".wb-header-account summary").click();
      await primary.getByRole("button", { name: "退出当前设备" }).click();
      await account(peer, "owner-a").waitFor({ state: "hidden" });
      await login(primary, "owner-b");
      await account(peer, "owner-b").waitFor();
    } finally { clearTimeout(timer); gate.resolve(); }
    assert.equal(await composer(peer).inputValue(), "");
    await peer.locator("header a[href='/reports']:visible").first().click();
    await peer.waitForURL(url => url.pathname === "/reports");
    await peer.goBack();
    await composer(peer).waitFor();
    assert.equal(await composer(peer).inputValue(), "");
    assert.equal(await peer.getByText("Live Phase 2C project", { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    try { await context.close(); } finally { await server.close(); }
  }
}
