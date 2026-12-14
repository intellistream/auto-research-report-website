// @vitest-environment node
/** WORKBENCH_IME_BROWSER=1 npx vitest run src/pages/workbench-ime-browser.test.ts
 * Real Edge/CDP composition; local production assets and synthetic API only.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it, describe } from "vitest";
import type { Session } from "./workbench-api";

type Observation = {
  blur: number; disabledChanges: number; starts: number; ends: number;
  updates: string[]; inputs: string[]; composing: boolean; began: number;
};

describe.skipIf(process.env.WORKBENCH_IME_BROWSER !== "1")("assistant IME / real Edge", () => {
  let server: Server, browser: Browser, origin: string, hold = false;
  let checks: ServerResponse[] = [], calls: { method: string; path: string }[] = [];
  const results: unknown[] = [];
  const evidence = process.env.ITEM121_EVIDENCE_DIR || path.join(os.tmpdir(), "item121-ime");
  const login: Session = { authenticated: true, csrf_token: "offline-only", expires_at: "2099-01-01T00:00:00Z", member: {
    user_id: "offline-owner", username: "offline-owner", display_name: "Offline", auth_provider: "local", github_id: null, github_login: null,
    is_admin: false, status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2,
  } };
  function json(response: ServerResponse, value: unknown, status = 200) {
    response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value));
  }
  beforeAll(async () => {
    const security = await readFile("server/src/research_workbench/security.py", "utf8");
    const csp = [...security.match(/^CSP = \(([\s\S]*?)^\)/m)![1].matchAll(/"[^"\n]*"/g)].map(match => JSON.parse(match[0])).join("");
    expect(csp).toContain("script-src 'self';"); expect(csp).not.toContain("unsafe-eval");
    server = createServer(async (request, response) => {
      response.setHeader("Content-Security-Policy", csp);
      const pathname = new URL(request.url!, "http://local.test").pathname;
      if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
        calls.push({ method: request.method!, path: pathname });
        if (pathname === "/api/session" || pathname === "/auth/me") {
          if (hold) { checks.push(response); return; }
          return json(response, login);
        }
        if (pathname === "/api/agent/sessions") return json(response, { sessions: [], total: 0, hasMore: false });
        if (pathname === "/api/research/studies") return json(response, { studies: [], total: 0, offset: 0, limit: 20 });
        if (pathname === "/api/agent/local-files") return json(response, { files: [], total: 0, offset: 0, limit: 100 });
        if (pathname === "/api/notes/v1/items") return json(response, { items: [], total: 0, offset: 0, limit: 100 });
        if (pathname === "/api/agent/usage") return json(response, {
          track1: { charged: 0, dailyGenerationLimit: 10, active: 0, activeJobLimit: 2 },
          track2: { configured: true, state: "ready", limits: { turns: 100, tokens: 10000, costNusd: 1000000, activeExecutions: 2, activeStreams: 2 },
            used: { turns: 0, tokens: 0, costNusd: 0, activeExecutions: 0, activeStreams: 0 }, resetsAt: "2099-01-01T00:00:00Z" },
        });
        return json(response, { detail: { code: "offline_unmocked_route" } }, 500);
      }
      if (pathname === "/favicon.ico") { response.writeHead(204); response.end(); return; }
      try {
        const file = path.resolve("dist", decodeURIComponent(pathname).replace(/^\/+/, "") || "index.html");
        if (!file.startsWith(path.resolve("dist") + path.sep)) throw new Error("Unsafe path");
        const content = await readFile(file);
        const mime: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2" };
        response.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" }); response.end(content);
      } catch { response.writeHead(404); response.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No local address");
    origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ channel: "msedge", headless: true });
    await mkdir(evidence, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) {
      await writeFile(path.join(evidence, "ime-results.json"), JSON.stringify({ browser: browser.version(), model_calls: 0, results }, null, 2), "utf8");
      await browser.close();
    }
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  });
  it.each(["interval", "focus"])("preserves 请你 + ge → gei → 给 across %s revalidation on the 25-card daily", async trigger => {
    hold = false; checks = []; calls = [];
    const context = await browser.newContext({ bypassCSP: false, viewport: { width: 1512, height: 920 } });
    const page = await context.newPage(), errors: string[] = [], blocked: string[] = [], failures: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => { if (response.status() >= 400) failures.push(new URL(response.url()).pathname); });
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      blocked.push(route.request().url()); return route.abort();
    });
    try {
      await page.goto(`${origin}/#/reports/2026-12-12`);
      await page.locator(".reader-entry-card").last().waitFor();
      expect(await page.locator(".reader-entry-card").count()).toBe(25);
      const paragraph = page.locator(".reader-article [data-report-pointer]").filter({ hasText: /\S/ }).first();
      await paragraph.evaluate(element => {
        const range = document.createRange(); range.selectNodeContents(element);
        const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
        element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
      });
      const expand = page.getByRole("button", { name: "展开选文面板" });
      await page.waitForFunction(() => !!document.querySelector('.public-selection-rail[data-present="true"]'));
      if (await expand.isVisible()) await expand.click();
      await page.getByRole("button", { name: "放入AI助手", exact: true }).click();
      await page.getByRole("dialog", { name: "小马 AI 检索" }).waitFor();
      await page.getByText("日报选文", { exact: true }).waitFor();
      const input = page.getByRole("textbox", { name: "消息", exact: true });
      await expect.poll(() => input.isEditable()).toBe(true);
      await page.waitForLoadState("networkidle");
      await input.fill("请你");
      await input.evaluate(element => {
        const state: Observation = { blur: 0, disabledChanges: 0, starts: 0, ends: 0, updates: [], inputs: [], composing: false, began: performance.now() };
        Object.assign(window, { item121IME: state, item121Input: element });
        element.addEventListener("blur", () => state.blur++);
        element.addEventListener("compositionstart", () => { state.starts++; state.composing = true; });
        element.addEventListener("compositionupdate", event => state.updates.push((event as CompositionEvent).data));
        element.addEventListener("compositionend", () => { state.ends++; state.composing = false; });
        element.addEventListener("input", () => state.inputs.push((element as HTMLTextAreaElement).value));
        new MutationObserver(records => { state.disabledChanges += records.length; }).observe(element, { attributes: true, attributeFilter: ["disabled"] });
      });
      hold = true;
      const client = await context.newCDPSession(page);
      for (const text of ["g", "ge"]) await client.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      if (trigger === "focus") await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(() => checks.length, { timeout: 18_000 }).toBe(1);
      const atCheck = await input.evaluate(element => {
        const w = window as typeof window & { item121IME: Observation; item121Input: Element };
        return { ...w.item121IME, pageMs: performance.now(), elapsedMs: performance.now() - w.item121IME.began, disabled: (element as HTMLTextAreaElement).disabled,
          focused: document.activeElement === element, sameNode: w.item121Input === element, value: (element as HTMLTextAreaElement).value };
      });
      expect(atCheck).toMatchObject({ ends: 0, blur: 0, disabledChanges: 0, disabled: false, focused: true, sameNode: true, composing: true, value: "请你ge" });
      const before = calls.length;
      expect(await page.getByRole("button", { name: "发送", exact: true }).isDisabled()).toBe(true);
      expect(await page.getByRole("button", { name: "上传文献", exact: true }).isDisabled()).toBe(true);
      await client.send("Input.imeSetComposition", { text: "gei", selectionStart: 3, selectionEnd: 3 });
      await client.send("Input.insertText", { text: "给" });
      await page.keyboard.press("Control+Enter"); await page.keyboard.press("Meta+Enter");
      expect(calls).toHaveLength(before);
      const completed = await input.evaluate(element => {
        const w = window as typeof window & { item121IME: Observation; item121Input: Element };
        return { ...w.item121IME, disabled: (element as HTMLTextAreaElement).disabled, focused: document.activeElement === element,
          sameNode: w.item121Input === element, value: (element as HTMLTextAreaElement).value };
      });
      expect(completed).toMatchObject({ starts: 1, ends: 1, blur: 0, disabledChanges: 0, disabled: false, focused: true, sameNode: true, value: "请你给" });
      expect(completed.inputs).toEqual(["请你g", "请你ge", "请你gei", "请你给"]);
      // Mouse clicks can intentionally move focus. Test the disabled action after committing IME.
      await page.getByRole("button", { name: "发送", exact: true }).click({ force: true });
      const reference = page.locator('.wb-agent-reference-chip[data-kind="public_selection"]');
      for (const name of ["资料", "查看选文原文", "移除引用：日报选文"]) {
        // The quote toggle remains in the DOM but is hidden when its preview is docked.
        const action = name === "查看选文原文" ? page.locator(".wb-selection-quote-toggle") : page.getByRole("button", { name, exact: true });
        expect(await action.isDisabled()).toBe(true); await action.evaluate(element => (element as HTMLButtonElement).click());
      }
      expect(await reference.count()).toBe(1);
      expect(await page.getByRole("dialog", { name: "可用资料", exact: true }).count()).toBe(0);
      expect(calls).toHaveLength(before);
      const requestsDuringCheck = calls.slice(before);
      hold = false; for (const response of checks) json(response, login);
      await expect.poll(() => page.getByRole("button", { name: "发送", exact: true }).isEnabled()).toBe(true);
      expect(await input.inputValue()).toBe("请你给");
      expect(errors).toEqual([]); expect(blocked).toEqual([]); expect(failures).toEqual([]);
      expect(calls.filter(call => call.method !== "GET")).toEqual([]);
      results.push({ trigger, cardCount: 25, atCheck, completed, requestsDuringCheck, requestsAfterCheck: calls.slice(before), errors, blocked, failures });
      await page.screenshot({ path: path.join(evidence, `ime-${trigger}.png`) });
    } finally { hold = false; for (const response of checks) if (!response.writableEnded) json(response, login); await context.close(); }
  }, 40_000);
});
