// @vitest-environment node
// Use WORKBENCH_OUT with the same sealed build as the reader delivery suite.
import { openReader } from "../../scripts/tests/reader-fixture.mjs";
import type { ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it, describe } from "vitest";
import type { Session } from "./workbench-api";

type Observation = {
  blur: number; disabledChanges: number; starts: number; ends: number;
  updates: string[]; inputs: string[]; composing: boolean; began: number;
};

describe.skipIf(process.env.WORKBENCH_IME_BROWSER !== "1")("assistant IME / sealed workbench", () => {
  let close: () => Promise<void>, browser: Browser, origin: string, hold = false;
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
    ({ browser, base: origin, close } = await openReader(undefined, async (request, response, pathname) => {
      if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
        calls.push({ method: request.method!, path: pathname });
        if (pathname === "/api/session" || pathname === "/auth/me") {
          if (hold) { checks.push(response); return; }
          return json(response, login);
        }
        if (pathname === "/api/agent/workspace") return json(response, { projects: [], sessions: [], nextCursor: null });
        if (pathname === "/api/agent/sessions") return json(response, { sessions: [], total: 0, hasMore: false });
        if (pathname === "/api/research/studies") return json(response, { studies: [], total: 0, offset: 0, limit: 20 });
        if (pathname === "/api/agent/local-files") return json(response, { files: [], total: 0, offset: 0, limit: 100 });
        if (request.method === "GET" && pathname === "/api/feedback/v1/topic-comments") return json(response, { items: [], next: null });
        if (pathname === "/api/notes/v1/items") return json(response, { items: [], total: 0, offset: 0, limit: 100 });
        if (pathname === "/api/agent/usage") return json(response, {
          track1: { charged: 0, dailyGenerationLimit: 10, active: 0, activeJobLimit: 2 },
          track2: { configured: true, state: "ready", limits: { turns: 100, tokens: 10000, costNusd: 1000000, activeExecutions: 2, activeStreams: 2 },
            used: { turns: 0, tokens: 0, costNusd: 0, activeExecutions: 0, activeStreams: 0 }, resetsAt: "2099-01-01T00:00:00Z" },
        });
        return json(response, { detail: { code: "offline_unmocked_route" } }, 500);
      }
      json(response, {}, 500);
    }));
    await mkdir(evidence, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) {
      await writeFile(path.join(evidence, "ime-results.json"), JSON.stringify({ browser: browser.version(), model_calls: 0, results }, null, 2), "utf8");
    }
    await close?.();
  });
  it.each(["interval", "focus"])("preserves 请你 + ge → gei → 给 across %s revalidation on a published daily", async trigger => {
    hold = false; checks = []; calls = [];
    const context = await browser.newContext({ bypassCSP: false, viewport: { width: 1512, height: 920 } });
    const page = await context.newPage(), errors: string[] = [], blocked: string[] = [], failures: string[] = [];
    page.setDefaultTimeout(6000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => { if (response.status() >= 400) failures.push(new URL(response.url()).pathname); });
    // Hold scripts on one path so the reader finishes selecting before
    // hydration, even on a fast local browser. No timers or synthetic replay.
    let resume: (() => void) | undefined;
    const scripts = trigger === "focus" ? new Promise<void>(resolve => { resume = resolve; }) : null;
    await context.route("**/*", async route => {
      if (scripts && route.request().resourceType() === "script") await scripts;
      if (new URL(route.request().url()).origin === origin) return route.continue();
      blocked.push(route.request().url()); return route.abort();
    });
    try {
      await page.goto(`${origin}/reports/2026-12-12`, { waitUntil: scripts ? "commit" : "load" });
      await page.locator(".reader-entry-card").last().waitFor();
      const cardCount = await page.locator(".reader-entry-card").count();
      expect(cardCount).toBeGreaterThan(0);
      const paragraph = page.locator(".reader-article [data-report-pointer]").filter({ hasText: /\S/ }).first();
      await paragraph.evaluate(element => {
        const range = document.createRange(); range.selectNodeContents(element);
        const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
        element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
      });
      resume?.();
      await page.getByRole("button", { name: "问 AI", exact: true }).click();
      await page.getByRole("button", { name: "放入AI助手", exact: true }).click();
      await page.getByRole("dialog", { name: "小马 AI 检索" }).waitFor();
      await page.getByRole("button", { name: "移除引用：日报选文" }).waitFor();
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
      expect(await page.getByRole("button", { name: "发送", exact: true }).isEnabled()).toBe(true);
      expect(await page.getByRole("button", { name: "上传文献", exact: true }).isEnabled()).toBe(true);
      await client.send("Input.imeSetComposition", { text: "gei", selectionStart: 3, selectionEnd: 3 });
      await client.send("Input.insertText", { text: "给" });
      expect(calls).toHaveLength(before);
      const completed = await input.evaluate(element => {
        const w = window as typeof window & { item121IME: Observation; item121Input: Element };
        return { ...w.item121IME, disabled: (element as HTMLTextAreaElement).disabled, focused: document.activeElement === element,
          sameNode: w.item121Input === element, value: (element as HTMLTextAreaElement).value };
      });
      expect(completed).toMatchObject({ starts: 1, ends: 1, blur: 0, disabledChanges: 0, disabled: false, focused: true, sameNode: true, value: "请你给" });
      expect(completed.inputs).toEqual(["请你g", "请你ge", "请你gei", "请你给"]);
      const reference = page.locator('.wb-agent-reference-chip[data-kind="public_selection"]');
      for (const control of [page.locator(".wb-selection-quote-toggle"), page.getByRole("button", { name: "移除引用：日报选文" })]) {
        expect(await control.isEnabled()).toBe(true);
      }
      expect(await reference.count()).toBe(1);
      expect(await page.getByRole("dialog", { name: "可用资料", exact: true }).count()).toBe(0);
      expect(calls).toHaveLength(before);
      const requestsDuringCheck = calls.slice(before);
      hold = false; for (const response of checks) json(response, login);
      await expect.poll(() => page.getByRole("button", { name: "发送", exact: true }).isEnabled()).toBe(true);
      expect(await input.inputValue()).toBe("请你给");
      expect(errors).toEqual([]); expect(blocked).toEqual([]); expect(failures).toEqual([]);
      expect(calls.filter(call => call.method !== "GET" && !["/api/agent/workspace"].includes(call.path))).toEqual([]);
      results.push({ trigger, cardCount, atCheck, completed, requestsDuringCheck, requestsAfterCheck: calls.slice(before), errors, blocked, failures });
      await page.screenshot({ path: path.join(evidence, `ime-${trigger}.png`) });
    } finally { resume?.(); hold = false; for (const response of checks) if (!response.writableEnded) json(response, login); await context.close(); }
  }, 40_000);
});
