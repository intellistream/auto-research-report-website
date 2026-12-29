// @vitest-environment node
// Use WORKBENCH_OUT with the same sealed build as the reader delivery suite.
import { openReader } from "../../scripts/tests/reader-fixture.mjs";
import type { ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";
import { NATURE_SKILLS } from "./workbench-agent-skills";
import type { Session } from "./workbench-api";
import {
  encodeSkillRunEvent, researchArtifactsFixture, skillRunArtifactFixture, skillRunEventFixture,
  readableManifestFixture, skillRunPartialFixture,
} from "./workbench-skill-runs-fixtures";

const projectEvidence = researchArtifactsFixture.evidence.map(item =>
  item.kind === "local_file" ? { ...item, displayName: "实验记录.pdf" } : item,
);

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("production CSP / sealed workbench gate", () => {
  let browser: Browser, close: () => Promise<void>, origin: string, csp: string;
  let version: "research-v2" | undefined;
  let loggedIn = false, calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  let run = structuredClone(skillRunPartialFixture);
  const chosen = new Map<string, { id: string }>();
  const unexpected: string[] = [], results: unknown[] = [];
  const evidenceDir = process.env.ITEM60_EVIDENCE_DIR || path.join(os.tmpdir(), "item60-csp");
  const login: Session = { authenticated: true, csrf_token: "offline-csrf", expires_at: "2099-01-01T00:00:00Z", member: {
    user_id: "owner-A", username: "owner-A", display_name: "Owner", auth_provider: "local", github_id: null, github_login: null,
    is_admin: false, status: "active", authz_version: 1, role: "researcher", daily_generation_limit: 10, active_job_limit: 2,
  } };
  const stamp = "2026-12-10T00:00:00Z";
  const session = { sessionId: "s1", studyId: "p1", title: "会话 p1", memoryMode: "confirm_first", createdAt: stamp };
  const project = { id: "p1", name: "项目 p1", description: "", createdAt: stamp, updatedAt: stamp, reportCount: 0, activeJobCount: 0 };
  function json(response: ServerResponse, value: unknown, status = 200) {
    response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value));
  }
  beforeAll(async () => {
    ({ browser, base: origin, csp, close } = await openReader(undefined, async (request, response, pathname) => {
      try {
        if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
          let raw = ""; for await (const chunk of request) raw += chunk;
          const body = raw ? JSON.parse(raw) : {}, method = request.method!;
          calls.push({ path: pathname, method, body });
          if (["/api/session", "/auth/me"].includes(pathname)) return loggedIn ? json(response, login) : json(response, { detail: { code: "unauthenticated" } }, 401);
          if (pathname === "/api/agent/workspace") return loggedIn
            ? json(response, { projects: [project], sessions: [session], nextCursor: null })
            : json(response, { detail: { code: "unauthenticated" } }, 401);
          if (pathname === "/api/research/studies") return json(response, { studies: [project], total: 1, offset: 0, limit: 20 });
          if (pathname.endsWith("/jobs")) return json(response, { jobs: [], total: 0, offset: 0, limit: 20 });
          if (pathname === "/api/agent/sessions") return json(response, { sessions: [session], hasMore: false, total: 1 });
          if (pathname === "/api/agent/sessions/s1") return json(response, { ...session, messages: [], turns: [] });
          if (pathname.endsWith("/materials")) {
            for (const id of body.remove ?? []) chosen.delete(id);
            for (const item of body.add ?? []) chosen.set(item.id, item);
            return json(response, { studyId: session.studyId, references: [...chosen.values()], pending: false });
          }
          if (pathname.endsWith("/settings")) return json(response, DEFAULT_PROJECT_SETTINGS);
          if (pathname === "/api/agent/local-files") return json(response, { files: [], total: 0, offset: 0, limit: 100 });
          if (pathname === "/api/agent/local-files/limits") return json(response, {
            limits: { singleFileBytes: { pdf: 1000000, txt: 1000000, md: 1000000, html: 1000000 }, accountBytes: 10000000, accountFiles: 100 },
            usage: { bytes: 0, files: 0 }, remaining: { bytes: 10000000, files: 100 },
          });
          if (pathname.endsWith("/research-turns")) return json(response, { items: [], cursor: null, writable: true });
          if (pathname.endsWith("/private-research/cards")) return json(response, { cards: [] });
          if (pathname.endsWith("/research-cards")) return json(response, { sessionId: "s1", cards: [] });
          if (pathname === "/api/agent/usage") return json(response, {
            track1: { charged: 0, dailyGenerationLimit: 10, active: 0, activeJobLimit: 2, resetsAt: "2099-01-01T00:00:00Z" },
            track2: { configured: true, state: "ready", limits: { turns: 100, tokens: 10000, costNusd: 1000000, activeExecutions: 2, activeStreams: 2 },
              used: { turns: 0, tokens: 0, costNusd: 0, activeExecutions: 0, activeStreams: 0 }, resetsAt: "2099-01-01T00:00:00Z" },
          });
          if (pathname.endsWith("/evidence")) return json(response, { items: projectEvidence, nextCursor: null });
          if (pathname.endsWith("/judgments")) return json(response, { items: researchArtifactsFixture.judgments, nextCursor: null });
          if (pathname.endsWith("/mechanism-matrix")) return json(response, researchArtifactsFixture.matrix);
          if (pathname.endsWith("/research-materials/preview")) return json(response, {
            workflowVersion: version,
            view: { ...readableManifestFixture, manifest: { ...readableManifestFixture.manifest!, query: body.query } },
            manifestId: readableManifestFixture.id, revision: 1, scopeDigest: readableManifestFixture.manifest!.digest, estimatedMaxCalls: 3, expiresAt: 1234567890,
            files: [{ fileId: "private-pdf", filename: "paper.pdf", parseVersion: "parse-v1", locationId: "private-location-3",
              totalPages: 19, textPages: 19, selectedRanges: [[3,3]], estimatedPages: [3], visualPendingPages: [5], unreadablePages: [] }],
          }, 201);
          if (pathname.endsWith("/confirm-and-start") && method === "POST") {
            run = { ...structuredClone(skillRunPartialFixture), skillKey: body.skillKey, manifestId: readableManifestFixture.id }; return json(response, run, 202);
          }
          if (pathname.endsWith("/events")) {
            if (!login.csrf_token || request.headers["x-csrf-token"] !== login.csrf_token) {
              unexpected.push("Skill SSE missing or incorrect CSRF header");
              return json(response, { detail: { code: "csrf_failed" } }, 403);
            }
            response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
            // A real HTTP stream, split across writes, consumed by the production SSE client.
            const wire = encodeSkillRunEvent(skillRunEventFixture("run.phase", { phase: "causal_chain_reading" }, 6, 6))
              + encodeSkillRunEvent(skillRunEventFixture("run.heartbeat", { heartbeatAt: "2099-01-01T01:00:00Z" }, 7, 7))
              + encodeSkillRunEvent(skillRunEventFixture("artifact.updated", { artifactId: "reading-A", artifactRevision: 1, state: "partial" }, 8, 8))
              + encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "completed", nextStage: null, errorCode: null }, 9, 9));
            run = { ...run, revision: 9, phase: "causal_chain_reading", heartbeatAt: "2099-01-01T01:00:00Z", state: "completed", nextStage: null, errorCode: null };
            response.write(wire.slice(0, 23)); response.end(wire.slice(23));
            return;
          }
          if (pathname.includes("/verification")) return json(response, null);
          if (pathname.includes("/artifacts/")) return json(response, skillRunArtifactFixture);
          if (pathname.includes("/skill-runs/")) return json(response, run);
          unexpected.push(`${method} ${pathname}`); return json(response, { error: "unmocked route" }, 500);
        }
        if (pathname === "/__csp_probe") {
          response.writeHead(200, { "Content-Type": "text/html" }); response.end('<script src="/__csp_probe.js"></script>'); return;
        }
        if (pathname === "/__csp_probe.js") {
          response.writeHead(200, { "Content-Type": "text/javascript" });
          response.end('try { new Function("return 1")(); } catch (e) { window.probeError = e.name; }'); return;
        }
        unexpected.push(pathname); json(response, {}, 500);
      } catch (error) { unexpected.push(`${pathname}: ${String(error)}`); response.writeHead(500); response.end(); }
    }));
    await mkdir(evidenceDir, { recursive: true });
  }, 30_000);
  afterAll(async () => {
    if (browser) {
      await writeFile(path.join(evidenceDir, "strict-csp-results.json"), JSON.stringify({ browser: browser.version(), csp, results, unexpected }, null, 2));
    }
    await close?.();
  });
  async function observedPage() {
    chosen.clear();
    const context = await browser.newContext({ bypassCSP: false, viewport: { width: 1440, height: 1000 } });
    await context.addInitScript(() => {
      const state = window as typeof window & { cspViolations: string[] };
      state.cspViolations = [];
      document.addEventListener("securitypolicyviolation", event => state.cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`));
    });
    const page = await context.newPage(), errors: string[] = [], consoleCsp: string[] = [], notFound: string[] = [];
    page.setDefaultTimeout(6000);
    page.on("pageerror", error => errors.push(`${error.name}: ${error.message}`));
    page.on("console", message => { if (/EvalError|Content Security Policy|violates.*directive|Error compiling schema/i.test(message.text())) consoleCsp.push(message.text()); });
    page.on("response", response => { if (response.status() === 404) notFound.push(response.url()); });
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const clean = async (name: string) => {
      const violations = await page.evaluate(() => (window as typeof window & { cspViolations: string[] }).cspViolations);
      const result = { name, errors, consoleCsp, violations, notFound };
      results.push(result);
      expect(result).toEqual({ name, errors: [], consoleCsp: [], violations: [], notFound: [] });
      expect(unexpected).toEqual([]);
    };
    return { page, context, clean };
  }
  it("proves the production header actively blocks string compilation (negative control)", async () => {
    const { page, context } = await observedPage();
    try {
      const response = await page.goto(`${origin}/__csp_probe`);
      expect(response!.headers()["content-security-policy"]).toBe(csp);
      await page.waitForFunction(() => (window as typeof window & { probeError: string }).probeError === "EvalError");
      expect(await page.evaluate(() => (window as typeof window & { cspViolations: string[] }).cspViolations)).toContain("script-src: eval");
      results.push({ name: "negative control", evalBlocked: true });
    } finally { await context.close(); }
  });
  it.each(["/research", "/reports/latest", "/topics"])("renders anonymous %s with no CSP, uncaught or 404 errors", async route => {
    loggedIn = false; calls = [];
    const { page, context, clean } = await observedPage();
    try {
      const response = await page.goto(`${origin}${route}`);
      expect(response!.headers()["content-security-policy"]).toBe(csp);
      if (route === "/research") {
        await page.locator("main .wb-login .wb-actions a").first().waitFor();
        expect(calls.some(call => call.path === "/api/session")).toBe(true);
      } else if (route === "/topics") await page.getByRole("heading", { name: "技术专题", exact: true }).waitFor();
      else await page.locator(".reader-v3 .reader-title-block").waitFor();
      await page.waitForLoadState("networkidle");
      await page.screenshot({ path: path.join(evidenceDir, `anonymous-${route.split("/").at(-1)}.png`) });
      await clean(`anonymous ${route}`);
    } finally { await context.close(); }
  }, 30_000);
  it.each(Object.entries(NATURE_SKILLS))("runs %s through manifest, all four API clients and real SSE under strict CSP", async (key, skill) => {
    loggedIn = true; version = undefined; calls = [];
    const { page, context, clean } = await observedPage();
    try {
      await page.goto(`${origin}/research?project=p1&session=s1`);
      await page.getByRole("button", { name: "会话 p1", exact: true }).waitFor();
      const input = page.getByRole("textbox", { name: "消息", exact: true });
      await input.fill(`@${skill.label} 分析这篇论文的机制与实验`);
      await page.getByRole("tab", { name: "项目资料", exact: true }).click();
      for (const item of projectEvidence) await page.getByRole("checkbox", { name: item.displayName || item.sourceKey, exact: false }).check();
      await page.getByRole("tab", { name: "当前成果", exact: true }).click();
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("region", { name: "材料确认清单", exact: true }).waitFor();
      expect(calls.filter(call => call.path.endsWith("/confirm-and-start"))).toHaveLength(0);
      const manifest = calls.find(call => call.path.endsWith("/research-materials/preview"))!;
      expect(manifest.body).toMatchObject({ files: [], projectId: "p1" });
      expect((manifest.body.evidenceIds as string[]).sort()).toEqual(researchArtifactsFixture.evidence.map(item => item.id).sort());
      await page.getByRole("button", { name: "确认并开始分析", exact: true }).click();
      await page.getByRole("heading", { name: "合成精读笔记" }).waitFor();
      await page.getByText(skillRunArtifactFixture.markdown.split("\n")[1], { exact: true }).waitFor();
      await page.getByRole("button", { name: "溯源与详情", exact: true }).click();
      await page.getByText("2099-01-01T01:00:00Z", { exact: true }).waitFor();
      await page.getByText("精读成稿", { exact: true }).first().waitFor();
      await page.getByRole("button", { name: "取消运行", exact: true }).waitFor({ state: "hidden" });
      expect(await page.locator(".wb-state:visible").innerText()).toBe("阶段草稿");
      expect(calls.find(call => call.path.endsWith("/confirm-and-start"))!.body.skillKey).toBe(key);
      for (const name of ["项目资料", "当前成果"]) {
        await page.getByRole("tab", { name, exact: true }).click();
        await page.getByRole("tabpanel", { name, exact: true }).waitFor();
        if (name === "项目资料") expect(await page.getByLabel("项目 p1 证据条数").innerText()).toBe("3");
        if (name === "项目资料") {
          await page.getByRole("button", { name: "对照矩阵", exact: true }).click();
          const matrix = page.getByRole("region", { name: "机制对照矩阵", exact: true });
          await expect.poll(() => matrix.locator("[data-relation='supports']").count()).toBe(1);
          const table = matrix.getByRole("table");
          expect(await table.getByRole("columnheader").locator("small").allTextContents()).toEqual([
            "arxiv:2610.35868v2 · 版本 v2", "daily:synthetic-pr · 版本 head-fixed", "local_file:private-pdf · 版本 parse-v1",
          ]);
          // The active card names a mechanism, but these legacy projection entries
          // omit mechanismKey. Do not attribute their evidence to the named row.
          expect(await table.getByRole("rowheader").allTextContents()).toEqual(["offload-graphs", "待命名机制"]);
          const rows = table.locator("tbody tr");
          const gap = "未知 · 未关联该机制的材料";
          expect(await rows.count()).toBe(2);
          expect(await rows.first().getByRole("cell").allInnerTexts()).toEqual([gap, gap, gap]);
          const cells = rows.last().getByRole("cell");
          expect(await cells.count()).toBe(3);
          expect(await cells.nth(2).innerText()).toBe(gap);
          expect(await table.locator("td > [data-relation='unknown']").allInnerTexts()).toEqual([gap, gap, gap, gap]);

          const support = cells.nth(0).getByRole("article");
          const unknown = cells.nth(1).getByRole("article");
          expect(await table.getByRole("article").count()).toBe(2);
          expect(await support.locator("[data-relation]").allInnerTexts()).toEqual(["支持"]);
          expect(await support.locator("[data-relation='supports']").isVisible()).toBe(true);
          expect(await unknown.locator("[data-relation]").allInnerTexts()).toEqual(["未知"]);
          expect(await unknown.locator("[data-relation='unknown']").isVisible()).toBe(true);
          for (const entry of [support, unknown]) {
            expect(await entry.getByText("判断修订 1", { exact: true }).isVisible()).toBe(true);
          }
          expect(await unknown.getByText("尚未核查相同负载", { exact: true }).isVisible()).toBe(true);
          expect(await matrix.getByText("尚未核查相同负载", { exact: true }).count()).toBe(1);
          await page.getByRole("button", { name: "对照矩阵", exact: true }).click();
          expect(await page.locator(".wb-claim").innerText()).toContain(researchArtifactsFixture.judgments[0].claim);
          await page.getByRole("button", { name: "修订", exact: true }).click();
          expect(await page.getByRole("textbox", { name: "判断内容", exact: true }).inputValue()).toBe(researchArtifactsFixture.judgments[0].claim);
        }
      }
      for (const suffix of ["/evidence", "/judgments", "/mechanism-matrix", "/research-materials/preview", "/confirm-and-start", "/events", "/artifacts/reading-A"]) {
        expect(calls.some(call => call.path.endsWith(suffix)), suffix).toBe(true);
      }
      expect(calls.some(call => call.path.endsWith("/turns"))).toBe(false);
      await page.screenshot({ path: path.join(evidenceDir, `skill-${key}.png`) });
      await clean(`Nature Skill ${key}`);
    } catch (error) {
      await page.screenshot({ path: path.join(evidenceDir, `failure-${key}.png`) });
      throw error;
    } finally { await context.close(); }
  }, 30_000);

  const workflows = [
    ["paper_reading", "reading_note", ["ingest_evidence", "causal_chain_reading", "ppt_outline_synthesis"]],
    ["problem_definition", "route_card", ["boundary_extraction", "limitation_wall_analysis", "route_card_drafting"]],
    ["method_design", "experiment_plan", ["falsification_hypothesis", "minimal_experiment_plan"]],
    ["review_diagnosis", "review", ["claim_evidence_audit", "weakness_and_rebuttal_diagnosis"]],
  ] as const;
  it.each(workflows)("reads the latest %s report under strict CSP", async (key, kind, stages) => {
    loggedIn = true; version = "research-v2"; calls = [];
    const { page, context, clean } = await observedPage();
    const errors: string[] = [];
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    const reading = key === "paper_reading";
    const revision = reading ? 2 : stages.length;
    const artifacts = stages.map((stage, i) => ({
      id: stage, kind: stage === "ppt_outline_synthesis" ? "ppt_outline" as const : kind,
      revision: stage === "ppt_outline_synthesis" ? 1 : i + 1,
      // Completing the synthesis also promotes the causal-chain note.
      state: i === stages.length - 1 || stage === "causal_chain_reading" ? "ready" as const : "partial" as const,
    })).sort((a, b) => a.kind.localeCompare(b.kind));
    const snapshot = { ...skillRunPartialFixture, workflowVersion: "research-v2", skillKey: key, state: "completed", revision: 10,
      phase: stages.at(-1), nextStage: null, errorCode: null, completedStages: stages, artifacts };
    const paragraph = "将请求按上下文长度分桶，在相同显存预算下重放到达序列。长输入占用连续计算窗口，短请求只能排队等待。分块预填充缩短了单次阻塞时间，但也增加了调度开销。";
    const report = [
      "# 长上下文推理中的调度与尾延迟", "## 一、核心发现", paragraph,
      "### 因果链与证据", "长输入集中到达 → 预填充阻塞解码 → 尾延迟升高 [材料 1 · p. 8]",
      "## 二、实验对照", "下表仅为合成示例，延迟单位为毫秒。",
      "|策略|并发数|输入长度|输出长度|显存占用|首字延迟|逐字延迟|排队时间|吞吐量|命中率|批次大小|尾延迟|",
      "|" + "---|".repeat(12), "|固定批次|32|8192|512|68 GB|410|31|190|860|41%|16|790|",
      "|分块预填充|32|8192|512|66 GB|360|28|130|892|43%|16|610|",
      "### 复现实验", "计算相对降幅 Δ = (T₀ − T₁) / T₀。", "```python", "delta = (base - chunked) / base", "```",
      "## 三、适用边界", ...Array<string>(25).fill(paragraph), "## 四、反证条件", paragraph,
    ].join("\n");
    try {
      let redacted = false;
      let started = false;
      await page.route("**/research-turns", route => route.fulfill({ json: {
        items: started && !redacted ? [{ ...snapshot, runId: snapshot.id, artifactRefs: artifacts, createdAt: 1, summary: "分析长上下文", nextAction: "read" }] : [],
        cursor: null, writable: true,
      } }));
      await page.route("**/confirm-and-start", route => {
        const payload = route.request().postDataJSON();
        if (payload.workflowVersion !== snapshot.workflowVersion || payload.skillKey !== key) return route.fulfill({ status: 422 });
        started = true;
        return route.fulfill({ status: 202, json: snapshot });
      });
      await page.route("**/skill-runs/**", route => {
        const url = route.request().url();
        if (url.endsWith("/events")) return route.fulfill({ contentType: "text/event-stream",
          body: encodeSkillRunEvent(skillRunEventFixture("run.terminal", { state: "completed", nextStage: null, errorCode: null }, 10, 10)) });
        if (url.includes("/verification")) return route.fulfill({ contentType: "application/json", body: "null" });
        const index = artifacts.find(item => url.endsWith("/artifacts/" + item.id));
        return route.fulfill({ json: index ? { ...skillRunArtifactFixture, ...index,
          markdown: index.kind === kind && index.revision === revision ? report : "# " + index.id } : redacted ? { ...snapshot, sourceRedacted: true } : snapshot });
      });
      await page.goto(origin + "/research?project=p1&session=s1");
      await page.getByRole("button", { name: "会话 p1", exact: true }).waitFor();
      await page.getByRole("textbox", { name: "消息" }).fill("@" + NATURE_SKILLS[key].label + " 分析长上下文推理的调度瓶颈");
      await page.getByRole("tab", { name: "项目资料", exact: true }).click();
      for (const item of projectEvidence) await page.getByRole("checkbox", { name: item.displayName || item.sourceKey, exact: false }).check();
      await page.getByRole("tab", { name: "当前成果", exact: true }).click();
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByRole("button", { name: "确认并开始分析" }).click();
      const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown");
      await body.getByText("长上下文推理中的调度与尾延迟").waitFor();
      await page.getByText("分析长上下文", {exact:true}).waitFor();
      expect(await page.locator(".wb-agent-welcome").count()).toBe(0);
      expect(await page.locator(".wb-research-turn").count()).toBe(1);
      if (reading) {
        await page.locator(".wb-skill-artifact:visible").getByText("引用段落",{exact:true}).click();
        await page.getByRole("button",{name:/^3 · 将请求/}).click();
        await page.getByText("引用 v2 · 第 3 行").waitFor();
        await page.getByText("取消引用").click();
      }
      const detailsToggle = page.getByRole("button", { name: "溯源与详情", exact: true });
      await detailsToggle.click();
      const history = page.getByRole("group", { name: "阶段与历史版本" });
      await history.getByRole("button", { name: /阶段草稿 v1/ }).click();
      await body.getByText(stages[0]).waitFor();
      await detailsToggle.click();
      const latestLabel = kind === "experiment_plan" ? "方法设计" : reading ? "精读最终报告" : "最终报告";
      const latest = page.getByRole("group", { name: "研究产物" })
        .getByRole("button", { name: `${latestLabel} v${revision}`, exact: true });
      await latest.click();
      await body.getByText("长上下文推理中的调度与尾延迟").waitFor();
      expect(await latest.getAttribute("aria-pressed")).toBe("true");
      if (reading) {
        await detailsToggle.focus(); await page.keyboard.press("Enter");
        expect(await detailsToggle.getAttribute("aria-expanded")).toBe("true");
        await page.keyboard.press("Escape");
        expect(await detailsToggle.getAttribute("aria-expanded")).toBe("false");
        expect(await detailsToggle.evaluate(node => node === document.activeElement)).toBe(true);
        const toc = page.locator(".wb-skill-artifact:visible .wb-reading-tools summary").filter({hasText:"章节目录"});
        const exportMenu = page.locator(".wb-skill-artifact:visible .wb-export-menu");
        await toc.click(); await exportMenu.locator("summary").focus(); await page.keyboard.press("Enter");
        expect(await toc.locator("..").getAttribute("open")).toBeNull();
        expect(await page.locator(".wb-skill-artifact:visible .wb-reading-tools details[open]").count()).toBe(1);
        await exportMenu.getByRole("link", {name:"Markdown",exact:true}).focus(); await page.keyboard.press("Escape");
        expect(await exportMenu.getAttribute("open")).toBeNull();
        expect(await exportMenu.locator("summary").evaluate(node => node === document.activeElement)).toBe(true);
        expect(await page.getByLabel("报告阅读面板",{exact:true}).isVisible()).toBe(true);
        results.push({name:"CSP reader layer controls",detailsEscape:true,menuEscape:true,exclusiveMenus:true,focusReturned:true});
        for (const width of [1280, 1440]) {
          await page.setViewportSize({ width, height: width * 5 / 8 });
          for (const mode of ["default", "focus", "full"]) {
            if (mode === "focus") await page.getByRole("button", { name: "阅读优先" }).click();
            if (mode === "full") await page.getByRole("button", { name: "全屏阅读" }).click();
            const metrics = await body.evaluate(el => {
              const pane = el.closest(".wb-agent-reader")!.getBoundingClientRect();
              const top = el.getBoundingClientRect().top - pane.top;
              const input = document.querySelector<HTMLTextAreaElement>(".wb-agent-main textarea")!;
              return { width: pane.width, height: pane.height, top, visible: pane.height - top,
                input: input.getBoundingClientRect().width, overflow: document.documentElement.scrollWidth - innerWidth };
            });
            results.push({ width, mode, metrics });
            expect(await body.evaluate(el => {
              const panel = el.closest(".wb-research-tabpanel")!;
              return Math.max(panel.scrollWidth - panel.clientWidth, el.scrollWidth - el.clientWidth);
            })).toBe(0);
            expect(metrics.visible).toBeGreaterThan(metrics.height / 2);
            expect(metrics.overflow).toBe(0);
            if (mode !== "full") {
              expect(metrics.input).toBeGreaterThan(0);
              await page.getByRole("textbox", { name: "消息" }).click({ trial: true });
              expect(await page.getByRole("textbox", { name: "消息" }).isEditable()).toBe(true);
            }
            const capture = (label: string) => page.screenshot({ path: path.join(evidenceDir, label + ".png") });
            if (width === 1280 && mode === "default") await capture("reader-default");
            if (width === 1280 && mode === "focus") {
              await page.getByText("章节目录", { exact: true }).click();
              await capture("reader-focus");
              await page.getByText("章节目录", { exact: true }).click();
            }
            if (width === 1440 && mode === "full") {
              await capture("reader-full");
              await page.getByText("章节目录", { exact: true }).click();
              await page.getByRole("button", { name: "二、实验对照" }).click();
              const table = body.locator(".wb-paper-table");
              await page.waitForFunction(() => {
                const heading = document.querySelectorAll(".wb-skill-artifact:not([hidden]) [data-section]")[2];
                const panel = heading.closest(".wb-research-tabpanel")!;
                return Math.abs(heading.getBoundingClientRect().top - panel.getBoundingClientRect().top) < 2;
              });
              expect(await table.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
              await table.evaluate(el => el.scrollTo({ left: el.scrollWidth, behavior: "instant" }));
              expect(await table.evaluate(el => Math.abs(el.scrollWidth - el.clientWidth - el.scrollLeft))).toBeLessThan(1);
              await capture("reader-table");
            }
          }
          await page.getByRole("button", { name: "退出全屏" }).click();
          await page.getByRole("button", { name: "均衡三栏" }).click();
        }
      }
      if (reading) {
        await page.setViewportSize({ width: 390, height: 844 });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        results.push({ width: 390, overflow });
        expect(overflow).toBe(0);
        await page.setViewportSize({ width: 1440, height: 900 });
        // Leave both the outline and the old revision mounted during a same-revision revocation.
        await page.getByText("章节目录", { exact: true }).click();
        await detailsToggle.click();
        const start = Date.now();
        redacted = true;
        await page.locator(".wb-skill-artifact").first().waitFor({ state: "detached", timeout: 5_000 });
        const remaining = await page.locator("body").textContent();
        for (const fragment of ["长上下文推理中的调度与尾延迟", "复现实验", "ppt_outline_synthesis", "ingest_evidence", "private-pdf"]) {
          expect(remaining).not.toContain(fragment);
        }
        results.push({ name: "same revision revocation", elapsedMs: Date.now() - start });
      }
      expect(errors).toEqual([]);
      await clean("reader " + key);
    } finally { await context.close(); }
  }, 30_000);
});
