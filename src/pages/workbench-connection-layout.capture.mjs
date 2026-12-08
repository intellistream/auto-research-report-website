// Local browser regression: start Vite with VITE_WORKBENCH_MODE=enabled.
// RESEARCH_UI_PLAYWRIGHT_PATH=/path/to/playwright node src/pages/workbench-connection-layout.capture.mjs
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.RESEARCH_UI_PLAYWRIGHT_PATH || 'playwright');
const stamp = '2026-12-04T08:00:00Z';
const project = { id: 'demo-project', name: 'ACL Graph', description: '', createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 };
const sessions = [
  { sessionId: 'demo-session', studyId: project.id, title: '新对话', memoryMode: 'confirm_first', createdAt: stamp },
  { sessionId: 'demo-ideas', studyId: project.id, title: '图推理的研究思路', memoryMode: 'confirm_first', createdAt: stamp },
  { sessionId: 'demo-standalone', studyId: null, title: '本周论文阅读计划', memoryMode: 'confirm_first', createdAt: stamp },
];
const usage = {
  track1: { timezone: 'Asia/Shanghai', day: '2026-12-04', resetsAt: '2026-12-04T16:00:00Z', dailyGenerationLimit: 5, activeJobLimit: 1, charged: 0, refunded: 0, succeeded: 0, failed: 0, active: 0 },
  track2: { timezone: 'UTC', day: '2026-12-04', resetsAt: '2026-12-05T00:00:00Z', currency: 'USD', configured: true, state: 'ready',
    limits: { turns: 100, tokens: 1000000, costNusd: 5000000000, activeExecutions: 1, activeStreams: 2, burst60s: 5 },
    used: { turns: 0, tokens: 0, costNusd: 0, activeExecutions: 0, activeStreams: 0, burst60s: 0 }, remaining: { turns: 100, tokens: 1000000, costNusd: 5000000000, activeExecutions: 1, activeStreams: 2, burst60s: 5 } },
};
const login = { authenticated: true, csrf_token: 'local-visual-fixture', expires_at: '2099-01-01T00:00:00Z', member: {
  user_id: 'demo-owner', username: 'demo', display_name: '演示账号', auth_provider: 'local', github_id: null, github_login: null,
  is_admin: false, status: 'active', daily_generation_limit: 5, active_job_limit: 1, authz_version: 2, role: 'researcher',
} };
const browser = await chromium.launch({ ...(process.env.RESEARCH_UI_BROWSER ? { channel: process.env.RESEARCH_UI_BROWSER } : {}), headless: true });
try {
  for (const [width, height] of [[1920, 1040], [1440, 900], [1440, 768], [1440, 640]]) {
    const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block', locale: 'zh-CN' });
    try {
      const page = await context.newPage();
      let offline = false;
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      let data;
      if (url.pathname === '/api/session') { if (offline) return route.abort('failed'); data = login; }
      else if (url.pathname === '/api/agent/usage') data = usage;
      else if (url.pathname === '/api/agent/sessions') data = { sessions, total: sessions.length, hasMore: false };
      else if (url.pathname.endsWith('/research-cards')) data = { sessionId: 'demo-session', cards: [] };
      else if (url.pathname.endsWith('/settings')) data = { use_reports: true, use_notes: true, use_global_memory: false, use_public_daily: true };
      else if (/\/agent\/sessions\/[^/]+$/.test(url.pathname)) data = { ...sessions.find(item => url.pathname.endsWith(item.sessionId)), messages: [] };
      else if (url.pathname === '/api/research/studies') data = { studies: [project], total: 1, offset: 0, limit: 20 };
      else if (url.pathname.endsWith('/usage')) data = { ...usage.track1, accepted: 0 };
      else data = { items: [], jobs: [], reports: [], conversations: [], total: 0, limit: 20, offset: 0 };
      await route.fulfill({ json: data });
    });
      await page.goto((process.env.RESEARCH_UI_BASE_URL || 'http://127.0.0.1:5173') + '/#/research?project=demo-project&session=demo-session');
      const composer = page.getByRole('textbox', { name: '消息', exact: true });
      const send = page.locator('.wb-agent-send');
      const notice = page.locator('.workbench > .wb-notice').filter({ hasText: '已暂停新的操作' });
      await composer.waitFor();
      await composer.fill('keep this unsent draft');
      const measure = () => page.evaluate(() => {
        const rect = selector => {
          const r = document.querySelector(selector).getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, height: r.height };
        };
        return { workspace: rect('.wb-agent-workspace'), composer: rect('.wb-agent-compose-area'),
          send: rect('.wb-agent-send'), viewport: document.documentElement.clientHeight };
      });
      const bounds = async () => {
        const m = await measure();
        assert.ok(m.workspace.top >= 0 && m.workspace.bottom <= m.viewport + 0.5, JSON.stringify(m));
        assert.ok(m.composer.height > 0 && m.send.height > 0 && m.composer.bottom <= m.workspace.bottom + 0.5 && m.send.bottom <= m.workspace.bottom + 0.5, JSON.stringify(m));
        assert.equal(await composer.inputValue(), 'keep this unsent draft');
        return m;
      };
      for (const readerOpen of [true, false]) {
        const workspace = page.locator('.wb-agent-workspace');
        if ((await workspace.getAttribute('data-reader-open')) !== String(readerOpen)) {
          await page.getByRole('button', { name: readerOpen ? '打开报告栏' : '收起报告栏', exact: true }).click();
        }
        assert.equal(await workspace.getAttribute('data-reader-open'), String(readerOpen));
        const baseline = await bounds();
        for (let i = 0; i < 2; i++) {
          offline = true;
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await notice.waitFor();
          const during = await bounds();
          assert.ok(during.workspace.height < baseline.workspace.height, 'banner must consume workspace height');
          assert.equal(await send.isDisabled(), true, 'existing write pause must remain');
          assert.equal(await workspace.getAttribute('data-reader-open'), String(readerOpen));
          offline = false;
          await notice.getByRole('button', { name: '重试', exact: true }).click();
          await notice.waitFor({ state: 'hidden' });
          const recovered = await bounds();
          assert.ok(Math.abs(recovered.workspace.height - baseline.workspace.height) <= 1, 'workspace must recover its original height');
        }
      }
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
console.log('Connection banner layout regression guard passed');
