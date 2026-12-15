// @vitest-environment node
// Build with workbench-csp.vite.config.ts, then WORKBENCH_CSP_BROWSER=1 vitest run this file.
import { createServer, type Server } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_SETTINGS } from "./workbench-agent-state";
import { skillRunArtifactFixture, skillRunCompletedFixture, researchArtifactsFixture } from "./workbench-skill-runs-fixtures";

describe.skipIf(process.env.WORKBENCH_CSP_BROWSER !== "1")("Skill panel / actual Edge layout and citations", () => {
  let server: Server, browser: Browser, origin: string, csp: string;
  const results: unknown[] = [];
  const evidenceDir = process.env.ITEM130_EVIDENCE_DIR ?? path.join(os.tmpdir(), "item130-panel-browser");
  const stamp = "2026-12-10T00:00:00Z";
  const session = { sessionId: "s1", studyId: "p1", title: "会话 p1", memoryMode: "confirm_first", createdAt: stamp };
  const source = { ...researchArtifactsFixture.evidence[0], id: "paper", projectId: "p1", sourceKey: "local_file:paper", pinnedRevision: "v1" };
  const anchor = { fileId: "paper", parseVersion: "v1", locationId: "page-123", location: { kind: "pdf", page: 123 } };
  const markdown = ["# 正文首标题", "## 核心发现", "结果[材料:paper p.123]，重复[材料:paper p.123]。未知[材料:unknown p.123] [sid]。",
    "|" + Array.from({length:12}, (_, n) => "条件" + n).join("|") + "|", "|" + "---|".repeat(12),
    "|" + "固定模型与负载，比较 SLO|".repeat(12), ...Array<string>(25).fill("完整条件与原页依据留在正文，当前测试不发送任何模型请求。")].join("\n");
  const output = { ...skillRunArtifactFixture, revision: 2, evidenceIds: [source.id], markdown };
  beforeAll(async () => {
    const security = await readFile("server/src/research_workbench/security.py", "utf8");
    csp = [...security.match(/^CSP = \(([\s\S]*?)^\)/m)![1].matchAll(/"[^"\n]*"/g)].map(m => JSON.parse(m[0])).join("");
    expect(csp).toContain("script-src 'self';");
    server = createServer(async (req, res) => {
      res.setHeader("Content-Security-Policy", csp);
      const url = new URL(req.url!, "http://local.test");
      const name = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).slice(1);
      const file = path.resolve("dist", name);
      if (!file.startsWith(path.resolve("dist") + path.sep)) { res.writeHead(403); res.end(); return; }
      try {
        const bytes = await readFile(file);
        const types: Record<string,string> = { ".js":"text/javascript", ".mjs":"text/javascript", ".css":"text/css", ".html":"text/html", ".svg":"image/svg+xml", ".webp":"image/webp" };
        res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" }); res.end(bytes);
      } catch { res.writeHead(404); res.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing local address");
    origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ channel: "msedge", headless: true });
    await mkdir(evidenceDir, { recursive: true });
  });
  afterAll(async () => {
    if (browser) {
      await writeFile(path.join(evidenceDir, "panel-browser-results.json"), JSON.stringify({ browser: browser.version(), csp, results }, null, 2));
      await browser.close();
    }
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const cases = [1011,1280,1440,390].flatMap(width => ["failed","running","completed","billing"].map(state => ({ width, height: width === 1280 ? 800 : 900, state })));
  it.each(cases)("keeps $state body compact at $width px under strict CSP", async ({width,height,state}) => {
    const context = await browser.newContext({ bypassCSP: false, viewport: {width,height} });
    const page = await context.newPage(), errors: string[] = [], unexpected: string[] = [], locations: string[] = [];
    let revoked = false;
    const snapshot = { ...skillRunCompletedFixture, workflowVersion: "research-v2", state: state === "billing" ? "failed" : state,
      artifacts: [{...skillRunCompletedFixture.artifacts[0],revision:2}, { ...skillRunCompletedFixture.artifacts[0],id:"older-note",revision:1 }], errorCode: state === "failed" ? "output_length" : state === "billing" ? "stage_timeout" : null };
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", msg => { if (/Content Security Policy|EvalError|compiling schema/i.test(msg.text())) errors.push(msg.text()); });
    await context.addInitScript(() => {
      const w = window as typeof window & { violations: string[] };
      w.violations = []; document.addEventListener("securitypolicyviolation", e => w.violations.push(e.effectiveDirective));
    });
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url()), p = url.pathname;
      const json = (value: unknown) => route.fulfill({ json: value });
      if (p === "/api/session") return json({ authenticated: true, csrf_token:"offline", expires_at:"2099-01-01T00:00:00Z", member: {
        user_id:"owner-A", username:"owner-A", display_name:"Owner", auth_provider:"local", github_id:null, github_login:null,
        is_admin:false, status:"active", authz_version:1, role:"researcher", daily_generation_limit:10, active_job_limit:2 } });
      if (p === "/api/research/studies") return json({ studies:[{id:"p1",name:"项目 p1",description:"",createdAt:stamp,updatedAt:stamp,reportCount:0,activeJobCount:0}], total:1,offset:0,limit:20 });
      if (p.endsWith("/jobs")) return json({jobs:[],total:0,offset:0,limit:20});
      if (p === "/api/agent/sessions") return json({ sessions:[session],total:1,hasMore:false });
      if (p === "/api/agent/sessions/s1") return json({...session,messages:[],turns:[]});
      if (p.endsWith("/settings")) return json(DEFAULT_PROJECT_SETTINGS);
      if (p.endsWith("/research-cards")) return json({sessionId:"s1",cards:[]});
      if (p.endsWith("/research-turns")) return json({items:[{...snapshot, runId:snapshot.id, artifactRefs:snapshot.artifacts, createdAt:1, summary:"离线长稿验收", nextAction: state === "failed" ? "retry" : "read",
        verification: state === "billing" ? {nextAction:"reconcile",finish:"timeout"} : undefined,
        anchors: revoked ? {} : {[output.id]:[anchor]} }], cursor:null,writable:true});
      if (p === "/api/agent/local-files") return json({files:[],total:0,offset:0,limit:100});
      if (p.endsWith("/limits")) return json({limits:{singleFileBytes:{pdf:1000000,txt:1000000,md:1000000,html:1000000},accountBytes:10000000,accountFiles:100},usage:{bytes:0,files:0},remaining:{bytes:10000000,files:100}});
      if (p === "/api/agent/usage") return json({ track1:{charged:0,dailyGenerationLimit:10,active:0,activeJobLimit:2,resetsAt:"2099-01-01T00:00:00Z"},track2:{configured:false,state:"unconfigured",limits:{turns:100,tokens:10000,costNusd:1000000,activeExecutions:2,activeStreams:2},used:{turns:0,tokens:0,costNusd:0,activeExecutions:0,activeStreams:0},resetsAt:"2099-01-01T00:00:00Z"} });
      if (p.endsWith("/evidence")) return json({items:revoked ? [] : [source],nextCursor:null});
      if (p.endsWith("/judgments")) return json({items:[],nextCursor:null});
      if (p.endsWith("/mechanism-matrix")) return json({items:[]});
      if (p.includes("/verification")) return json(null);
      if (p.includes("/artifacts/")) return json(p.endsWith("/older-note") ? {...output,id:"older-note",revision:1,markdown:"# 旧版报告"} : output);
      if (p.endsWith("/events")) return route.fulfill({contentType:"text/event-stream",body:""});
      if (p.includes("/skill-runs/")) return json(snapshot);
      if (p.includes("/local-files/paper/reader")) return json({file:{fileId:"paper",filename:"Sarathi-Serve.pdf",format:"pdf",byteLength:1000,parseVersion:"v1",totalPages:123}});
      if (p.includes("/local-files/paper/locations/")) { locations.push(p); return route.fulfill({status:410,json:{detail:{code:"location_unavailable"}}}); }
      unexpected.push(p); return route.fulfill({status:500,json:{detail:{code:"unmocked"}}});
    });
    try {
      await page.goto(origin + "/#/research?project=p1&session=s1");
      await page.getByRole("button", {name:"查看成果",exact:true}).click();
      await page.getByRole("tab", {name:"项目资料",exact:true}).click();
      await page.getByRole("tab", {name:"当前成果",exact:true}).click();
      const body = page.locator(".wb-skill-artifact:visible .wb-research-markdown");
      await body.getByRole("heading", {name:"正文首标题",exact:true}).waitFor();
      await body.locator("button.wb-citation").first().waitFor();
      const metrics = await body.evaluate(el => {
        const heading = el.querySelector("h4,h5")!, panel = el.closest(".wb-research-tabpanel")!;
        const table = el.querySelector(".wb-paper-table")!;
        return {top:heading.getBoundingClientRect().top, overflow:document.documentElement.scrollWidth-innerWidth,
          paneOverflow:panel.scrollWidth-panel.clientWidth,bodyOverflow:el.scrollWidth-el.clientWidth,tableOverflow:table.scrollWidth-table.clientWidth};
      });
      results.push({width,height,state,metrics});
      if (width >= 640) expect(metrics.top).toBeLessThanOrEqual(220);
      expect(metrics.overflow).toBe(0); expect(metrics.paneOverflow).toBe(0); expect(metrics.bodyOverflow).toBe(0);
      expect(metrics.tableOverflow).toBeGreaterThan(0);
      expect(await body.locator("button.wb-citation").count()).toBe(2);
      if (state !== "completed") {
        expect(await page.getByRole("button",{name:"PPTX（需完整成稿）"}).isDisabled()).toBe(true);
        expect(await page.getByText(/仅完整成稿支持逐段定点修订/).count()).toBeGreaterThan(0);
      }
      if (state === "billing") {
        const warning = page.getByText("费用待核销，已禁止自动重跑", {exact:true});
        expect(await warning.count()).toBe(1);
        expect(await warning.getAttribute("title")).toContain("系统不会自动重发，实际费用暂未知");
        expect(await page.getByText("执行已停止（超时）",{exact:true}).count()).toBeGreaterThan(0);
      }
      await page.screenshot({path:path.join(evidenceDir,`panel-${width}-${state}.png`)});
      expect(await page.getByRole("list",{name:"研究进度"}).count()).toBe(0);
      await page.locator(".wb-run-heading button[aria-expanded]").click();
      expect(await page.getByRole("list",{name:"研究进度"}).count()).toBe(1);
      if (width === 1440 && state === "completed") {
        for (const key of ["Enter","Space"]) {
          const count = locations.length;
          await body.locator("button.wb-citation").first().focus();
          await page.keyboard.press(key);
          await expect.poll(() => locations.length).toBe(count+1);
          expect(locations.at(-1)).toContain("page-123");
          await page.reload();
          await page.getByRole("button",{name:"查看成果",exact:true}).click();
          await page.getByRole("tab",{name:"项目资料",exact:true}).click();
          await page.getByRole("tab",{name:"当前成果",exact:true}).click();
        }
        revoked = true;
        await page.reload();
        await page.getByRole("button",{name:"查看成果",exact:true}).click();
        await body.getByRole("heading",{name:"正文首标题"}).waitFor();
        expect(await body.locator("button.wb-citation").count()).toBe(0);
        results.push({name:"native keyboard original page",keys:["Enter","Space"],locations});
      }
      expect(errors).toEqual([]); expect(unexpected).toEqual([]);
      expect(await page.evaluate(() => (window as typeof window & {violations:string[]}).violations)).toEqual([]);
    } catch (e) { await page.screenshot({path:path.join(evidenceDir,`panel-failure-${width}-${state}.png`)}); throw e; }
    finally { await context.close(); }
  }, 30_000);
});
